import type { Database } from 'bun:sqlite';

import type { AgentEventAttribution } from '$tim/db/agent_conversation.js';
import { getAgentConversationByChatId } from '$tim/db/agent_conversation.js';
import {
  addAgentEvent,
  hasAgentEvent,
  listUnreportedAgentLaunches,
  type AgentEventInput,
} from '$tim/db/agent_event.js';
import { getAgentLaunch, type AgentLaunchRow } from '$tim/db/agent_launch.js';
import { getLaunchedChat } from '$tim/db/launched_chat.js';
import { getManagedLaunch } from '$tim/db/managed_machine.js';
import { getProjectById } from '$tim/db/project.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';
import { getProjectAgentSettings } from '$tim/project_agent/load.js';
import type { ProjectAgentEvent } from '$tim/project_agent/settings.js';

import type { AgentConversationService } from './agent_conversations.js';
import { sessionAttribution } from './agent_event_attribution.js';
import { launchHostName, launchTitle, refreshAgentLaunch } from './agent_launches.js';
import { planHref, prHref, sessionHref } from './object_hrefs.js';
import type { RunnerHub } from './runner_hub.js';
import type { SessionData, SessionManager } from './session_manager.js';
import {
  cutTextStart,
  formatSessionNotice,
  LaunchedChatLookup,
  NEEDS_INPUT_EVENT,
  OTHER_AGENT_TEXT_NOTE,
  promptNoticeDetails,
  readTurnHistory,
  sessionDisplayName,
  type SessionToolTarget,
} from './session_tool_state.js';

/**
 * Finds the transitions that no parent chat gets: of the plan and PR actions that agents started,
 * and of the sessions that the user started. It only stores reports. The sessions of agent
 * conversations and of child chats never give a report here.
 */

const DEFAULT_END_DELAY_MS = 10_000;

export interface AgentEventReportsDeps {
  db: Database;
  manager: SessionManager;
  hub: Pick<RunnerHub, 'getServerHostId' | 'isOnline'> | null;
  conversations: Pick<AgentConversationService, 'getOrCreateMain'>;
  /** How long a session can be disconnected before it counts as ended. Default 10 s. */
  endDelayMs?: number;
  /** A report was stored. */
  onReport: () => void;
}

type Session = Readonly<SessionData>;

export class AgentEventReports {
  private readonly lookup: LaunchedChatLookup;
  /** By connection ID: the sessions that are disconnected and do not count as ended yet. */
  private readonly endTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; launchRequestId?: string }
  >();
  private unsubscribers: Array<() => void> = [];
  /** Before the first local discovery, a running session can look ended. */
  private isDiscovered = false;

  constructor(private readonly deps: AgentEventReportsDeps) {
    this.lookup = new LaunchedChatLookup(
      deps.db,
      deps.manager,
      () => deps.hub?.getServerHostId() ?? null
    );
  }

  start(): void {
    if (this.unsubscribers.length > 0) return;
    const { manager } = this.deps;
    const check = (connectionId: string): void =>
      this.safely(() => this.checkSession(connectionId));
    this.unsubscribers = [
      manager.subscribe('session:update', ({ session }) => check(session.connectionId)),
      manager.subscribe('session:prompt', ({ connectionId }) => check(connectionId)),
      manager.subscribe('session:disconnect', ({ session }) =>
        this.safely(() => this.handleDisconnect(session.connectionId))
      ),
      // A queued launch can fail or be cancelled without a session.
      manager.subscribe('managed:updated', () => {
        if (this.isDiscovered) this.safely(() => this.checkLaunches());
      }),
    ];
    for (const session of manager.getStoredSessions()) check(session.connectionId);
  }

  stop(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    for (const { timer } of this.endTimers.values()) clearTimeout(timer);
    this.endTimers.clear();
  }

  localDiscoveryComplete(): void {
    this.isDiscovered = true;
  }

  /** Report the tracked launches that changed. Call it only after the first local discovery. */
  checkLaunches(): void {
    const waiting = new Set([...this.endTimers.values()].map((entry) => entry.launchRequestId));
    for (const row of listUnreportedAgentLaunches(this.deps.db)) {
      if (!waiting.has(row.request_id)) this.checkLaunch(row);
    }
  }

  /**
   * A queued launch that no session and no agent started did not start. The launches of child chats
   * and of agent actions are reported in their own way.
   */
  launchNotStarted(requestId: string): void {
    const { db } = this.deps;
    const launch = getManagedLaunch(db, requestId);
    if (launch?.state !== 'failed' || launch.request.parentChatId) return;
    if (getAgentLaunch(db, requestId)) return;
    const eventKey = `managed:${requestId}:failed`;
    this.reportToOwner(eventKey, launch.project_id, 'failedLaunches', () => ({
      content: [
        '[Automatic notice from tim about a queued launch that the user started. The user did not write it.]',
        `Launch ID: ${requestId}`,
        ...(launch.request.title ? [`Title: ${launch.request.title}`] : []),
        'Event: The launch failed, so no session started.',
        `Error: ${launch.last_error}`,
      ].join('\n'),
      senderName: launch.request.title ?? 'tim',
      attribution: { kind: 'failed', sessionHref: null, work: null },
    }));
  }

  private safely(operation: () => void): void {
    try {
      operation();
    } catch (err) {
      console.error('[agent_event] Failed to report a session event', err);
    }
  }

  private checkSession(connectionId: string): void {
    const session = this.deps.manager.getStoredSession(connectionId);
    if (!session || session.status !== 'active') return;
    clearTimeout(this.endTimers.get(connectionId)?.timer);
    this.endTimers.delete(connectionId);
    if (session.isReplaying || !session.sessionInfo.sessionId) return;

    const launch = this.launchOf(session);
    if (launch) this.checkLaunch(launch);
    else if (this.isUserSession(session)) this.reportPrompts(session);
  }

  private handleDisconnect(connectionId: string): void {
    const session = this.deps.manager.getStoredSession(connectionId);
    if (!session?.sessionInfo.sessionId) return;
    const launch = this.launchOf(session);
    if (!launch && !this.isUserSession(session)) return;

    clearTimeout(this.endTimers.get(connectionId)?.timer);
    const timer = setTimeout(() => {
      this.endTimers.delete(connectionId);
      this.safely(() => this.checkEnd(session));
    }, this.deps.endDelayMs ?? DEFAULT_END_DELAY_MS);
    timer.unref?.();
    this.endTimers.set(connectionId, { timer, launchRequestId: launch?.request_id });
  }

  /** The disconnect of a session was some time ago. */
  private checkEnd(disconnected: Session): void {
    const { hub, manager } = this.deps;
    const { hostId, sessionInfo } = disconnected;
    // A disconnect while the runner of the host is offline is not an end.
    if (hostId !== null && hub && !hub.isOnline(hostId)) return;
    for (const session of manager.getStoredSessions()) {
      const isSame =
        session.hostId === hostId && session.sessionInfo.sessionId === sessionInfo.sessionId;
      if (isSame && session.status !== 'offline') return;
    }
    const session = manager.getStoredSession(disconnected.connectionId) ?? disconnected;
    const launch = this.launchOf(session);
    if (launch) this.checkLaunch(launch);
    else this.reportEnd(session);
  }

  private launchOf(session: Session): AgentLaunchRow | null {
    const requestId = session.sessionInfo.launchRequestId;
    return requestId ? getAgentLaunch(this.deps.db, requestId) : null;
  }

  /** No agent started the session, and it is not the process of an agent. */
  private isUserSession(session: Session): boolean {
    const { db } = this.deps;
    const { projectChatId, launchRequestId } = session.sessionInfo;
    if (projectChatId) {
      const row = getLaunchedChat(db, projectChatId);
      if (row?.parent_chat_id || row?.agent_id) return false;
      if (getAgentConversationByChatId(db, projectChatId)) return false;
    }
    return ![projectChatId, launchRequestId].some(
      (id) => id && getManagedLaunch(db, id)?.request.parentChatId
    );
  }

  private checkLaunch(stored: AgentLaunchRow): void {
    const row = refreshAgentLaunch(this.deps, stored);
    const session = row.session_id ? this.deps.manager.getStoredSession(row.session_id) : null;
    if (session?.status === 'active' && !session.isReplaying) {
      for (const prompt of session.activePrompts) {
        this.reportLaunch(row, 'needs_input', `prompt:${prompt.requestId}`, NEEDS_INPUT_EVENT, () =>
          promptNoticeDetails(prompt)
        );
      }
    }
    if (row.state !== 'finished' && row.state !== 'failed' && row.state !== 'cancelled') return;
    const event = {
      finished: 'The action finished.',
      failed: 'The action failed.',
      cancelled: 'The action was cancelled.',
    }[row.state];
    this.reportLaunch(row, row.state, row.state, event, () => [
      ...(row.error ? [`Error: ${row.error}`] : []),
      ...(row.result
        ? [
            OTHER_AGENT_TEXT_NOTE,
            '',
            cutTextStart(row.result, SESSION_TOOL_LIMITS.noticeResultCharacters),
          ]
        : []),
    ]);
  }

  private reportLaunch(
    row: AgentLaunchRow,
    kind: AgentEventAttribution['kind'],
    key: string,
    event: string,
    details: () => string[]
  ): void {
    const { db } = this.deps;
    const eventKey = `launch:${row.request_id}:${key}`;
    if (hasAgentEvent(db, eventKey)) return;
    const title = launchTitle(db, row);
    const plan = planHref(row.project_id, row.plan_uuid);
    this.store({
      conversationId: row.conversation_id,
      eventKey,
      content: [
        '[Automatic notice from tim about an action that you started. The user did not write it.]',
        `Action: ${title}`,
        `Launch ID: ${row.request_id}`,
        `Session ID: ${row.session_id ?? 'none'}`,
        `Host: ${launchHostName(db, row)}`,
        `Event: ${event}`,
        ...details(),
      ].join('\n'),
      senderName: title,
      attribution: {
        kind,
        sessionHref: row.session_id ? sessionHref(row.session_id) : null,
        work: plan
          ? { href: plan, label: 'Open plan' }
          : { href: prHref(row.project_id, row.pr_number, row.pr_url)!.href, label: 'Open PR' },
      },
    });
  }

  private targetOf(session: Session): SessionToolTarget {
    return {
      id: this.lookup.toolSessionId(session),
      row: this.lookup.rowForSession(session),
      session,
    };
  }

  private reportPrompts(session: Session): void {
    for (const prompt of session.activePrompts) {
      this.reportUserSession(
        session,
        'needs_input',
        `prompt:${prompt.requestId}`,
        NEEDS_INPUT_EVENT,
        () => promptNoticeDetails(prompt)
      );
    }
  }

  private reportEnd(session: Session): void {
    const turn = readTurnHistory(session.messages).completed.at(-1);
    const failed = turn?.success === false;
    this.reportUserSession(
      session,
      failed ? 'failed' : 'finished',
      'end',
      failed ? 'The session failed.' : 'The session finished.',
      () =>
        turn?.result
          ? [
              OTHER_AGENT_TEXT_NOTE,
              '',
              cutTextStart(turn.result, SESSION_TOOL_LIMITS.noticeResultCharacters),
            ]
          : []
    );
  }

  private reportUserSession(
    session: Session,
    kind: AgentEventAttribution['kind'],
    key: string,
    event: string,
    details: () => string[]
  ): void {
    const target = this.targetOf(session);
    const { hostId, sessionInfo } = session;
    this.reportToOwner(
      `session:${hostId ?? 'server'}:${sessionInfo.sessionId}:${key}`,
      target.row?.project_id ?? session.projectId,
      'sessions',
      () => ({
        content: formatSessionNotice(this.deps.db, target, 'the user', event, details()),
        senderName: sessionDisplayName(target),
        attribution: sessionAttribution(kind, target),
      })
    );
  }

  /**
   * Report to the main conversation of the agent of the project, when that agent is enabled and
   * gets this event. Without an enabled project agent, the overseer gets it.
   */
  private reportToOwner(
    eventKey: string,
    projectId: number | null,
    setting: ProjectAgentEvent,
    build: () => Omit<AgentEventInput, 'conversationId' | 'eventKey'>
  ): void {
    const { db, conversations } = this.deps;
    // Before the conversation is created, which a repeated event does not need.
    if (hasAgentEvent(db, eventKey)) return;
    const project = projectId === null ? null : getProjectById(db, projectId);
    const settings = project ? getProjectAgentSettings(db, project.id) : null;
    if (settings?.enabled && !settings.events[setting]) return;
    const main = conversations.getOrCreateMain(
      settings?.enabled ? { role: 'project', projectUuid: project!.uuid } : { role: 'overseer' }
    );
    this.store({ conversationId: main.id, eventKey, ...build() });
  }

  private store(event: AgentEventInput): void {
    if (addAgentEvent(this.deps.db, event)) this.deps.onReport();
  }
}
