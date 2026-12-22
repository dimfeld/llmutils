export const SLACK_PROJECT_SETTING_KEY = 'slack';

export interface SlackProjectSetting {
  enabled?: boolean;
  workspace?: string;
  channel?: string;
  dailyDigest?: boolean;
}

export function parseSlackProjectSetting(value: unknown): SlackProjectSetting | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  // Leave out absent fields. A project setting must be valid JSON, so `undefined` cannot be written.
  const record = value as Record<string, unknown>;
  return {
    ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
    ...(typeof record.workspace === 'string' ? { workspace: record.workspace } : {}),
    ...(typeof record.channel === 'string' ? { channel: record.channel } : {}),
    ...(typeof record.dailyDigest === 'boolean' ? { dailyDigest: record.dailyDigest } : {}),
  };
}
