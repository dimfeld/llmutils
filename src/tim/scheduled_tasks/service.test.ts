import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '../db/database.js';
import { getOrCreateProject } from '../db/project.js';
import {
  failScheduledTaskRun,
  getScheduledTask,
  heartbeatScheduledTaskRun,
  listScheduledTasks,
  startScheduledTaskRun,
} from '../db/scheduled_task.js';
import {
  addScheduledTask,
  changeScheduledTask,
  removeScheduledTask,
  setScheduledTaskEnabled,
  type ScheduledTaskSettings,
} from './service.js';

const NOW = new Date('2026-12-20T10:00:00Z');
const LATER = new Date('2026-12-25T10:00:00Z');
const REQUIRED = { name: 'Check', prompt: 'Check it', cron: '0 9 * * *', timezone: 'UTC' };

describe('scheduled task service', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
  });

  afterEach(() => {
    db.close(false);
  });

  test('creates a scheduled task with the defaults', () => {
    expect(
      addScheduledTask(db, projectId, { ...REQUIRED, name: ' Check ' }, { now: NOW })
    ).toMatchObject({
      name: 'Check',
      output_schema: null,
      proposal_types: [],
      notify_when_empty: false,
      result_command: null,
      result_command_mode: 'automatic',
      executor: 'claude-code',
      model: 'opus',
      enabled: true,
      next_run_at: '2026-12-21T09:00:00.000Z',
    });
  });

  test('creates a disabled scheduled task without a next time', () => {
    const created = addScheduledTask(db, projectId, { ...REQUIRED, enabled: false }, { now: NOW });
    expect(created).toMatchObject({ enabled: false, next_run_at: null });
  });

  test.each<[keyof ScheduledTaskSettings, unknown, string]>([
    ['name', ' ', 'The name must not be empty'],
    ['prompt', '\n', 'The prompt must not be empty'],
    ['cron', 'daily', 'Invalid cron expression "daily"'],
    ['cron', '0 0 31 2 *', 'never occurs'],
    ['timezone', 'Mars/Base', 'Unknown time zone: Mars/Base'],
    ['timezone', '', 'A time zone is necessary'],
    ['outputSchema', { type: 'numeric' }, 'The output schema is not valid'],
    ['outputSchema', 'text', 'must be a JSON object'],
    ['proposalTypes', ['chat', 'email'], 'Unknown proposal type: email'],
    ['resultCommandMode', 'later', 'Unknown result command mode: later'],
    ['executor', 'other', 'Unknown executor: other'],
  ])('refuses the %s %j, and stores nothing', (field, value, message) => {
    const error = expect.objectContaining({ field, message: expect.stringContaining(message) });
    expect(() =>
      addScheduledTask(db, projectId, { ...REQUIRED, [field]: value }, { now: NOW })
    ).toThrow(error);
    expect(listScheduledTasks(db, projectId)).toEqual([]);

    const current = addScheduledTask(db, projectId, { ...REQUIRED, enabled: false }, { now: NOW });
    expect(() => changeScheduledTask(db, current.id, { [field]: value }, { now: NOW })).toThrow(
      error
    );
    expect(getScheduledTask(db, current.id)).toEqual(current);
  });

  test('calculates the next time again only for the schedule, the zone, and the state', () => {
    const { id, next_run_at: due } = addScheduledTask(db, projectId, REQUIRED, { now: NOW });
    const change = (settings: Partial<ScheduledTaskSettings>): string | null =>
      changeScheduledTask(db, id, settings, { now: LATER }).next_run_at;

    expect(change({ prompt: 'Other', name: 'Other', model: 'sonnet' })).toBe(due);
    // Equal values are not a change.
    expect(change({ cron: REQUIRED.cron, timezone: REQUIRED.timezone, enabled: true })).toBe(due);
    expect(change({ cron: '0 12 * * *' })).toBe('2026-12-25T12:00:00.000Z');
    expect(change({ timezone: 'America/New_York' })).toBe('2026-12-25T17:00:00.000Z');
    expect(setScheduledTaskEnabled(db, id, false, LATER).next_run_at).toBeNull();
    expect(change({ cron: '0 9 * * *' })).toBeNull();
    expect(setScheduledTaskEnabled(db, id, true, LATER).next_run_at).toBe(
      '2026-12-25T14:00:00.000Z'
    );
  });

  test('gives a new executor its own default model', () => {
    const codex = addScheduledTask(
      db,
      projectId,
      { ...REQUIRED, executor: 'codex-cli' },
      { now: NOW }
    );
    expect(codex.model).toBeNull();
    expect(changeScheduledTask(db, codex.id, { executor: 'claude-code' }).model).toBe('opus');
    expect(changeScheduledTask(db, codex.id, { executor: 'codex-cli' }).model).toBeNull();
    expect(
      changeScheduledTask(db, codex.id, { executor: 'claude-code', model: 'sonnet' }).model
    ).toBe('sonnet');
    expect(changeScheduledTask(db, codex.id, { executor: 'claude-code' }).model).toBe('sonnet');
  });

  test('removes optional values', () => {
    const { id } = addScheduledTask(
      db,
      projectId,
      { ...REQUIRED, outputSchema: {}, proposalTypes: ['chat', 'chat'], resultCommand: 'cat' },
      { now: NOW }
    );
    expect(getScheduledTask(db, id)?.proposal_types).toEqual(['chat']);
    expect(
      changeScheduledTask(db, id, {
        outputSchema: null,
        proposalTypes: [],
        resultCommand: ' ',
        model: null,
      })
    ).toMatchObject({ output_schema: null, proposal_types: [], result_command: null, model: null });
  });

  test('a new Boardflow type needs credentials, but a type that is there can stay', () => {
    const settings = { ...REQUIRED, proposalTypes: ['chat', 'boardflow_issue'] };
    const refused = expect.objectContaining({
      field: 'proposalTypes',
      message: expect.stringContaining('Boardflow has no credentials'),
    });
    expect(() => addScheduledTask(db, projectId, settings)).toThrow(refused);
    expect(listScheduledTasks(db, projectId)).toEqual([]);

    const { id } = addScheduledTask(db, projectId, settings, { hasBoardflow: true });
    const { proposalTypes } = settings;
    expect(changeScheduledTask(db, id, { name: 'New', proposalTypes })).toMatchObject({
      name: 'New',
      proposal_types: proposalTypes,
    });
    expect(() =>
      changeScheduledTask(db, id, { proposalTypes: ['boardflow_project_update'] })
    ).toThrow(refused);
  });

  test('does not delete a scheduled task with an active run', () => {
    const { id } = addScheduledTask(db, projectId, REQUIRED, { now: NOW });
    const other = addScheduledTask(db, projectId, { ...REQUIRED, name: 'Other' }, { now: NOW });
    const started = startScheduledTaskRun(db, { scheduledTaskId: id, reason: 'manual' });
    const run = (started as { run: { id: number } }).run;

    expect(() => removeScheduledTask(db, id)).toThrow('"Check" has an active run');
    expect(getScheduledTask(db, id)).not.toBeNull();
    // The run belongs to a different scheduled task.
    removeScheduledTask(db, other.id);

    failScheduledTaskRun(db, run.id, { error: 'x' });
    removeScheduledTask(db, id);
    expect(listScheduledTasks(db, projectId)).toEqual([]);
    expect(() => removeScheduledTask(db, id)).toThrow(`Scheduled task ${id} not found`);
    expect(() => changeScheduledTask(db, id, { name: 'x' })).toThrow('not found');
  });

  test('deletes a scheduled task when the process of its run is dead', () => {
    const { id } = addScheduledTask(db, projectId, REQUIRED, { now: NOW });
    startScheduledTaskRun(db, { scheduledTaskId: id, reason: 'manual' });
    heartbeatScheduledTaskRun(db, 1);
    removeScheduledTask(db, id, new Date(Date.now() + 60 * 60 * 1000));
    expect(getScheduledTask(db, id)).toBeNull();
  });
});
