import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { BoardflowAgentEvent } from '$common/boardflow/agent_webhook.js';
import { openDatabase } from '$tim/db/database.js';
import { getBoardflowDelegation } from '$tim/db/boardflow_delegation.js';
import { getPlanByUuid, nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';

import {
  processBoardflowAgentEvents,
  resolveBoardflowDelegationProjectId,
  type BoardflowDelegationDeps,
  type BoardflowDelegationStep,
} from './boardflow_delegation.js';
import { resetLaunchLockState } from './launch_lock.js';

function delegatedEvent(
  action: { value: string; label: string } | null,
  overrides: Partial<BoardflowAgentEvent> = {}
): BoardflowAgentEvent {
  return {
    id: 'ev_1',
    seq: 10,
    type: 'issue.delegated',
    createdAt: '2026-12-10T18:00:00Z',
    agent: { actorId: 'a_tim', displayName: 'tim' },
    actor: { actorId: 'a_jason', displayName: 'Jason', personHandle: 'jason' },
    issue: {
      number: 12,
      identifier: 'BF-12',
      threadId: 't_abc',
      title: 'Fix the login page',
      url: 'https://board.example.com/threads/t_abc',
      status: 'triage',
      category: 'bug',
      delegateActorId: 'a_tim',
      assigneePersonId: null,
      version: 1,
    },
    message: null,
    changes: {},
    action,
    ...overrides,
  };
}

describe('Boardflow delegation actions', () => {
  let db: Database;
  let projectId: number;
  let spawned: Array<{ step: BoardflowDelegationStep; planId: number; cwd: string }>;
  let imports: Array<{ identifier: string; simple: boolean }>;
  let simpleSet: string[];
  let activePlans: Set<string>;
  let existingPlan: { tasks: number; simple: boolean; status?: 'pending' | 'done' } | null;

  function deps(overrides: Partial<BoardflowDelegationDeps> = {}): BoardflowDelegationDeps {
    return {
      getConfig: async () => ({ boardflowDelegation: { project: 'github.com__owner__repo' } }),
      importIssue: async (_db, importProjectId, identifier, simple) => {
        imports.push({ identifier, simple });
        // Like the real import: a plan that links to the issue keeps its simple flag.
        nonSyncedUpsertPlan(db, importProjectId, {
          uuid: 'plan-bf-12',
          planId: 7,
          title: 'Fix the login page',
          status: existingPlan?.status ?? 'pending',
          simple: existingPlan ? existingPlan.simple : simple,
          issue: ['https://board.example.com/issues/BF-12'],
          tasks: Array.from({ length: existingPlan?.tasks ?? 0 }, (_, index) => ({
            title: `Task ${index + 1}`,
            description: 'Do it',
          })),
        });
        return { planUuid: 'plan-bf-12' };
      },
      setPlanSimple: async (_db, _projectId, planUuid) => {
        simpleSet.push(planUuid);
      },
      spawn: async (step, planId, cwd) => {
        spawned.push({ step, planId, cwd });
        return { success: true, planId };
      },
      sessionManager: {
        hasActiveSessionForPlan: (planUuid: string) => ({ active: activePlans.has(planUuid) }),
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo').id;
    recordWorkspace(db, { projectId, workspacePath: '/work/repo', workspaceType: 'primary' });
    spawned = [];
    imports = [];
    simpleSet = [];
    activePlans = new Set();
    existingPlan = null;
    resetLaunchLockState();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetLaunchLockState();
  });

  test('run imports a simple plan and starts the agent', async () => {
    const [processed] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'run', label: 'Run it' })],
      deps()
    );

    expect(processed.actionResult).toBe('agent_started');
    expect(imports).toEqual([{ identifier: 'BF-12', simple: true }]);
    expect(getPlanByUuid(db, 'plan-bf-12')?.simple).toBe(1);
    expect(spawned).toEqual([{ step: 'agent', planId: 7, cwd: '/work/repo' }]);
    expect(getBoardflowDelegation(db, 't_abc')).toMatchObject({
      delegate_action: 'run',
      delegate_action_label: 'Run it',
      plan_uuid: 'plan-bf-12',
      action_result: 'agent_started',
    });
  });

  test('plan imports a regular plan and starts generate', async () => {
    const [processed] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'plan', label: 'Plan it' })],
      deps()
    );

    expect(processed.actionResult).toBe('generate_started');
    expect(imports).toEqual([{ identifier: 'BF-12', simple: false }]);
    expect(getPlanByUuid(db, 'plan-bf-12')?.simple).toBe(0);
    expect(spawned).toEqual([{ step: 'generate', planId: 7, cwd: '/work/repo' }]);
  });

  test('import only imports the issue', async () => {
    const [processed] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'import', label: 'Import' })],
      deps()
    );

    expect(processed.actionResult).toBe('imported');
    expect(imports).toEqual([{ identifier: 'BF-12', simple: false }]);
    expect(spawned).toEqual([]);
    expect(getBoardflowDelegation(db, 't_abc')?.plan_uuid).toBe('plan-bf-12');
  });

  test('no action, an unknown action, and a repeated event do nothing', async () => {
    await processBoardflowAgentEvents(db, [delegatedEvent(null)], deps());
    await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'dance', label: 'Dance' }, { id: 'ev_2', seq: 11 })],
      deps()
    );
    expect(imports).toEqual([]);
    expect(getBoardflowDelegation(db, 't_abc')).toMatchObject({
      delegate_action: 'dance',
      action_result: null,
    });

    await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'run', label: 'Run' }, { id: 'ev_3', seq: 12 })],
      deps()
    );
    // The relay can give the same event again. It must not start a second run.
    const [repeat] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'run', label: 'Run' }, { id: 'ev_3', seq: 12 })],
      deps()
    );
    expect(repeat.result).toEqual({ applied: false, reason: 'stale' });
    expect(repeat.actionResult).toBeUndefined();
    expect(spawned).toHaveLength(1);
  });

  test('run sets an existing regular plan without tasks to simple', async () => {
    existingPlan = { tasks: 0, simple: false };
    await processBoardflowAgentEvents(db, [delegatedEvent({ value: 'run', label: 'Run' })], deps());
    expect(simpleSet).toEqual(['plan-bf-12']);
    expect(spawned.map((entry) => entry.step)).toEqual(['agent']);
  });

  test('run keeps an existing plan with tasks as it is and runs the tasks', async () => {
    existingPlan = { tasks: 2, simple: false };
    await processBoardflowAgentEvents(db, [delegatedEvent({ value: 'run', label: 'Run' })], deps());
    expect(simpleSet).toEqual([]);
    expect(spawned.map((entry) => entry.step)).toEqual(['agent']);
  });

  test('plan does not generate again for a plan with tasks', async () => {
    existingPlan = { tasks: 2, simple: false };
    const [processed] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'plan', label: 'Plan' })],
      deps()
    );
    expect(processed.actionResult).toBe('plan_has_tasks');
    expect(spawned).toEqual([]);
  });

  test('does not start work on a finished plan or a plan that is running', async () => {
    existingPlan = { tasks: 0, simple: true, status: 'done' };
    const [finished] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'run', label: 'Run' })],
      deps()
    );
    expect(finished.actionResult).toBe('plan_not_actionable');

    existingPlan = { tasks: 0, simple: true };
    activePlans.add('plan-bf-12');
    const [running] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'run', label: 'Run' }, { id: 'ev_2', seq: 11 })],
      deps()
    );
    expect(running.actionResult).toBe('already_running');
    expect(spawned).toEqual([]);
  });

  test('records errors from the import and the spawn', async () => {
    const [failedImport] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'run', label: 'Run' })],
      deps({
        importIssue: async () => {
          throw new Error('Boardflow said no');
        },
      })
    );
    expect(failedImport.actionResult).toBe('error: Boardflow said no');
    expect(getBoardflowDelegation(db, 't_abc')?.action_result).toBe('error: Boardflow said no');

    const [failedSpawn] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'run', label: 'Run' }, { id: 'ev_2', seq: 11 })],
      deps({ spawn: async () => ({ success: false, error: 'no tim' }) })
    );
    expect(failedSpawn.actionResult).toBe('error: could not start tim agent: no tim');
  });

  test('fails when no project handles delegations', async () => {
    const [processed] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'run', label: 'Run' })],
      deps({ getConfig: async () => ({}) })
    );
    expect(processed.actionResult).toMatch(/^error: no tim project handles Boardflow delegations/);
    expect(imports).toEqual([]);
  });

  test('resolveBoardflowDelegationProjectId falls back to the inbox project', () => {
    expect(
      resolveBoardflowDelegationProjectId(db, {
        boardflowInbox: { project: 'github.com__owner__repo' },
      })
    ).toBe(projectId);
    expect(
      resolveBoardflowDelegationProjectId(db, {
        boardflowDelegation: { project: projectId },
        boardflowInbox: { project: 'github.com__owner__missing' },
      })
    ).toBe(projectId);
    expect(resolveBoardflowDelegationProjectId(db, {})).toBeNull();
  });
});
