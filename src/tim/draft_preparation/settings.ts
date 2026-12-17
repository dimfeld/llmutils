import * as z from 'zod/v4';

/** Project setting key. The value is synced like the other project settings. */
export const DRAFT_PREPARATION_SETTING_KEY = 'draftPreparation';

export const draftPreparationSettingSchema = z.object({
  /** Review and fix the draft PRs of an agent run when the run ends. */
  enabled: z.boolean(),
});

export type DraftPreparationSetting = z.infer<typeof draftPreparationSettingSchema>;

/** Off when the setting is missing or invalid. */
export function isDraftPreparationEnabled(value: unknown): boolean {
  const result = draftPreparationSettingSchema.safeParse(value);
  return result.success && result.data.enabled;
}
