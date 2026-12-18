import type { Database } from 'bun:sqlite';

import { getProject, getProjectById } from '../db/project.js';
import type { TimConfig } from '../configSchema.js';
import { DEFAULT_SHEPHERD_BOT_MODEL } from '../shepherd_bot/settings.js';

export const DEFAULT_BOARDFLOW_INBOX_POLL_SECONDS = 120;
export const DEFAULT_BOARDFLOW_INBOX_EXECUTOR = 'codex-cli';
export const DEFAULT_BOARDFLOW_INBOX_CHAT_EXECUTOR = 'claude-code';

export interface BoardflowInboxSettings {
  project: number | string;
  pollIntervalMs: number;
  /** Start a preparation for each new conversation. When false, only the user starts one. */
  prepare: boolean;
  executor: 'codex-cli' | 'claude-code';
  /** Undefined means the executor's default model. */
  model: string | undefined;
  autoStartChatForMentions: boolean;
  chatExecutor: 'claude-code' | 'codex-cli';
}

/** The inbox settings with defaults, or null when the inbox is not configured. */
export function resolveBoardflowInboxSettings(
  config: Pick<TimConfig, 'boardflowInbox'>
): BoardflowInboxSettings | null {
  const inbox = config.boardflowInbox;
  if (!inbox) {
    return null;
  }
  const executor = inbox.executor ?? DEFAULT_BOARDFLOW_INBOX_EXECUTOR;
  return {
    project: inbox.project,
    pollIntervalMs: (inbox.pollIntervalSeconds ?? DEFAULT_BOARDFLOW_INBOX_POLL_SECONDS) * 1000,
    prepare: inbox.prepare ?? false,
    executor,
    // The shepherd bot default is a Codex model, so use it only for Codex.
    model: inbox.model ?? (executor === 'codex-cli' ? DEFAULT_SHEPHERD_BOT_MODEL : undefined),
    autoStartChatForMentions: inbox.autoStartChatForMentions ?? false,
    chatExecutor: inbox.chatExecutor ?? DEFAULT_BOARDFLOW_INBOX_CHAT_EXECUTOR,
  };
}

export const DEFAULT_BOARDFLOW_KB_EXECUTOR = 'claude-code';
export const DEFAULT_BOARDFLOW_KB_CLAUDE_MODEL = 'opus';

/** The executor and model of the KB integration runs, with defaults. */
export function resolveBoardflowKbSettings(config: Pick<TimConfig, 'boardflowDelegation'>): {
  executor: 'claude-code' | 'codex-cli';
  /** Undefined means the executor's default model. */
  model: string | undefined;
} {
  const settings = config.boardflowDelegation?.kbIntegration;
  const executor = settings?.executor ?? DEFAULT_BOARDFLOW_KB_EXECUTOR;
  return {
    executor,
    model:
      settings?.model ??
      (executor === 'claude-code' ? DEFAULT_BOARDFLOW_KB_CLAUDE_MODEL : undefined),
  };
}

/** The ID of the tim project that handles the inbox, or null when it does not exist. */
export function resolveBoardflowInboxProjectId(
  db: Database,
  project: number | string
): number | null {
  if (typeof project === 'number') {
    return getProjectById(db, project)?.id ?? null;
  }
  if (/^\d+$/.test(project)) {
    return getProjectById(db, Number(project))?.id ?? null;
  }
  return getProject(db, project)?.id ?? null;
}

/** The ID of the tim project that handles delegations, or null when none is configured. */
export function resolveBoardflowDelegationProjectId(
  db: Database,
  config: Pick<TimConfig, 'boardflowDelegation' | 'boardflowInbox'>
): number | null {
  const project = config.boardflowDelegation?.project ?? config.boardflowInbox?.project;
  return project === undefined ? null : resolveBoardflowInboxProjectId(db, project);
}
