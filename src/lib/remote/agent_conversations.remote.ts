import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '#lib/server/init.js';
import { loadChatExecutorOptionsForProject } from '#lib/server/plans_browser.js';
import type { AgentConversationService, AgentOwner } from '#lib/server/agent_conversations.js';
import { getAgentUnreadState } from '#lib/server/agent_unread.js';
import { listRelatedWork } from '#lib/server/related_work.js';
import {
  getAgentConversationService,
  getRunnerHub,
  getSessionManager,
} from '#lib/server/session_context.js';
import type { AgentConversationState, AgentUnreadState } from '#lib/types/agent_conversation.js';
import type { RelatedWork } from '#lib/types/related_work.js';
import { agentModelChoices } from '#lib/utils/agent_model_choice.js';
import { agentEventsSchema, type AgentEventSettings } from '$tim/agent_events.js';
import type { ApprovalTarget, ProtectedOperation } from '$tim/db/agent_approval.js';
import {
  AGENT_CONVERSATION_PROVIDERS,
  getAgentConversation,
  getAgentDefaults,
  getOverseerEventSettings,
  listAgentConversations,
  listNewestAgentMessages,
  markAgentConversationRead,
  setOverseerEventSettings,
  type AgentConversationRow,
  type AgentEventAttribution,
  type AgentMessageSource,
  type AgentModelChoice,
} from '$tim/db/agent_conversation.js';
import { getProjectById } from '$tim/db/project.js';
import { getProjectAgentStatus } from '$tim/db/project_agent_status.js';
import { getProjectSettingWithMetadata } from '$tim/db/project_settings.js';
import { getProjectAgentSettings } from '$tim/project_agent/load.js';
import { PROJECT_AGENT_SETTING_KEY } from '$tim/project_agent/settings.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';

/** An action of the agent that needs a decision of the user, or that runs after an approval. */
export interface AgentApprovalView {
  id: string;
  operation: ProtectedOperation;
  state: 'pending' | 'running';
  targets: ApprovalTarget[];
  createdAt: string;
}

export interface AgentConversationView {
  id: string;
  kind: AgentConversationRow['kind'];
  title: string;
  /** The title of the main conversation, which names the agent. */
  agentName: string;
  archived: boolean;
  /** The provider and model of this conversation. */
  choice: AgentModelChoice;
  /** The provider and model of new conversations of the agent. */
  defaults: AgentModelChoice;
  /** For a project agent, the revision of the setting that has `defaults`. */
  settingRevision: number | null;
  /** The configured choices of agent and model. */
  modelOptions: AgentModelChoice[];
  /** The events that the overseer reports. Null for a project agent, which has them in its setting. */
  eventSettings: AgentEventSettings | null;
  /** The current work, as the project agent described it. Null without one. */
  status: string | null;
  state: AgentConversationState;
  lastError: string | null;
  /** The connection of the live session, for the prompts and the session page. */
  connectionId: string | null;
  /** The newest messages, in order. */
  messages: Array<{
    seq: number;
    source: AgentMessageSource;
    content: string;
    /** Set for a report of tim about a session. */
    attribution: AgentEventAttribution | null;
    createdAt: string;
  }>;
  hasEarlier: boolean;
  /** The approval cards of this conversation, oldest first. */
  approvals: AgentApprovalView[];
  /** The task conversations of the same agent that are not archived, newest first. */
  tasks: Array<{ id: string; title: string; createdAt: string; needsApproval: boolean }>;
  /** The main conversation of the agent has a pending approval. */
  mainNeedsApproval: boolean;
  /** The archived conversations of the same agent, newest first. */
  earlierConversations: Array<{
    id: string;
    kind: AgentConversationRow['kind'];
    title: string;
    createdAt: string;
    archivedAt: string;
  }>;
}

const MAX_MESSAGE_LIMIT = 10_000;

/** Without a project ID, the functions work on the overseer. */
const projectIdSchema = z.number().int().positive().optional();

/** The service checks that the model belongs to the provider. */
const modelChoiceSchema = z.object({
  provider: z.enum(AGENT_CONVERSATION_PROVIDERS),
  model: z.string().max(200).nullable(),
});

function requireService(): AgentConversationService {
  const service = getAgentConversationService();
  if (!service) error(503, 'Agent conversations are not available on this server');
  return service;
}

/** The agent of a request. The server selects it from the project. */
async function requireOwner(projectId: number | undefined): Promise<AgentOwner> {
  if (projectId === undefined) return { role: 'overseer' };
  const { db } = await getServerContext();
  const project = getProjectById(db, projectId);
  if (!project) error(404, 'Project not found');
  if (!getProjectAgentSettings(db, projectId).enabled) {
    error(409, 'The agent of this project is disabled.');
  }
  return { role: 'project', projectUuid: project.uuid };
}

/** A conversation of the agent. These functions give no access to other conversations. */
async function requireConversation(
  service: AgentConversationService,
  owner: AgentOwner,
  conversationId: string
): Promise<AgentConversationRow> {
  const { db } = await getServerContext();
  const conversation = getAgentConversation(db, conversationId);
  if (!conversation || conversation.agent_id !== service.getAgent(owner).id) {
    error(404, 'Conversation not found');
  }
  return conversation;
}

/** The errors of the service tell the user what happened, so they go to the client. */
async function reportServiceError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    error(409, err instanceof Error ? err.message : String(err));
  }
}

export const getAgentConversationView = query(
  z.object({
    projectId: projectIdSchema,
    /** Without an ID, the main conversation of the agent. */
    conversationId: z.string().min(1).optional(),
    messageLimit: z.number().int().min(1).max(MAX_MESSAGE_LIMIT),
  }),
  async ({ projectId, conversationId, messageLimit }): Promise<AgentConversationView> => {
    const service = requireService();
    const owner = await requireOwner(projectId);
    const main = service.getOrCreateMain(owner);
    const conversation = conversationId
      ? await requireConversation(service, owner, conversationId)
      : main;
    const { db } = await getServerContext();
    const { state, connectionId } = service.getStatus(conversation.id);
    const { messages, hasEarlier } = listNewestAgentMessages(
      db,
      conversation.agent_id,
      conversation.id,
      messageLimit
    );
    const all = listAgentConversations(db, conversation.agent_id);
    return {
      id: conversation.id,
      kind: conversation.kind,
      title: conversation.title,
      agentName: main.title,
      archived: conversation.archived_at !== null,
      choice: { provider: conversation.provider, model: conversation.model },
      eventSettings: projectId === undefined ? getOverseerEventSettings(db) : null,
      status: projectId === undefined ? null : getProjectAgentStatus(db, projectId),
      defaults: getAgentDefaults(db, conversation.agent_id),
      settingRevision:
        projectId === undefined
          ? null
          : (getProjectSettingWithMetadata(db, projectId, PROJECT_AGENT_SETTING_KEY)?.revision ??
            0),
      modelOptions: agentModelChoices(
        await loadChatExecutorOptionsForProject(db, projectId ?? 'all')
      ),
      state,
      lastError: conversation.last_error,
      connectionId,
      messages: messages.map((message) => ({
        seq: message.seq,
        source: message.source,
        content: message.content,
        attribution: message.attribution
          ? (JSON.parse(message.attribution) as AgentEventAttribution)
          : null,
        createdAt: message.created_at,
      })),
      hasEarlier,
      approvals: service.listApprovals(conversation.id).map((approval) => ({
        id: approval.id,
        operation: approval.operation,
        state: approval.state === 'pending' ? 'pending' : 'running',
        targets: approval.targets,
        createdAt: approval.created_at,
      })),
      tasks: all
        .filter((other) => other.kind === 'task' && !other.archived_at)
        .map((task) => ({
          id: task.id,
          title: task.title,
          createdAt: task.created_at,
          needsApproval: service.hasPendingApproval(task.id),
        })),
      mainNeedsApproval: service.hasPendingApproval(main.id),
      earlierConversations: all.flatMap((other) =>
        other.archived_at
          ? [
              {
                id: other.id,
                kind: other.kind,
                title: other.title,
                createdAt: other.created_at,
                archivedAt: other.archived_at,
              },
            ]
          : []
      ),
    };
  }
);

/** The unread reports of all agents. */
export const getAgentUnread = query(async (): Promise<AgentUnreadState> => {
  const { db } = await getServerContext();
  return getAgentUnreadState(db);
});

/** The user saw the conversation up to `seq`. It changes no inbox state. */
export const markAgentConversationSeen = command(
  z.object({
    projectId: projectIdSchema,
    conversationId: z.string().min(1),
    seq: z.number().int().positive(),
  }),
  async ({ projectId, conversationId, seq }): Promise<void> => {
    const service = requireService();
    await requireConversation(service, await requireOwner(projectId), conversationId);
    const { db } = await getServerContext();
    // The event makes all pages load the unread reports again.
    if (markAgentConversationRead(db, conversationId, seq)) {
      getSessionManager().emitAgentConversationUpdated(conversationId);
    }
  }
);

/** The sessions and actions that one conversation started. */
export const getAgentRelatedWork = query(
  z.object({ projectId: projectIdSchema, conversationId: z.string().min(1) }),
  async ({ projectId, conversationId }): Promise<RelatedWork> => {
    const service = requireService();
    const conversation = await requireConversation(
      service,
      await requireOwner(projectId),
      conversationId
    );
    const { db } = await getServerContext();
    return listRelatedWork({ db, manager: getSessionManager(), hub: getRunnerHub() }, conversation);
  }
);

export const createAgentTaskConversation = command(
  z.object({ projectId: projectIdSchema, choice: modelChoiceSchema.optional() }),
  async ({ projectId, choice }): Promise<{ conversationId: string }> => {
    const service = requireService();
    const owner = await requireOwner(projectId);
    const task = await reportServiceError(async () => service.createTask(owner, choice));
    return { conversationId: task.id };
  }
);

export const setAgentConversationDefaults = command(
  modelChoiceSchema.extend({
    projectId: projectIdSchema,
    /** The revision of the project setting that the user saw. */
    baseRevision: z.number().int().nonnegative().optional(),
  }),
  async ({ projectId, baseRevision, provider, model }): Promise<void> => {
    const service = requireService();
    const owner = await requireOwner(projectId);
    await reportServiceError(() => service.setDefaults(owner, { provider, model }, baseRevision));
  }
);

/** The events that the overseer reports. A project agent has its events in its project setting. */
export const setOverseerEvents = command(agentEventsSchema.required(), async (events) => {
  const { db } = await getServerContext();
  setOverseerEventSettings(db, events);
});

export const sendAgentConversationMessage = command(
  z.object({
    projectId: projectIdSchema,
    conversationId: z.string().min(1),
    content: z.string().min(1).max(SESSION_TOOL_LIMITS.messageCharacters),
  }),
  async ({ projectId, conversationId, content }): Promise<void> => {
    const service = requireService();
    await requireConversation(service, await requireOwner(projectId), conversationId);
    await reportServiceError(() => service.sendMessage(conversationId, content));
  }
);

/** The only way to approve or reject a protected action of an agent. */
export const decideAgentApproval = command(
  z.object({
    projectId: projectIdSchema,
    conversationId: z.string().min(1),
    approvalId: z.string().min(1),
    decision: z.enum(['approve', 'reject']),
  }),
  async ({ projectId, conversationId, approvalId, decision }): Promise<void> => {
    const service = requireService();
    await requireConversation(service, await requireOwner(projectId), conversationId);
    await reportServiceError(() => service.decideApproval(conversationId, approvalId, decision));
  }
);

export const startNewAgentConversation = command(
  z.object({
    projectId: projectIdSchema,
    conversationId: z.string().min(1),
    choice: modelChoiceSchema.optional(),
  }),
  async ({ projectId, conversationId, choice }): Promise<{ conversationId: string }> => {
    const service = requireService();
    await requireConversation(service, await requireOwner(projectId), conversationId);
    const next = await reportServiceError(() =>
      service.startNewConversation(conversationId, choice)
    );
    return { conversationId: next.id };
  }
);

/** The instructions of the user for an agent. The server selects the file. */
export const getAgentInstructions = query(
  z.strictObject({ projectId: projectIdSchema }),
  async ({ projectId }): Promise<string> => {
    const service = requireService();
    const owner = await requireOwner(projectId);
    return reportServiceError(() => service.loadInstructions(owner));
  }
);

export const saveAgentInstructions = command(
  z.strictObject({ projectId: projectIdSchema, content: z.string() }),
  async ({ projectId, content }): Promise<void> => {
    const service = requireService();
    const owner = await requireOwner(projectId);
    await reportServiceError(() => service.saveInstructions(owner, content));
  }
);
