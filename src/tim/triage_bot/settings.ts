import * as z from 'zod/v4';

import type { TimConfig } from '../configSchema.js';

/** Project setting key. The value is synced like the other project settings. */
export const TRIAGE_BOT_SETTING_KEY = 'triageBot';

export const TRIAGE_SOURCES = ['tim', 'github', 'linear', 'boardflow'] as const;
export type TriageSource = (typeof TRIAGE_SOURCES)[number];

export const triageBotSettingSchema = z.object({
  /** The sources that the bot looks at. */
  sources: z.object({
    tim: z.boolean(),
    github: z.boolean(),
    linear: z.boolean(),
    /** Optional, so that settings saved before Boardflow support still parse. */
    boardflow: z.boolean().optional(),
  }),
  /** Free-text guidance for the bot about which items to recommend. */
  guidance: z.string().max(10_000).optional(),
  /** Run the bot again automatically after this many hours. Null or absent: only on demand. */
  refreshIntervalHours: z
    .number()
    .positive()
    .max(24 * 30)
    .nullable()
    .optional(),
  /** Linear team keys, such as "ENG", to fetch issues from. Empty or absent: all teams. */
  linearTeamKeys: z.array(z.string().trim().min(1).max(20)).max(20).optional(),
});

export type TriageBotSetting = z.infer<typeof triageBotSettingSchema>;

export const DEFAULT_TRIAGE_BOT_SETTING: TriageBotSetting = {
  sources: { tim: true, github: false, linear: false, boardflow: false },
};

/** Parse the stored project setting. A missing or invalid value gives the defaults. */
export function parseTriageBotSetting(value: unknown): TriageBotSetting {
  if (value === null || value === undefined) {
    return DEFAULT_TRIAGE_BOT_SETTING;
  }
  const result = triageBotSettingSchema.safeParse(value);
  return result.success ? result.data : DEFAULT_TRIAGE_BOT_SETTING;
}

export function enabledTriageSources(setting: TriageBotSetting): TriageSource[] {
  return TRIAGE_SOURCES.filter((source) => setting.sources[source] === true);
}

export const DEFAULT_TRIAGE_BOT_EXECUTOR = 'claude-code';
export const DEFAULT_TRIAGE_BOT_MODEL = 'sonnet';

export interface TriageBotExecutorSettings {
  executor: 'codex-cli' | 'claude-code';
  model: string;
}

export function resolveTriageBotExecutorSettings(
  config: Pick<TimConfig, 'triageBot'>
): TriageBotExecutorSettings {
  return {
    executor: config.triageBot?.executor ?? DEFAULT_TRIAGE_BOT_EXECUTOR,
    model: config.triageBot?.model ?? DEFAULT_TRIAGE_BOT_MODEL,
  };
}
