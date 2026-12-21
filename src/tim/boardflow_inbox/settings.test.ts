import { describe, expect, test } from 'vitest';

import { openDatabase } from '../db/database.js';
import { getOrCreateProject } from '../db/project.js';
import { DEFAULT_SHEPHERD_BOT_MODEL } from '../shepherd_bot/settings.js';
import {
  resolveBoardflowInboxProjectId,
  resolveBoardflowInboxSettings,
  resolveBoardflowKbSettings,
} from './settings.js';

describe('resolveBoardflowKbSettings', () => {
  test('uses Claude Opus by default, and not for Codex', () => {
    expect(resolveBoardflowKbSettings({})).toEqual({ executor: 'claude-code', model: 'opus' });
    expect(
      resolveBoardflowKbSettings({
        boardflowDelegation: { kbIntegration: { executor: 'codex-cli' } },
      })
    ).toEqual({ executor: 'codex-cli', model: undefined });
    expect(
      resolveBoardflowKbSettings({ boardflowDelegation: { kbIntegration: { model: 'sonnet' } } })
    ).toEqual({ executor: 'claude-code', model: 'sonnet' });
  });
});

describe('resolveBoardflowInboxSettings', () => {
  test('returns null when the inbox is not configured', () => {
    expect(resolveBoardflowInboxSettings({})).toBeNull();
  });

  test('applies the defaults', () => {
    expect(resolveBoardflowInboxSettings({ boardflowInbox: { project: 3 } })).toEqual({
      project: 3,
      pollIntervalMs: 120_000,
      prepare: false,
      executor: 'codex-cli',
      model: DEFAULT_SHEPHERD_BOT_MODEL,
      autoStartChatForMentions: false,
      chatExecutor: 'claude-code',
    });
  });

  test('does not use the Codex default model for Claude', () => {
    const settings = resolveBoardflowInboxSettings({
      boardflowInbox: { project: 3, executor: 'claude-code', pollIntervalSeconds: 60 },
    });
    expect(settings?.model).toBeUndefined();
    expect(settings?.pollIntervalMs).toBe(60_000);
  });
});

describe('resolveBoardflowInboxProjectId', () => {
  test('accepts a project ID or a repository ID', () => {
    const db = openDatabase(':memory:');
    const project = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' });
    expect(resolveBoardflowInboxProjectId(db, project.id)).toBe(project.id);
    expect(resolveBoardflowInboxProjectId(db, String(project.id))).toBe(project.id);
    expect(resolveBoardflowInboxProjectId(db, 'github.com__owner__repo')).toBe(project.id);
    expect(resolveBoardflowInboxProjectId(db, 'github.com__owner__other')).toBeNull();
    expect(resolveBoardflowInboxProjectId(db, 999)).toBeNull();
  });
});
