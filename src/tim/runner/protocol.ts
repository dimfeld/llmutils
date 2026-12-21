import * as z from 'zod/v4';

/**
 * The WebSocket protocol between `tim runner` (on a remote host) and the tim web server.
 *
 * All messages are JSON objects with a `type` field. The optional `channel` and `requestId`
 * envelope fields allow later plans to multiplex more traffic over the same connection. This
 * version uses only the `control` channel.
 *
 * Increase `RUNNER_PROTOCOL_VERSION` only for incompatible changes. A new message type is not an
 * incompatible change: a peer that receives an unknown type ignores it.
 */
export const RUNNER_PROTOCOL_VERSION = 1;

/** The WebSocket path on the server for runner connections. */
export const RUNNER_PATH = '/tim-runner';

export const RUNNER_CONTROL_CHANNEL = 'control';

/** A host ID: lowercase letters, digits, `-`, `_`, `.`; at most 64 characters. */
export const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** WebSocket close codes that the server uses for runner connections. */
export const RUNNER_CLOSE_CODES = {
  /** The token is unknown or revoked. */
  unauthorized: 4001,
  /** The protocol version of the runner is not supported by the server. */
  incompatibleVersion: 4002,
  /** A newer connection of the same host replaced this connection. */
  replaced: 4003,
  /** The server got no message from the runner within the heartbeat timeout. */
  heartbeatTimeout: 4004,
} as const;

export type RunnerCloseCode = (typeof RUNNER_CLOSE_CODES)[keyof typeof RUNNER_CLOSE_CODES];

/** Close codes after which the runner must stop and not reconnect. */
export const FATAL_RUNNER_CLOSE_CODES: ReadonlySet<number> = new Set([
  RUNNER_CLOSE_CODES.unauthorized,
  RUNNER_CLOSE_CODES.incompatibleVersion,
]);

export function isFatalRunnerCloseCode(code: number): boolean {
  return FATAL_RUNNER_CLOSE_CODES.has(code);
}

export const RUNNER_ERROR_CODES = [
  'unauthorized',
  'revoked',
  'incompatible_version',
  'host_id_mismatch',
  'bad_message',
] as const;
export type RunnerErrorCode = (typeof RUNNER_ERROR_CODES)[number];

/** Error codes after which the runner must stop and not reconnect. */
export const FATAL_RUNNER_ERROR_CODES: ReadonlySet<RunnerErrorCode> = new Set<RunnerErrorCode>([
  'unauthorized',
  'revoked',
  'incompatible_version',
]);

export function isFatalRunnerErrorCode(code: RunnerErrorCode): boolean {
  return FATAL_RUNNER_ERROR_CODES.has(code);
}

const envelope = {
  channel: z.string().optional(),
  requestId: z.string().optional(),
};

export const runnerReportProjectSchema = z.object({
  repositoryId: z.string(),
  remoteUrl: z.string().nullable(),
  gitRoot: z.string().nullable(),
});
export type RunnerReportProject = z.infer<typeof runnerReportProjectSchema>;

export const runnerReportWorkspaceSchema = z.object({
  repositoryId: z.string(),
  path: z.string(),
  name: z.string().nullable(),
  branch: z.string().nullable(),
  /** 0 standard, 1 primary, 2 auto. The same values as `workspace.workspace_type`. */
  workspaceType: z.number().int(),
  locked: z.boolean(),
  disabled: z.boolean(),
});
export type RunnerReportWorkspace = z.infer<typeof runnerReportWorkspaceSchema>;

export const runnerReportSchema = z.object({
  projects: z.array(runnerReportProjectSchema),
  workspaces: z.array(runnerReportWorkspaceSchema),
});
export type RunnerReport = z.infer<typeof runnerReportSchema>;

// Runner → server

export const helloMessageSchema = z.object({
  ...envelope,
  type: z.literal('hello'),
  protocolVersion: z.number().int(),
  hostId: z.string().min(1),
  name: z.string(),
  platform: z.string(),
  version: z.string(),
});

export const pingMessageSchema = z.object({
  ...envelope,
  type: z.literal('ping'),
  sentAt: z.number(),
});

export const reportMessageSchema = z.object({
  ...envelope,
  type: z.literal('report'),
  ...runnerReportSchema.shape,
});

// Server → runner

export const welcomeMessageSchema = z.object({
  ...envelope,
  type: z.literal('welcome'),
  protocolVersion: z.number().int(),
  serverVersion: z.string(),
  heartbeatIntervalMs: z.number().int().positive(),
});

export const pongMessageSchema = z.object({
  ...envelope,
  type: z.literal('pong'),
  sentAt: z.number(),
});

export const errorMessageSchema = z.object({
  ...envelope,
  type: z.literal('error'),
  code: z.enum(RUNNER_ERROR_CODES),
  message: z.string(),
});

export const requestReportMessageSchema = z.object({
  ...envelope,
  type: z.literal('request_report'),
});

export const runnerToServerMessageSchema = z.discriminatedUnion('type', [
  helloMessageSchema,
  pingMessageSchema,
  reportMessageSchema,
]);

export const serverToRunnerMessageSchema = z.discriminatedUnion('type', [
  welcomeMessageSchema,
  pongMessageSchema,
  errorMessageSchema,
  requestReportMessageSchema,
]);

export type HelloMessage = z.infer<typeof helloMessageSchema>;
export type PingMessage = z.infer<typeof pingMessageSchema>;
export type ReportMessage = z.infer<typeof reportMessageSchema>;
export type WelcomeMessage = z.infer<typeof welcomeMessageSchema>;
export type PongMessage = z.infer<typeof pongMessageSchema>;
export type ErrorMessage = z.infer<typeof errorMessageSchema>;
export type RequestReportMessage = z.infer<typeof requestReportMessageSchema>;

export type RunnerToServerMessage = z.infer<typeof runnerToServerMessageSchema>;
export type ServerToRunnerMessage = z.infer<typeof serverToRunnerMessageSchema>;

export type ParseRunnerMessageResult<T> =
  | { kind: 'message'; message: T }
  /** A JSON object with a `type` that this side does not know. Log it and ignore it. */
  | { kind: 'unknown'; type: string }
  /** Not JSON, not an object with a string `type`, or a known type with a bad shape. */
  | { kind: 'invalid'; error: string };

function parseWith<T extends { type: string }>(
  schema: z.ZodType<T>,
  knownTypes: ReadonlySet<string>,
  data: string | Buffer | ArrayBuffer | Uint8Array
): ParseRunnerMessageResult<T> {
  const text =
    typeof data === 'string'
      ? data
      : new TextDecoder().decode(data instanceof ArrayBuffer ? new Uint8Array(data) : data);

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'invalid', error: 'Message is not valid JSON' };
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { kind: 'invalid', error: 'Message is not a JSON object' };
  }
  const type = (value as { type?: unknown }).type;
  if (typeof type !== 'string') {
    return { kind: 'invalid', error: 'Message has no string "type" field' };
  }
  if (!knownTypes.has(type)) {
    return { kind: 'unknown', type };
  }

  const result = schema.safeParse(value);
  if (!result.success) {
    return {
      kind: 'invalid',
      error: `Invalid "${type}" message: ${z.prettifyError(result.error)}`,
    };
  }
  return { kind: 'message', message: result.data };
}

const RUNNER_TO_SERVER_TYPES: ReadonlySet<string> = new Set(['hello', 'ping', 'report']);
const SERVER_TO_RUNNER_TYPES: ReadonlySet<string> = new Set([
  'welcome',
  'pong',
  'error',
  'request_report',
]);

/** Parses a message that the server received from a runner. */
export function parseRunnerToServerMessage(
  data: string | Buffer | ArrayBuffer | Uint8Array
): ParseRunnerMessageResult<RunnerToServerMessage> {
  return parseWith(runnerToServerMessageSchema, RUNNER_TO_SERVER_TYPES, data);
}

/** Parses a message that the runner received from the server. */
export function parseServerToRunnerMessage(
  data: string | Buffer | ArrayBuffer | Uint8Array
): ParseRunnerMessageResult<ServerToRunnerMessage> {
  return parseWith(serverToRunnerMessageSchema, SERVER_TO_RUNNER_TYPES, data);
}

/** Serializes a message for sending. */
export function encodeRunnerMessage(
  message: RunnerToServerMessage | ServerToRunnerMessage
): string {
  return JSON.stringify(message);
}
