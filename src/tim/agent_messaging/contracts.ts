import * as z from 'zod/v4';

export const AGENT_TYPES = [
  'implementer',
  'tester',
  'tdd-tests',
  'reviewer',
  'researcher',
] as const;
export type AgentType = (typeof AGENT_TYPES)[number];
export const agentTypeSchema = z.enum(AGENT_TYPES);

/** The types that a `tim agent` session can start. */
export const PLAN_AGENT_TYPES = [
  'implementer',
  'tester',
  'tdd-tests',
  'reviewer',
] as const satisfies readonly AgentType[];

/** The only types that an agent conversation can start. */
export const RESEARCH_AGENT_TYPES = ['researcher'] as const satisfies readonly AgentType[];

export const AGENT_EXECUTORS = ['claude-code', 'codex-cli'] as const;
export type AgentExecutor = (typeof AGENT_EXECUTORS)[number];
export const agentExecutorSchema = z.enum(AGENT_EXECUTORS);

export const AGENT_RUNTIME_ROLES = ['orchestrator', 'subagent'] as const;
export type AgentRuntimeRole = (typeof AGENT_RUNTIME_ROLES)[number];
export const agentRuntimeRoleSchema = z.enum(AGENT_RUNTIME_ROLES);

/** Canonical model-facing agent tool names shared by both transports. */
export const AGENT_TOOL_NAMES = [
  'StartTimAgent',
  'ListTimAgents',
  'SendTimAgentMessage',
  'StopTimAgent',
  'FinishTimAgent',
] as const;
export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

export const ORCHESTRATOR_AGENT_TOOL_NAMES = [
  'StartTimAgent',
  'ListTimAgents',
  'SendTimAgentMessage',
  'StopTimAgent',
] as const satisfies readonly AgentToolName[];

export const SUBAGENT_AGENT_TOOL_NAMES = [
  'ListTimAgents',
  'SendTimAgentMessage',
  'FinishTimAgent',
] as const satisfies readonly AgentToolName[];

/** Canonical model-facing descriptions shared by the Claude and Codex adapters. */
export const AGENT_TOOL_DESCRIPTIONS = {
  StartTimAgent:
    'Start a persistent tim subagent and return immediately without waiting for it to finish. `type` is implementer, tester, tdd-tests, or reviewer (reviewers are read-only and advisory). `executor` is claude-code or codex-cli. `initialMessage` is the assignment. `name` is optional: lowercase letters, digits, and hyphens, at most 48 characters, and `orchestrator` is reserved; omit it to get a generated name. Returns the canonical name, id, type, executor, and lifecycle state; address the agent by the returned name. Fails when the session already has 8 nonterminal subagents.',
  ListTimAgents:
    'List active agents other than yourself, including canonical names, types, executors, and current states. Only nonterminal agents appear; agents that exited or failed are not listed.',
  SendTimAgentMessage:
    'Send a message to an active agent by its canonical name (`orchestrator` addresses the root). The runtime adds trusted sender attribution. Returns `delivery`: `steered` (delivered into the active turn), `queued` (accepted and waiting in the recipient queue), or `started-idle-turn` (an idle agent started a new turn). All three mean the message was accepted, so do not resend a queued message. Messages are limited to 65,536 UTF-8 bytes.',
  StopTimAgent:
    'Stop an active subagent by name. By default the stop is graceful: the agent gets `message` as shutdown context and is forced to stop if it produces no output for 2 minutes. Set `force` to stop it immediately. Returns `graceful-requested`, `forced`, or `already-stopping` and the resulting lifecycle state. Wait for the terminal notification before treating the agent as finished.',
  FinishTimAgent:
    'Finish your own subagent assignment. It cannot finish another agent. `message` is an optional final result delivered to the orchestrator before this call returns. The orchestrator can use the result while the agent closes. A later terminal notification reports shutdown status. Returns the `finishing` state.',
} as const satisfies Readonly<Record<AgentToolName, string>>;

/**
 * The model-facing description of a tool. An agent conversation can start researchers only, so
 * `researchOnly` replaces the description of StartTimAgent.
 */
const RESEARCH_START_AGENT_DESCRIPTION =
  'Start a research subagent and return immediately without waiting for it to finish. `type` must be `researcher`: it reads and searches, and does not edit files. `executor` is claude-code or codex-cli. `initialMessage` is the question, with the context that the researcher needs. `name` is optional: lowercase letters, digits, and hyphens, at most 48 characters, and `orchestrator` is reserved. The result, or the reason of a failure, arrives later as a message in this conversation, so do not wait or poll for it. Fails when 3 research subagents are active.';

export function getAgentToolDescription(toolName: AgentToolName, researchOnly = false): string {
  return researchOnly && toolName === 'StartTimAgent'
    ? RESEARCH_START_AGENT_DESCRIPTION
    : AGENT_TOOL_DESCRIPTIONS[toolName];
}

export function getAgentToolNames(role: AgentRuntimeRole): readonly AgentToolName[] {
  return role === 'orchestrator' ? ORCHESTRATOR_AGENT_TOOL_NAMES : SUBAGENT_AGENT_TOOL_NAMES;
}

export const NONTERMINAL_AGENT_LIFECYCLE_STATES = [
  'starting',
  'running-active',
  'running-idle',
  'finishing',
  'stopping',
] as const;
export type NonterminalAgentLifecycleState = (typeof NONTERMINAL_AGENT_LIFECYCLE_STATES)[number];
export const nonterminalAgentLifecycleStateSchema = z.enum(NONTERMINAL_AGENT_LIFECYCLE_STATES);

export const TERMINAL_AGENT_LIFECYCLE_STATES = ['exited', 'failed'] as const;
export type TerminalAgentLifecycleState = (typeof TERMINAL_AGENT_LIFECYCLE_STATES)[number];
export const terminalAgentLifecycleStateSchema = z.enum(TERMINAL_AGENT_LIFECYCLE_STATES);

export const AGENT_LIFECYCLE_STATES = [
  ...NONTERMINAL_AGENT_LIFECYCLE_STATES,
  ...TERMINAL_AGENT_LIFECYCLE_STATES,
] as const;
export type AgentLifecycleState = (typeof AGENT_LIFECYCLE_STATES)[number];
export const agentLifecycleStateSchema = z.enum(AGENT_LIFECYCLE_STATES);

const NONTERMINAL_AGENT_LIFECYCLE_STATE_SET: ReadonlySet<string> = new Set(
  NONTERMINAL_AGENT_LIFECYCLE_STATES
);
const TERMINAL_AGENT_LIFECYCLE_STATE_SET: ReadonlySet<string> = new Set(
  TERMINAL_AGENT_LIFECYCLE_STATES
);

export function isNonterminalAgentLifecycleState(
  value: unknown
): value is NonterminalAgentLifecycleState {
  return typeof value === 'string' && NONTERMINAL_AGENT_LIFECYCLE_STATE_SET.has(value);
}

export function isTerminalAgentLifecycleState(
  value: unknown
): value is TerminalAgentLifecycleState {
  return typeof value === 'string' && TERMINAL_AGENT_LIFECYCLE_STATE_SET.has(value);
}

export const SEND_AGENT_MESSAGE_ACKNOWLEDGEMENTS = [
  'steered',
  'queued',
  'started-idle-turn',
] as const;
export type SendAgentMessageAcknowledgement = (typeof SEND_AGENT_MESSAGE_ACKNOWLEDGEMENTS)[number];
export const sendAgentMessageAcknowledgementSchema = z.enum(SEND_AGENT_MESSAGE_ACKNOWLEDGEMENTS);

export const STOP_AGENT_ACKNOWLEDGEMENTS = [
  'graceful-requested',
  'forced',
  'already-stopping',
] as const;
export type StopAgentAcknowledgement = (typeof STOP_AGENT_ACKNOWLEDGEMENTS)[number];
export const stopAgentAcknowledgementSchema = z.enum(STOP_AGENT_ACKNOWLEDGEMENTS);

export const ORCHESTRATOR_AGENT_NAME = 'orchestrator' as const;
export const MAX_AGENT_NAME_LENGTH = 48;
export const MAX_SUBAGENTS_PER_SESSION = 8;
/** The research subagents that one agent conversation process can run at the same time. */
export const MAX_RESEARCH_SUBAGENTS = 3;
export const MAX_AGENT_MESSAGE_BYTES = 65_536;
export const MAX_PENDING_MESSAGES_PER_RECIPIENT = 100;
/** Finish, graceful stop, and provider End escalate after this much output inactivity. */
export const STOP_AGENT_INACTIVITY_TIMEOUT_MS = 120_000;
/**
 * A running subagent with no provider output for this long gets one heartbeat
 * reminder. The reminder repeats after each further silent interval.
 */
export const AGENT_IDLE_HEARTBEAT_INTERVAL_MS = 30 * 60_000;

const AGENT_ADDRESS_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** A model-facing agent address. The reserved orchestrator address is valid. */
export const agentAddressSchema = z
  .string()
  .min(1)
  .max(MAX_AGENT_NAME_LENGTH)
  .regex(
    AGENT_ADDRESS_PATTERN,
    'Agent names must use lowercase ASCII letters, digits, and hyphens, with alphanumeric boundaries'
  );

/** A custom name accepted by StartTimAgent and StopTimAgent. */
export const agentNameSchema = agentAddressSchema.refine(
  (value: string): boolean => value !== ORCHESTRATOR_AGENT_NAME,
  'The orchestrator name is reserved'
);

export const agentIdSchema = z.string().min(1);

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export const agentMessageContentSchema = z.string().superRefine((value: string, ctx) => {
  const byteLength = utf8ByteLength(value);
  if (byteLength > MAX_AGENT_MESSAGE_BYTES) {
    ctx.addIssue({
      code: 'custom',
      message: `Agent message content must be at most ${MAX_AGENT_MESSAGE_BYTES} UTF-8 bytes`,
    });
  }
});

export const startAgentArgumentsSchema = z
  .object({
    name: agentNameSchema.optional(),
    type: agentTypeSchema,
    executor: agentExecutorSchema,
    initialMessage: agentMessageContentSchema,
  })
  .strict();
export type StartAgentArguments = z.infer<typeof startAgentArgumentsSchema>;

/**
 * The schema that the model sees. It lists only the types that the session can start. Calls are
 * validated with `startAgentArgumentsSchema`, so the manager can refuse a type with a clear error.
 */
export function getStartAgentInputSchema(researchOnly = false) {
  return startAgentArgumentsSchema.extend({
    type: z.enum(researchOnly ? RESEARCH_AGENT_TYPES : PLAN_AGENT_TYPES),
  });
}

export const startAgentResultSchema = z
  .object({
    name: agentNameSchema,
    id: agentIdSchema,
    type: agentTypeSchema,
    executor: agentExecutorSchema,
    state: nonterminalAgentLifecycleStateSchema,
  })
  .strict();
export type StartAgentResult = z.infer<typeof startAgentResultSchema>;

export const listAgentsArgumentsSchema = z.object({}).strict();
export type ListAgentsArguments = z.infer<typeof listAgentsArgumentsSchema>;

const orchestratorAgentSummarySchema = z
  .object({
    name: z.literal(ORCHESTRATOR_AGENT_NAME),
    id: agentIdSchema,
    role: z.literal('orchestrator'),
    executor: agentExecutorSchema,
    state: nonterminalAgentLifecycleStateSchema,
  })
  .strict();

const subagentSummarySchema = z
  .object({
    name: agentNameSchema,
    id: agentIdSchema,
    role: z.literal('subagent'),
    type: agentTypeSchema,
    executor: agentExecutorSchema,
    state: nonterminalAgentLifecycleStateSchema,
  })
  .strict();

export const agentSummarySchema = z.discriminatedUnion('role', [
  orchestratorAgentSummarySchema,
  subagentSummarySchema,
]);
export type AgentSummary = z.infer<typeof agentSummarySchema>;

export const listAgentsResultSchema = z
  .object({
    agents: z.array(agentSummarySchema),
  })
  .strict();
export type ListAgentsResult = z.infer<typeof listAgentsResultSchema>;

export const sendAgentMessageArgumentsSchema = z
  .object({
    name: agentAddressSchema,
    message: agentMessageContentSchema,
  })
  .strict();
export type SendAgentMessageArguments = z.infer<typeof sendAgentMessageArgumentsSchema>;

export const sendAgentMessageResultSchema = z
  .object({
    name: agentAddressSchema,
    messageId: z.string().min(1),
    delivery: sendAgentMessageAcknowledgementSchema,
  })
  .strict();
export type SendAgentMessageResult = z.infer<typeof sendAgentMessageResultSchema>;

export const stopAgentArgumentsSchema = z
  .object({
    name: agentNameSchema,
    message: agentMessageContentSchema.optional(),
    force: z.boolean().optional(),
  })
  .strict();
export type StopAgentArguments = z.infer<typeof stopAgentArgumentsSchema>;

export const stopAgentResultSchema = z
  .object({
    name: agentNameSchema,
    mode: stopAgentAcknowledgementSchema,
    state: agentLifecycleStateSchema,
  })
  .strict();
export type StopAgentResult = z.infer<typeof stopAgentResultSchema>;

export const finishAgentArgumentsSchema = z
  .object({
    message: agentMessageContentSchema.optional(),
  })
  .strict();
export type FinishAgentArguments = z.infer<typeof finishAgentArgumentsSchema>;

/** Canonical strict argument schemas shared by the Claude and Codex adapters. */
export const AGENT_ARGUMENT_SCHEMAS = {
  StartTimAgent: startAgentArgumentsSchema,
  ListTimAgents: listAgentsArgumentsSchema,
  SendTimAgentMessage: sendAgentMessageArgumentsSchema,
  StopTimAgent: stopAgentArgumentsSchema,
  FinishTimAgent: finishAgentArgumentsSchema,
} as const;

export type AgentArgumentSchema = (typeof AGENT_ARGUMENT_SCHEMAS)[AgentToolName];

export const finishAgentResultSchema = z
  .object({
    state: z.literal('finishing'),
  })
  .strict();
export type FinishAgentResult = z.infer<typeof finishAgentResultSchema>;
