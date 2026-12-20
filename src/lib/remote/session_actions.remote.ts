import { command } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { isProcessId } from '$common/session_process.js';
import { getSessionManager, getWebSocketServerHandle } from '$lib/server/session_context.js';

const sessionTargetSchema = z.object({
  connectionId: z.string(),
});

const promptResponseSchema = sessionTargetSchema.extend({
  requestId: z.string(),
  value: z.unknown(),
});

const userInputSchema = sessionTargetSchema.extend({
  content: z.string(),
});

const terminateExecutorSchema = sessionTargetSchema.extend({
  executorId: z
    .string()
    .min(1)
    .max(256)
    .refine(isProcessId, 'executorId must be an opaque process ID'),
});

export const sendSessionPromptResponse = command(promptResponseSchema, async (target) => {
  const result = getSessionManager().sendPromptResponse(
    target.connectionId,
    target.requestId,
    target.value
  );

  if (result === 'sent') {
    return;
  }

  if (result === 'no_prompt') {
    error(400, 'No active prompt with that requestId');
  }

  error(404, 'Session not found');
});

export const sendSessionUserInput = command(userInputSchema, async (target) => {
  const sent = getSessionManager().sendUserInput(target.connectionId, target.content);
  if (!sent) {
    error(404, 'Session not found');
  }
});

/** Requests safe termination of one live executor identified by opaque node ID. */
export const terminateExecutor = command(terminateExecutorSchema, async (target) => {
  return getSessionManager().terminateExecutor(target.connectionId, target.executorId);
});

/** Requests a graceful end of one live executor identified by opaque node ID. */
export const endExecutor = command(terminateExecutorSchema, async (target) => {
  return getSessionManager().endExecutor(target.connectionId, target.executorId);
});

/** Returns a short-lived, single-use ticket that lets this browser open the terminal websocket. */
export const createPtyTicket = command(
  sessionTargetSchema,
  async ({ connectionId }): Promise<string> => {
    if (!getSessionManager().hasPtySession(connectionId)) {
      error(404, 'Terminal session not found');
    }

    const server = getWebSocketServerHandle();
    if (!server) {
      error(503, 'The WebSocket server is not active');
    }

    return server.createPtyTicket(connectionId);
  }
);

export const endSession = command(sessionTargetSchema, async (target) => {
  const ended = getSessionManager().endSession(target.connectionId);
  if (!ended) {
    error(404, 'Session not found');
  }
});

export const forceEndSession = command(sessionTargetSchema, async (target) => {
  const ended = getSessionManager().forceEndSession(target.connectionId);
  if (!ended) {
    error(404, 'Session not found');
  }
});

const renameSessionSchema = sessionTargetSchema.extend({
  title: z.string().max(200).nullable(),
});

export const renameSession = command(renameSessionSchema, async (target) => {
  const renamed = getSessionManager().renameSession(target.connectionId, target.title);
  if (!renamed) {
    error(404, 'Session not found');
  }
});

export const dismissSession = command(sessionTargetSchema, async (target) => {
  const dismissed = getSessionManager().dismissSession(target.connectionId);
  if (!dismissed) {
    error(404, 'Session not found');
  }
});

export const dismissInactiveSessions = command(async () => {
  const dismissed = getSessionManager().dismissInactiveSessions();
  return { dismissed };
});
