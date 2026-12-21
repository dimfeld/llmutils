import type { Database } from 'bun:sqlite';

import type { IssueWithComments } from '$common/issue_tracker/types.js';
import { getPlanByUuid, getPlanTasksByUuid } from '$tim/db/plan.js';
import { isPlanRowPlanned } from '$tim/plans/plan_state_utils.js';
import { getProjectSetting } from '$tim/db/project_settings.js';
import {
  finishTriageBotRun,
  getActiveTriageBotRun,
  getLastTriageBotRunStartedAt,
  getTriageCandidate,
  getTriageDeferredItem,
  listRunningTriageBotRuns,
  removeTriageCandidate,
  startTriageBotRun,
  undeferTriageItem,
  type TriageItemSource,
} from '$tim/db/triage_bot.js';
import {
  parseTriageBotSetting,
  TRIAGE_BOT_SETTING_KEY,
  type TriageBotSetting,
} from '$tim/triage_bot/settings.js';
import { getPreferredProjectGitRoot } from '$tim/workspace/workspace_info.js';

import { createPlansFromIssue, fetchIssueForImport } from './issue_import.js';
import {
  createServerLaunchSkipLogger,
  serverLaunchCwdOrThrow,
  type ServerLaunchSkipLogger,
} from './launch_host.js';
import {
  interruptDeadRuns,
  PeriodicRunner,
  terminateProcess,
  type PeriodicRunnerOptions,
} from './periodic_runner.js';
import { spawnTriageBotRunProcess, type SpawnTargetProcessResult } from './plan_actions.js';
import { updatePlanMetadataFromWeb } from './plan_metadata.js';

/** A run that takes longer than this is stopped. */
const MAX_RUN_DURATION_MS = 20 * 60 * 1000;

export type TriageBotSpawn = (runId: number, cwd: string) => Promise<SpawnTargetProcessResult>;

export function getTriageBotSetting(db: Database, projectId: number): TriageBotSetting {
  return parseTriageBotSetting(getProjectSetting(db, projectId, TRIAGE_BOT_SETTING_KEY));
}

export type StartTriageBotRunResult =
  | { status: 'started'; runId: number }
  | { status: 'already_running'; runId: number };

/**
 * Create a run and start the `tim triage-bot run` process in the project's primary
 * workspace. When the process cannot start, the run is marked as failed and the error is
 * thrown.
 */
export async function startTriageBotRunForProject(
  db: Database,
  projectId: number,
  reason: string,
  spawn: TriageBotSpawn = spawnTriageBotRunProcess
): Promise<StartTriageBotRunResult> {
  const active = getActiveTriageBotRun(db, projectId);
  if (active) {
    return { status: 'already_running', runId: active.id };
  }
  const cwd = serverLaunchCwdOrThrow(db, projectId);
  const runId = startTriageBotRun(db, projectId, reason);
  if (runId === null) {
    const current = getActiveTriageBotRun(db, projectId);
    return { status: 'already_running', runId: current?.id ?? 0 };
  }

  let result: SpawnTargetProcessResult;
  try {
    result = await spawn(runId, cwd);
  } catch (err) {
    finishTriageBotRun(db, runId, 'failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
  if (!result.success) {
    finishTriageBotRun(db, runId, 'failed', { error: result.error });
    throw new Error(result.error);
  }
  return { status: 'started', runId };
}

export interface TriageBotRunnerOptions extends PeriodicRunnerOptions {
  spawn?: TriageBotSpawn;
  isProcessAlive?: (pid: number) => boolean;
  killProcess?: (pid: number) => void;
}

/**
 * Marks runs whose process died as interrupted, and starts the runs of projects that have a
 * refresh interval. All of its state is in the DB.
 */
export class TriageBotRunner extends PeriodicRunner {
  private readonly serverLaunch: ServerLaunchSkipLogger;

  constructor(
    private readonly db: Database,
    private readonly options: TriageBotRunnerOptions = {}
  ) {
    super('triage_bot', options);
    this.serverLaunch = createServerLaunchSkipLogger(db, '[triage_bot]');
  }

  protected async runTick(): Promise<void> {
    this.reconcileRuns();
    await this.startDueRuns();
  }

  reconcileRuns(): void {
    const kill = this.options.killProcess ?? terminateProcess;
    interruptDeadRuns(listRunningTriageBotRuns(this.db), {
      now: this.now(),
      maxDurationMs: MAX_RUN_DURATION_MS,
      isProcessAlive: this.options.isProcessAlive,
      stopRun: (run) => {
        if (run.pid !== null) {
          kill(run.pid);
        }
      },
      interrupt: (run, reason) => {
        console.warn(`[triage_bot] Run ${run.id} interrupted: ${reason}`);
        finishTriageBotRun(this.db, run.id, 'interrupted', { error: reason });
      },
    });
  }

  /** Start a run for each project whose refresh interval has passed since its last run. */
  async startDueRuns(): Promise<void> {
    const rows = this.db
      .prepare('SELECT project_id FROM project_setting WHERE setting = ?')
      .all(TRIAGE_BOT_SETTING_KEY) as Array<{ project_id: number }>;
    const now = this.now();
    for (const { project_id: projectId } of rows) {
      if (this.stopped) {
        return;
      }
      const setting = getTriageBotSetting(this.db, projectId);
      if (!setting.refreshIntervalHours) {
        continue;
      }
      const lastStartedAt = getLastTriageBotRunStartedAt(this.db, projectId);
      const dueAt = lastStartedAt
        ? Date.parse(lastStartedAt) + setting.refreshIntervalHours * 60 * 60 * 1000
        : 0;
      if (dueAt > now.getTime() || !this.serverLaunch.check(projectId)) {
        continue;
      }
      try {
        await startTriageBotRunForProject(this.db, projectId, 'interval', this.options.spawn);
      } catch (err) {
        console.warn(`[triage_bot] Could not start a run for project ${projectId}`, err);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Item detail and starting work

export interface TriageItemDetail {
  source: TriageItemSource;
  itemKey: string;
  title: string;
  url: string | null;
  /** The text that becomes the plan details. The user can change it before the start. */
  content: string;
  /** Tim plans only. */
  planId: number | null;
  /** True when a tim plan is planned, including the legacy fallback for existing tasks. */
  planned: boolean;
  /** True when the item is a tim plan that is already marked as simple. */
  simple: boolean;
  comments: Array<{ author: string | null; createdAt: string; body: string }>;
}

/** The plan details text that an import of this issue gives: the body and all comments. */
export function buildIssueDraftContent(issueData: IssueWithComments): string {
  return [issueData.issue.body, ...issueData.comments.map((comment) => comment.body)]
    .map((text) => text?.trim() ?? '')
    .filter(Boolean)
    .join('\n\n');
}

function getProjectGitRoot(db: Database, projectId: number): string {
  const gitRoot = getPreferredProjectGitRoot(db, projectId);
  if (!gitRoot) {
    throw new Error('The project does not have a git root');
  }
  return gitRoot;
}

/** Triage sources that are issue trackers. The source name is also the tracker type. */
type IssueTriageSource = Exclude<TriageItemSource, 'tim'>;

/** The issue identifier to fetch: the URL of the candidate or deferred item, else the key. */
function issueIdentifier(
  db: Database,
  projectId: number,
  source: IssueTriageSource,
  itemKey: string
): string {
  return (
    getTriageCandidate(db, projectId, source, itemKey)?.url ??
    getTriageDeferredItem(db, projectId, source, itemKey)?.url ??
    itemKey
  );
}

async function fetchIssue(
  db: Database,
  projectId: number,
  source: IssueTriageSource,
  itemKey: string
): Promise<IssueWithComments> {
  const { issueData } = await fetchIssueForImport(
    issueIdentifier(db, projectId, source, itemKey),
    'single',
    getProjectGitRoot(db, projectId),
    projectId,
    { trackerType: source }
  );
  return issueData;
}

function getProjectPlan(
  db: Database,
  projectId: number,
  planUuid: string
): NonNullable<ReturnType<typeof getPlanByUuid>> {
  const plan = getPlanByUuid(db, planUuid);
  if (!plan || plan.project_id !== projectId) {
    throw new Error('Plan not found');
  }
  return plan;
}

export async function getTriageItemDetail(
  db: Database,
  projectId: number,
  source: TriageItemSource,
  itemKey: string
): Promise<TriageItemDetail> {
  if (source === 'tim') {
    const plan = getProjectPlan(db, projectId, itemKey);
    return {
      source,
      itemKey,
      title: plan.title ?? `Plan ${plan.plan_id}`,
      url: null,
      content: plan.details ?? '',
      planId: plan.plan_id,
      planned: isPlanRowPlanned(plan, getPlanTasksByUuid(db, plan.uuid).length),
      simple: plan.simple === 1,
      comments: [],
    };
  }

  const issueData = await fetchIssue(db, projectId, source, itemKey);
  return {
    source,
    itemKey,
    title: issueData.issue.title,
    url: issueData.issue.htmlUrl,
    content: buildIssueDraftContent(issueData),
    planId: null,
    planned: false,
    simple: false,
    comments: issueData.comments.map((comment) => ({
      author: comment.user?.login ?? comment.user?.name ?? null,
      createdAt: comment.createdAt,
      body: comment.body,
    })),
  };
}

export interface StartTriageWorkInput {
  projectId: number;
  source: TriageItemSource;
  itemKey: string;
  title: string;
  content: string;
  additionalContext?: string;
  simple: boolean;
}

export interface StartTriageWorkResult {
  planUuid: string;
  /** The step that the caller starts next. */
  nextStep: 'generate' | 'agent';
}

/** Add the user's extra context to the plan details. */
export function composeTriageDetails(content: string, additionalContext?: string): string {
  const extra = additionalContext?.trim();
  const base = content.trim();
  if (!extra) {
    return base;
  }
  return base ? `${base}\n\n## Additional context\n\n${extra}` : extra;
}

/**
 * Import the item as a plan (issues), or use the existing plan (tim plans). Then apply the
 * user's title, content, and simple mode to the plan. The caller starts the next step.
 *
 * Simple mode skips the generate step. In regular mode, a plan that already has tasks also
 * skips it.
 */
export async function prepareTriageWork(
  db: Database,
  input: StartTriageWorkInput
): Promise<StartTriageWorkResult> {
  const title = input.title.trim();
  if (!title) {
    throw new Error('The title must not be empty');
  }
  const details = composeTriageDetails(input.content, input.additionalContext);

  let planUuid: string;
  if (input.source === 'tim') {
    const plan = getProjectPlan(db, input.projectId, input.itemKey);
    planUuid = plan.uuid;
    const changes: Parameters<typeof updatePlanMetadataFromWeb>[1] = {
      projectId: input.projectId,
      planUuid,
    };
    if (title !== (plan.title ?? '')) {
      changes.title = title;
    }
    if (details !== (plan.details ?? '').trim()) {
      changes.details = details;
    }
    if (input.simple !== (plan.simple === 1)) {
      changes.simple = input.simple;
    }
    if (Object.keys(changes).length > 2) {
      await updatePlanMetadataFromWeb(db, changes);
    }
  } else {
    const issueData = await fetchIssue(db, input.projectId, input.source, input.itemKey);
    const draft = buildIssueDraftContent(issueData);
    const imported = await createPlansFromIssue(
      input.projectId,
      { ...issueData, issue: { ...issueData.issue, title } },
      'single',
      {
        selectedParentContent: Array.from(
          { length: issueData.comments.length + 1 },
          (_, index) => index
        ),
        selectedChildIndices: [],
        selectedChildContent: {},
      },
      { simple: input.simple }
    );
    planUuid = imported.planUuid;
    // Keep the details that the import wrote when the user did not change the content.
    if (details !== draft) {
      await updatePlanMetadataFromWeb(db, {
        projectId: input.projectId,
        planUuid,
        details,
      });
    }
  }

  removeTriageCandidate(db, input.projectId, input.source, input.itemKey);
  undeferTriageItem(db, input.projectId, input.source, input.itemKey);

  const plan = getPlanByUuid(db, planUuid);
  const planned = plan ? isPlanRowPlanned(plan, getPlanTasksByUuid(db, planUuid).length) : false;
  return { planUuid, nextStep: input.simple || planned ? 'agent' : 'generate' };
}
