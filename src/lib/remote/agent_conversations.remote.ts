import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '#lib/server/init.js';
import type { AgentConversationService } from '#lib/server/agent_conversations.js';
import { getAgentConversationService } from '#lib/server/session_context.js';
import type { AgentConversationState } from '#lib/types/agent_conversation.js';
import {
  getAgentConversation,
  getOrCreateGlobalAgent,
  listAgentConversations,
  listNewestAgentMessages,
  type AgentConversationRow,
  type AgentMessageSource,
} from '$tim/db/agent_conversation.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';

export interface AgentConversationView {
  id: string;
  title: string;
  archived: boolean;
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
  /** The archived conversations of the same agent, newest first. */
  earlierConversations: Array<{ id: string; createdAt: string; archivedAt: string }>;
}

const MAX_MESSAGE_LIMIT = 10_000;

function requireService(): AgentConversationService {
  const service = getAgentConversationService();
  if (!service) error(503, 'Agent conversations are not available on this server');
  return service;
}

/** A conversation of the overseer. These functions give no access to other conversations. */
async function requireOverseerConversation(conversationId: string): Promise<AgentConversationRow> {
  const { db } = await getServerContext();
  const conversation = getAgentConversation(db, conversationId);
  if (!conversation || conversation.agent_id !== getOrCreateGlobalAgent(db).id) {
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
    /** Without an ID, the current conversation of the overseer. */
    conversationId: z.string().min(1).optional(),
    messageLimit: z.number().int().min(1).max(MAX_MESSAGE_LIMIT),
  }),
  async ({ conversationId, messageLimit }): Promise<AgentConversationView> => {
    const service = requireService();
    const conversation = conversationId
      ? await requireOverseerConversation(conversationId)
      : service.getOrCreateOverseer();
    const { db } = await getServerContext();
    const { state, connectionId } = service.getStatus(conversation.id);
    const { messages, hasEarlier } = listNewestAgentMessages(
      db,
      conversation.agent_id,
      conversation.id,
      messageLimit
    );
    return {
      id: conversation.id,
      title: conversation.title,
      archived: conversation.archived_at !== null,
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
      earlierConversations: listAgentConversations(db, conversation.agent_id).flatMap((other) =>
        other.archived_at
          ? [{ id: other.id, createdAt: other.created_at, archivedAt: other.archived_at }]
          : []
      ),
    };
  }
);

export const sendAgentConversationMessage = command(
  z.object({
    conversationId: z.string().min(1),
    content: z.string().min(1).max(SESSION_TOOL_LIMITS.messageCharacters),
  }),
  async ({ conversationId, content }): Promise<void> => {
    const service = requireService();
    await requireOverseerConversation(conversationId);
    await reportServiceError(() => service.sendMessage(conversationId, content));
  }
);

export const startNewAgentConversation = command(
  z.object({ conversationId: z.string().min(1) }),
  async ({ conversationId }): Promise<{ conversationId: string }> => {
    const service = requireService();
    await requireOverseerConversation(conversationId);
    const next = await reportServiceError(() => service.startNewConversation(conversationId));
    return { conversationId: next.id };
  }
);
