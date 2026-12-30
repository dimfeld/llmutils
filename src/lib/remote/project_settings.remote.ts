import { command } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod/v4';

import { getServerContext } from '#lib/server/init.js';
import { PROJECT_COLOR_PALETTE } from '#lib/stores/project.svelte.js';
import { branchPrefixSchema } from '$tim/branch_prefix.js';
import { autoRunSettingSchema } from '$tim/auto_run/settings.js';
import { draftPreparationSettingSchema } from '$tim/draft_preparation/settings.js';
import { correctSettingSchema } from '$tim/correct/settings.js';
import { triageBotSettingSchema } from '$tim/triage_bot/settings.js';
import { validateAgentModelChoice } from '$tim/agent_model_choice.js';
import {
  PROJECT_AGENT_SETTING_KEY,
  projectAgentSettingSchema,
  type ProjectAgentSetting,
} from '$tim/project_agent/settings.js';
import { getAgentConversationService } from '#lib/server/session_context.js';
import { getProjectById } from '$tim/db/project.js';
import {
  HOST_POLICY_SETTING_KEY,
  hostPolicySchema,
  validateHostPolicyForWrite,
} from '$tim/projects/host_policy.js';
import {
  TAG_HOST_RULES_SETTING_KEY,
  tagHostRulesSchema,
  validateTagHostRulesForWrite,
} from '$tim/projects/tag_host_rules.js';
import { deleteProjectSettingOperation, setProjectSettingOperation } from '$tim/sync/operations.js';
import { SyncWriteConflictError } from '$tim/sync/errors.js';
import {
  beginSyncBatch,
  getProjectUuidForId,
  writeProjectSettingDelete,
  writeProjectSettingSet,
} from '$tim/sync/write_router.js';

const settingValueSchemas: Record<string, z.ZodType> = {
  featured: z.boolean(),
  // 'auto' is not stored: send an empty string to clear the setting instead.
  sidebarVisibility: z.enum(['show', 'hide']),
  abbreviation: z.string().max(4),
  color: z.enum(PROJECT_COLOR_PALETTE),
  branchPrefix: branchPrefixSchema,
  autoRun: autoRunSettingSchema,
  triageBot: triageBotSettingSchema,
  draftPreparation: draftPreparationSettingSchema,
  correct: correctSettingSchema,
  [PROJECT_AGENT_SETTING_KEY]: projectAgentSettingSchema,
  hostPolicy: hostPolicySchema,
  [TAG_HOST_RULES_SETTING_KEY]: tagHostRulesSchema,
};

const updateSettingSchema = z.object({
  projectId: z.number().int().positive(),
  setting: z.string().min(1),
  value: z.unknown().refine((v) => v !== undefined, 'Value must not be undefined'),
  baseRevision: z.number().int().nonnegative(),
});

const updateSettingsSchema = z.object({
  projectId: z.number().int().positive(),
  settings: z.array(
    z.object({
      setting: z.string().min(1),
      value: z.unknown().refine((v) => v !== undefined, 'Value must not be undefined'),
      baseRevision: z.number().int().nonnegative(),
    })
  ),
});

type ValidatedProjectSettingUpdate = {
  setting: string;
  value: unknown;
  baseRevision: number;
  clear: boolean;
};

function validateProjectExists(
  projectId: number,
  db: Awaited<ReturnType<typeof getServerContext>>['db']
) {
  const project = getProjectById(db, projectId);
  if (!project) {
    error(404, 'Project not found');
  }
}

function validateProjectSettingUpdate(
  setting: string,
  value: unknown,
  baseRevision: number
): ValidatedProjectSettingUpdate {
  const settingSchema = settingValueSchemas[setting];
  if (!settingSchema) {
    error(400, `Unknown setting: "${setting}"`);
  }

  const normalizedValue = typeof value === 'string' ? value.trim() : value;

  if (normalizedValue === '') {
    return {
      setting,
      value: null,
      baseRevision,
      clear: true,
    };
  }

  const result = settingSchema.safeParse(normalizedValue);
  if (!result.success) {
    error(400, `Invalid value for setting "${setting}": ${result.error.message}`);
  }

  let data = result.data;
  if (setting === PROJECT_AGENT_SETTING_KEY) {
    data = checkProjectAgentModel(data as ProjectAgentSetting);
  }

  return {
    setting,
    // Sync operations accept only plain JSON values. A parsed object can still have keys with
    // `undefined` values (remote commands keep them), so convert it to plain JSON here.
    value: JSON.parse(JSON.stringify(data)) as unknown,
    baseRevision,
    clear: false,
  };
}

/** Only a write checks the model, so that a stored value stays readable. */
function checkProjectAgentModel(setting: ProjectAgentSetting): ProjectAgentSetting {
  try {
    const { provider, model } = validateAgentModelChoice({
      provider: setting.provider ?? 'codex',
      model: setting.model ?? null,
    });
    return { ...setting, provider, model };
  } catch (caughtError) {
    error(400, (caughtError as Error).message);
  }
}

/** Stop or update the project agents now. The command does not wait for process ends. */
function applyProjectAgentSetting(settings: string[]): void {
  if (settings.includes(PROJECT_AGENT_SETTING_KEY)) getAgentConversationService()?.reconcile();
}

/**
 * Checks the settings that refer to hosts, and changes an empty value to a delete. Call it before a
 * write starts, so an invalid host cannot leave partial setting writes behind.
 */
function checkHostSettingUpdate(
  db: Awaited<ReturnType<typeof getServerContext>>['db'],
  update: ValidatedProjectSettingUpdate
): void {
  if (update.clear) return;
  try {
    if (update.setting === HOST_POLICY_SETTING_KEY) {
      const policy = update.value as z.infer<typeof hostPolicySchema>;
      validateHostPolicyForWrite(db, policy);
      if (policy.mode === 'any') update.clear = true;
    } else if (update.setting === TAG_HOST_RULES_SETTING_KEY) {
      const rules = update.value as z.infer<typeof tagHostRulesSchema>;
      validateTagHostRulesForWrite(db, rules);
      if (rules.length === 0) update.clear = true;
    }
  } catch (caughtError) {
    error(400, (caughtError as Error).message);
  }
}

/** Shows the message of a conflict in the UI. SvelteKit hides the message of other errors. */
function throwSettingWriteError(caughtError: unknown): never {
  if (caughtError instanceof SyncWriteConflictError) {
    error(409, caughtError.message);
  }
  throw caughtError;
}

export const updateProjectSetting = command(
  updateSettingSchema,
  async ({ projectId, setting, value, baseRevision }) => {
    const { db, config } = await getServerContext();

    validateProjectExists(projectId, db);
    const validatedUpdate = validateProjectSettingUpdate(setting, value, baseRevision);
    checkHostSettingUpdate(db, validatedUpdate);

    try {
      if (validatedUpdate.clear) {
        await writeProjectSettingDelete(
          db,
          config,
          projectId,
          validatedUpdate.setting,
          validatedUpdate.baseRevision
        );
      } else {
        await writeProjectSettingSet(
          db,
          config,
          projectId,
          validatedUpdate.setting,
          validatedUpdate.value,
          validatedUpdate.baseRevision
        );
      }
    } catch (caughtError) {
      throwSettingWriteError(caughtError);
    }
    applyProjectAgentSetting([setting]);
  }
);

export const updateProjectSettings = command(
  updateSettingsSchema,
  async ({ projectId, settings }) => {
    const { db, config } = await getServerContext();

    validateProjectExists(projectId, db);

    const validatedUpdates = settings.map(({ setting, value, baseRevision }) =>
      validateProjectSettingUpdate(setting, value, baseRevision)
    );
    for (const update of validatedUpdates) checkHostSettingUpdate(db, update);

    const projectUuid = getProjectUuidForId(db, projectId);
    const batch = await beginSyncBatch(db, config, {
      reason: 'project_settings_update',
    });
    for (const nextSetting of validatedUpdates) {
      if (nextSetting.clear) {
        batch.add((options) =>
          deleteProjectSettingOperation(
            {
              projectUuid,
              setting: nextSetting.setting,
              baseRevision: nextSetting.baseRevision,
            },
            options
          )
        );
        continue;
      }

      batch.add((options) =>
        setProjectSettingOperation(
          {
            projectUuid,
            setting: nextSetting.setting,
            value: nextSetting.value,
            baseRevision: nextSetting.baseRevision,
          },
          options
        )
      );
    }

    try {
      await batch.commit();
    } catch (caughtError) {
      throwSettingWriteError(caughtError);
    }
    applyProjectAgentSetting(settings.map(({ setting }) => setting));
  }
);
