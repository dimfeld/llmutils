import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';

import { formatMessageAsMarkdown } from '#lib/utils/session_export.js';
import {
  deleteAgentLaunch,
  getAgentLaunch,
  insertAgentLaunch,
  listAgentLaunches,
  updateAgentLaunch,
  type AgentLaunchChanges,
  type AgentLaunchRow,
  type AgentLaunchState,
  type InsertAgentLaunchInput,
} from '$tim/db/agent_launch.js';
import { getHost } from '$tim/db/host.js';
import { listJobsForLaunch, type JobRow } from '$tim/db/job.js';
import {
  cancelManagedLaunch,
  getManagedLaunch,
  getManagedMachine,
  type ManagedLaunch,
} from '$tim/db/managed_machine.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getProjectById } from '$tim/db/project.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';

import { hasLaunchReservation, LAUNCH_HANDOFF_MS } from './launch_lock.js';
import type { ActionLaunchResult, LaunchQueued } from './action_launch.js';
import type { RunnerHub } from './runner_hub.js';
import { getManagedLaunchService } from './session_context.js';
import type { SessionData, SessionManager } from './session_manager.js';
import { cutTextStart, OTHER_AGENT_TEXT_NOTE, readTurnHistory } from './session_tool_state.js';
import { projectLabel } from './session_tool_targets.js';

/**
 * The tracking of the plan and PR actions that the agents start. The caller of these functions
 * verifies that the agent can use the targets and the conversation.
 */

export interface AgentLaunchDeps {
  db: Database;
  manager: SessionManager;
  hub?: Pick<RunnerHub, 'getServerHostId' | 'isOnline'> | null;
}

export interface AgentLaunchOrigin {
  conversationId: string;
  chatId: string;
}

/** The target and the request of one launch. */
export type AgentLaunchRequest = Pick<
  InsertAgentLaunchInput,
  'project_id' | 'plan_uuid' | 'pr_number' | 'pr_url' | 'action' | 'caller_request_id' | 'host_id'
>;

/** A second launch of the same work is not permitted in these states. */
const ACTIVE_STATES: ReadonlySet<AgentLaunchState> = new Set(['queued', 'unconfirmed', 'running']);

/** The work of the launch did not end. */
export function isAgentLaunchActive(row: AgentLaunchRow): boolean {
  return ACTIVE_STATES.has(row.state);
}

/** The launches whose launch call did not return yet. */
const dispatching = new Set<string>();

export function planTitle(db: Database, planUuid: string): string {
  const plan = getPlanByUuid(db, planUuid);
  return plan ? `#${plan.plan_id} ${plan.title ?? ''}` : `Deleted plan ${planUuid}`;
}

/** The action and its target. */
export function launchTitle(db: Database, row: AgentLaunchRow): string {
  if (row.plan_uuid !== null) return `${row.action} of plan ${planTitle(db, row.plan_uuid)}`;
  return `${row.action} of PR #${row.pr_number} of ${projectLabel(getProjectById(db, row.project_id)!)}`;
}

/**
 * The launch that a request must get instead of a new one: the launch of the same request of the
 * agent, or the same work in progress.
 */
export function findAgentLaunch(
  deps: AgentLaunchDeps,
  conversationId: string,
  request: Omit<AgentLaunchRequest, 'pr_url' | 'host_id'>
): AgentLaunchRow | null {
  const same = listAgentLaunches(deps.db, conversationId).filter(
    (row) =>
      row.project_id === request.project_id &&
      row.plan_uuid === request.plan_uuid &&
      row.pr_number === request.pr_number &&
      row.action === request.action
  );
  const repeated = request.caller_request_id
    ? same.find((row) => row.caller_request_id === request.caller_request_id)
    : undefined;
  if (repeated) return refreshAgentLaunch(deps, repeated);
  return (
    same.map((row) => refreshAgentLaunch(deps, row)).find((row) => ACTIVE_STATES.has(row.state)) ??
    null
  );
}

/**
 * Start the work one time, and return the text for the agent. Throws when nothing started.
 * `launch` starts it with the given request ID.
 */
export async function dispatchAgentLaunch(
  deps: AgentLaunchDeps,
  origin: AgentLaunchOrigin,
  request: AgentLaunchRequest,
  launch: (requestId: string) => Promise<ActionLaunchResult | LaunchQueued>,
  /** What is busy when the launcher reports that work runs already. */
  targetName: 'plan' | 'PR'
): Promise<string> {
  const { db } = deps;
  const existing = findAgentLaunch(deps, origin.conversationId, request);
  if (existing) {
    return [
      'This was requested already, so tim did not start it again.',
      ...describeLaunch(db, existing),
    ].join('\n');
  }

  // Store the link before the launch, so that a repeated request during the launch finds it. There
  // is no wait between the search above and this write.
  const requestId = randomUUID();
  const row = insertAgentLaunch(db, {
    ...request,
    request_id: requestId,
    conversation_id: origin.conversationId,
    chat_id: origin.chatId,
    state: 'unconfirmed',
  });
  let result: ActionLaunchResult | LaunchQueued;
  dispatching.add(requestId);
  try {
    result = await launch(requestId);
  } catch (err) {
    // A launch that throws started nothing.
    deleteAgentLaunch(db, requestId);
    throw err;
  } finally {
    dispatching.delete(requestId);
  }

  if (result.status === 'already_running') {
    deleteAgentLaunch(db, requestId);
    const session = result.connectionId ? ` Session ID: ${result.connectionId}` : '';
    throw new Error(
      `The ${targetName} is busy. ${result.message ?? 'Work for it already runs or starts.'}${session}`
    );
  }
  // A session event during the launch can have changed the row.
  const current = getAgentLaunch(db, requestId) ?? row;
  if (result.status === 'queued') {
    const queued = updateAgentLaunch(db, current, { state: 'queued' });
    return [
      'The work is queued. It starts when its managed machine is ready.',
      ...describeLaunch(db, queued),
    ].join('\n');
  }
  if (result.status === 'unknown') {
    const unconfirmed = updateAgentLaunch(db, current, {
      host_id: result.hostId,
      error: result.message,
    });
    return [
      `The start is not confirmed: ${result.message} The work can still run. Do not start it again. Check it with ReadTimAction.`,
      ...describeLaunch(db, unconfirmed),
    ].join('\n');
  }
  const started = updateAgentLaunch(db, current, {
    host_id: result.hostId,
    state: result.earlyExit ? 'finished' : 'running',
  });
  return ['The work started.', ...describeLaunch(db, refreshAgentLaunch(deps, started))].join('\n');
}

function findSession(deps: AgentLaunchDeps, row: AgentLaunchRow): Readonly<SessionData> | null {
  const serverHostId = deps.hub?.getServerHostId() ?? null;
  const onServer = (hostId: string | null): boolean => hostId === null || hostId === serverHostId;
  const matches = [...deps.manager.getStoredSessions()].filter(
    (session) =>
      session.sessionInfo.launchRequestId === row.request_id &&
      (onServer(row.host_id) ? onServer(session.hostId) : session.hostId === row.host_id)
  );
  return matches.find((session) => session.status !== 'offline') ?? matches[0] ?? null;
}

/** The launch is on a remote host whose runner is not connected. */
export function isHostOffline(deps: AgentLaunchDeps, row: AgentLaunchRow): boolean {
  const { hub } = deps;
  if (!hub || row.host_id === null || row.host_id === hub.getServerHostId()) return false;
  return !hub.isOnline(row.host_id);
}

/**
 * The result of the last turn, or else the end of the transcript. For a merge, the turns are only
 * conflict resolution, and the log of the command has the reason of a failure.
 */
function readOutput(session: Readonly<SessionData>, action: string): string | null {
  const text =
    (action !== 'merge' && readTurnHistory(session.messages).completed.at(-1)?.result) ||
    session.messages.map((message) => formatMessageAsMarkdown(message)).join('\n\n');
  return text ? text.slice(-SESSION_TOOL_LIMITS.storedResultCharacters) : null;
}

/** The end of a process that does not run any more. */
function endState(jobs: JobRow[], session: Readonly<SessionData> | null): AgentLaunchState {
  const lastTurn = session ? readTurnHistory(session.messages).completed.at(-1) : undefined;
  return jobs.some((job) => job.status === 'failed') || lastTurn?.success === false
    ? 'failed'
    : 'finished';
}

function managedState(
  launch: ManagedLaunch,
  jobs: JobRow[],
  session: Readonly<SessionData> | null
): AgentLaunchState {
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
export function refreshAgentLaunch(deps: AgentLaunchDeps, row: AgentLaunchRow): AgentLaunchRow {
  const { db } = deps;
  if (row.state === 'cancelled' || dispatching.has(row.request_id)) return row;
  const jobs = listJobsForLaunch(db, row.request_id);
  const launch = getManagedLaunch(db, row.request_id);
  const changes: AgentLaunchChanges = { job_uuid: jobs[0]?.uuid };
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
    } else if (ACTIVE_STATES.has(row.state) && !isHostOffline(deps, row)) {
      // An offline host can still run the work, so its state stays until it connects again.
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
    changes.result = readOutput(session, row.action) ?? undefined;
  }
  // A confirmed session replaces the reason of an unconfirmed start.
  if (changes.state === 'running' || changes.state === 'finished') changes.error = null;
  return updateAgentLaunch(db, row, changes);
}

/** Store the session and result of a launch while the server still has them. */
export function trackAgentLaunchSession(
  deps: AgentLaunchDeps,
  session: Pick<SessionData, 'sessionInfo'>
): void {
  const requestId = session.sessionInfo.launchRequestId;
  const row = requestId ? getAgentLaunch(deps.db, requestId) : null;
  if (row) refreshAgentLaunch(deps, row);
}

export function launchHostName(db: Database, row: AgentLaunchRow): string {
  if (row.host_id) return getHost(db, row.host_id)?.name ?? row.host_id;
  if (getManagedLaunch(db, row.request_id)) return 'a managed machine';
  return row.state === 'unconfirmed' ? 'not known yet' : 'the server';
}

function describeLaunch(db: Database, row: AgentLaunchRow): string[] {
  return [
    `Launch ID: ${row.request_id}`,
    `State: ${row.state}`,
    `Host: ${launchHostName(db, row)}`,
    `Session ID: ${row.session_id ?? 'not known yet'}`,
    ...(row.job_uuid ? [`Job ID: ${row.job_uuid}`] : []),
    ...(row.error ? [`Error: ${row.error}`] : []),
  ];
}

export function formatAgentLaunches(deps: AgentLaunchDeps, conversationId: string): string {
  const rows = listAgentLaunches(deps.db, conversationId);
  if (rows.length === 0) return 'This conversation did not start any actions.';
  const shown = rows.slice(0, SESSION_TOOL_LIMITS.listedSessions);
  const header =
    shown.length < rows.length
      ? `The list is cut. It shows ${shown.length} of ${rows.length} launches, newest first:`
      : `${rows.length} ${rows.length === 1 ? 'launch' : 'launches'}, newest first:`;
  return [
    header,
    ...shown.map((row) => {
      const current = refreshAgentLaunch(deps, row);
      return [
        `- ${launchTitle(deps.db, current)}`,
        ...describeLaunch(deps.db, current).map((line) => `  ${line}`),
        `  Requested: ${current.created_at}`,
      ].join('\n');
    }),
  ].join('\n');
}

function requireAgentLaunch(
  deps: AgentLaunchDeps,
  conversationId: string,
  launchId: string
): AgentLaunchRow {
  const row = getAgentLaunch(deps.db, launchId);
  if (row?.conversation_id !== conversationId) {
    throw new Error(`Launch ${launchId} not found. Use ListTimActions to see the launches.`);
  }
  return refreshAgentLaunch(deps, row);
}

export function readAgentLaunch(
  deps: AgentLaunchDeps,
  conversationId: string,
  launchId: string,
  maxCharacters: number = SESSION_TOOL_LIMITS.readDefaultCharacters
): string {
  const row = requireAgentLaunch(deps, conversationId, launchId);
  const ended = row.state === 'finished' || row.state === 'failed';
  const target = row.plan_uuid !== null ? `UUID: ${row.plan_uuid}` : row.pr_url!;
  return [
    `${launchTitle(deps.db, row)} (${target})`,
    ...describeLaunch(deps.db, row),
    ...(ended
      ? row.result
        ? ['', OTHER_AGENT_TEXT_NOTE, '', cutTextStart(row.result, maxCharacters)]
        : ['', 'The output of the run is not available.']
      : []),
  ].join('\n');
}

export function cancelAgentLaunch(
  deps: AgentLaunchDeps,
  conversationId: string,
  launchId: string
): string {
  const row = requireAgentLaunch(deps, conversationId, launchId);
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
  const cancelled = refreshAgentLaunch(deps, row);
  return ['The launch was cancelled. It did not run.', ...describeLaunch(deps.db, cancelled)].join(
    '\n'
  );
}
