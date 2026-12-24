// The typed launch specs for plan and pull request actions. A spec names the work with values that
// mean the same on each machine: it has no argv, environment values, database row ID, or server path.
// The web server and `tim runner` both use this module, so it must use relative imports only.

import path from 'node:path';
import * as z from 'zod/v4';

import { tryCanonicalizePrUrl } from '../../common/github/identifiers.js';
import { ClaudeCodeExecutorName, CodexCliExecutorName } from '../executors/schemas.js';

export const CHAT_LAUNCH_EXECUTORS = ['claude', 'codex', 'claude-code', 'codex-cli'] as const;

/** The location of the project on the host. */
export const actionLaunchTargetSchema = z.strictObject({
  path: z.string().refine((value) => path.isAbsolute(value), 'The path must be absolute'),
  projectKind: z.enum(['repository', 'directory']),
});

const modelSchema = z.string().min(1);
const titleSchema = z.string().max(200);
const initialPromptSchema = z.string().max(100_000);

export const chatOptions = {
  executor: z.enum(CHAT_LAUNCH_EXECUTORS),
  model: modelSchema.optional(),
  initialPrompt: initialPromptSchema.optional(),
  title: titleSchema.optional(),
  /** The page of the web interface to which the session page goes back. */
  returnTo: z.string().max(2000).optional(),
};

/** The pull request of a repository chat. */
export const chatPullRequestSchema = z.object({
  number: z.number().int().positive(),
  headBranch: z.string().min(1),
  url: z.string().min(1),
  title: z.string().optional(),
});
export type ChatPullRequest = z.infer<typeof chatPullRequestSchema>;

const prFixOptions = {
  /** End without user input, and record the items that need a decision of the user. */
  unattended: z.boolean(),
  stack: z.boolean().optional(),
  executor: z.enum([ClaudeCodeExecutorName, CodexCliExecutorName]).optional(),
  model: modelSchema.optional(),
};

/** An action that has only its name. */
function bareAction<T extends string>(
  type: T
): z.ZodObject<{ type: z.ZodLiteral<T> }, z.core.$strict> {
  return z.strictObject({ type: z.literal(type) });
}

export const planIdentitySchema = z.strictObject({
  planId: z.number().int().positive(),
  /** The launch host checks this against its plan data, so the format is not limited. */
  planUuid: z.string().min(1).max(100),
});

export const planActionSchema = z.discriminatedUnion('type', [
  bareAction('generate'),
  bareAction('agent'),
  /** Runs children of an epic. The plan of the spec is the epic. */
  z.strictObject({
    type: z.literal('agent-multi'),
    children: z.array(planIdentitySchema).min(1),
  }),
  z.strictObject({ type: z.literal('chat'), ...chatOptions }),
  bareAction('review'),
  bareAction('autoreview'),
  z.strictObject({ type: z.literal('review-guide'), guideOnly: z.boolean().optional() }),
  bareAction('proof'),
  bareAction('proof-fix'),
  bareAction('draft-preparation-proof'),
  bareAction('shell'),
  bareAction('rebase'),
  bareAction('merge'),
  bareAction('update-docs'),
  bareAction('pr-create'),
  bareAction('pr-split'),
  bareAction('upload-artifacts'),
  z.strictObject({ type: z.literal('pr-fix'), ...prFixOptions }),
  bareAction('ci-fix'),
]);

/**
 * One review item of `tim pr decide`. The database ID of an item is different on each machine, so
 * these values name it.
 */
export const prFixItemRefSchema = z.strictObject({
  prNumber: z.number().int().positive(),
  sourceKey: z.string().min(1).max(500),
  itemNumber: z.number().int(),
});

export const prActionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('chat'),
    ...chatOptions,
    headBranch: z.string().min(1).optional(),
    prTitle: z.string().optional(),
    /** Issue tracker URLs from the plans that are linked to the PR. */
    issueUrls: z.array(z.string()).optional(),
  }),
  z.strictObject({ type: z.literal('pr-fix'), ...prFixOptions }),
  bareAction('ci-fix'),
  z.strictObject({
    type: z.literal('decide'),
    message: z.string().max(100_000).optional(),
    /** The items in the order that the user saw. The numbers in `message` refer to this order. */
    items: z.array(prFixItemRefSchema).max(1000).optional(),
  }),
  bareAction('rebase'),
  bareAction('shell'),
  bareAction('autoreview'),
  z.strictObject({ type: z.literal('review-guide'), guideOnly: z.boolean().optional() }),
  /** The review of a draft preparation. The launch host posts nothing to GitHub. */
  z
    .strictObject({ type: z.literal('draft-review'), guide: z.boolean(), review: z.boolean() })
    .refine((value) => value.guide || value.review, 'Nothing to do'),
]);

const actionSpecFields = {
  /** A new ID for each launch of the user. Each send of the same launch has the same ID. */
  requestId: z.uuid(),
  /** The server project of the plan or the PR. */
  repositoryId: z.string().min(1),
  target: actionLaunchTargetSchema,
};

export const planActionLaunchSpecSchema = z.strictObject({
  kind: z.literal('plan-action'),
  ...actionSpecFields,
  ...planIdentitySchema.shape,
  action: planActionSchema,
});

export const prActionLaunchSpecSchema = z.strictObject({
  kind: z.literal('pr-action'),
  ...actionSpecFields,
  prUrl: z
    .string()
    .refine((value) => tryCanonicalizePrUrl(value) === value, 'Not a canonical pull request URL'),
  prNumber: z.number().int().positive(),
  action: prActionSchema,
});

export type ActionLaunchTarget = z.infer<typeof actionLaunchTargetSchema>;
export type PlanIdentity = z.infer<typeof planIdentitySchema>;
export type PlanAction = z.infer<typeof planActionSchema>;
export type PrAction = z.infer<typeof prActionSchema>;
export type PrFixItemRef = z.infer<typeof prFixItemRefSchema>;
export type PlanActionLaunchSpec = z.infer<typeof planActionLaunchSpecSchema>;
export type PrActionLaunchSpec = z.infer<typeof prActionLaunchSpecSchema>;
export type ActionLaunchSpec = PlanActionLaunchSpec | PrActionLaunchSpec;
