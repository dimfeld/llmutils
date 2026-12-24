// The public settings of a project that decide which actions the web interface offers. The web
// server and `tim runner` both use this module, so it must use relative imports only.

import type { Database } from 'bun:sqlite';
import * as z from 'zod/v4';

import { DEFAULT_CHAT_EXECUTOR_OPTIONS } from '../../lib/utils/chat_executor_options.js';
import { isProofConfigured } from '../../lib/utils/proof_eligibility.js';
import { loadEffectiveConfig } from '../configLoader.js';
import {
  chatExecutorOptionSchema,
  chatPromptSchema,
  isMediaHostConfigured,
  type TimConfig,
} from '../configSchema.js';
import type { ActionLaunchSpec } from './action_spec.js';
import { assertDirectoryOfProject } from './action_validation.js';
import { resolveLaunchDirectory } from './launch_directory.js';

/** Strict, and built field by field, so that no other config value can leave a host. */
export const actionConfigSchema = z.strictObject({
  proofConfigured: z.boolean(),
  /** Artifacts can be uploaded to a media host. */
  mediaUploadConfigured: z.boolean(),
  developmentWorkflow: z.enum(['pr-based', 'trunk-based', 'squash-rebase']),
  finish: z.strictObject({
    updateDocsMode: z
      .enum(['never', 'after-iteration', 'after-completion', 'after-review', 'manual'])
      .optional(),
    applyLessons: z.boolean().optional(),
  }),
  chatExecutors: z.array(chatExecutorOptionSchema),
  prFixExecutors: z.array(chatExecutorOptionSchema),
  chatPrompts: z.array(chatPromptSchema),
  /** `githubWebhooks.reviewGuideComments`, which draft preparation needs. */
  reviewGuideComments: z.boolean(),
});
export type ActionConfig = z.infer<typeof actionConfigSchema>;

export function toActionConfig(config: TimConfig): ActionConfig {
  return {
    proofConfigured: isProofConfigured(config),
    mediaUploadConfigured: isMediaHostConfigured(config),
    developmentWorkflow: config.developmentWorkflow ?? 'pr-based',
    finish: {
      updateDocsMode: config.updateDocs?.mode,
      applyLessons: config.updateDocs?.applyLessons,
    },
    chatExecutors: config.chat ?? DEFAULT_CHAT_EXECUTOR_OPTIONS,
    prFixExecutors: config.prFix?.options ?? DEFAULT_CHAT_EXECUTOR_OPTIONS,
    chatPrompts: config.chatPrompts ?? [],
    reviewGuideComments: config.githubWebhooks?.reviewGuideComments === true,
  };
}

export type ActionConfigTarget = Pick<ActionLaunchSpec, 'repositoryId' | 'target'>;

/** Read the config of a project directory on this machine. Throws `LaunchError` for a bad directory. */
export async function loadActionConfig(
  db: Database,
  { repositoryId, target }: ActionConfigTarget
): Promise<ActionConfig> {
  const cwd = resolveLaunchDirectory(target.path);
  await assertDirectoryOfProject({ repositoryId, target }, cwd, db);
  return toActionConfig(await loadEffectiveConfig(undefined, { cwd, quiet: true }));
}
