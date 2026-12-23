import { setProjectSetting } from '$tim/db/project_settings.js';
import { AUTO_RUN_SETTING_KEY } from '$tim/auto_run/settings.js';
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { BoardflowAgentEvent } from '$common/boardflow/agent_webhook.js';
import { resolveBoardflowDelegationProjectId } from '$tim/boardflow_inbox/settings.js';
import { openDatabase } from '$tim/db/database.js';
import { getBoardflowDelegation } from '$tim/db/boardflow_delegation.js';
import { getActiveBoardflowKbRun } from '$tim/db/boardflow_kb_run.js';
import { getPlanByUuid, nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';

import {
  processBoardflowAgentEvents,
  type BoardflowDelegationDeps,
  type BoardflowDelegationStep,
} from './boardflow_delegation.js';
import { SERVER_ONLY_MESSAGE, setRunnerHostPolicy } from './host_policy.test-helpers.js';
import { isPlanLaunching, resetLaunchLockState } from './launch_lock.js';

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
  let existingPlan: {
    tasks: number;
    simple: boolean;
    status?: 'pending' | 'done';
    planGeneratedAt?: string;
  } | null;
  let issueLabels: string[];
  let labelRequests: Array<{ threadId: string; credentialsProjectId: number | null }>;
  let importProjectIds: number[];

  function deps(overrides: Partial<BoardflowDelegationDeps> = {}): BoardflowDelegationDeps {
    return {
      getConfig: async () => ({ boardflowDelegation: { project: 'github.com__owner__repo' } }),
      getIssueLabels: async (threadId, credentialsProjectId) => {
        labelRequests.push({ threadId, credentialsProjectId });
        return issueLabels;
      },
      importIssue: async (_db, importProjectId, identifier, simple) => {
        imports.push({ identifier, simple });
        importProjectIds.push(importProjectId);
        // Like the real import: a plan that links to the issue keeps its simple flag.
        nonSyncedUpsertPlan(db, importProjectId, {
          uuid: 'plan-bf-12',
          planId: 7,
          title: 'Fix the login page',
          status: existingPlan?.status ?? 'pending',
          simple: existingPlan ? existingPlan.simple : simple,
          planGeneratedAt: existingPlan?.planGeneratedAt,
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
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    recordWorkspace(db, { projectId, workspacePath: '/work/repo', workspaceType: 'primary' });
    spawned = [];
    imports = [];
    simpleSet = [];
    activePlans = new Set();
    existingPlan = null;
    issueLabels = [];
    labelRequests = [];
    importProjectIds = [];
    resetLaunchLockState();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetLaunchLockState();
  });

  test('run queues the imported plan when automatic execution is enabled', async () => {
    setProjectSetting(db, projectId, AUTO_RUN_SETTING_KEY, { enabled: true, maxConcurrent: 1 });
    const queued: string[] = [];
    const [processed] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'run', label: 'Run it' })],
      deps({
        queuePlan: async (_db, _projectId, planUuid) => {
          queued.push(planUuid);
        },
      })
    );
    expect(processed.actionResult).toBe('agent_queued');
    expect(queued).toEqual(['plan-bf-12']);
    expect(spawned).toEqual([]);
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

  test('with a runner host policy, only the import works', async () => {
    setRunnerHostPolicy(db, projectId);
    const events = ['run', 'plan', 'import'].map((value, index) =>
      delegatedEvent({ value, label: value }, { id: `ev_${index}`, seq: 10 + index })
    );
    const processed = await processBoardflowAgentEvents(db, events, deps());

    const refused = `error: Project owner/repo ${SERVER_ONLY_MESSAGE}`;
    expect(processed.map((entry) => entry.actionResult)).toEqual([refused, refused, 'imported']);
    expect(spawned).toEqual([]);
    expect(isPlanLaunching('plan-bf-12')).toBe(false);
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

  test('run does not set an existing planned taskless plan to simple', async () => {
    existingPlan = {
      tasks: 0,
      simple: false,
      planGeneratedAt: '2026-12-21T10:00:00.000Z',
    };
    await processBoardflowAgentEvents(db, [delegatedEvent({ value: 'run', label: 'Run' })], deps());
    expect(simpleSet).toEqual([]);
    expect(spawned.map((entry) => entry.step)).toEqual(['agent']);
  });

  test('run keeps an existing plan with tasks as it is and runs the tasks', async () => {
    existingPlan = { tasks: 2, simple: false };
    await processBoardflowAgentEvents(db, [delegatedEvent({ value: 'run', label: 'Run' })], deps());
    expect(simpleSet).toEqual([]);
    expect(spawned.map((entry) => entry.step)).toEqual(['agent']);
  });

  test('plan starts generate for a plan with tasks (re-plan)', async () => {
    existingPlan = { tasks: 2, simple: false };
    const [processed] = await processBoardflowAgentEvents(
      db,
      [delegatedEvent({ value: 'plan', label: 'Plan' })],
      deps()
    );
    expect(processed.actionResult).toBe('generate_started');
    expect(spawned.map((entry) => entry.step)).toEqual(['generate']);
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

  describe('label projects', () => {
    let boardflowProjectId: number;

    beforeEach(() => {
      boardflowProjectId = getOrCreateProject(db, 'github.com__owner__boardflow', {
        origin: 'created',
      }).id;
      recordWorkspace(db, {
        projectId: boardflowProjectId,
        workspacePath: '/work/boardflow',
        workspaceType: 'primary',
      });
    });

    function labelConfig(): BoardflowDelegationDeps['getConfig'] {
      return async () => ({
        boardflowDelegation: {
          project: 'github.com__owner__repo',
          labelProjects: [
            { label: 'Boardflow', project: 'github.com__owner__boardflow' },
            { label: 'other', project: projectId },
          ],
        },
      });
    }

    test('a matching label sends the issue to its project, and case is ignored', async () => {
      issueLabels = ['bug', 'boardflow'];
      const [processed] = await processBoardflowAgentEvents(
        db,
        [delegatedEvent({ value: 'run', label: 'Run it' })],
        deps({ getConfig: labelConfig() })
      );

      expect(processed.actionResult).toBe('agent_started');
      expect(labelRequests).toEqual([{ threadId: 't_abc', credentialsProjectId: projectId }]);
      expect(importProjectIds).toEqual([boardflowProjectId]);
      expect(spawned).toEqual([{ step: 'agent', planId: 7, cwd: '/work/boardflow' }]);
    });

    test('the first matching entry wins', async () => {
      issueLabels = ['other', 'Boardflow'];
      await processBoardflowAgentEvents(
        db,
        [delegatedEvent({ value: 'import', label: 'Import' })],
        deps({ getConfig: labelConfig() })
      );
      expect(importProjectIds).toEqual([boardflowProjectId]);
    });

    test('an issue without a matching label goes to the default project', async () => {
      issueLabels = ['bug'];
      await processBoardflowAgentEvents(
        db,
        [delegatedEvent({ value: 'import', label: 'Import' })],
        deps({ getConfig: labelConfig() })
      );
      expect(importProjectIds).toEqual([projectId]);
    });

    test('a label project works without a default project', async () => {
      issueLabels = ['boardflow'];
      const getConfig: BoardflowDelegationDeps['getConfig'] = async () => ({
        boardflowDelegation: {
          labelProjects: [{ label: 'boardflow', project: boardflowProjectId }],
        },
      });
      await processBoardflowAgentEvents(
        db,
        [delegatedEvent({ value: 'import', label: 'Import' })],
        deps({ getConfig })
      );
      expect(labelRequests).toEqual([{ threadId: 't_abc', credentialsProjectId: null }]);
      expect(importProjectIds).toEqual([boardflowProjectId]);

      issueLabels = [];
      const [unmatched] = await processBoardflowAgentEvents(
        db,
        [delegatedEvent({ value: 'import', label: 'Import' }, { id: 'ev_2', seq: 11 })],
        deps({ getConfig })
      );
      expect(unmatched.actionResult).toMatch(/^error: no tim project handles/);
    });

    test('does not read labels when no label projects are set', async () => {
      await processBoardflowAgentEvents(
        db,
        [delegatedEvent({ value: 'import', label: 'Import' })],
        deps()
      );
      expect(labelRequests).toEqual([]);
      expect(importProjectIds).toEqual([projectId]);
    });

    test('fails for a missing label project or a label read error', async () => {
      issueLabels = ['boardflow'];
      const [missing] = await processBoardflowAgentEvents(
        db,
        [delegatedEvent({ value: 'run', label: 'Run' })],
        deps({
          getConfig: async () => ({
            boardflowDelegation: {
              project: projectId,
              labelProjects: [{ label: 'boardflow', project: 'github.com__owner__missing' }],
            },
          }),
        })
      );
      expect(missing.actionResult).toBe(
        'error: the tim project github.com__owner__missing for the Boardflow label "boardflow" does not exist'
      );

      const [readError] = await processBoardflowAgentEvents(
        db,
        [delegatedEvent({ value: 'run', label: 'Run' }, { id: 'ev_2', seq: 11 })],
        deps({
          getConfig: labelConfig(),
          getIssueLabels: async () => {
            throw new Error('Boardflow is down');
          },
        })
      );
      expect(readError.actionResult).toBe('error: Boardflow is down');
      expect(imports).toEqual([]);
    });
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

describe('kb_integration.queued events', () => {
  let db: Database;
  let projectId: number;

  function kbEvent(id: string, prompt: string | null): BoardflowAgentEvent {
    return delegatedEvent(null, {
      id,
      type: 'kb_integration.queued',
      issue: null,
      kbQueue: { integrationId: `kbi_${id}`, source: 'BF-12', prompt },
    });
  }

  function kbDeps(project: string | undefined): BoardflowDelegationDeps {
    const unexpected = async (): Promise<never> => {
      throw new Error('a KB event must not run a delegation action');
    };
    return {
      // A label project never applies to the KB queue.
      getConfig: async () => ({
        boardflowDelegation: {
          project,
          labelProjects: [{ label: 'kb', project: 'github.com__owner__other' }],
        },
      }),
      getIssueLabels: unexpected,
      importIssue: unexpected,
      setPlanSimple: unexpected,
      spawn: unexpected,
    };
  }

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close(false);
  });

  test('several events request one run in the default project with the newest prompt', async () => {
    const processed = await processBoardflowAgentEvents(
      db,
      [kbEvent('ev_1', 'old'), kbEvent('ev_2', 'new')],
      kbDeps('github.com__owner__repo')
    );
    expect(processed.map((entry) => entry.result)).toEqual([
      { applied: false, reason: 'kb_queue' },
      { applied: false, reason: 'kb_queue' },
    ]);
    expect(getActiveBoardflowKbRun(db, 'pending')).toMatchObject({
      project_id: projectId,
      prompt: 'new',
      event_id: 'ev_2',
    });
  });

  test('an event without a prompt or without a project requests no run', async () => {
    await processBoardflowAgentEvents(
      db,
      [kbEvent('ev_1', null)],
      kbDeps('github.com__owner__repo')
    );
    await processBoardflowAgentEvents(db, [kbEvent('ev_2', 'go')], kbDeps(undefined));
    expect(getActiveBoardflowKbRun(db, 'pending')).toBeNull();
  });
});
