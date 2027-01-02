import type * as z from 'zod/v4';

import type { SessionToolOutcome } from '../../logging/headless_protocol.js';
import { formatMessageAsMarkdown } from '#lib/utils/session_export.js';
import type { ApprovalTarget, ProtectedOperation } from '$tim/db/agent_approval.js';
import {
  getAgentConversationByChatId,
  setAgentConversationEventTurn,
} from '$tim/db/agent_conversation.js';
import { getPrStatusByProjectAndNumber } from '$tim/db/pr_status.js';
import { resolveAgentScope } from '$tim/db/agent_scope.js';
import { resolveHostReference } from '$tim/db/host.js';
import { listChildLaunchedChats, type LaunchedChatRow } from '$tim/db/launched_chat.js';
import { getManagedLaunch, listWaitingManagedLaunchesOfParent } from '$tim/db/managed_machine.js';
import { getProjectById, getProjectByUuid, type Project } from '$tim/db/project.js';
import { setProjectAgentStatus } from '$tim/db/project_agent_status.js';
import {
  isSessionManagementToolName,
  runSessionManagementTool,
  SESSION_TOOL_LIMITS,
  type addHostArgumentsSchema,
  type createPlanArgumentsSchema,
  type createProjectArgumentsSchema,
  type deleteProjectArgumentsSchema,
  type hostTargetArgumentsSchema,
  type updateProjectArgumentsSchema,
  type escalateEventArgumentsSchema,
  type delegateArgumentsSchema,
  type deletePlanArgumentsSchema,
  type getPlanArgumentsSchema,
  type listReadyPlansArgumentsSchema,
  type searchPlansArgumentsSchema,
  type updatePlanArgumentsSchema,
  type listSessionsArgumentsSchema,
  type readSessionArgumentsSchema,
  type sendParentMessageArgumentsSchema,
  type sendSessionMessageArgumentsSchema,
  type SessionManagementToolName,
  type SessionToolSet,
  type startSessionArgumentsSchema,
  type startSessionsArgumentsSchema,
  type stopSessionArgumentsSchema,
  type startPlanActionArgumentsSchema,
  type readActionArgumentsSchema,
  type cancelActionArgumentsSchema,
  type readPrStatusArgumentsSchema,
  type startPrActionArgumentsSchema,
  type mergePrArgumentsSchema,
  type listInboxArgumentsSchema,
  type listScheduledTasksArgumentsSchema,
  type readScheduledTaskArgumentsSchema,
  type markInboxReadArgumentsSchema,
  type acknowledgeBoardflowItemsArgumentsSchema,
  type answerHelpRequestArgumentsSchema,
  type setProjectAgentStatusArgumentsSchema,
} from '$tim/executors/shared/session_management_tools.js';

import {
  AgentAdminTools,
  resolveAdminProject,
  type HostChange,
  type ProjectDeletion,
} from './agent_admin_tools.js';
import {
  checkAgentAction,
  EVENT_TURN_LIMIT_REFUSAL,
  EVENT_TURN_REFUSAL,
  EVENT_TURN_TOOLS,
  eventOwnerRefusal,
  MAX_UNAPPROVED_SESSIONS,
  WORK_START_TOOLS,
} from './agent_action_policy.js';
import { findAutomationOwner } from './automation_ownership.js';
import { escalateAgentEvent } from './agent_event_escalation.js';
import { answerHelpRequest } from './agent_help_requests.js';
import { AgentInboxTools } from './agent_inbox_tools.js';
import { AgentPlanTools, type PlanDeletion } from './agent_plan_tools.js';
import {
  cancelAgentLaunch,
  formatAgentLaunches,
  readAgentLaunch,
  trackAgentLaunchSession,
  type AgentLaunchOrigin,
} from './agent_launches.js';
import {
  describePlanActionTarget,
  isPlanLaunchKnown,
  startPlanActions,
  type PlanActionBatch,
} from './agent_plan_actions.js';
import {
  describePrActionTarget,
  isPrLaunchKnown,
  resolvePrReference,
  startPrAction,
  type PrActionRequest,
  type PrReference,
  type ResolvedPr,
} from './agent_pr_actions.js';
import { preparePrMerge } from './agent_pr_merge.js';
import { formatPrStatus } from './agent_pr_status.js';
import type { AgentConversationService } from './agent_conversations.js';
import type { BoardflowApiFactory } from './boardflow_inbox.js';
import type { SessionData, SessionManager, SessionToolRequestEvent } from './session_manager.js';
import { getSessionLastActivityMs } from './session_retention.js';
import {
  describeSessionStart,
  resolveSessionStart,
  startSession,
  startSessionBatch,
  type SessionBatch,
  type SessionStart,
  type SessionStartDeps,
} from './session_starts.js';
import {
  canReceiveInput,
  cutTextStart,
  deriveSessionState,
  describePrompts,
  isChatSession,
  LaunchedChatLookup,
  OTHER_AGENT_TEXT_NOTE,
  readTurnHistory,
  sessionDisplayName,
  sessionHostName,
  type SessionToolState,
  type SessionToolTarget,
} from './session_tool_state.js';
import {
  findProjectReference,
  formatSessionTargets,
  projectLabel,
  resolveProjectReference,
} from './session_tool_targets.js';

export interface SessionToolServiceDeps extends SessionStartDeps {
  manager: SessionManager;
  /** For the requests of the overseer to project agents, and for the approvals of all agents. */
  agentConversations?: Pick<
    AgentConversationService,
    'delegate' | 'listPendingRequests' | 'requestApproval' | 'getOrCreateMain' | 'noteEscalation'
  > | null;
  /** A report for an agent conversation was stored, and waits for its delivery. */
  onAgentEvent?: () => void;
  now?: () => number;
  /** For the acknowledgment of Boardflow items. The default uses the stored credentials. */
  createBoardflowApi?: BoardflowApiFactory;
}

/** What a session can do with the session tools. */
type CallerAccess =
  /** Start, list, and read. Message and stop only its own child sessions. */
  | { kind: 'children' }
  /** Also message and stop each chat session but itself. */
  | { kind: 'all' }
  /** As `all`, only for the sessions of one project, and without directories. */
  | { kind: 'project'; projectId: number }
  /** Only a message to the parent. */
  | { kind: 'parent'; parentChatId: string };

/** The session that sent a request, with the record that authorizes it. */
interface Caller {
  connectionId: string;
  session: Readonly<SessionData>;
  row: LaunchedChatRow;
  access: CallerAccess;
}

/** The overseer is the only agent with access to all sessions. */
function isOverseer(caller: Caller): boolean {
  return caller.row.agent_id !== null && caller.access.kind === 'all';
}

function toolSetOf(caller: Caller): SessionToolSet {
  if (caller.access.kind === 'parent') return 'child';
  if (caller.row.agent_id === null) return 'manager';
  return isOverseer(caller) ? 'overseer' : 'agent';
}

const NO_PERMISSION_ERROR = 'This session does not have permission to use the session tools.';

function batchEntryError(index: number, err: unknown): Error {
  const reason = err instanceof Error ? err.message : String(err);
  return new Error(`Session ${index + 1} is not valid, so no session was started: ${reason}`);
}

/**
 * Runs the session tools of authorized chats and of child sessions. The `launched_chat` record of
 * the connection that sent a request is the only authorization. A chat ID in `session_info` is a
 * claim, so the session must also be on the host of the record. For the chat of an agent, the record
 * names the agent, and the binding of its conversation must also be current.
 */
export class SessionToolService {
  private readonly lookup: LaunchedChatLookup;
  /** Connections that got `session_tools_granted`. */
  private readonly granted = new Set<string>();
  /**
   * For each chat of an agent, the sessions that it requested since the end of its turn `turn`. Only
   * in memory: a restart of the server during a turn starts the count again.
   */
  private readonly turnStarts = new Map<string, { turn: number; count: number }>();
  private unsubscribers: Array<() => void> = [];

  constructor(private readonly deps: SessionToolServiceDeps) {
    this.lookup = new LaunchedChatLookup(
      deps.db,
      deps.manager,
      () => deps.hub?.getServerHostId() ?? null
    );
  }

  start(): void {
    if (this.unsubscribers.length > 0) return;
    const { manager } = this.deps;
    const forget = (connectionId: string): void => {
      this.granted.delete(connectionId);
    };
    this.unsubscribers = [
      manager.subscribe('session:new', ({ session }) => forget(session.connectionId)),
      manager.subscribe('session:disconnect', ({ session }) => {
        forget(session.connectionId);
        trackAgentLaunchSession(this.deps, session);
      }),
      manager.subscribe('session:dismissed', ({ connectionId }) => forget(connectionId)),
      manager.subscribe('session:update', ({ session }) => {
        this.grant(session);
        trackAgentLaunchSession(this.deps, session);
      }),
      manager.subscribe('session:tool-request', (request) => void this.handleRequest(request)),
    ];
    for (const session of manager.getStoredSessions()) {
      this.grant(session);
    }
  }

  stop(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    this.granted.clear();
  }

  private grant(session: Readonly<SessionData>): void {
    if (session.status !== 'active') {
      this.granted.delete(session.connectionId);
      return;
    }
    if (this.granted.has(session.connectionId) || !this.authorize(session)) return;
    if (this.deps.manager.sendSessionToolsGranted(session.connectionId)) {
      this.granted.add(session.connectionId);
    }
  }

  private authorize(session: Readonly<SessionData>): Pick<Caller, 'row' | 'access'> | null {
    const row = this.lookup.rowForSession(session);
    const access = row && this.accessOfRow(row);
    return row && access ? { row, access } : null;
  }

  private accessOfRow(row: LaunchedChatRow): CallerAccess | null {
    // The chat of an agent never gets the permission of an ordinary or child chat.
    if (row.agent_id !== null) return resolveAgentScope(this.deps.db, row);
    if (row.session_access) return { kind: row.session_access };
    return row.parent_chat_id ? { kind: 'parent', parentChatId: row.parent_chat_id } : null;
  }

  private async handleRequest(request: SessionToolRequestEvent): Promise<void> {
    let outcome: SessionToolOutcome;
    try {
      outcome = { ok: true, result: await this.runTool(request) };
    } catch (err) {
      outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    this.deps.manager.sendSessionToolResponse(request.connectionId, request.requestId, outcome);
  }

  private async runTool(request: SessionToolRequestEvent): Promise<string> {
    const session = this.deps.manager.getStoredSession(request.connectionId);
    const authorization = session ? this.authorize(session) : null;
    if (!session || !authorization) throw new Error(NO_PERMISSION_ERROR);
    if (!isSessionManagementToolName(request.tool)) {
      throw new Error(`Unknown session tool: ${request.tool}`);
    }
    const caller: Caller = { connectionId: request.connectionId, session, ...authorization };
    return runSessionManagementTool(
      {
        toolSet: toolSetOf(caller),
        handler: (tool, args) => this.dispatch(caller, tool, args),
      },
      request.tool,
      request.input
    );
  }

  /** `runSessionManagementTool()` validated the arguments with the schema of the tool. */
  private async dispatch(
    caller: Caller,
    tool: SessionManagementToolName,
    args: Record<string, unknown>
  ): Promise<string> {
    if (WORK_START_TOOLS.has(tool) && !EVENT_TURN_TOOLS.has(tool)) {
      // Only the chat of an agent conversation has a mark.
      if (getAgentConversationByChatId(this.deps.db, caller.row.chat_id)?.event_turn) {
        throw new Error(EVENT_TURN_REFUSAL);
      }
    }
    switch (tool) {
      case 'ListTimSessionTargets':
        return formatSessionTargets(
          this.deps.db,
          (hostId) => this.isHostOnline(hostId),
          this.deps.config
            ? { config: this.deps.config, serviceAvailable: Boolean(this.deps.managedLaunches) }
            : null,
          caller.access.kind === 'project' ? caller.access.projectId : undefined,
          isOverseer(caller)
        );
      case 'StartTimSession':
        return this.startSession(caller, args as z.infer<typeof startSessionArgumentsSchema>);
      case 'StartTimSessions':
        return this.startSessions(caller, args as z.infer<typeof startSessionsArgumentsSchema>);
      case 'ListTimSessions':
        return this.listSessions(caller, args as z.infer<typeof listSessionsArgumentsSchema>);
      case 'ReadTimSession':
        return this.readSession(caller, args as z.infer<typeof readSessionArgumentsSchema>);
      case 'SendTimSessionMessage':
        return caller.access.kind === 'parent'
          ? this.sendParentMessage(
              caller.access.parentChatId,
              caller,
              args as z.infer<typeof sendParentMessageArgumentsSchema>
            )
          : this.sendMessage(caller, args as z.infer<typeof sendSessionMessageArgumentsSchema>);
      case 'StopTimSession':
        return this.stopSession(caller, args as z.infer<typeof stopSessionArgumentsSchema>);
      case 'DelegateToTimAgent':
        return this.delegate(caller, args as z.infer<typeof delegateArgumentsSchema>);
      case 'SearchTimPlans':
        return this.planTools(caller).search(args as z.infer<typeof searchPlansArgumentsSchema>);
      case 'GetTimPlan':
        return this.planTools(caller).get(args as z.infer<typeof getPlanArgumentsSchema>);
      case 'ListReadyTimPlans':
        return this.planTools(caller).listReady(
          args as z.infer<typeof listReadyPlansArgumentsSchema>
        );
      case 'CreateTimPlan':
        return this.planTools(caller).create(args as z.infer<typeof createPlanArgumentsSchema>);
      case 'UpdateTimPlan':
        return this.planTools(caller).update(args as z.infer<typeof updatePlanArgumentsSchema>);
      case 'DeleteTimPlan':
        return this.deletePlan(caller, args as z.infer<typeof deletePlanArgumentsSchema>);
      case 'StartTimPlanAction':
        return this.startPlanAction(caller, args as z.infer<typeof startPlanActionArgumentsSchema>);
      case 'ReadTimPrStatus':
        return formatPrStatus(
          this.deps.db,
          this.resolvePr(caller, args as z.infer<typeof readPrStatusArgumentsSchema>)
        );
      case 'StartTimPrAction':
        return this.startPrAction(caller, args as z.infer<typeof startPrActionArgumentsSchema>);
      case 'MergeTimPr':
        return this.proposePrMerge(caller, args as z.infer<typeof mergePrArgumentsSchema>);
      case 'ListTimActions':
        return formatAgentLaunches(this.deps, this.actionOrigin(caller).conversationId);
      case 'ReadTimAction': {
        const { launchId, maxCharacters } = args as z.infer<typeof readActionArgumentsSchema>;
        return readAgentLaunch(
          this.deps,
          this.actionOrigin(caller).conversationId,
          launchId,
          maxCharacters
        );
      }
      case 'CancelTimAction':
        return cancelAgentLaunch(
          this.deps,
          this.actionOrigin(caller).conversationId,
          (args as z.infer<typeof cancelActionArgumentsSchema>).launchId
        );
      case 'ListTimInbox':
        return this.inboxTools(caller).list(args as z.infer<typeof listInboxArgumentsSchema>);
      case 'ListTimScheduledTasks':
        return this.inboxTools(caller).listScheduledTasks(
          args as z.infer<typeof listScheduledTasksArgumentsSchema>
        );
      case 'ReadTimScheduledTask':
        return this.inboxTools(caller).readScheduledTask(
          args as z.infer<typeof readScheduledTaskArgumentsSchema>
        );
      case 'MarkTimInboxRead':
        return this.inboxTools(caller).markRead(
          args as z.infer<typeof markInboxReadArgumentsSchema>
        );
      case 'AcknowledgeTimBoardflowItems':
        return this.inboxTools(caller).acknowledgeBoardflow(
          args as z.infer<typeof acknowledgeBoardflowItemsArgumentsSchema>
        );
      case 'AnswerTimHelpRequest':
        return this.answerHelp(caller, args as z.infer<typeof answerHelpRequestArgumentsSchema>);
      case 'ListTimProjects':
        return this.adminTools(caller).listProjects();
      case 'CreateTimProject':
        return this.adminTools(caller).createProject(
          args as z.infer<typeof createProjectArgumentsSchema>
        );
      case 'UpdateTimProject':
        return this.adminTools(caller).updateProject(
          args as z.infer<typeof updateProjectArgumentsSchema>
        );
      case 'DeleteTimProject':
        return this.proposeProjectDeletion(
          caller,
          args as z.infer<typeof deleteProjectArgumentsSchema>
        );
      case 'ListTimHosts':
        return this.adminTools(caller).listHosts();
      case 'AddTimHost':
        return this.adminTools(caller).addHost(args as z.infer<typeof addHostArgumentsSchema>);
      case 'RevokeTimHost':
        return this.proposeHostChange(
          caller,
          'revoke_host',
          args as z.infer<typeof hostTargetArgumentsSchema>
        );
      case 'RemoveTimHost':
        return this.proposeHostChange(
          caller,
          'remove_host',
          args as z.infer<typeof hostTargetArgumentsSchema>
        );
      case 'SetTimProjectAgentStatus':
        return this.setProjectAgentStatus(
          caller,
          args as z.infer<typeof setProjectAgentStatusArgumentsSchema>
        );
      case 'EscalateTimEvent':
        return this.escalateEvent(caller, args as z.infer<typeof escalateEventArgumentsSchema>);
    }
  }

  /** `toolSetOf()` permits this tool only for project agents. */
  private escalateEvent(
    caller: Caller,
    args: z.infer<typeof escalateEventArgumentsSchema>
  ): string {
    const { db, agentConversations: conversations } = this.deps;
    if (caller.access.kind !== 'project' || !conversations) throw new Error(NO_PERMISSION_ERROR);
    const result = escalateAgentEvent(
      { db, manager: this.deps.manager, hub: this.deps.hub, conversations },
      this.actionOrigin(caller).conversationId,
      args
    );
    this.deps.onAgentEvent?.();
    return result;
  }

  /** `toolSetOf()` permits this tool only for project agents. The project is their own. */
  private setProjectAgentStatus(
    caller: Caller,
    { status }: z.infer<typeof setProjectAgentStatusArgumentsSchema>
  ): string {
    if (caller.access.kind !== 'project') throw new Error(NO_PERMISSION_ERROR);
    setProjectAgentStatus(this.deps.db, caller.access.projectId, status);
    // The agent page loads the status again with this event.
    this.deps.manager.emitAgentConversationUpdated(this.actionOrigin(caller).conversationId);
    return status ? 'The status of the project is set.' : 'The status of the project is removed.';
  }

  /** `toolSetOf()` permits this tool only for agents. */
  private answerHelp(
    caller: Caller,
    args: z.infer<typeof answerHelpRequestArgumentsSchema>
  ): string {
    const { access, row } = caller;
    if (row.agent_id === null) throw new Error(NO_PERMISSION_ERROR);
    const project =
      access.kind === 'project' ? getProjectById(this.deps.db, access.projectId) : null;
    return answerHelpRequest(
      this.deps,
      isOverseer(caller) ? null : row.agent_id,
      project ? `the tim agent of project ${projectLabel(project)}` : 'the tim overseer',
      args
    );
  }

  /** `toolSetOf()` permits the plan tools only for agents. */
  private planTools(caller: Caller): AgentPlanTools {
    const { access } = caller;
    if (access.kind !== 'all' && access.kind !== 'project') throw new Error(NO_PERMISSION_ERROR);
    return new AgentPlanTools(this.deps.db, access);
  }

  /** `toolSetOf()` permits the inbox tools only for agents. */
  private inboxTools(caller: Caller): AgentInboxTools {
    const { access } = caller;
    if (access.kind !== 'all' && access.kind !== 'project') throw new Error(NO_PERMISSION_ERROR);
    return new AgentInboxTools(this.deps, access);
  }

  private async deletePlan(
    caller: Caller,
    args: z.infer<typeof deletePlanArgumentsSchema>
  ): Promise<string> {
    const plan = this.planTools(caller).resolvePlan(args.plan, args.project);
    const payload: PlanDeletion = { planUuid: plan.uuid };
    return this.proposeAction(caller, 'delete_plan', payload, {
      notDone: 'The plan was not deleted. The deletion needs the approval of the user.',
      after: 'deletes the plan',
      instead: 'delete it',
    });
  }

  private actionOrigin(caller: Caller): AgentLaunchOrigin {
    const conversation = getAgentConversationByChatId(this.deps.db, caller.row.chat_id);
    if (!conversation) throw new Error(NO_PERMISSION_ERROR);
    return { conversationId: conversation.id, chatId: caller.row.chat_id };
  }

  /** `toolSetOf()` permits this tool only for agents. */
  private async startPlanAction(
    caller: Caller,
    args: z.infer<typeof startPlanActionArgumentsSchema>
  ): Promise<string> {
    const { db } = this.deps;
    const plans = this.planTools(caller);
    // Each plan must exist in the scope of the agent before any of them starts.
    const planUuids = [...new Set(args.plans)].map((uuid) => plans.resolvePlan(uuid).uuid);
    const batch: PlanActionBatch = {
      action: args.action,
      planUuids,
      hostId: args.host ? resolveHostReference(db, args.host).host_id : null,
      provider: args.provider ?? null,
      callerRequestId: args.requestId ?? null,
    };
    const origin = this.actionOrigin(caller);
    // A repeated request starts nothing, so it needs no approval.
    const fresh = planUuids.filter(
      (planUuid) => !isPlanLaunchKnown(this.deps, origin.conversationId, batch, planUuid)
    );
    if (fresh.length === 0) return (await startPlanActions(this.deps, batch, origin)).text;

    const gate = this.gateStarts(
      caller,
      fresh.map((planUuid) => describePlanActionTarget(db, batch, planUuid))
    );
    if (gate.needsApproval) {
      return gate.propose(
        'start_plan_actions',
        { ...batch, planUuids: fresh } satisfies PlanActionBatch,
        `Plans in this request: ${fresh.length}.`
      );
    }
    const { text, failed } = await startPlanActions(this.deps, batch, origin);
    gate.release(failed);
    return text;
  }

  /** `toolSetOf()` permits the PR tools only for agents. */
  private resolvePr(caller: Caller, reference: PrReference): ResolvedPr {
    const { access } = caller;
    if (access.kind !== 'all' && access.kind !== 'project') throw new Error(NO_PERMISSION_ERROR);
    return resolvePrReference(
      this.deps.db,
      reference,
      access.kind === 'project' ? access.projectId : null
    );
  }

  private async startPrAction(
    caller: Caller,
    args: z.infer<typeof startPrActionArgumentsSchema>
  ): Promise<string> {
    const { db } = this.deps;
    const { project, prNumber } = this.resolvePr(caller, args);
    if (args.stack && args.action !== 'pr-fix') throw new Error('Only pr-fix can fix a stack.');
    const request: PrActionRequest = {
      action: args.action,
      projectId: project.id,
      prNumber,
      hostId: args.host ? resolveHostReference(db, args.host).host_id : null,
      stack: args.stack ?? false,
      callerRequestId: args.requestId ?? null,
    };
    const origin = this.actionOrigin(caller);
    // A repeated request starts nothing, so it needs no approval.
    if (isPrLaunchKnown(this.deps, origin.conversationId, request)) {
      return startPrAction(this.deps, request, origin);
    }

    const target = describePrActionTarget(db, request);
    // An event never gives a fix to the agent when an automation owns it.
    if (getAgentConversationByChatId(db, caller.row.chat_id)?.event_turn) {
      const { status } = getPrStatusByProjectAndNumber(db, project.id, prNumber)!;
      const owner = findAutomationOwner(this.deps, status.pr_url);
      if (owner) throw new Error(eventOwnerRefusal(owner.reason));
    }
    const release = this.claimEventAction(caller);
    try {
      const gate = this.gateStarts(caller, [target]);
      if (gate.needsApproval) {
        return await gate.propose('start_pr_actions', request, 'Pull requests in this request: 1.');
      }
      try {
        return await startPrAction(this.deps, request, origin);
      } catch (err) {
        gate.release(1);
        throw err;
      }
    } catch (err) {
      release();
      throw err;
    }
  }

  /**
   * Use the one action of a turn that tim started for an event. Throws when the turn cannot start
   * work. Call the returned function when nothing started. In other turns this does nothing.
   */
  private claimEventAction(caller: Caller): () => void {
    const { db } = this.deps;
    const conversation = getAgentConversationByChatId(db, caller.row.chat_id);
    if (!conversation?.event_turn) return () => {};
    if (conversation.event_turn === 2) throw new Error(EVENT_TURN_LIMIT_REFUSAL);
    const { agent_id: agentId, id } = conversation;
    setAgentConversationEventTurn(db, agentId, id, 2);
    return () => setAgentConversationEventTurn(db, agentId, id, 1);
  }

  private async proposePrMerge(
    caller: Caller,
    args: z.infer<typeof mergePrArgumentsSchema>
  ): Promise<string> {
    const { project, prNumber } = this.resolvePr(caller, args);
    const payload = await preparePrMerge(this.deps.db, {
      projectId: project.id,
      prNumber,
      mergeMethod: args.method
        ? ({ merge: 'MERGE', squash: 'SQUASH', rebase: 'REBASE' } as const)[args.method]
        : null,
    });
    if (args.mode === 'merge') {
      return this.proposeAction(caller, 'merge_pr', payload, {
        notDone: 'The PR was not merged. The merge needs the approval of the user.',
        after: 'merges the PR',
        instead: 'merge it',
      });
    }
    return this.proposeAction(caller, 'enable_auto_merge', payload, {
      notDone: 'Auto-merge was not turned on. This needs the approval of the user.',
      after: 'turns on auto-merge',
      instead: 'turn it on',
    });
  }

  /** The project and host tools. The check is on each call, also for a direct tool name. */
  private adminTools(caller: Caller): AgentAdminTools {
    if (!isOverseer(caller))
      throw new Error('Only the overseer can administer projects and hosts.');
    const { db, config, hub, remoteLaunchClient, manager } = this.deps;
    if (!config) throw new Error('Project and host administration is not available now.');
    return new AgentAdminTools({
      db,
      config,
      hostSetup: {
        hub,
        client: remoteLaunchClient,
        onLocationsChanged: (hostId) => manager.emitHostUpdated(hostId),
      },
      onHostChanged: (hostId) => manager.emitHostUpdated(hostId),
    });
  }

  private async proposeProjectDeletion(
    caller: Caller,
    args: z.infer<typeof deleteProjectArgumentsSchema>
  ): Promise<string> {
    // Only for the check of the caller.
    this.adminTools(caller);
    const payload: ProjectDeletion = {
      projectUuid: resolveAdminProject(this.deps.db, args.project).uuid,
    };
    return this.proposeAction(caller, 'delete_project', payload, {
      notDone: 'The project was not deleted. The deletion needs the approval of the user.',
      after: 'deletes the project',
      instead: 'delete it',
    });
  }

  private async proposeHostChange(
    caller: Caller,
    operation: 'revoke_host' | 'remove_host',
    args: z.infer<typeof hostTargetArgumentsSchema>
  ): Promise<string> {
    this.adminTools(caller);
    const payload: HostChange = { hostId: resolveHostReference(this.deps.db, args.host).host_id };
    const revoke = operation === 'revoke_host';
    return this.proposeAction(caller, operation, payload, {
      notDone: `The host was not ${revoke ? 'revoked' : 'removed'}. This needs the approval of the user.`,
      after: `${revoke ? 'revokes' : 'removes'} the host`,
      instead: `${revoke ? 'revoke' : 'remove'} it`,
    });
  }

  /** Create the approval card of an action, and tell the agent that nothing happened yet. */
  private async proposeAction(
    caller: Caller,
    operation: ProtectedOperation,
    payload: unknown,
    text: { notDone: string; after: string; instead: string }
  ): Promise<string> {
    const conversations = this.deps.agentConversations;
    const conversation = getAgentConversationByChatId(this.deps.db, caller.row.chat_id);
    if (!conversations || !conversation) throw new Error('Approvals are not available now.');
    const { id } = await conversations.requestApproval({
      conversationId: conversation.id,
      operation,
      payload,
    });
    return [
      text.notDone,
      `Approval ID: ${id}`,
      `The user approves or rejects it on the card in this conversation. A message cannot approve it. The decision arrives automatically, and after an approval tim ${text.after}. Do not poll, and do not ${text.instead} in another way.`,
    ].join('\n');
  }

  /** `toolSetOf()` permits this tool only for the overseer. */
  private delegate(caller: Caller, args: z.infer<typeof delegateArgumentsSchema>): string {
    const conversations = this.deps.agentConversations;
    const origin = getAgentConversationByChatId(this.deps.db, caller.row.chat_id);
    if (!conversations || !origin) throw new Error('Delegation is not available now.');
    const release = this.claimEventAction(caller);
    let id: string;
    try {
      ({ id } = conversations.delegate(origin.id, args.projectUuid, args.request));
    } catch (err) {
      release();
      throw err;
    }
    const project = getProjectByUuid(this.deps.db, args.projectUuid)!;
    return [
      'The request was stored, and it goes to the project agent.',
      `Request ID: ${id}`,
      `Project: ${projectLabel(project)}`,
      'One reply arrives automatically in this conversation. Do not poll, do not repeat the request, and do not start the same work.',
    ].join('\n');
  }

  /** The lines about the requests of an overseer conversation that have no reply yet. */
  private listRequests(caller: Caller): string[] {
    if (!isOverseer(caller)) return [];
    const origin = getAgentConversationByChatId(this.deps.db, caller.row.chat_id);
    const requests = origin
      ? (this.deps.agentConversations?.listPendingRequests(origin.id) ?? [])
      : [];
    if (requests.length === 0) return [];
    return [
      'Requests to project agents without a reply in this conversation:',
      ...requests.map(
        (request) =>
          `- Request ID: ${request.id}, project: ${request.projectName}, state: ${request.state}`
      ),
    ];
  }

  private async startSession(
    caller: Caller,
    args: z.infer<typeof startSessionArgumentsSchema>
  ): Promise<string> {
    const start = await this.resolveStart(caller, args);
    // An ordinary chat has no limit.
    if (caller.row.agent_id === null) {
      return startSession(this.deps, start, caller.row.chat_id);
    }
    const gate = this.gateSessionStarts(caller, [start]);
    if (gate.needsApproval) return gate.propose();
    try {
      return await startSession(this.deps, start, caller.row.chat_id);
    } catch (err) {
      gate.release(1);
      throw err;
    }
  }

  /** `toolSetOf()` permits this tool only for agents. */
  private async startSessions(
    caller: Caller,
    args: z.infer<typeof startSessionsArgumentsSchema>
  ): Promise<string> {
    const starts: SessionStart[] = [];
    for (const [index, session] of args.sessions.entries()) {
      try {
        starts.push(await this.resolveStart(caller, session));
      } catch (err) {
        throw batchEntryError(index, err);
      }
    }
    const gate = this.gateSessionStarts(caller, starts);
    if (gate.needsApproval) return gate.propose();
    const { text, failed } = await startSessionBatch(this.deps, starts, caller.row.chat_id);
    gate.release(failed);
    return text;
  }

  private async resolveStart(
    caller: Caller,
    args: z.infer<typeof startSessionArgumentsSchema>
  ): Promise<SessionStart> {
    if (caller.access.kind === 'project' && args.directory) {
      throw new Error(
        'This session can only start sessions in its own project, not in a directory.'
      );
    }
    if (args.project && args.directory) {
      throw new Error('Give a project or a directory, not both.');
    }
    const project = args.directory ? null : this.resolveStartProject(caller, args.project);
    return resolveSessionStart(this.deps, args, project, caller.row.agent_id !== null);
  }

  private gateSessionStarts(
    caller: Caller,
    starts: SessionStart[]
  ): { needsApproval: boolean; propose: () => Promise<string>; release: (count: number) => void } {
    const targets = starts.map((start, index) => {
      try {
        return describeSessionStart(this.deps, start, caller.row.chat_id);
      } catch (err) {
        throw starts.length > 1 ? batchEntryError(index, err) : err;
      }
    });
    const gate = this.gateStarts(caller, targets);
    const payload: SessionBatch = { sessions: starts };
    return {
      ...gate,
      propose: () =>
        gate.propose('start_sessions', payload, `Sessions in this request: ${starts.length}.`),
    };
  }

  /**
   * Check a complete request of an agent before any part of it starts. When the agent starts more
   * sessions in one turn than it can without the user, the caller must start nothing, and `propose`
   * creates an approval card for the request and returns the text for the agent.
   *
   * The check and the reservation have no wait between them, so requests that arrive together count.
   */
  private gateStarts(
    caller: Caller,
    targets: ApprovalTarget[]
  ): {
    needsApproval: boolean;
    propose: (
      operation: 'start_sessions' | 'start_plan_actions' | 'start_pr_actions',
      payload: unknown,
      size: string
    ) => Promise<string>;
    release: (count: number) => void;
  } {
    const { db } = this.deps;
    const chatId = caller.row.chat_id;
    // The permission can end while the arguments are resolved.
    const scope = resolveAgentScope(db, caller.row);
    const conversation = getAgentConversationByChatId(db, chatId);
    if (!scope || !conversation) throw new Error(NO_PERMISSION_ERROR);

    const turn = readTurnHistory(caller.session.messages).completed.at(-1)?.endSeq ?? 0;
    let turnStarts = this.turnStarts.get(chatId);
    if (turnStarts?.turn !== turn) {
      turnStarts = { turn, count: 0 };
      this.turnStarts.set(chatId, turnStarts);
    }
    const reserved = turnStarts;
    const count = reserved.count + targets.length;
    const decision = checkAgentAction(scope, 'start_sessions', targets, count);
    reserved.count = count;
    const release = (failed: number): void => {
      reserved.count -= failed;
    };

    return {
      needsApproval: decision === 'approval',
      release,
      propose: async (operation, payload, size) => {
        try {
          const conversations = this.deps.agentConversations;
          if (!conversations)
            throw new Error('Approvals are not available now. Nothing was started.');
          const { id } = await conversations.requestApproval({
            conversationId: conversation.id,
            operation,
            payload,
          });
          return [
            'Nothing of this request was started. It needs the approval of the user.',
            `Approval ID: ${id}`,
            `${size} An agent can start at most ${MAX_UNAPPROVED_SESSIONS} sessions in one turn without an approval.`,
            'The user approves or rejects it on the card in this conversation. A message cannot approve it. The decision arrives automatically, and after an approval tim starts the sessions. Do not poll, and do not start them in another way.',
          ].join('\n');
        } catch (err) {
          release(targets.length);
          throw err;
        }
      },
    };
  }

  private resolveStartProject(caller: Caller, reference: string | undefined): Project {
    if (caller.access.kind === 'project') {
      return this.resolveOwnProject(caller.access.projectId, reference);
    }
    if (reference) return resolveProjectReference(this.deps.db, reference);
    const projectId = caller.row.project_id ?? caller.session.projectId;
    const project = projectId === null ? null : getProjectById(this.deps.db, projectId);
    if (!project) {
      throw new Error('This session has no project. Give a project or a directory.');
    }
    return project;
  }

  /** The error does not name other projects. */
  private resolveOwnProject(projectId: number, reference: string | undefined): Project {
    const project = getProjectById(this.deps.db, projectId)!;
    if (reference && findProjectReference(this.deps.db, reference)?.id !== projectId) {
      throw new Error(
        `This session can only start sessions in its own project: ${projectLabel(project)}.`
      );
    }
    return project;
  }

  /**
   * A project agent sees only the sessions whose server record has its project. The project that a
   * session reports is a claim.
   */
  private canSee(caller: Caller, projectId: number | null | undefined): boolean {
    return caller.access.kind !== 'project' || caller.access.projectId === projectId;
  }

  private listSessions(caller: Caller, args: z.infer<typeof listSessionsArgumentsSchema>): string {
    const targets = new Map<string, SessionToolTarget>();
    for (const row of listChildLaunchedChats(this.deps.db, caller.row.chat_id)) {
      targets.set(row.chat_id, { id: row.chat_id, row, session: this.lookup.sessionForRow(row) });
    }
    if (args.scope === 'all') {
      for (const session of this.deps.manager.getStoredSessions()) {
        if (session.status === 'notification' || session.connectionId === caller.connectionId) {
          continue;
        }
        const id = this.lookup.toolSessionId(session);
        const existing = targets.get(id);
        if (!existing || (existing.row === null && session.status !== 'offline')) {
          targets.set(id, { id, session, row: this.lookup.rowForSession(session) });
        }
      }
    }

    // A chat that waits for a managed machine has no record and no session yet.
    const waiting = listWaitingManagedLaunchesOfParent(this.deps.db, caller.row.chat_id).filter(
      (launch) => !targets.has(launch.request_id) && this.canSee(caller, launch.project_id)
    );
    const waitingLines = waiting.map((launch) =>
      [
        `- ${launch.request.title ?? `chat ${launch.request_id.slice(0, 8)}`}`,
        `  Session ID: ${launch.request_id}`,
        '  State: queued (it waits for a managed machine)',
        '  Started by this session: yes',
      ].join('\n')
    );

    const sorted = [...targets.values()]
      .filter((target) => this.canSee(caller, target.row?.project_id))
      .map((target) => ({ target, activityMs: this.lastActivityMs(target) }))
      .toSorted((a, b) => b.activityMs - a.activityMs);
    const requestLines = this.listRequests(caller);
    if (sorted.length === 0 && waitingLines.length === 0) {
      const none =
        args.scope === 'all'
          ? 'There are no other sessions.'
          : 'This session did not start any sessions.';
      return [none, ...requestLines].join('\n');
    }
    const shown = sorted.slice(0, SESSION_TOOL_LIMITS.listedSessions);
    const header =
      shown.length < sorted.length
        ? `The list is cut. It shows ${shown.length} of ${sorted.length} sessions, newest activity first:`
        : `${sorted.length} ${sorted.length === 1 ? 'session' : 'sessions'}, newest activity first:`;
    const lines = shown.map(({ target, activityMs }) => {
      const started = target.session?.connectedAt ?? target.row?.created_at;
      const isChild = target.row?.parent_chat_id === caller.row.chat_id;
      return [
        `- ${sessionDisplayName(target)}`,
        `  Session ID: ${target.id}`,
        `  State: ${this.stateOf(target)}`,
        ...(target.session && !isChatSession(target.session)
          ? [`  Command: ${target.session.sessionInfo.command}`]
          : []),
        `  Project: ${this.projectName(caller, target)}`,
        `  Host: ${sessionHostName(this.deps.db, target)}`,
        `  Started: ${started}`,
        `  Last activity: ${new Date(activityMs).toISOString()}`,
        `  Started by this session: ${isChild ? 'yes' : 'no'}`,
      ].join('\n');
    });
    const sessionLines = lines.length === 0 ? waitingLines : [header, ...lines, ...waitingLines];
    return [...sessionLines, ...requestLines].join('\n');
  }

  private readSession(caller: Caller, args: z.infer<typeof readSessionArgumentsSchema>): string {
    const target = this.requireTarget(caller, args.sessionId);
    const limit = args.maxCharacters ?? SESSION_TOOL_LIMITS.readDefaultCharacters;
    const prompts = target.session ? describePrompts(target.session) : [];
    return [
      `Session: ${sessionDisplayName(target)} (ID: ${target.id})`,
      `State: ${this.stateOf(target)}`,
      ...(prompts.length > 0
        ? [
            'The session waits for input. The user answers it in the web interface:',
            ...prompts.map((prompt) => `- ${prompt}`),
          ]
        : []),
      '',
      ...(args.view === 'recent' ? this.readRecent(target, limit) : this.readResult(target, limit)),
    ].join('\n');
  }

  private readResult(target: SessionToolTarget, limit: number): string[] {
    const turns = target.session ? readTurnHistory(target.session.messages) : null;
    const running = target.session?.status === 'active' && turns?.current;
    const note = running
      ? ['A turn is in progress. This is the result of the turn before it.', '']
      : [];
    const last = turns?.completed.at(-1);
    if (last) {
      return [
        ...note,
        ...(last.success ? [] : ['The turn did not complete successfully.']),
        ...(last.result
          ? [OTHER_AGENT_TEXT_NOTE, '', cutTextStart(last.result, limit)]
          : ['The last completed turn has no message.']),
      ];
    }
    const row = target.row;
    if (row?.last_result) {
      return [
        ...note,
        OTHER_AGENT_TEXT_NOTE,
        '',
        cutTextStart(row.last_result, limit, row.last_result_characters ?? undefined),
      ];
    }
    return [
      running
        ? 'The first turn is in progress. There is no result yet.'
        : 'There is no result. No turn is complete.',
    ];
  }

  private readRecent(target: SessionToolTarget, limit: number): string[] {
    const messages = target.session?.messages ?? [];
    if (messages.length === 0) {
      return ['The transcript of this session is not available. The view "result" can have text.'];
    }
    const text = messages.map((message) => formatMessageAsMarkdown(message)).join('\n\n');
    return [OTHER_AGENT_TEXT_NOTE, '', cutTextStart(text, limit)];
  }

  private sendMessage(
    caller: Caller,
    args: z.infer<typeof sendSessionMessageArgumentsSchema>
  ): string {
    const target = this.requireControlledTarget(caller, args.sessionId);
    const turn = target.session ? readTurnHistory(target.session.messages).current : null;
    this.deliverMessage(caller, target, args.message);
    const sent = `The message was sent to session ${target.id}.`;
    if (target.row?.parent_chat_id !== caller.row.chat_id) {
      return `${sent} You did not start this session, so you get no automatic message from it. Use ReadTimSession later.`;
    }
    return turn?.startedByUser
      ? `${sent} The user started the turn that is now in progress in that session, so you possibly get no automatic message when it ends. Use ReadTimSession later.`
      : `${sent} You automatically get a message when the session ends the turn.`;
  }

  private sendParentMessage(
    parentChatId: string,
    caller: Caller,
    args: z.infer<typeof sendParentMessageArgumentsSchema>
  ): string {
    const target = this.lookup.find(parentChatId);
    if (!target) throw new Error('The session that started this session ended.');
    this.deliverMessage(caller, target, args.message);
    return 'The message was sent to the session that started this session.';
  }

  private deliverMessage(caller: Caller, target: SessionToolTarget, message: string): void {
    const state = this.stateOf(target);
    if (state === 'ended') throw new Error(`Session ${target.id} ended. The message was not sent.`);
    if (state === 'host_offline') {
      throw new Error(
        `The host of session ${target.id} is offline. The message was not sent. Try again when the host is online.`
      );
    }
    // Input before the agent runs is lost, also when the session shows a prompt.
    if (!target.session || !canReceiveInput(target.session)) {
      throw new Error(
        `The agent of session ${target.id} has not started yet. The message was not sent. Try again later.`
      );
    }
    const sender: SessionToolTarget = {
      id: caller.row.chat_id,
      session: caller.session,
      row: caller.row,
    };
    const name = sessionDisplayName(sender);
    const content = `[Message from the agent of session "${name}" (ID: ${sender.id}). The user did not write it.]\n\n${message}`;
    if (!this.deps.manager.sendInputFromSession(target.session.connectionId, content, name)) {
      throw new Error(
        `The connection to session ${target.id} is closed. The message was not sent.`
      );
    }
  }

  private stopSession(caller: Caller, args: z.infer<typeof stopSessionArgumentsSchema>): string {
    const target = this.requireControlledTarget(caller, args.sessionId);
    const state = this.stateOf(target);
    if (state === 'ended') throw new Error(`Session ${target.id} already ended.`);
    if (state === 'host_offline') {
      throw new Error(`The host of session ${target.id} is offline. The session cannot stop now.`);
    }
    if (!target.session) {
      throw new Error(`Session ${target.id} is not connected yet. Try again later.`);
    }
    const { manager } = this.deps;
    const { connectionId } = target.session;
    const sent = args.force
      ? manager.forceEndSession(connectionId)
      : manager.endSession(connectionId);
    if (!sent) {
      throw new Error(`The connection to session ${target.id} is closed. Try again later.`);
    }
    return `The ${args.force ? 'forced stop' : 'stop'} of session ${target.id} was requested.`;
  }

  /**
   * The target of a tool. A session that the caller cannot see gives the same error as an ID that
   * does not exist. Call it before the tool reads any content of the session.
   */
  private requireTarget(caller: Caller, sessionId: string): SessionToolTarget {
    const target = this.lookup.find(sessionId);
    if (target && this.canSee(caller, target.row?.project_id)) return target;
    if (!target) {
      const launch = getManagedLaunch(this.deps.db, sessionId);
      const isWaiting = launch?.state === 'queued' || launch?.state === 'assigned';
      if (isWaiting && this.canSee(caller, launch.project_id)) {
        throw new Error(
          `Session ${sessionId} is queued: it has not started yet. It waits for a managed machine. Try again later.`
        );
      }
    }
    throw new Error(`Session ${sessionId} not found. Use ListTimSessions to see the sessions.`);
  }

  /** The target of a message or a stop. Refuses a target that the access level does not permit. */
  private requireControlledTarget(caller: Caller, sessionId: string): SessionToolTarget {
    const target = this.requireTarget(caller, sessionId);
    if (
      target.session?.connectionId === caller.connectionId ||
      target.row?.chat_id === caller.row.chat_id
    ) {
      throw new Error('The target is this session. Select a different session.');
    }
    if (caller.access.kind === 'children') {
      if (target.row?.parent_chat_id !== caller.row.chat_id) {
        throw new Error(
          `This session did not start session ${target.id}, so it can only read it. It cannot send messages to it or stop it.`
        );
      }
    } else if (!target.row && target.session && !isChatSession(target.session)) {
      throw new Error(
        `Session ${target.id} runs "tim ${target.session.sessionInfo.command}". Only chat sessions accept messages and stops.`
      );
    }
    return target;
  }

  private stateOf(target: SessionToolTarget): SessionToolState {
    return deriveSessionState({
      session: target.session,
      row: target.row,
      hostOnline: this.isHostOnline(target.row?.host_id ?? null),
      nowMs: this.nowMs(),
    });
  }

  private isHostOnline(hostId: string | null): boolean {
    return this.lookup.isSameHost(hostId, null) || (this.deps.hub?.isOnline(hostId!) ?? false);
  }

  private lastActivityMs(target: SessionToolTarget): number {
    if (target.session) return getSessionLastActivityMs(target.session);
    return target.row ? Date.parse(target.row.ended_at ?? target.row.created_at) : 0;
  }

  private projectName(caller: Caller, target: SessionToolTarget): string {
    const reported = caller.access.kind === 'project' ? null : target.session?.projectId;
    const projectId = reported ?? target.row?.project_id ?? null;
    const project = projectId === null ? null : getProjectById(this.deps.db, projectId);
    return project ? projectLabel(project) : 'none';
  }

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
