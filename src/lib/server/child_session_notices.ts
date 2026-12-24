import type { Database } from 'bun:sqlite';

import {
  claimEndNotice,
  claimPromptNotice,
  claimTurnNotice,
  clearLaunchedChatEnded,
  getLaunchedChat,
  listChildLaunchedChats,
  listRunningLaunchedChats,
  markLaunchedChatEnded,
  recordLaunchedChatResult,
  restoreEndNotice,
  restorePromptNotice,
  restoreTurnNotice,
  type LaunchedChatRow,
} from '$tim/db/launched_chat.js';
import { getManagedLaunch } from '$tim/db/managed_machine.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';
import { listSessionInfoFiles } from '$tim/session_server/runtime_dir.js';

import { remoteConnectionId } from './remote_sessions.js';
import type { RunnerHub } from './runner_hub.js';
import type { SessionData, SessionManager } from './session_manager.js';
import {
  canReceiveInput,
  cutTextStart,
  describePrompts,
  LAUNCHED_CHAT_START_LIMIT_MS,
  LaunchedChatLookup,
  OTHER_AGENT_TEXT_NOTE,
  readTurnHistory,
  sessionDisplayName,
  sessionHostName,
  type SessionToolTarget,
} from './session_tool_state.js';

const DEFAULT_TURN_DELAY_MS = 2_000;
const DEFAULT_END_DELAY_MS = 10_000;

export interface ChildSessionNoticesDeps {
  db: Database;
  manager: SessionManager;
  hub: Pick<RunnerHub, 'getServerHostId' | 'isOnline'> | null;
  /** The IDs of the sessions that the local discovery found, also before they connect. */
  getTrackedSessionIds: () => string[];
  /** Combines turn ends that are close together. Default 2 s. */
  turnDelayMs?: number;
  /** How long a session can be disconnected before it counts as ended. Default 10 s. */
  endDelayMs?: number;
  /** A launched chat without a session counts as ended after this time. Default 2 minutes. */
  startLimitMs?: number;
}

/**
 * Tells a parent session when a child ends a turn, needs input, or ends, and records the results and
 * the end of launched chats.
 *
 * The `launched_chat` row decides which notices are necessary. Events only cause a check. Thus a
 * notice that could not be sent is sent later, also after a restart of the server, and no notice is
 * sent two times.
 */
export class ChildSessionNotices {
  private readonly lookup: LaunchedChatLookup;
  private readonly turnTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly endTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The next check for launched chats without a session, by host. */
  private readonly missingTimers = new Map<string | null, ReturnType<typeof setTimeout>>();
  /** The connections of a host that must report their chat ID after a `session_sync`. */
  private readonly syncingConnections = new Map<string, Set<string>>();
  private isLocalDiscoveryComplete = false;
  private unsubscribers: Array<() => void> = [];

  constructor(private readonly deps: ChildSessionNoticesDeps) {
    this.lookup = new LaunchedChatLookup(
      deps.db,
      deps.manager,
      () => deps.hub?.getServerHostId() ?? null
    );
  }

  start(): void {
    if (this.unsubscribers.length > 0) return;
    const { manager } = this.deps;
    const check = (connectionId: string): void => {
      const session = manager.getStoredSession(connectionId);
      if (session) this.checkSession(session);
    };
    this.unsubscribers = [
      manager.subscribe('session:update', ({ session }) => check(session.connectionId)),
      manager.subscribe('session:prompt', ({ connectionId }) => check(connectionId)),
      manager.subscribe('session:message', ({ connectionId, message }) => {
        if (message.rawType === 'agent_session_start' || message.rawType === 'agent_session_end') {
          check(connectionId);
        }
      }),
      manager.subscribe('session:disconnect', ({ session }) =>
        this.handleDisconnect(session.connectionId)
      ),
    ];
    for (const session of manager.getStoredSessions()) this.checkSession(session);
  }

  /**
   * Stops all checks. Call it before the session discovery stops, because discovery then disconnects
   * sessions that still run.
   */
  stop(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    for (const timers of [this.turnTimers, this.endTimers, this.missingTimers]) {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    }
    this.syncingConnections.clear();
  }

  /** The first local discovery is complete, so a chat of the server without a session ended. */
  localDiscoveryComplete(): void {
    this.isLocalDiscoveryComplete = true;
    this.checkMissingSessions(null);
  }

  /** A runner reported its running sessions. Each of them connects again after this. */
  hostSynced(hostId: string, sessionIds: readonly string[]): void {
    this.syncingConnections.set(
      hostId,
      new Set(sessionIds.map((sessionId) => remoteConnectionId(hostId, sessionId)))
    );
    this.checkMissingSessions(hostId);
  }

  /** A child chat was recorded as ended without a session. */
  childEnded(parentChatId: string): void {
    this.deliverNotices(parentChatId);
  }

  /** A chat was launched on the host. It counts as ended if no session appears. */
  sessionStarted(hostId: string | null): void {
    this.checkMissingSessions(hostId);
  }

  private checkSession(session: Readonly<SessionData>): void {
    if (session.status !== 'active') return;
    this.finishSync(session);

    const row = this.lookup.rowForSession(session);
    if (!row) return;
    clearTimeout(this.endTimers.get(row.chat_id));
    this.endTimers.delete(row.chat_id);
    if (row.ended_at) clearLaunchedChatEnded(this.deps.db, row.chat_id);
    if (session.isReplaying) return;

    if (row.parent_chat_id) {
      this.recordTurns(row, session);
      this.deliverNotices(row.parent_chat_id);
    }
    this.deliverNotices(row.chat_id);
  }

  private handleDisconnect(connectionId: string): void {
    const session = this.deps.manager.getStoredSession(connectionId);
    if (!session) return;
    this.finishSync(session);
    const row = this.lookup.rowForSession(session);
    if (!row || row.ended_at) return;
    if (row.parent_chat_id) this.recordTurns(row, session);

    clearTimeout(this.endTimers.get(row.chat_id));
    this.endTimers.set(
      row.chat_id,
      this.setTimer(() => {
        this.endTimers.delete(row.chat_id);
        const current = this.lookup.sessionForRow(row);
        if (!current || current.status === 'offline') this.recordEnd(row);
      }, this.deps.endDelayMs ?? DEFAULT_END_DELAY_MS)
    );
  }

  private recordEnd(row: LaunchedChatRow): void {
    if (markLaunchedChatEnded(this.deps.db, row.chat_id) && row.parent_chat_id) {
      this.deliverNotices(row.parent_chat_id);
    }
  }

  /**
   * Stores the results of the turns that ended after the last stored result. The parent gets no
   * notice for a turn that the user started, so that turn is recorded as notified.
   */
  private recordTurns(row: LaunchedChatRow, session: Readonly<SessionData>): void {
    const { db } = this.deps;
    let resultSeq = row.last_result_seq ?? 0;
    let isNoticePending = resultSeq > row.notified_seq;
    for (const turn of readTurnHistory(session.messages).completed) {
      if (turn.endSeq <= resultSeq) continue;
      resultSeq = turn.endSeq;
      recordLaunchedChatResult(db, row.chat_id, { text: turn.result, seq: turn.endSeq });
      if (turn.startedByUser && !isNoticePending) {
        claimTurnNotice(db, row.chat_id, turn.endSeq);
        continue;
      }
      isNoticePending = true;
      if (!this.turnTimers.has(row.chat_id)) {
        this.turnTimers.set(
          row.chat_id,
          this.setTimer(() => {
            this.turnTimers.delete(row.chat_id);
            this.deliverNotices(row.parent_chat_id!);
          }, this.deps.turnDelayMs ?? DEFAULT_TURN_DELAY_MS)
        );
      }
    }
  }

  /**
   * Sends each notice about the children of a session that was not sent yet. When the parent cannot
   * receive input now, the notices wait until it can.
   */
  private deliverNotices(parentChatId: string): void {
    const children = listChildLaunchedChats(this.deps.db, parentChatId);
    if (children.length === 0) return;
    const parentRow = getLaunchedChat(this.deps.db, parentChatId);
    const parent = parentRow ? this.lookup.sessionForRow(parentRow) : null;
    if (!parent || !canReceiveInput(parent)) return;
    for (const row of children) this.deliverChildNotices(parent.connectionId, row);
  }

  /** Keeps the order: the result of a turn, then prompts, then the end. */
  private deliverChildNotices(parentConnectionId: string, row: LaunchedChatRow): void {
    const { db } = this.deps;
    const chatId = row.chat_id;
    const child: SessionToolTarget = { id: chatId, row, session: this.lookup.sessionForRow(row) };
    const session =
      child.session?.status === 'active' && !child.session.isReplaying ? child.session : null;
    const send = (event: string, details: string[]): boolean =>
      this.sendNotice(parentConnectionId, child, event, details);

    const promptIds = (session?.activePrompts ?? [])
      .map((prompt) => prompt.requestId)
      .filter((requestId) => !row.notified_prompts.includes(requestId));

    const resultSeq = row.last_result_seq;
    if (resultSeq !== null && resultSeq > row.notified_seq) {
      const hasLaterNotice = promptIds.length > 0 || row.ended_at !== null;
      if (this.turnTimers.has(chatId) && !hasLaterNotice) return;
      clearTimeout(this.turnTimers.get(chatId));
      this.turnTimers.delete(chatId);
      if (
        claimTurnNotice(db, chatId, resultSeq) &&
        !send('The session ended a turn.', this.describeResult(child))
      ) {
        restoreTurnNotice(db, chatId, resultSeq, row.notified_seq);
        return;
      }
    }

    for (const requestId of promptIds) {
      if (!claimPromptNotice(db, chatId, requestId)) continue;
      const prompt = session!.activePrompts.find((active) => active.requestId === requestId)!;
      if (
        !send('The session needs input. The user answers it in the web interface.', [
          OTHER_AGENT_TEXT_NOTE,
          '',
          cutTextStart(
            describePrompts({ activePrompts: [prompt] }).join('\n'),
            SESSION_TOOL_LIMITS.noticeResultCharacters
          ),
        ])
      ) {
        restorePromptNotice(db, chatId, requestId);
        return;
      }
    }

    if (row.ended_at && claimEndNotice(db, chatId)) {
      const hasOpenTurn = child.session && readTurnHistory(child.session.messages).current;
      const launch = getManagedLaunch(db, chatId);
      const details =
        launch?.state === 'cancelled'
          ? ['The launch was cancelled before the session started.']
          : launch?.state === 'failed'
            ? [`The session did not start: ${launch.last_error}`]
            : resultSeq === null
              ? ['It did not complete a turn.']
              : hasOpenTurn
                ? ['It ended before the last turn was complete.']
                : [];
      if (!send('The session ended.', details)) restoreEndNotice(db, chatId);
    }
  }

  private describeResult({ row, session }: SessionToolTarget): string[] {
    const turn = session
      ? readTurnHistory(session.messages).completed.find((t) => t.endSeq === row!.last_result_seq)
      : undefined;
    return [
      ...(turn && !turn.success ? ['The turn did not complete successfully.'] : []),
      ...(row!.last_result
        ? [
            OTHER_AGENT_TEXT_NOTE,
            '',
            cutTextStart(
              row!.last_result,
              SESSION_TOOL_LIMITS.noticeResultCharacters,
              row!.last_result_characters ?? undefined
            ),
          ]
        : ['The turn has no message.']),
    ];
  }

  private sendNotice(
    parentConnectionId: string,
    child: SessionToolTarget,
    event: string,
    details: string[]
  ): boolean {
    const name = sessionDisplayName(child);
    const text = [
      '[Automatic notice from tim about a session that you started. The user did not write it.]',
      `Session: ${name} (ID: ${child.id})`,
      `Host: ${sessionHostName(this.deps.db, child)}`,
      `Event: ${event}`,
      ...details,
    ].join('\n');
    return this.deps.manager.sendInputFromSession(parentConnectionId, text, name);
  }

  /** A connection from a `session_sync` has its session data, or is closed. */
  private finishSync(session: Readonly<SessionData>): void {
    if (session.hostId === null) return;
    // The first event of a new connection comes before `session_info`.
    if (session.status === 'active' && !session.sessionInfo.sessionId) return;
    const syncing = this.syncingConnections.get(session.hostId);
    if (syncing?.delete(session.connectionId) && syncing.size === 0) {
      this.checkMissingSessions(session.hostId);
    }
  }

  /**
   * Records the end of the launched chats of a host that have no session, for example because they
   * ended while the server was down. A new chat gets some time to connect.
   */
  private checkMissingSessions(hostId: string | null): void {
    const { db, hub } = this.deps;
    const isServer = this.lookup.isSameHost(hostId, null);
    const key = isServer ? null : hostId;
    clearTimeout(this.missingTimers.get(key));
    this.missingTimers.delete(key);

    if (isServer) {
      if (!this.isLocalDiscoveryComplete) return;
    } else if (!hub?.isOnline(hostId!) || this.syncingConnections.get(hostId!)?.size !== 0) {
      return;
    }

    const runningChatIds = isServer ? this.readLocalChatIds() : new Set<string>();
    const startLimitMs = this.deps.startLimitMs ?? LAUNCHED_CHAT_START_LIMIT_MS;
    let nextCheckMs = Infinity;
    for (const row of listRunningLaunchedChats(db)) {
      if (!this.lookup.isSameHost(row.host_id, hostId)) continue;
      if (runningChatIds.has(row.chat_id) || this.endTimers.has(row.chat_id)) continue;
      const session = this.lookup.sessionForRow(row);
      if (session && session.status !== 'offline') continue;
      const remainingMs = Date.parse(row.created_at) + startLimitMs - Date.now();
      if (remainingMs > 0) nextCheckMs = Math.min(nextCheckMs, remainingMs);
      else this.recordEnd(row);
    }
    if (nextCheckMs !== Infinity) {
      this.missingTimers.set(
        key,
        this.setTimer(() => this.checkMissingSessions(hostId), nextCheckMs)
      );
    }
  }

  /** The chat IDs of the local sessions that run, also when their connection is not open yet. */
  private readLocalChatIds(): Set<string> {
    const tracked = new Set(this.deps.getTrackedSessionIds());
    return new Set(
      listSessionInfoFiles().flatMap((info) =>
        info.projectChatId && tracked.has(info.sessionId) ? [info.projectChatId] : []
      )
    );
  }

  private setTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return timer;
  }
}
