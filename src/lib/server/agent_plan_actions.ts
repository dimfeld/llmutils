import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';

import { isHttpError } from '@sveltejs/kit';

import { formatMessageAsMarkdown } from '#lib/utils/session_export.js';
import type { ManagedMachineProvider } from '$tim/configSchema.js';
import type { ApprovalTarget } from '$tim/db/agent_approval.js';
import {
  deleteAgentPlanLaunch,
  getAgentPlanLaunch,
  insertAgentPlanLaunch,
  listAgentPlanLaunches,
  updateAgentPlanLaunch,
  type AgentPlanLaunchChanges,
  type AgentPlanLaunchRow,
  type AgentPlanLaunchState,
} from '$tim/db/agent_plan_launch.js';
import { getHost } from '$tim/db/host.js';
import { listJobsForLaunch, type JobRow } from '$tim/db/job.js';
import {
  cancelManagedLaunch,
  getManagedLaunch,
  getManagedMachine,
  type ManagedLaunch,
  type ManagedPlanAction,
} from '$tim/db/managed_machine.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getProjectById } from '$tim/db/project.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';
import { MANAGED_PROVIDER_LABELS } from '$tim/projects/provider_labels.js';

import type { ApprovalAction } from './agent_approvals.js';
import { hasLaunchReservation, LAUNCH_HANDOFF_MS } from './launch_lock.js';
import { launchStandardAction, type ManagedCapableLaunchResult } from './plan_launch.js';
import type { RunnerHub } from './runner_hub.js';
import { getManagedLaunchService } from './session_context.js';
import type { SessionData, SessionManager } from './session_manager.js';
import { cutTextStart, OTHER_AGENT_TEXT_NOTE, readTurnHistory } from './session_tool_state.js';
import { projectLabel } from './session_tool_targets.js';

/**
 * The plan actions that the agents start, and their tracking. The caller of these functions
 * verifies that the agent can use the plans and the conversation.
 */

export interface PlanActionDeps {
  db: Database;
  manager: SessionManager;
  hub?: RunnerHub | null;
}

/** One request, without references that can get a different meaning later. It is stored as JSON. */
export interface PlanActionBatch {
  action: ManagedPlanAction;
  planUuids: string[];
  /** The requested host. Null means the host policy of the project selects it. */
  hostId: string | null;
  provider: ManagedMachineProvider | null;
  /** The ID that the agent gave for its request. */
  callerRequestId: string | null;
}

export interface PlanActionOrigin {
  conversationId: string;
  chatId: string;
}

/** A second launch of the same work is not permitted in these states. */
const ACTIVE_STATES: ReadonlySet<AgentPlanLaunchState> = new Set([
  'queued',
  'unconfirmed',
  'running',
]);

/** The launches whose launch call did not return yet. */
const dispatching = new Set<string>();

function planTitle(db: Database, planUuid: string): string {
  const plan = getPlanByUuid(db, planUuid);
  return plan ? `#${plan.plan_id} ${plan.title ?? ''}` : `Deleted plan ${planUuid}`;
}

/** What an approval card shows for the launch of one plan. */
export function describePlanActionTarget(
  db: Database,
  batch: PlanActionBatch,
  planUuid: string
): ApprovalTarget {
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) throw new Error(`Plan ${planUuid} does not exist any more.`);
  const host = batch.provider
    ? `A managed machine of ${MANAGED_PROVIDER_LABELS[batch.provider]}`
    : batch.hostId
      ? (getHost(db, batch.hostId)?.name ?? batch.hostId)
      : 'Selected by the host policy of the project';
  return {
    projectId: plan.project_id,
    title: `${batch.action}: ${planTitle(db, planUuid)}`,
    details: [
      { label: 'Project', value: projectLabel(getProjectById(db, plan.project_id)!) },
      { label: 'Action', value: batch.action },
      { label: 'Host', value: host },
      { label: 'Status', value: plan.status },
      { label: 'UUID', value: planUuid },
    ],
  };
}

/**
 * The launch that a request must get instead of a new one: the launch of the same request of the
 * agent, or the same work in progress.
 */
export function findPlanLaunch(
  deps: PlanActionDeps,
  conversationId: string,
  batch: Pick<PlanActionBatch, 'action' | 'callerRequestId'>,
  planUuid: string
): AgentPlanLaunchRow | null {
  const same = listAgentPlanLaunches(deps.db, conversationId).filter(
    (row) => row.plan_uuid === planUuid && row.action === batch.action
  );
  const repeated = batch.callerRequestId
    ? same.find((row) => row.caller_request_id === batch.callerRequestId)
    : undefined;
  if (repeated) return refreshPlanLaunch(deps, repeated);
  return (
    same.map((row) => refreshPlanLaunch(deps, row)).find((row) => ACTIVE_STATES.has(row.state)) ??
    null
  );
}

/** Start the action for each plan one time. A failure does not stop or hide the others. */
export async function startPlanActions(
  deps: PlanActionDeps,
  batch: PlanActionBatch,
  origin: PlanActionOrigin
): Promise<{ text: string; failed: number }> {
  let failed = 0;
  const results = await Promise.all(
    batch.planUuids.map(async (planUuid) => {
      const name = `${batch.action} of plan ${planTitle(deps.db, planUuid)} (UUID: ${planUuid}):`;
      try {
        return `${name}\n${await startPlanAction(deps, batch, planUuid, origin)}`;
      } catch (err) {
        failed++;
        const reason = isHttpError(err) ? err.body.message : (err as Error).message;
        return `${name}\nIt did not start: ${reason}`;
      }
    })
  );
  return { text: results.join('\n\n'), failed };
}

async function startPlanAction(
  deps: PlanActionDeps,
  batch: PlanActionBatch,
  planUuid: string,
  origin: PlanActionOrigin
): Promise<string> {
  const { db } = deps;
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) throw new Error('The plan does not exist any more.');
  const existing = findPlanLaunch(deps, origin.conversationId, batch, planUuid);
  if (existing) {
    return [
      'This was requested already, so tim did not start it again.',
      ...describeLaunch(db, existing),
    ].join('\n');
  }

  // Store the link before the launch, so that a repeated request during the launch finds it. There
  // is no wait between the search above and this write.
  const requestId = randomUUID();
  const row = insertAgentPlanLaunch(db, {
    request_id: requestId,
    conversation_id: origin.conversationId,
    chat_id: origin.chatId,
    project_id: plan.project_id,
    plan_uuid: planUuid,
    action: batch.action,
    caller_request_id: batch.callerRequestId,
    host_id: batch.hostId,
    state: 'unconfirmed',
  });
  let result: ManagedCapableLaunchResult;
  dispatching.add(requestId);
  try {
    result = await launchStandardAction(batch.action, planUuid, {
      hostId: batch.hostId ?? undefined,
      managed: batch.provider ? { provider: batch.provider, requestId } : undefined,
      requestId,
    });
  } catch (err) {
    // A launch that throws started nothing.
    deleteAgentPlanLaunch(db, requestId);
    throw err;
  } finally {
    dispatching.delete(requestId);
  }

  if (result.status === 'already_running') {
    deleteAgentPlanLaunch(db, requestId);
    const session = result.connectionId ? ` Session ID: ${result.connectionId}` : '';
    throw new Error(
      `The plan is busy. ${result.message ?? 'Work for it already runs or starts.'}${session}`
    );
  }
  // A session event during the launch can have changed the row.
  const current = getAgentPlanLaunch(db, requestId) ?? row;
  if (result.status === 'queued') {
    const queued = updateAgentPlanLaunch(db, current, { state: 'queued' });
    return [
      'The work is queued. It starts when its managed machine is ready.',
      ...describeLaunch(db, queued),
    ].join('\n');
  }
  if (result.status === 'unknown') {
    const unconfirmed = updateAgentPlanLaunch(db, current, {
      host_id: result.hostId,
      error: result.message,
    });
    return [
      `The start is not confirmed: ${result.message} The work can still run. Do not start it again. Check it with ReadTimPlanAction.`,
      ...describeLaunch(db, unconfirmed),
    ].join('\n');
  }
  const started = updateAgentPlanLaunch(db, current, {
    host_id: result.hostId,
    state: result.earlyExit ? 'finished' : 'running',
  });
  return ['The work started.', ...describeLaunch(db, refreshPlanLaunch(deps, started))].join('\n');
}

function findSession(deps: PlanActionDeps, row: AgentPlanLaunchRow): Readonly<SessionData> | null {
  const serverHostId = deps.hub?.getServerHostId() ?? null;
  const onServer = (hostId: string | null): boolean => hostId === null || hostId === serverHostId;
  const matches = [...deps.manager.getStoredSessions()].filter(
    (session) =>
      session.sessionInfo.launchRequestId === row.request_id &&
      (onServer(row.host_id) ? onServer(session.hostId) : session.hostId === row.host_id)
  );
  return matches.find((session) => session.status !== 'offline') ?? matches[0] ?? null;
}

/** The result of the last turn, or else the end of the transcript. */
function readOutput(session: Readonly<SessionData>): string | null {
  const text =
    readTurnHistory(session.messages).completed.at(-1)?.result ||
    session.messages.map((message) => formatMessageAsMarkdown(message)).join('\n\n');
  return text ? text.slice(-SESSION_TOOL_LIMITS.storedResultCharacters) : null;
}

/** The end of a process that does not run any more. */
function endState(jobs: JobRow[], session: Readonly<SessionData> | null): AgentPlanLaunchState {
  const lastTurn = session ? readTurnHistory(session.messages).completed.at(-1) : undefined;
  return jobs.some((job) => job.status === 'failed') || lastTurn?.success === false
    ? 'failed'
    : 'finished';
}

function managedState(
  launch: ManagedLaunch,
  jobs: JobRow[],
  session: Readonly<SessionData> | null
): AgentPlanLaunchState {
  switch (launch.state) {
    case 'queued':
    case 'assigned':
      return 'queued';
    case 'unknown':
      return 'unconfirmed';
    case 'running':
      return 'running';
    case 'completed':
      return endState(jobs, session);
    case 'failed':
    case 'cancelled':
      return launch.state;
    default: {
      const unknownState: never = launch.state;
      throw new Error(`Unknown launch state: ${String(unknownState)}`);
    }
  }
}

/** Read the present state from the launch records, jobs, and sessions, and store it. */
export function refreshPlanLaunch(
  deps: PlanActionDeps,
  row: AgentPlanLaunchRow
): AgentPlanLaunchRow {
  const { db } = deps;
  if (row.state === 'cancelled' || dispatching.has(row.request_id)) return row;
  const jobs = listJobsForLaunch(db, row.request_id);
  const launch = getManagedLaunch(db, row.request_id);
  const changes: AgentPlanLaunchChanges = { job_uuid: jobs[0]?.uuid };
  let session: Readonly<SessionData> | null;

  if (launch) {
    const sessionId = launch.session_id ?? row.session_id;
    session = sessionId ? deps.manager.getStoredSession(sessionId) : null;
    changes.state = managedState(launch, jobs, session);
    changes.session_id = sessionId;
    changes.host_id = launch.machine_id
      ? (getManagedMachine(db, launch.machine_id)?.host_id ?? row.host_id)
      : row.host_id;
    if (launch.state === 'failed') changes.error = launch.last_error;
  } else {
    session = findSession(deps, row);
    changes.session_id = session?.connectionId;
    const isLive = session !== null && session.status !== 'offline';
    if (isLive || jobs.some((job) => job.status === 'running')) {
      changes.state = 'running';
    } else if (session || jobs.length > 0) {
      changes.state = endState(jobs, session);
    } else if (ACTIVE_STATES.has(row.state)) {
      if (row.session_id) {
        // The session ran, and the server does not have it any more.
        changes.state = 'finished';
      } else if (
        !hasLaunchReservation(db, row.request_id) &&
        Date.now() - Date.parse(row.created_at) >= LAUNCH_HANDOFF_MS
      ) {
        changes.state = 'failed';
        changes.error = 'No session and no job appeared for this launch.';
      }
    }
  }

  if (session && (changes.state === 'finished' || changes.state === 'failed')) {
    changes.result = readOutput(session) ?? undefined;
  }
  // A confirmed session replaces the reason of an unconfirmed start.
  if (changes.state === 'running' || changes.state === 'finished') changes.error = null;
  return updateAgentPlanLaunch(db, row, changes);
}

/** Store the session and result of a launch while the server still has them. */
export function trackPlanLaunchSession(
  deps: PlanActionDeps,
  session: Pick<SessionData, 'sessionInfo'>
): void {
  const requestId = session.sessionInfo.launchRequestId;
  const row = requestId ? getAgentPlanLaunch(deps.db, requestId) : null;
  if (row) refreshPlanLaunch(deps, row);
}

function hostName(db: Database, row: AgentPlanLaunchRow): string {
  if (row.host_id) return getHost(db, row.host_id)?.name ?? row.host_id;
  if (getManagedLaunch(db, row.request_id)) return 'a managed machine';
  return row.state === 'unconfirmed' ? 'not known yet' : 'the server';
}

function describeLaunch(db: Database, row: AgentPlanLaunchRow): string[] {
  return [
    `Launch ID: ${row.request_id}`,
    `State: ${row.state}`,
    `Host: ${hostName(db, row)}`,
    `Session ID: ${row.session_id ?? 'not known yet'}`,
    ...(row.job_uuid ? [`Job ID: ${row.job_uuid}`] : []),
    ...(row.error ? [`Error: ${row.error}`] : []),
  ];
}

export function formatPlanLaunches(deps: PlanActionDeps, conversationId: string): string {
  const rows = listAgentPlanLaunches(deps.db, conversationId);
  if (rows.length === 0) return 'This conversation did not start any plan actions.';
  const shown = rows.slice(0, SESSION_TOOL_LIMITS.listedSessions);
  const header =
    shown.length < rows.length
      ? `The list is cut. It shows ${shown.length} of ${rows.length} launches, newest first:`
      : `${rows.length} ${rows.length === 1 ? 'launch' : 'launches'}, newest first:`;
  return [
    header,
    ...shown.map((row) => {
      const current = refreshPlanLaunch(deps, row);
      return [
        `- ${current.action} of plan ${planTitle(deps.db, current.plan_uuid)}`,
        ...describeLaunch(deps.db, current).map((line) => `  ${line}`),
        `  Requested: ${current.created_at}`,
      ].join('\n');
    }),
  ].join('\n');
}

function requirePlanLaunch(
  deps: PlanActionDeps,
  conversationId: string,
  launchId: string
): AgentPlanLaunchRow {
  const row = getAgentPlanLaunch(deps.db, launchId);
  if (row?.conversation_id !== conversationId) {
    throw new Error(`Launch ${launchId} not found. Use ListTimPlanActions to see the launches.`);
  }
  return refreshPlanLaunch(deps, row);
}

export function readPlanLaunch(
  deps: PlanActionDeps,
  conversationId: string,
  launchId: string,
  maxCharacters: number = SESSION_TOOL_LIMITS.readDefaultCharacters
): string {
  const row = requirePlanLaunch(deps, conversationId, launchId);
  const ended = row.state === 'finished' || row.state === 'failed';
  return [
    `${row.action} of plan ${planTitle(deps.db, row.plan_uuid)} (UUID: ${row.plan_uuid})`,
    ...describeLaunch(deps.db, row),
    ...(ended
      ? row.result
        ? ['', OTHER_AGENT_TEXT_NOTE, '', cutTextStart(row.result, maxCharacters)]
        : ['', 'The output of the run is not available.']
      : []),
  ].join('\n');
}

export function cancelPlanLaunch(
  deps: PlanActionDeps,
  conversationId: string,
  launchId: string
): string {
  const row = requirePlanLaunch(deps, conversationId, launchId);
  if (getManagedLaunch(deps.db, launchId)?.state !== 'queued') {
    throw new Error(
      `Launch ${launchId} is ${row.state}. Only a launch that waits in the queue of managed machines can be cancelled.`
    );
  }
  const service = getManagedLaunchService();
  if (service) {
    service.cancelLaunch(launchId);
  } else {
    // A queued launch can be cancelled also when the service does not run.
    cancelManagedLaunch(deps.db, launchId);
    deps.manager.emitManagedUpdated();
  }
  const cancelled = refreshPlanLaunch(deps, row);
  return ['The launch was cancelled. It did not run.', ...describeLaunch(deps.db, cancelled)].join(
    '\n'
  );
}

/** The action of the operation `start_plan_actions`. */
export function createPlanActionBatchAction(deps: PlanActionDeps): ApprovalAction<PlanActionBatch> {
  return {
    resolve: async (batch) =>
      batch.planUuids.map((planUuid) => describePlanActionTarget(deps.db, batch, planUuid)),
    execute: async (batch, conversation) => {
      if (!conversation.chat_id) throw new Error('The conversation has no chat that can start it.');
      const { text, failed } = await startPlanActions(deps, batch, {
        conversationId: conversation.id,
        chatId: conversation.chat_id,
      });
      return { success: failed === 0, text };
    },
  };
}
