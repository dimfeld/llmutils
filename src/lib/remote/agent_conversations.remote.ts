import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '#lib/server/init.js';
import { loadChatExecutorOptionsForProject } from '#lib/server/plans_browser.js';
import type { AgentConversationService, AgentOwner } from '#lib/server/agent_conversations.js';
import { getAgentConversationService } from '#lib/server/session_context.js';
import type { AgentConversationState } from '#lib/types/agent_conversation.js';
import { agentModelChoices } from '#lib/utils/agent_model_choice.js';
import {
  AGENT_CONVERSATION_PROVIDERS,
  getAgentConversation,
  getAgentDefaults,
  listAgentConversations,
  listNewestAgentMessages,
  type AgentConversationRow,
  type AgentMessageSource,
  type AgentModelChoice,
} from '$tim/db/agent_conversation.js';
import { getProjectById } from '$tim/db/project.js';
import { getProjectSettingWithMetadata } from '$tim/db/project_settings.js';
import { getProjectAgentSettings } from '$tim/project_agent/load.js';
import { PROJECT_AGENT_SETTING_KEY } from '$tim/project_agent/settings.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';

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
  state: AgentConversationState;
  lastError: string | null;
  /** The connection of the live session, for the prompts and the session page. */
  connectionId: string | null;
  /** The newest messages, in order. */
  messages: Array<{
    seq: number;
    source: AgentMessageSource;
    content: string;
    createdAt: string;
  }>;
  hasEarlier: boolean;
  /** The task conversations of the same agent that are not archived, newest first. */
  tasks: Array<{ id: string; title: string; createdAt: string }>;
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
        createdAt: message.created_at,
      })),
      hasEarlier,
      tasks: all
        .filter((other) => other.kind === 'task' && !other.archived_at)
        .map((task) => ({ id: task.id, title: task.title, createdAt: task.created_at })),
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
