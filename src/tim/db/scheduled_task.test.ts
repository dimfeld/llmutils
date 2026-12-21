import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { Proposal } from '../scheduled_tasks/proposals.js';
import { openDatabase } from './database.js';
import { dismissInboxItem, listRecentInboxItems, upsertInboxItem } from './inbox_item.js';
import { getOrCreateProject } from './project.js';
import {
  applyScheduledTaskProposal,
  claimScheduledTaskProposal,
  completeScheduledTaskRun,
  createScheduledTask,
  deleteOldScheduledTaskRuns,
  deleteScheduledTask,
  dismissScheduledTaskProposal,
  editScheduledTaskProposal,
  failScheduledTaskRun,
  getActiveScheduledTaskRun,
  getLastCompletedScheduledTaskRun,
  getScheduledTask,
  getScheduledTaskProposal,
  getScheduledTaskRun,
  heartbeatScheduledTaskRun,
  interruptScheduledTaskRun,
  listDueScheduledTasks,
  listEarlierScheduledTaskProposals,
  listUndecidedScheduledTaskProposals,
  listRunningScheduledTaskRuns,
  listScheduledTaskRunProposals,
  listScheduledTaskRuns,
  listScheduledTasks,
  returnScheduledTaskProposal,
  returnStuckScheduledTaskProposals,
  startScheduledTaskRun,
  updateScheduledTask,
  upsertScheduledTaskInboxItem,
  type ScheduledTaskInput,
  type ScheduledTaskRunRow,
} from './scheduled_task.js';

const CHAT: Proposal = { type: 'chat', payload: { title: 'Fix it', prompt: 'Fix the test' } };
const PLAN: Proposal = { type: 'plan', payload: { title: 'Plan it', goal: 'A goal' } };

function input(overrides: Partial<ScheduledTaskInput> = {}): ScheduledTaskInput {
  return {
    name: 'Daily check',
    prompt: 'Check the project',
    cron: '0 9 * * *',
    timezone: 'UTC',
    outputSchema: { type: 'object' },
    proposalTypes: ['chat', 'plan'],
    notifyWhenEmpty: true,
    resultCommand: 'cat',
    resultCommandMode: 'manual',
    executor: 'claude-code',
    model: 'opus',
    enabled: true,
    nextRunAt: new Date('2026-12-20T09:00:00Z'),
    ...overrides,
  };
}

describe('scheduled task DB', () => {
  let db: Database;
  let projectId: number;
  let otherProjectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    otherProjectId = getOrCreateProject(db, 'github.com__other__repo', { origin: 'created' }).id;
  });

  afterEach(() => {
    db.close(false);
  });

  test('a run stores its runner host, and a run on the server has none', () => {
    const { id } = createScheduledTask(db, projectId, input());
    const other = createScheduledTask(db, otherProjectId, input());
    const started = startScheduledTaskRun(db, {
      scheduledTaskId: id,
      reason: 'manual',
      hostId: 'laptop',
    });
    expect(started).toMatchObject({ status: 'started', run: { host_id: 'laptop', pid: null } });
    const run = start(other.id);
    expect(getActiveScheduledTaskRun(db, projectId)?.host_id).toBe('laptop');
    expect(getScheduledTaskRun(db, run.id)?.host_id).toBeNull();
  });

  function start(scheduledTaskId: number): ScheduledTaskRunRow {
    const result = startScheduledTaskRun(db, { scheduledTaskId, reason: 'schedule' });
    expect(result.status).toBe('started');
    return (result as { run: ScheduledTaskRunRow }).run;
  }

  /** Make a completed run, and return the IDs of its proposals. */
  function completeRun(scheduledTaskId: number, proposals: Proposal[]): number[] {
    const run = start(scheduledTaskId);
    completeScheduledTaskRun(db, run.id, { summary: 'Done', nothingToReport: false, proposals });
    return listScheduledTaskRunProposals(db, run.id).map(({ id }) => id);
  }

  describe('definitions', () => {
    test('creates, changes, lists, and deletes a scheduled task', () => {
      const created = createScheduledTask(db, projectId, input());
      expect(created).toMatchObject({
        project_id: projectId,
        name: 'Daily check',
        output_schema: { type: 'object' },
        proposal_types: ['chat', 'plan'],
        notify_when_empty: true,
        result_command_mode: 'manual',
        enabled: true,
        next_run_at: '2026-12-20T09:00:00.000Z',
      });

      const updated = updateScheduledTask(db, created.id, {
        name: 'New name',
        outputSchema: null,
        enabled: false,
        nextRunAt: null,
      });
      expect(updated).toMatchObject({
        name: 'New name',
        prompt: 'Check the project',
        output_schema: null,
        enabled: false,
        next_run_at: null,
      });
      expect(getScheduledTask(db, created.id)).toEqual(updated);
      expect(updateScheduledTask(db, 999, { name: 'x' })).toBeNull();

      createScheduledTask(db, otherProjectId, input());
      expect(listScheduledTasks(db, projectId)).toEqual([updated]);
      expect(deleteScheduledTask(db, created.id)).toBe(true);
      expect(deleteScheduledTask(db, created.id)).toBe(false);
      expect(listScheduledTasks(db, projectId)).toEqual([]);
    });

    test('deletes the runs, the proposals, and the inbox items with the scheduled task', () => {
      const { id } = createScheduledTask(db, projectId, input());
      const run = start(id);
      completeScheduledTaskRun(db, run.id, {
        summary: 'Done',
        nothingToReport: false,
        proposals: [CHAT],
        inboxItem: { title: 'Daily check', summary: 'Done' },
      });
      const other = upsertInboxItem(db, { projectId, kind: 'correct_report' });

      expect(deleteScheduledTask(db, id)).toBe(true);
      expect(getScheduledTaskRun(db, run.id)).toBeNull();
      expect(listUndecidedScheduledTaskProposals(db, 'all')).toEqual([]);
      expect(listRecentInboxItems(db, { projectId }).map((item) => item.id)).toEqual([other.id]);
    });

    test('lists only the enabled scheduled tasks that are due, longest wait first', () => {
      const now = new Date('2026-12-20T09:00:00Z');
      const exact = createScheduledTask(db, projectId, input({ nextRunAt: now }));
      const late = createScheduledTask(
        db,
        otherProjectId,
        input({ nextRunAt: new Date('2026-12-18T09:00:00Z') })
      );
      createScheduledTask(db, projectId, input({ nextRunAt: new Date('2026-12-20T09:00:01Z') }));
      createScheduledTask(db, projectId, input({ enabled: false }));
      createScheduledTask(db, projectId, input({ nextRunAt: null }));

      expect(listDueScheduledTasks(db, now).map(({ id }) => id)).toEqual([late.id, exact.id]);
    });
  });

  describe('runs', () => {
    test('permits one active run for each project, and stores the next time with the run', () => {
      const first = createScheduledTask(db, projectId, input());
      const second = createScheduledTask(db, projectId, input({ name: 'Second' }));
      const other = createScheduledTask(db, otherProjectId, input());
      const nextRunAt = new Date('2026-12-21T09:00:00Z');

      const started = startScheduledTaskRun(db, {
        scheduledTaskId: first.id,
        reason: 'schedule',
        nextRunAt,
      });
      expect(started).toMatchObject({
        status: 'started',
        run: { status: 'running', reason: 'schedule' },
      });
      expect(getScheduledTask(db, first.id)?.next_run_at).toBe(nextRunAt.toISOString());

      const run = getActiveScheduledTaskRun(db, projectId)!;
      expect(
        startScheduledTaskRun(db, { scheduledTaskId: second.id, reason: 'manual', nextRunAt })
      ).toEqual({ status: 'run_active', activeRun: run });
      expect(getScheduledTask(db, second.id)?.next_run_at).toBe(second.next_run_at);

      const otherRun = start(other.id);
      expect(listRunningScheduledTaskRuns(db)).toEqual([run, otherRun]);

      failScheduledTaskRun(db, run.id, { error: 'x' });
      start(second.id);
      expect(getScheduledTask(db, second.id)?.next_run_at).toBe(second.next_run_at);
      expect(() => startScheduledTaskRun(db, { scheduledTaskId: 999, reason: 'manual' })).toThrow(
        'does not exist'
      );
    });

    test('keeps a copy of the settings when the scheduled task changes', () => {
      const { id } = createScheduledTask(db, projectId, input());
      const run = start(id);
      updateScheduledTask(db, id, {
        prompt: 'Other',
        outputSchema: null,
        proposalTypes: [],
        notifyWhenEmpty: false,
        resultCommand: null,
        resultCommandMode: 'automatic',
        executor: 'codex-cli',
        model: null,
      });
      expect(getScheduledTaskRun(db, run.id)).toMatchObject({
        prompt: 'Check the project',
        output_schema: { type: 'object' },
        proposal_types: ['chat', 'plan'],
        notify_when_empty: true,
        result_command: 'cat',
        result_command_mode: 'manual',
        executor: 'claude-code',
        model: 'opus',
      });
    });

    test('stores the process ID with a heartbeat', () => {
      const run = start(createScheduledTask(db, projectId, input()).id);
      db.run("UPDATE scheduled_task_run SET heartbeat_at = '2020-01-01T00:00:00.000Z'");
      heartbeatScheduledTaskRun(db, run.id, 123);
      heartbeatScheduledTaskRun(db, run.id);
      const updated = getScheduledTaskRun(db, run.id)!;
      expect(updated.pid).toBe(123);
      expect(updated.heartbeat_at >= run.started_at).toBe(true);
    });

    test('completes a run with its proposals and its inbox item', () => {
      const run = start(createScheduledTask(db, projectId, input()).id);
      expect(
        completeScheduledTaskRun(db, run.id, {
          summary: 'Found 2 things',
          nothingToReport: false,
          proposals: [CHAT, PLAN],
          data: { count: 2 },
          inboxItem: { title: 'Daily check', summary: '2 proposals' },
        })
      ).toBe(true);

      expect(getScheduledTaskRun(db, run.id)).toMatchObject({
        status: 'completed',
        summary: 'Found 2 things',
        nothing_to_report: false,
        data: { count: 2 },
        finished_at: expect.any(String),
      });
      expect(listScheduledTaskRunProposals(db, run.id)).toMatchObject([
        { project_id: projectId, type: 'chat', original_payload: CHAT.payload, state: 'pending' },
        { project_id: projectId, type: 'plan', original_payload: PLAN.payload, state: 'pending' },
      ]);
      expect(listRecentInboxItems(db, { projectId })).toMatchObject([
        {
          kind: 'scheduled_task_result',
          dedupe_key: `scheduled_task_result:${run.id}`,
          pr_title: 'Daily check',
          summary: '2 proposals',
        },
      ]);
    });

    test.each([
      ['failed', failScheduledTaskRun],
      ['interrupted', interruptScheduledTaskRun],
    ] as const)('ends a run as %s with an inbox item', (status, end) => {
      const run = start(createScheduledTask(db, projectId, input()).id);
      const inboxItem = { title: 'Daily check', summary: 'It stopped' };
      expect(end(db, run.id, { error: 'It stopped', inboxItem })).toBe(true);
      expect(getScheduledTaskRun(db, run.id)).toMatchObject({ status, error: 'It stopped' });
      expect(listRecentInboxItems(db, { projectId })).toHaveLength(1);
    });

    test('does not change a run that had already ended', () => {
      const run = start(createScheduledTask(db, projectId, input()).id);
      const inboxItem = { title: 'Daily check', summary: null };
      interruptScheduledTaskRun(db, run.id, { error: 'Dead' });
      const ended = getScheduledTaskRun(db, run.id);

      expect(
        completeScheduledTaskRun(db, run.id, {
          summary: 'Late',
          nothingToReport: false,
          proposals: [CHAT],
          inboxItem,
        })
      ).toBe(false);
      expect(failScheduledTaskRun(db, run.id, { error: 'Late', inboxItem })).toBe(false);
      expect(interruptScheduledTaskRun(db, run.id, { error: 'Late', inboxItem })).toBe(false);
      expect(getScheduledTaskRun(db, run.id)).toEqual(ended);
      expect(listScheduledTaskRunProposals(db, run.id)).toEqual([]);
      expect(listRecentInboxItems(db, { projectId })).toEqual([]);
    });

    test('lists the runs newest first, and finds the last completed run', () => {
      const { id } = createScheduledTask(db, projectId, input());
      expect(getLastCompletedScheduledTaskRun(db, id)).toBeNull();
      completeRun(id, []);
      const completed = getLastCompletedScheduledTaskRun(db, id)!;
      const failed = start(id);
      failScheduledTaskRun(db, failed.id, { error: 'x' });

      expect(getLastCompletedScheduledTaskRun(db, id)).toEqual(completed);
      expect(listScheduledTaskRuns(db, id).map((run) => run.id)).toEqual([failed.id, completed.id]);
      expect(listScheduledTaskRuns(db, id, 1).map((run) => run.id)).toEqual([failed.id]);
    });
  });

  describe('proposals', () => {
    let scheduledTaskId: number;

    beforeEach(() => {
      scheduledTaskId = createScheduledTask(db, projectId, input()).id;
    });

    test('is claimed only once, and then applied', () => {
      const [id] = completeRun(scheduledTaskId, [CHAT]);
      expect(claimScheduledTaskProposal(db, id)).toMatchObject({
        status: 'claimed',
        proposal: { state: 'applying', claimed_at: expect.any(String) },
      });
      expect(claimScheduledTaskProposal(db, id).status).toBe('applying');
      expect(dismissScheduledTaskProposal(db, id)).toBe(false);
      expect(editScheduledTaskProposal(db, id, CHAT.payload)).toBe(false);

      const result = { label: 'Plan 12', href: '/projects/1/plans/x' };
      expect(applyScheduledTaskProposal(db, id, result, 'The start failed')).toBe(true);
      expect(applyScheduledTaskProposal(db, id, result)).toBe(false);
      expect(claimScheduledTaskProposal(db, id)).toMatchObject({
        status: 'applied',
        proposal: { result, error: 'The start failed', decided_at: expect.any(String) },
      });
      expect(claimScheduledTaskProposal(db, 999)).toEqual({ status: 'not_found' });
    });

    test('keeps the edits and the original payload after a failed action', () => {
      const [id] = completeRun(scheduledTaskId, [CHAT]);
      const edited = { title: 'Fix it', prompt: 'Fix it now' };
      expect(applyScheduledTaskProposal(db, id, { label: 'x', href: null })).toBe(false);
      expect(editScheduledTaskProposal(db, id, edited)).toBe(true);
      claimScheduledTaskProposal(db, id);
      expect(returnScheduledTaskProposal(db, id, 'No workspace')).toBe(true);
      expect(returnScheduledTaskProposal(db, id, 'Again')).toBe(false);
      expect(getScheduledTaskProposal(db, id)).toMatchObject({
        state: 'pending',
        original_payload: CHAT.payload,
        edited_payload: edited,
        error: 'No workspace',
        claimed_at: null,
      });
      expect(claimScheduledTaskProposal(db, id)).toMatchObject({
        status: 'claimed',
        proposal: { error: null },
      });
    });

    test('stores the edits in the same step as the claim', () => {
      const [id] = completeRun(scheduledTaskId, [CHAT]);
      const edited = { title: 'Fix it', prompt: 'Fix it now' };
      const claim = claimScheduledTaskProposal(db, id, edited);
      expect(claim).toMatchObject({ status: 'claimed', proposal: { edited_payload: edited } });
      // A claim that is refused changes nothing.
      claimScheduledTaskProposal(db, id, CHAT.payload as never);
      expect(getScheduledTaskProposal(db, id)?.edited_payload).toEqual(edited);

      returnScheduledTaskProposal(db, id, 'x');
      claimScheduledTaskProposal(db, id, null);
      expect(getScheduledTaskProposal(db, id)?.edited_payload).toBeNull();
    });

    test('dismisses only a pending proposal', () => {
      const [id, other] = completeRun(scheduledTaskId, [CHAT, PLAN]);
      expect(dismissScheduledTaskProposal(db, id)).toBe(true);
      expect(dismissScheduledTaskProposal(db, id)).toBe(false);
      expect(claimScheduledTaskProposal(db, id).status).toBe('dismissed');
      expect(listUndecidedScheduledTaskProposals(db, projectId).map((item) => item.id)).toEqual([
        other,
      ]);
    });

    test('returns only the proposals whose action started before the given time', () => {
      const [stuck, recent] = completeRun(scheduledTaskId, [CHAT, PLAN]);
      claimScheduledTaskProposal(db, stuck);
      claimScheduledTaskProposal(db, recent);
      db.run('UPDATE scheduled_task_proposal SET claimed_at = ? WHERE id = ?', [
        '2026-01-01T00:00:00.000Z',
        stuck,
      ]);
      const returned = returnStuckScheduledTaskProposals(
        db,
        new Date('2026-01-01T00:05:00Z'),
        'The action possibly occurred'
      );
      expect(returned).toMatchObject([
        { id: stuck, state: 'pending', error: 'The action possibly occurred' },
      ]);
      expect(getScheduledTaskProposal(db, recent)?.state).toBe('applying');
    });

    test('lists the undecided proposals by project', () => {
      const first = completeRun(scheduledTaskId, [CHAT, PLAN]);
      claimScheduledTaskProposal(db, first[0]);
      const other = completeRun(createScheduledTask(db, otherProjectId, input()).id, [CHAT]);
      expect(listUndecidedScheduledTaskProposals(db, projectId).map(({ id }) => id)).toEqual(first);
      expect(listUndecidedScheduledTaskProposals(db, 'all').map(({ id }) => id)).toEqual([
        ...other,
        ...first,
      ]);
    });

    test('lists the undecided and the recently decided proposals of one scheduled task', () => {
      const [pending, applying, applied, dismissed, old] = completeRun(scheduledTaskId, [
        CHAT,
        CHAT,
        CHAT,
        CHAT,
        CHAT,
      ]);
      claimScheduledTaskProposal(db, applying);
      claimScheduledTaskProposal(db, applied);
      applyScheduledTaskProposal(db, applied, { label: 'Chat', href: null });
      dismissScheduledTaskProposal(db, dismissed);
      dismissScheduledTaskProposal(db, old);
      db.run('UPDATE scheduled_task_proposal SET decided_at = ? WHERE id = ?', [
        '2026-01-01T00:00:00.000Z',
        old,
      ]);
      completeRun(createScheduledTask(db, projectId, input()).id, [CHAT]);

      expect(
        listEarlierScheduledTaskProposals(
          db,
          scheduledTaskId,
          new Date('2026-01-01T00:00:01Z')
        ).map(({ id }) => id)
      ).toEqual([pending, applying, applied, dismissed]);
    });
  });

  test('retention keeps active runs, recent runs, and runs with an undecided proposal', () => {
    const { id } = createScheduledTask(db, projectId, input());
    const [pending] = completeRun(id, [CHAT]);
    const [applying] = completeRun(id, [CHAT]);
    const [dismissed] = completeRun(id, [CHAT]);
    claimScheduledTaskProposal(db, applying);
    dismissScheduledTaskProposal(db, dismissed);
    failScheduledTaskRun(db, start(id).id, { error: 'old' });
    db.run("UPDATE scheduled_task_run SET finished_at = '2026-01-01T00:00:00.000Z'");
    completeRun(id, []);
    const recent = listScheduledTaskRuns(db, id, 1)[0];
    const active = start(id);

    expect(deleteOldScheduledTaskRuns(db, new Date('2026-01-01T00:00:00Z'))).toBe(0);
    expect(deleteOldScheduledTaskRuns(db, new Date('2026-01-02T00:00:00Z'))).toBe(2);
    expect(getScheduledTaskProposal(db, dismissed)).toBeNull();
    expect(listScheduledTaskRuns(db, id).map((run) => run.id)).toEqual([
      active.id,
      recent.id,
      getScheduledTaskProposal(db, applying)!.run_id,
      getScheduledTaskProposal(db, pending)!.run_id,
    ]);
  });

  test('a later event of a run shows its inbox item again', () => {
    const run = start(createScheduledTask(db, projectId, input()).id);
    const inboxItem = { title: 'Daily check', summary: 'Failed' };
    failScheduledTaskRun(db, run.id, { error: 'x', inboxItem });
    const [item] = listRecentInboxItems(db, { projectId });
    dismissInboxItem(db, item.id);
    upsertScheduledTaskInboxItem(db, run, { title: 'Daily check', summary: 'Command failed' });
    expect(listRecentInboxItems(db, { projectId })).toMatchObject([
      { id: item.id, summary: 'Command failed', read_at: null, dismissed_at: null },
    ]);
  });
});
