import * as z from 'zod/v4';

/** Project setting key. The value is synced like the other project settings. */
export const CORRECT_SETTING_KEY = 'correct';

export const MAX_REFRESH_INTERVAL_DAYS = 365;

export const correctSettingSchema = z.object({
  /** Start a run automatically after this many days. Null or absent: only on demand. */
  refreshIntervalDays: z
    .number()
    .int()
    .positive()
    .max(MAX_REFRESH_INTERVAL_DAYS)
    .nullable()
    .optional(),
});

export type CorrectSetting = z.infer<typeof correctSettingSchema>;

/** Parse the stored project setting. With a missing or invalid value, there are no automatic runs. */
export function parseCorrectSetting(value: unknown): CorrectSetting {
  const result = correctSettingSchema.safeParse(value);
  return result.success ? result.data : {};
}
