/**
 * The types of proposals that a scheduled task can make. Browser code imports this module, so it
 * must not import Bun, Node, or Ajv.
 */
import * as z from 'zod/v4';

import {
  BOARDFLOW_BODY_MAX_LENGTH,
  BOARDFLOW_ISSUE_CATEGORIES,
  BOARDFLOW_ISSUE_PRIORITIES,
  BOARDFLOW_TITLE_MAX_LENGTH,
} from '../../common/boardflow/issue_fields.js';
import { prioritySchema } from '../planSchema.js';
import { toPlainLine } from '../utils/markdown.js';

interface ProposalTypeDefinition<Payload> {
  /** The name of the type in the user interface. */
  label: string;
  /** The fields of the proposal, without `type`. */
  payloadSchema: z.ZodType<Payload>;
  /** Tells the agent when to use the type, and what each field contains. */
  promptDescription: string;
  example: Payload;
  /** A short text that identifies the proposal. */
  getTitle: (payload: Payload) => string;
  /** The action needs the credentials of Boardflow. */
  needsBoardflow?: boolean;
}

function defineProposalType<Payload>(
  definition: ProposalTypeDefinition<Payload>
): ProposalTypeDefinition<Payload> {
  return definition;
}

const requiredText = z.string().trim().min(1, 'This field must not be empty');
const boardflowBody = requiredText.max(BOARDFLOW_BODY_MAX_LENGTH);
const boardflowId = z.string().trim().min(1).max(64);

/** To add a type, add one entry here, and one entry in each `Record<ProposalType, ...>` map. */
export const PROPOSAL_TYPE_REGISTRY = {
  chat: defineProposalType({
    label: 'Chat',
    payloadSchema: z.strictObject({ title: requiredText, prompt: requiredText }),
    promptDescription:
      'Start a new agent session with a prompt, on the trunk branch of this project. ' +
      '`title` is a short name. `prompt` is the full instruction for the new agent. ' +
      'That agent does not know about this session, so include all the necessary context.',
    example: {
      title: 'Fix the flaky sync test',
      prompt: 'The test "syncs two nodes" in src/sync.test.ts fails sometimes. Find and fix it.',
    },
    getTitle: (payload) => payload.title,
  }),
  plan: defineProposalType({
    label: 'Plan',
    payloadSchema: z.strictObject({
      title: requiredText,
      goal: z.string().optional(),
      details: z.string().optional(),
      priority: prioritySchema.optional(),
    }),
    promptDescription:
      'Create a tim plan in this project, for work that needs more than one session. ' +
      '`title` is necessary. `goal` is one sentence with the result. `details` is Markdown with ' +
      `the context and the requirements. \`priority\` is one of: ${prioritySchema.options.join(', ')}.`,
    example: {
      title: 'Remove the old export format',
      goal: 'Only the new export format stays in the code.',
      details: 'No caller used the old format in the last release. Remove it and its tests.',
      priority: 'medium',
    },
    getTitle: (payload) => payload.title,
  }),
  boardflow_issue: defineProposalType({
    label: 'Boardflow issue',
    needsBoardflow: true,
    payloadSchema: z.strictObject({
      title: requiredText.max(BOARDFLOW_TITLE_MAX_LENGTH),
      body: boardflowBody,
      priority: z.enum(BOARDFLOW_ISSUE_PRIORITIES).optional(),
      category: z.enum(BOARDFLOW_ISSUE_CATEGORIES).optional(),
      projectId: boardflowId.optional(),
      assigneeId: boardflowId.optional(),
    }),
    promptDescription:
      'Create an issue in Boardflow, the issue tracker of the team. `body` is Markdown text. ' +
      `\`priority\` is one of ${BOARDFLOW_ISSUE_PRIORITIES.join(', ')}. ` +
      `\`category\` is one of ${BOARDFLOW_ISSUE_CATEGORIES.join(', ')}. ` +
      '`projectId` and `assigneeId` are IDs from the Boardflow lists below. ' +
      'Only `title` and `body` are required. Omit a field when you are not sure.',
    example: {
      title: 'The export stops after 100 rows',
      body: 'The CSV export has no more than 100 rows. The cause is the page limit in ...',
      priority: 'high',
      category: 'bug',
      projectId: '<project ID>',
      assigneeId: '<person ID>',
    },
    getTitle: (payload) => payload.title,
  }),
  boardflow_project_update: defineProposalType({
    label: 'Boardflow project update',
    needsBoardflow: true,
    payloadSchema: z.strictObject({
      // Optional, because the lists are sometimes not available to the agent. The user then
      // selects the project.
      projectId: boardflowId.optional(),
      body: boardflowBody,
      progress: z.number().int().min(0).max(100).optional(),
    }),
    promptDescription:
      'Post a status update of a project in Boardflow. ' +
      '`projectId` is an ID from the Boardflow list of projects below. `body` is Markdown text. ' +
      '`progress` is optional. It is the completed part of the project as an integer from 0 to 100.',
    example: {
      projectId: '<project ID>',
      body: 'The import is complete. The next step is the export.',
      progress: 60,
    },
    getTitle: ({ body }) => {
      const line = toPlainLine(body);
      return `Project update: ${line.length > 80 ? `${line.slice(0, 79)}…` : line}`;
    },
  }),
};

export type ProposalType = keyof typeof PROPOSAL_TYPE_REGISTRY;

export const PROPOSAL_TYPES = Object.keys(PROPOSAL_TYPE_REGISTRY) as ProposalType[];

export type ProposalPayload<T extends ProposalType = ProposalType> = {
  [K in ProposalType]: z.infer<(typeof PROPOSAL_TYPE_REGISTRY)[K]['payloadSchema']>;
}[T];

/** A proposal with a payload that agrees with its type. */
export type Proposal = {
  [K in ProposalType]: { type: K; payload: ProposalPayload<K> };
}[ProposalType];

export function isProposalType(value: unknown): value is ProposalType {
  return typeof value === 'string' && Object.hasOwn(PROPOSAL_TYPE_REGISTRY, value);
}

/** The definition without the connection between the type and the payload. */
export function getProposalTypeDefinition(
  type: ProposalType
): ProposalTypeDefinition<ProposalPayload> {
  return PROPOSAL_TYPE_REGISTRY[type] as unknown as ProposalTypeDefinition<ProposalPayload>;
}

export function getProposalTitle(type: ProposalType, payload: ProposalPayload): string {
  return getProposalTypeDefinition(type).getTitle(payload);
}

export type ProposalPayloadResult =
  | { ok: true; proposal: Proposal }
  | {
      ok: false;
      errors: string[];
      /** The first problem, for an editor. The field is undefined for a problem of the payload. */
      firstError: { field?: string; message: string };
    };

/** Check a payload from the agent or from an editor. */
export function parseProposalPayload(type: ProposalType, payload: unknown): ProposalPayloadResult {
  const result = getProposalTypeDefinition(type).payloadSchema.safeParse(payload);
  if (result.success) {
    return { ok: true, proposal: { type, payload: result.data } as Proposal };
  }
  const [{ path, message }] = result.error.issues;
  return {
    ok: false,
    errors: formatZodErrors(result.error),
    firstError: { field: path[0]?.toString(), message },
  };
}

/** One text for each problem, such as `title: This field must not be empty`. */
export function formatZodErrors(error: z.ZodError): string[] {
  return error.issues.map((issue) =>
    issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message
  );
}
