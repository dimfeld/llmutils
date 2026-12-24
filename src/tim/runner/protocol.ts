import * as z from 'zod/v4';

import type { HeadlessServerMessage } from '../../logging/headless_protocol.js';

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

/** The runner can start the `plan-action` and `pr-action` launch specs. */
export const LAUNCH_ACTIONS_CAPABILITY = 'launch-actions';

/** The runner answers `get_action_config`. */
export const ACTION_CONFIG_CAPABILITY = 'action-config';

/**
 * The runner can run `tim pr draft-review`, and it can read the `execution` field of a draft
 * preparation answer.
 */
export const DRAFT_REVIEW_CAPABILITY = 'draft-review';

/** The runner answers `launch_delivery_request`. */
export const LAUNCH_DELIVERY_CAPABILITY = 'launch-delivery';

/** The runner answers `launch_status_request`. */
export const LAUNCH_STATUS_CAPABILITY = 'launch-status';

/** The capabilities that this version sends in `hello`. */
export const RUNNER_CAPABILITIES: readonly string[] = [
  LAUNCH_ACTIONS_CAPABILITY,
  ACTION_CONFIG_CAPABILITY,
  DRAFT_REVIEW_CAPABILITY,
  LAUNCH_DELIVERY_CAPABILITY,
  LAUNCH_STATUS_CAPABILITY,
];

/** The WebSocket path on the server for runner connections. */
export const RUNNER_PATH = '/tim-runner';

/** The prefix of the HTTP API for the CLI on a runner machine. The action name follows it. */
export const RUNNER_API_PATH_PREFIX = '/tim-runner/api/';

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
  /**
   * The runner closed the connection because its send buffer was too full. The runner
   * reconnects, and the sessions replay their full history.
   */
  backpressure: 4005,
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
  /** The plan that works in a locked workspace. Absent without a lock, or in an older runner. */
  activePlan: z
    .object({
      planUuid: z.string(),
      planId: z.number().int(),
      /** The command that holds the lock, and when it got the lock. */
      command: z.string(),
      since: z.string(),
    })
    .optional(),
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
  /** The full source revision of a built runner. `version` has only a short form. */
  revision: z.string().optional(),
  /** What this runner can do beyond protocol version 1. Absent in an older runner. */
  capabilities: z.array(z.string()).optional(),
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

/**
 * A headless message (session → server) or headless server message (server → session) inside a
 * relay message. The protocol only checks that it is an object with a string `type`; the receiver
 * validates it fully (`parseHeadlessMessage` on the server, `RELAYED_SESSION_COMMAND_TYPES` on the
 * runner).
 */
const relayedHeadlessMessageSchema = z.looseObject({ type: z.string() });

/** A session on the runner host connected (or reconnected). Its full replay follows. */
export const sessionOpenMessageSchema = z.object({
  ...envelope,
  type: z.literal('session_open'),
  sessionId: z.string().min(1),
  startedAt: z.string().optional(),
});

/** One headless message from a session on the runner host. */
export const sessionFrameMessageSchema = z.object({
  ...envelope,
  type: z.literal('session_frame'),
  sessionId: z.string().min(1),
  frame: relayedHeadlessMessageSchema,
});

/** The runner's connection to a session closed (the session ended). */
export const sessionClosedMessageSchema = z.object({
  ...envelope,
  type: z.literal('session_closed'),
  sessionId: z.string().min(1),
});

/** The full list of sessions that the runner tracks now. */
export const sessionSyncMessageSchema = z.object({
  ...envelope,
  type: z.literal('session_sync'),
  sessionIds: z.array(z.string().min(1)),
});

/** The answer to an `image_request`. The envelope `requestId` is required here. */
export const imageResponseMessageSchema = z.object({
  ...envelope,
  type: z.literal('image_response'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  mimeType: z.string().optional(),
  dataBase64: z.string().optional(),
  error: z.string().optional(),
});

/** The answer to a `launch_request`. The envelope `requestId` is required here. */
export const launchResultMessageSchema = z.object({
  ...envelope,
  type: z.literal('launch_result'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  /** True when the process exited with code 0 during the startup window. */
  earlyExit: z.boolean().optional(),
  /** The resolved directory that the host used for the launch. */
  cwd: z.string().optional(),
  error: z.string().optional(),
});

/** The answer to a `list_directories` request. The envelope `requestId` is required here. */
export const directoryListMessageSchema = z.object({
  ...envelope,
  type: z.literal('directory_list'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  /** The resolved parent directory of the entries. */
  path: z.string().optional(),
  /** Names of the matching subdirectories. */
  entries: z.array(z.string()).optional(),
  error: z.string().optional(),
});

/** The answer to an `inspect_directory` request. The envelope `requestId` is required here. */
export const directoryInfoMessageSchema = z.object({
  ...envelope,
  type: z.literal('directory_info'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  /** The resolved path of the directory. */
  path: z.string().optional(),
  exists: z.boolean().optional(),
  /** For a missing directory, the Git fields are about the nearest directory above it that exists. */
  isGitRepository: z.boolean().optional(),
  /** Set only for a Git repository. It can be a parent of `path`. */
  gitRoot: z.string().optional(),
  /** Set only when the ID comes from the origin remote, so that the server can compare it. */
  repositoryId: z.string().optional(),
  remoteUrl: z.string().optional(),
  /** True when the host created the directory for this request. */
  created: z.boolean().optional(),
  error: z.string().optional(),
});

/** The answer to a `clone_repository` request. The envelope `requestId` is required here. */
export const cloneResultMessageSchema = z.object({
  ...envelope,
  type: z.literal('clone_result'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  /** The resolved path of the clone. */
  path: z.string().optional(),
  error: z.string().optional(),
});

const scheduledTaskRunIdSchema = z.number().int().positive();

/** The process of a scheduled task run on this host is active. */
export const scheduledTaskHeartbeatMessageSchema = z.object({
  ...envelope,
  type: z.literal('scheduled_task_heartbeat'),
  runId: scheduledTaskRunIdSchema,
});

/**
 * A scheduled task run on this host ended. The runner sends it again after each `welcome` until
 * the server answers with `scheduled_task_result_ack`.
 */
export const scheduledTaskResultMessageSchema = z.object({
  ...envelope,
  type: z.literal('scheduled_task_result'),
  runId: scheduledTaskRunIdSchema,
  ok: z.boolean(),
  /** The content of the result file. The server checks it. */
  output: z.unknown().optional(),
  error: z.string().optional(),
  /** The agent itself said that it failed. */
  reportedFailure: z.boolean().optional(),
});

/** The answer to a `scheduled_task_result_command`. The runner sends it only one time. */
export const scheduledTaskResultCommandDoneMessageSchema = z.object({
  ...envelope,
  type: z.literal('scheduled_task_result_command_done'),
  requestId: z.string().min(1),
  runId: scheduledTaskRunIdSchema,
  /** Null when the command did not start, or when it has no usual end. */
  exitCode: z.number().int().nullable(),
  /** The end of stdout and stderr together. */
  output: z.string(),
  /** Why the command has no usual end, such as a time limit. */
  error: z.string().nullable(),
});

const deliveryOutcomeSchema = z.object({
  status: z.enum(['pending', 'delivered', 'failed', 'not_required']),
  error: z.string().optional(),
});

/**
 * The result of a delivery check: the repository work and the results of a managed launch. It can
 * arrive a long time after the request. The envelope `requestId` is required here.
 */
export const launchDeliveryReportMessageSchema = z.object({
  ...envelope,
  type: z.literal('launch_delivery_report'),
  requestId: z.string().min(1),
  publication: deliveryOutcomeSchema,
  results: deliveryOutcomeSchema,
});

export const LAUNCH_STATUSES = ['running', 'starting', 'ended', 'not_recorded'] as const;
export type LaunchStatus = (typeof LAUNCH_STATUSES)[number];

/** What the runner knows about a launch. The envelope `requestId` is the launch request ID. */
export const launchStatusMessageSchema = z.object({
  ...envelope,
  type: z.literal('launch_status'),
  requestId: z.string().min(1),
  status: z.enum(LAUNCH_STATUSES),
});

// Server → runner

/** Asks the runner what it knows about a launch. It starts nothing. */
export const launchStatusRequestMessageSchema = z.object({
  ...envelope,
  type: z.literal('launch_status_request'),
  requestId: z.string().min(1),
});

/** Asks the runner to check, and to try again, the delivery of a managed launch. */
export const launchDeliveryRequestMessageSchema = z.object({
  ...envelope,
  type: z.literal('launch_delivery_request'),
  requestId: z.string().min(1),
});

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

/** A headless server message for one session on the runner host. */
export const sessionCommandMessageSchema = z.object({
  ...envelope,
  type: z.literal('session_command'),
  sessionId: z.string().min(1),
  command: relayedHeadlessMessageSchema,
});

/** Asks the runner for a session image file. The envelope `requestId` is required here. */
export const imageRequestMessageSchema = z.object({
  ...envelope,
  type: z.literal('image_request'),
  requestId: z.string().min(1),
  imageId: z.string().min(1),
});

/**
 * Asks the runner to start a session. The `launch` spec is not validated here: the runner
 * validates it with `executeLaunch()` and answers an invalid spec with `ok: false` and a clear
 * error, instead of dropping the whole message. The envelope `requestId` is required here; a
 * request ID that the runner saw recently does not start a second process.
 */
export const launchRequestMessageSchema = z.object({
  ...envelope,
  type: z.literal('launch_request'),
  requestId: z.string().min(1),
  launch: z.unknown(),
});

/** Asks the runner for the subdirectories that match a partial path. */
export const listDirectoriesMessageSchema = z.object({
  ...envelope,
  type: z.literal('list_directories'),
  requestId: z.string().min(1),
  path: z.string(),
});

/** Asks the runner about a directory, for example before the server uses it for a project. */
export const inspectDirectoryMessageSchema = z.object({
  ...envelope,
  type: z.literal('inspect_directory'),
  requestId: z.string().min(1),
  path: z.string(),
  /** Create the directory when it does not exist. */
  create: z.boolean().optional(),
});

/** Asks the runner to clone a repository. Without `targetPath`, the runner chooses the target. */
export const cloneRepositoryMessageSchema = z.object({
  ...envelope,
  type: z.literal('clone_repository'),
  requestId: z.string().min(1),
  url: z.string(),
  targetPath: z.string().optional(),
});

/** The runner can delete the result of this run. The server stored it, or does not want it. */
export const scheduledTaskResultAckMessageSchema = z.object({
  ...envelope,
  type: z.literal('scheduled_task_result_ack'),
  runId: scheduledTaskRunIdSchema,
});

/**
 * Asks the runner to run the result command of a scheduled task run. The message has all the data,
 * because the runner has no scheduled task rows.
 */
export const scheduledTaskResultCommandMessageSchema = z.object({
  ...envelope,
  type: z.literal('scheduled_task_result_command'),
  requestId: z.string().min(1),
  runId: scheduledTaskRunIdSchema,
  /** The shell command. */
  command: z.string().min(1),
  /** The text for stdin. */
  input: z.string(),
  /** The location of the project on the host. */
  path: z.string().min(1),
  taskName: z.string(),
});

/** The answer to `get_action_config`. The receiver validates `config` with its strict schema. */
export const actionConfigMessageSchema = z.object({
  ...envelope,
  type: z.literal('action_config'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  config: z.unknown().optional(),
  error: z.string().optional(),
});

/** Asks for the public action settings of a project directory on the runner host. */
export const getActionConfigMessageSchema = z.object({
  ...envelope,
  type: z.literal('get_action_config'),
  requestId: z.string().min(1),
  repositoryId: z.string().min(1),
  target: z.object({ path: z.string().min(1), projectKind: z.enum(['repository', 'directory']) }),
});

export const runnerToServerMessageSchema = z.discriminatedUnion('type', [
  helloMessageSchema,
  pingMessageSchema,
  reportMessageSchema,
  sessionOpenMessageSchema,
  sessionFrameMessageSchema,
  sessionClosedMessageSchema,
  sessionSyncMessageSchema,
  imageResponseMessageSchema,
  launchResultMessageSchema,
  directoryListMessageSchema,
  directoryInfoMessageSchema,
  cloneResultMessageSchema,
  scheduledTaskHeartbeatMessageSchema,
  scheduledTaskResultMessageSchema,
  scheduledTaskResultCommandDoneMessageSchema,
  actionConfigMessageSchema,
  launchDeliveryReportMessageSchema,
  launchStatusMessageSchema,
]);

export const serverToRunnerMessageSchema = z.discriminatedUnion('type', [
  welcomeMessageSchema,
  pongMessageSchema,
  errorMessageSchema,
  requestReportMessageSchema,
  sessionCommandMessageSchema,
  imageRequestMessageSchema,
  launchRequestMessageSchema,
  listDirectoriesMessageSchema,
  inspectDirectoryMessageSchema,
  cloneRepositoryMessageSchema,
  scheduledTaskResultAckMessageSchema,
  scheduledTaskResultCommandMessageSchema,
  getActionConfigMessageSchema,
  launchDeliveryRequestMessageSchema,
  launchStatusRequestMessageSchema,
]);

/**
 * The headless server message types that the runner forwards to a session in a
 * `session_command`. These are all the controls that `SessionManager` sends to a session.
 */
export const RELAYED_SESSION_COMMAND_TYPES: ReadonlySet<string> = new Set<
  HeadlessServerMessage['type']
>([
  'prompt_response',
  'user_input',
  'pty_input',
  'pty_resize',
  'end_session',
  'force_end_session',
  'terminate_executor',
  'set_session_title',
  'notification_subscribers_changed',
  'session_tools_granted',
  'session_tool_response',
]);

export type LaunchDeliveryReportMessage = z.infer<typeof launchDeliveryReportMessageSchema>;
export type LaunchDeliveryRequestMessage = z.infer<typeof launchDeliveryRequestMessageSchema>;
export type LaunchStatusMessage = z.infer<typeof launchStatusMessageSchema>;
export type LaunchStatusRequestMessage = z.infer<typeof launchStatusRequestMessageSchema>;
export type ActionConfigMessage = z.infer<typeof actionConfigMessageSchema>;
export type GetActionConfigMessage = z.infer<typeof getActionConfigMessageSchema>;
export type HelloMessage = z.infer<typeof helloMessageSchema>;
export type PingMessage = z.infer<typeof pingMessageSchema>;
export type ReportMessage = z.infer<typeof reportMessageSchema>;
export type WelcomeMessage = z.infer<typeof welcomeMessageSchema>;
export type PongMessage = z.infer<typeof pongMessageSchema>;
export type ErrorMessage = z.infer<typeof errorMessageSchema>;
export type RequestReportMessage = z.infer<typeof requestReportMessageSchema>;
export type SessionOpenMessage = z.infer<typeof sessionOpenMessageSchema>;
export type SessionFrameMessage = z.infer<typeof sessionFrameMessageSchema>;
export type SessionClosedMessage = z.infer<typeof sessionClosedMessageSchema>;
export type SessionSyncMessage = z.infer<typeof sessionSyncMessageSchema>;
export type ImageResponseMessage = z.infer<typeof imageResponseMessageSchema>;
export type SessionCommandMessage = z.infer<typeof sessionCommandMessageSchema>;
export type ImageRequestMessage = z.infer<typeof imageRequestMessageSchema>;
export type LaunchResultMessage = z.infer<typeof launchResultMessageSchema>;
export type DirectoryListMessage = z.infer<typeof directoryListMessageSchema>;
export type LaunchRequestMessage = z.infer<typeof launchRequestMessageSchema>;
export type ListDirectoriesMessage = z.infer<typeof listDirectoriesMessageSchema>;
export type DirectoryInfoMessage = z.infer<typeof directoryInfoMessageSchema>;
export type CloneResultMessage = z.infer<typeof cloneResultMessageSchema>;
export type InspectDirectoryMessage = z.infer<typeof inspectDirectoryMessageSchema>;
export type CloneRepositoryMessage = z.infer<typeof cloneRepositoryMessageSchema>;

export type ScheduledTaskHeartbeatMessage = z.infer<typeof scheduledTaskHeartbeatMessageSchema>;
export type ScheduledTaskResultMessage = z.infer<typeof scheduledTaskResultMessageSchema>;
export type ScheduledTaskResultAckMessage = z.infer<typeof scheduledTaskResultAckMessageSchema>;
export type ScheduledTaskResultCommandMessage = z.infer<
  typeof scheduledTaskResultCommandMessageSchema
>;
export type ScheduledTaskResultCommandDoneMessage = z.infer<
  typeof scheduledTaskResultCommandDoneMessageSchema
>;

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

const RUNNER_TO_SERVER_TYPES: ReadonlySet<string> = new Set(
  runnerToServerMessageSchema.options.map((schema) => schema.shape.type.value)
);
const SERVER_TO_RUNNER_TYPES: ReadonlySet<string> = new Set(
  serverToRunnerMessageSchema.options.map((schema) => schema.shape.type.value)
);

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
