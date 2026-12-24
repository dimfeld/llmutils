// The requests and answers of the scheduled task actions of the runner HTTP API. The server and the
// CLI on a remote host both use this module, so it must use relative imports only.

import * as z from 'zod/v4';

import {
  RESULT_COMMAND_MODES,
  type ScheduledTaskProposalRow,
  type ScheduledTaskRow,
  type ScheduledTaskRunRow,
} from '../db/scheduled_task.js';
import type { ScheduledTaskProposalDetail } from '../scheduled_tasks/proposal_decisions.js';
import { PROPOSAL_TYPES, type ProposalPayload } from '../scheduled_tasks/proposals.js';

/** The names of the fields of the rows are those of the database, so that the CLI output is equal. */
const runSettingsShape = {
  prompt: z.string(),
  output_schema: z.unknown(),
  proposal_types: z.array(z.enum(PROPOSAL_TYPES)),
  notify_when_empty: z.boolean(),
  result_command: z.string().nullable(),
  result_command_mode: z.enum(RESULT_COMMAND_MODES),
  executor: z.string(),
  model: z.string().nullable(),
};

const scheduledTaskRowSchema: z.ZodType<ScheduledTaskRow> = z.object({
  ...runSettingsShape,
  id: z.int(),
  project_id: z.int(),
  name: z.string(),
  cron: z.string(),
  timezone: z.string(),
  enabled: z.boolean(),
  next_run_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const runRowSchema: z.ZodType<ScheduledTaskRunRow> = z.object({
  ...runSettingsShape,
  id: z.int(),
  scheduled_task_id: z.int(),
  project_id: z.int(),
  status: z.enum(['running', 'completed', 'failed', 'interrupted']),
  reason: z.enum(['schedule', 'manual']),
  host_id: z.string().nullable(),
  pid: z.int().nullable(),
  started_at: z.string(),
  heartbeat_at: z.string(),
  finished_at: z.string().nullable(),
  summary: z.string().nullable(),
  nothing_to_report: z.boolean(),
  data: z.unknown(),
  error: z.string().nullable(),
  command_pid: z.int().nullable(),
  command_started_at: z.string().nullable(),
  command_finished_at: z.string().nullable(),
  command_exit_code: z.int().nullable(),
  command_output: z.string().nullable(),
  command_error: z.string().nullable(),
});

/** The server checks a payload against its type. */
const payloadSchema = z.custom<ProposalPayload>(
  (value) => typeof value === 'object' && value !== null
);

const proposalRowShape = {
  id: z.int(),
  run_id: z.int(),
  project_id: z.int(),
  type: z.enum(PROPOSAL_TYPES),
  original_payload: payloadSchema,
  edited_payload: payloadSchema.nullable(),
  state: z.enum(['pending', 'applying', 'applied', 'dismissed']),
  result: z.object({ label: z.string(), href: z.string().nullable() }).nullable(),
  error: z.string().nullable(),
  open_request: z.object({ idempotencyKey: z.string(), content: z.string().nullable() }).nullable(),
  claimed_at: z.string().nullable(),
  decided_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
} satisfies Record<keyof ScheduledTaskProposalRow, z.ZodType>;

const proposalDetailSchema: z.ZodType<ScheduledTaskProposalDetail> = z.object({
  ...proposalRowShape,
  payload: payloadSchema,
  scheduled_task_id: z.int(),
  scheduled_task_name: z.string(),
});

/** Only the types of the values. The service checks the values and has the text of the errors. */
const settingsSchema = z.strictObject({
  name: z.string().optional(),
  prompt: z.string().optional(),
  cron: z.string().optional(),
  timezone: z.string().optional(),
  /** `null` removes the value. An omitted key does not change it. This is also true below. */
  outputSchema: z.unknown().optional(),
  proposalTypes: z.array(z.string()).optional(),
  notifyWhenEmpty: z.boolean().optional(),
  resultCommand: z.string().nullable().optional(),
  resultCommandMode: z.string().optional(),
  executor: z.string().optional(),
  model: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
});

/** A new scheduled task needs these settings. */
const newSettingsSchema = settingsSchema.required({
  name: true,
  prompt: true,
  cron: true,
  timezone: true,
});

const projectShape = { apiVersion: z.int(), projectUuid: z.string().min(1) };
const projectRequest = z.strictObject(projectShape);
const scheduledTaskShape = { ...projectShape, scheduledTaskId: z.int().positive() };
const scheduledTaskRequest = z.strictObject(scheduledTaskShape);
const proposalShape = { ...projectShape, proposalId: z.int().positive() };
const proposalRequest = z.strictObject(proposalShape);

const ok = z.literal(true);
const okResponse = z.object({ ok });
const scheduledTaskResponse = z.object({ ok, scheduledTask: scheduledTaskRowSchema });
const proposalResponse = z.object({ ok, proposal: proposalDetailSchema });

/**
 * The actions. `kind` selects how the client sends the request: a `write` changes data, and a
 * `start` also starts a process, which can take a long time.
 */
export const SCHEDULED_TASK_ACTIONS = {
  'scheduled-task-list': {
    kind: 'read',
    request: projectRequest,
    response: z.object({ ok, scheduledTasks: z.array(scheduledTaskRowSchema) }),
  },
  'scheduled-task-show': {
    kind: 'read',
    request: scheduledTaskRequest,
    response: z.object({
      ok,
      scheduledTask: scheduledTaskRowSchema,
      runs: z.array(runRowSchema),
      undecidedProposalCount: z.int().nonnegative(),
    }),
  },
  'scheduled-task-add': {
    kind: 'write',
    request: z.strictObject({ ...projectShape, settings: newSettingsSchema }),
    response: scheduledTaskResponse,
  },
  'scheduled-task-set': {
    kind: 'write',
    request: z.strictObject({ ...scheduledTaskShape, settings: settingsSchema }),
    response: scheduledTaskResponse,
  },
  'scheduled-task-remove': { kind: 'write', request: scheduledTaskRequest, response: okResponse },
  'scheduled-task-run': {
    kind: 'start',
    request: scheduledTaskRequest,
    /** `hostName` is null when the run is on the server. */
    response: z.object({ ok, runId: z.int(), hostName: z.string().nullable() }),
  },
  'scheduled-task-proposal-list': {
    kind: 'read',
    request: projectRequest,
    response: z.object({ ok, proposals: z.array(proposalDetailSchema) }),
  },
  'scheduled-task-proposal-show': {
    kind: 'read',
    request: proposalRequest,
    response: proposalResponse,
  },
  'scheduled-task-proposal-edit': {
    kind: 'write',
    request: z.strictObject({ ...proposalShape, payload: z.unknown() }),
    response: proposalResponse,
  },
  'scheduled-task-proposal-apply': {
    kind: 'start',
    request: z.strictObject({
      ...proposalShape,
      /** The choices of the user. Each proposal type permits only some of them. */
      executor: z.string().optional(),
      model: z.string().optional(),
      start: z.string().optional(),
    }),
    response: proposalResponse,
  },
  'scheduled-task-proposal-dismiss': {
    kind: 'write',
    request: proposalRequest,
    response: proposalResponse,
  },
} as const;

export type ScheduledTaskAction = keyof typeof SCHEDULED_TASK_ACTIONS;

/** A request without `apiVersion`, which the client adds. */
export type ScheduledTaskRequest<A extends ScheduledTaskAction> = Omit<
  z.infer<(typeof SCHEDULED_TASK_ACTIONS)[A]['request']>,
  'apiVersion'
>;

export type ScheduledTaskResponse<A extends ScheduledTaskAction> = z.infer<
  (typeof SCHEDULED_TASK_ACTIONS)[A]['response']
>;

/** The body of a request on the server. */
export type ScheduledTaskRequestBody<A extends ScheduledTaskAction> = z.infer<
  (typeof SCHEDULED_TASK_ACTIONS)[A]['request']
>;

export type ApplyProposalChoices = Pick<
  ScheduledTaskRequest<'scheduled-task-proposal-apply'>,
  'executor' | 'model' | 'start'
>;
