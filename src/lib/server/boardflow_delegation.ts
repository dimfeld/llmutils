import type { Database } from 'bun:sqlite';

import type { BoardflowAgentEvent } from '$common/boardflow/agent_webhook.js';
import { BoardflowApi } from '$common/boardflow/api.js';
import { getBoardflowCredentials } from '$common/boardflow/credentials.js';
import type { TimConfig } from '$tim/configSchema.js';
import {
  resolveBoardflowDelegationProjectId,
  resolveBoardflowInboxProjectId,
} from '$tim/boardflow_inbox/settings.js';
import {
  applyBoardflowAgentEvent,
  setBoardflowDelegationActionResult,
  type ApplyBoardflowAgentEventResult,
} from '$tim/db/boardflow_delegation.js';
import { requestBoardflowKbRun } from '$tim/db/boardflow_kb_run.js';
import { getPlanByUuid, getPlanTasksByUuid } from '$tim/db/plan.js';
import { isPlanRowRunnable } from '$tim/plans/plan_state_utils.js';
import { getPreferredProjectGitRoot } from '$tim/workspace/workspace_info.js';

import { getServerContext } from './init.js';
import { createPlansFromIssue, fetchIssueForImport } from './issue_import.js';
import { serverLaunchCwdOrThrow } from './launch_host.js';
import {
  isPlanLaunching,
  refreshLaunchLocks,
  reserveLaunch,
  runReservedLaunch,
} from './launch_lock.js';
import {
  spawnAgentProcess,
  spawnGenerateProcess,
  type SpawnProcessResult,
} from './plan_actions.js';
import { updatePlanMetadataFromWeb, queuePlanForAutoRun } from './plan_metadata.js';
import { getProjectSetting } from '$tim/db/project_settings.js';
import { AUTO_RUN_SETTING_KEY, parseAutoRunSetting } from '$tim/auto_run/settings.js';
import type { SessionManager } from './session_manager.js';

/**
 * The delegation actions that tim knows. Set them on the tim agent's webhook in Boardflow, with
 * these values:
 *
 * - `run`: import the issue as a simple plan and start `tim agent`.
 * - `plan`: import the issue as a regular plan and start `tim generate`.
 * - `import`: import the issue only.
 */
export const BOARDFLOW_DELEGATION_ACTIONS = ['run', 'plan', 'import'] as const;
export type BoardflowDelegationActionValue = (typeof BOARDFLOW_DELEGATION_ACTIONS)[number];

export function isBoardflowDelegationAction(
  value: string | null | undefined
): value is BoardflowDelegationActionValue {
  return (BOARDFLOW_DELEGATION_ACTIONS as readonly string[]).includes(value ?? '');
}

export type BoardflowDelegationActionResult =
  | 'imported'
  | 'agent_started'
  | 'agent_queued'
  | 'generate_started'
  | 'already_running'
  | 'plan_not_actionable'
  | `error: ${string}`;

/** The step that the action starts after the import, or null for none. */
export type BoardflowDelegationStep = 'agent' | 'generate';

export interface BoardflowDelegationDeps {
  /** The global config, for the project that handles delegations. */
  getConfig: () => Promise<Pick<TimConfig, 'boardflowDelegation' | 'boardflowInbox'>>;
  /**
   * The label names of an issue thread. Only called when `boardflowDelegation.labelProjects` is
   * set. `credentialsProjectId` is the project whose `.env` file can hold the credentials.
   */
  getIssueLabels: (threadId: string, credentialsProjectId: number | null) => Promise<string[]>;
  /** Import the issue as a plan (or update the plan that links to it) and return the plan. */
  importIssue: (
    db: Database,
    projectId: number,
    issueIdentifier: string,
    simple: boolean
  ) => Promise<{ planUuid: string }>;
  /** Queue a plan for automatic execution. */
  queuePlan?: (db: Database, projectId: number, planUuid: string) => Promise<void>;
  /** Set the simple flag of a plan. */
  setPlanSimple: (db: Database, projectId: number, planUuid: string) => Promise<void>;
  spawn: (
    step: BoardflowDelegationStep,
    planId: number,
    cwd: string
  ) => Promise<SpawnProcessResult>;
  sessionManager?: Partial<Pick<SessionManager, 'hasActiveSessionForPlan'>>;
}

async function defaultImportIssue(
  db: Database,
  projectId: number,
  issueIdentifier: string,
  simple: boolean
): Promise<{ planUuid: string }> {
  const gitRoot = getPreferredProjectGitRoot(db, projectId);
  if (!gitRoot) {
    throw new Error('the project does not have a git root');
  }
  const { issueData } = await fetchIssueForImport(issueIdentifier, 'single', gitRoot, projectId, {
    trackerType: 'boardflow',
  });
  return createPlansFromIssue(
    projectId,
    issueData,
    'single',
    {
      // The issue description and all of its comments.
      selectedParentContent: Array.from(
        { length: issueData.comments.length + 1 },
        (_, index) => index
      ),
      selectedChildIndices: [],
      selectedChildContent: {},
    },
    { simple }
  );
}

export function defaultBoardflowDelegationDeps(
  sessionManager?: Partial<Pick<SessionManager, 'hasActiveSessionForPlan'>>
): BoardflowDelegationDeps {
  return {
    getConfig: async () => (await getServerContext()).config,
    getIssueLabels: async (threadId, credentialsProjectId) => {
      const credentials = await getBoardflowCredentials(credentialsProjectId ?? undefined);
      if (!credentials) {
        throw new Error('Boardflow credentials are not configured');
      }
      const thread = await new BoardflowApi(credentials).getThread(threadId);
      return thread.labels.map((label) => label.name);
    },
    importIssue: defaultImportIssue,
    setPlanSimple: async (db, projectId, planUuid) => {
      await updatePlanMetadataFromWeb(db, { projectId, planUuid, simple: true });
    },
    spawn: (step, planId, cwd) =>
      step === 'agent' ? spawnAgentProcess(planId, cwd) : spawnGenerateProcess(planId, cwd),
    sessionManager,
  };
}

/**
 * The ID of the tim project that handles one delegated issue. The first entry of
 * `boardflowDelegation.labelProjects` whose label is on the issue selects the project. Otherwise
 * the default project of {@link resolveBoardflowDelegationProjectId} handles it. Throws when the
 * selected project does not exist or when no project is configured.
 */
export async function resolveBoardflowDelegationProjectIdForIssue(
  db: Database,
  config: Pick<TimConfig, 'boardflowDelegation' | 'boardflowInbox'>,
  threadId: string,
  getIssueLabels: BoardflowDelegationDeps['getIssueLabels']
): Promise<{ projectId: number; label: string | null }> {
  const defaultProjectId = resolveBoardflowDelegationProjectId(db, config);
  const labelProjects = config.boardflowDelegation?.labelProjects ?? [];
  if (labelProjects.length > 0) {
    const issueLabels = new Set(
      (await getIssueLabels(threadId, defaultProjectId)).map((name) => name.toLowerCase())
    );
    const match = labelProjects.find((entry) => issueLabels.has(entry.label.toLowerCase()));
    if (match) {
      const projectId = resolveBoardflowInboxProjectId(db, match.project);
      if (projectId === null) {
        throw new Error(
          `the tim project ${match.project} for the Boardflow label "${match.label}" does not exist`
        );
      }
      return { projectId, label: match.label };
    }
  }

  if (defaultProjectId === null) {
    throw new Error(
      'no tim project handles Boardflow delegations (set boardflowDelegation.project or boardflowInbox.project)'
    );
  }
  return { projectId: defaultProjectId, label: null };
}

const ACTIONABLE_PLAN_STATUSES = new Set(['pending', 'queued', 'in_progress']);

/**
 * Run the delegation action of an `issue.delegated` event: import the issue as a plan, then
 * start the step of the action. Returns the result, or null when the event has no action that
 * tim knows. It does not throw: an error is the `error: ...` result.
 */
export async function runBoardflowDelegationAction(
  db: Database,
  event: BoardflowAgentEvent,
  deps: BoardflowDelegationDeps
): Promise<{ result: BoardflowDelegationActionResult; planUuid: string | null } | null> {
  const action = event.action?.value;
  const issue = event.issue;
  if (event.type !== 'issue.delegated' || !issue || !isBoardflowDelegationAction(action)) {
    return null;
  }

  let planUuid: string | null = null;
  try {
    const { projectId, label } = await resolveBoardflowDelegationProjectIdForIssue(
      db,
      await deps.getConfig(),
      issue.threadId,
      deps.getIssueLabels
    );
    if (label !== null) {
      console.info(
        `[boardflow_delegation] ${issue.identifier}: the label "${label}" selects tim project ${projectId}`
      );
    }

    const simple = action === 'run';
    ({ planUuid } = await deps.importIssue(db, projectId, issue.identifier, simple));
    if (action === 'import') {
      return { result: 'imported', planUuid };
    }

    const plan = getPlanByUuid(db, planUuid);
    if (!plan) {
      throw new Error(`the imported plan ${planUuid} is not in the DB`);
    }
    if (!ACTIONABLE_PLAN_STATUSES.has(plan.status)) {
      return { result: 'plan_not_actionable', planUuid };
    }

    let step: BoardflowDelegationStep;
    if (action === 'run') {
      // The import does not change the simple flag of a plan that already links to the issue.
      const taskCount = getPlanTasksByUuid(db, planUuid).length;
      if (!isPlanRowRunnable(plan, taskCount)) {
        await deps.setPlanSimple(db, projectId, planUuid);
      }
      step = 'agent';
    } else {
      // Generate also re-plans a plan that is already planned.
      step = 'generate';
    }

    if (
      deps.sessionManager?.hasActiveSessionForPlan?.(planUuid).active ||
      isPlanLaunching(planUuid, db)
    ) {
      return { result: 'already_running', planUuid };
    }

    if (
      step === 'agent' &&
      parseAutoRunSetting(getProjectSetting(db, projectId, AUTO_RUN_SETTING_KEY))?.enabled
    ) {
      if (deps.queuePlan) {
        await deps.queuePlan(db, projectId, planUuid);
      } else {
        await queuePlanForAutoRun(db, { projectId, planUuid });
      }
      return { result: 'agent_queued', planUuid };
    }

    const cwd = serverLaunchCwdOrThrow(db, projectId);

    await refreshLaunchLocks(db, { planUuids: [planUuid] });
    const reservation = reserveLaunch(db, {
      command: step,
      planUuids: [planUuid],
      sessionManager: deps.sessionManager ?? null,
    });
    if (!reservation.ok) {
      return { result: 'already_running', planUuid };
    }
    const spawned: SpawnProcessResult = await runReservedLaunch(
      reservation.reservation.requestId,
      () => deps.spawn(step, plan.plan_id, cwd)
    );
    if (!spawned.success) {
      throw new Error(`could not start tim ${step}: ${spawned.error}`);
    }
    return { result: step === 'agent' ? 'agent_started' : 'generate_started', planUuid };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { result: `error: ${message}`, planUuid };
  }
}

/**
 * Request an agent run for the KB integration queue. One run handles the full queue, so a
 * request that comes while another one waits only replaces its prompt. `BoardflowKbRunner`
 * starts the run.
 */
async function requestKbRunForEvent(
  db: Database,
  event: BoardflowAgentEvent,
  deps: BoardflowDelegationDeps
): Promise<void> {
  const kbQueue = event.kbQueue;
  if (!kbQueue) {
    return;
  }
  const label = `[boardflow_kb] ${kbQueue.source} (${kbQueue.integrationId})`;
  if (kbQueue.prompt === null) {
    console.warn(
      `${label}: the event has no prompt, so no run starts. Set it with \`board prompt set kb_integration\`.`
    );
    return;
  }
  const projectId = resolveBoardflowDelegationProjectId(db, await deps.getConfig());
  if (projectId === null) {
    console.warn(
      `${label}: no tim project handles Boardflow delegations (set boardflowDelegation.project or boardflowInbox.project)`
    );
    return;
  }
  requestBoardflowKbRun(db, { projectId, prompt: kbQueue.prompt, eventId: event.id });
  console.info(`${label}: requested a KB integration run`);
}

export interface ProcessedBoardflowAgentEvent {
  event: BoardflowAgentEvent;
  /** The delegation state change. `kb_queue` events do not change it. */
  result: ApplyBoardflowAgentEventResult | { applied: false; reason: 'kb_queue' };
  /** The result of the delegation action, when the event ran one. */
  actionResult?: BoardflowDelegationActionResult;
}

/**
 * Handle the Boardflow agent webhook events of one ingest run: record the delegation state in
 * the local DB, run the delegation action of each new `issue.delegated` event, and request a run
 * for `kb_integration.queued` events.
 */
export async function processBoardflowAgentEvents(
  db: Database,
  events: BoardflowAgentEvent[],
  deps: BoardflowDelegationDeps = defaultBoardflowDelegationDeps()
): Promise<ProcessedBoardflowAgentEvent[]> {
  const processed: ProcessedBoardflowAgentEvent[] = [];
  for (const event of events) {
    if (event.type === 'kb_integration.queued') {
      processed.push({ event, result: { applied: false, reason: 'kb_queue' } });
      try {
        await requestKbRunForEvent(db, event, deps);
      } catch (error) {
        console.warn(`[boardflow_kb] Could not request a run for event ${event.id}`, error);
      }
      continue;
    }

    const result = applyBoardflowAgentEvent(db, event);
    const entry: ProcessedBoardflowAgentEvent = { event, result };
    processed.push(entry);

    if (event.type === 'ping') {
      console.info(
        `[boardflow_delegation] ping from Boardflow for agent ${event.agent.displayName} (${event.id})`
      );
      continue;
    }

    const issueLabel = event.issue ? `${event.issue.identifier} "${event.issue.title}"` : 'unknown';
    const outcome = result.applied ? (result.created ? 'created' : 'updated') : result.reason;
    const actionLabel = event.action ? ` action=${event.action.value}` : '';
    console.info(
      `[boardflow_delegation] ${event.type} ${issueLabel} by ${event.actor?.displayName ?? 'unknown'}${actionLabel}: ${outcome}`
    );

    // A stale event is a repeat of an event that tim already handled, so it runs no action.
    if (!result.applied || event.type !== 'issue.delegated' || !event.issue) {
      continue;
    }
    if (event.action && !isBoardflowDelegationAction(event.action.value)) {
      console.warn(
        `[boardflow_delegation] ${event.issue.identifier}: unknown delegation action "${event.action.value}". tim knows ${BOARDFLOW_DELEGATION_ACTIONS.join(', ')}.`
      );
      continue;
    }

    const actionOutcome = await runBoardflowDelegationAction(db, event, deps);
    if (!actionOutcome) {
      continue;
    }
    entry.actionResult = actionOutcome.result;
    setBoardflowDelegationActionResult(db, event.issue.threadId, {
      planUuid: actionOutcome.planUuid,
      actionResult: actionOutcome.result,
    });
    const log = actionOutcome.result.startsWith('error:') ? console.warn : console.info;
    log(
      `[boardflow_delegation] ${event.issue.identifier} action=${event.action?.value}: ${actionOutcome.result}${actionOutcome.planUuid ? ` (plan ${actionOutcome.planUuid})` : ''}`
    );
  }
  return processed;
}
