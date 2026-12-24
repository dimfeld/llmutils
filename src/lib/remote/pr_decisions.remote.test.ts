import type { Database } from 'bun:sqlite';
import { recordLaunch, type ActionMock } from '#lib/test-utils/launch_spec_mock.js';
import type { ExecuteLaunchOptions } from '$tim/launch/launch_request.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { PrFixItemGroups, StackDecisionsSummary } from '#lib/server/pr_decisions.js';
import { resetLaunchLockState } from '#lib/server/launch_lock.js';
import { setSessionManager } from '#lib/server/session_context.js';
import { SessionManager } from '#lib/server/session_manager.js';
import { invokeCommand, invokeQuery } from '#lib/test-utils/invoke_command.js';
import { openDatabase } from '$tim/db/database.js';
import { storePrFixItems } from '$tim/db/pr_fix_item.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { countDecisions, loadDecisionPath } from '$tim/shepherd_bot/decisions.js';
import {
  addFixturePr,
  FIXTURE_OWNER,
  FIXTURE_REPO,
  fixtureDecision,
  fixturePrUrl,
  unresolvedThread,
} from '$tim/shepherd_bot/test_fixtures.js';

import { getPrFixItems, getStackDecisions, startPrDecide } from './pr_decisions.remote.js';

const { spawnPrDecideProcess } = vi.hoisted(() => ({
  spawnPrDecideProcess: vi.fn(async () => ({ success: true as const })),
}));

let currentDb: Database;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ config: {} as never, db: currentDb }),
}));

vi.mock('#lib/server/session_context.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#lib/server/session_context.js')>()),
  getRunnerHub: () => null,
}));

vi.mock('$tim/launch/launch_request.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$tim/launch/launch_request.js')>()),
  executeLaunch: (spec: unknown, _db: unknown, options: ExecuteLaunchOptions) =>
    recordLaunch(spec, options, {
      spawnPrDecideProcess: (...args) => (spawnPrDecideProcess as ActionMock)(...args),
    }),
}));

describe('PR decision remote functions', () => {
  let projectId: number;
  let sessionManager: SessionManager;

  beforeEach(() => {
    spawnPrDecideProcess.mockClear();
    currentDb = openDatabase(':memory:');
    projectId = getOrCreateProject(currentDb, 'github.com__example__repo', {
      origin: 'created',
    }).id;
    recordWorkspace(currentDb, {
      projectId,
      taskId: 'primary',
      workspacePath: '/tmp/primary-workspace',
      workspaceType: 'primary',
    });
    sessionManager = new SessionManager(currentDb);
    setSessionManager(sessionManager);
  });

  afterEach(() => {
    resetLaunchLockState();
    setSessionManager(null);
    currentDb.close(false);
  });

  /** PR 1 is the root. PRs 2 and 4 are stacked on it, and PR 3 is stacked on PR 2. */
  function addStack(): void {
    for (const [prNumber, base] of [
      [1, 'main'],
      [2, 'feature-1'],
      [3, 'feature-2'],
      [4, 'feature-1'],
    ] as const) {
      const thread = unresolvedThread(`t${prNumber}`);
      thread.comments![0].databaseId = 100 + prNumber;
      addFixturePr(currentDb, prNumber, { base, reviewThreads: [thread] });
    }
  }

  function addDecision(prNumber: number, fixBranch = `feature-${prNumber}`): void {
    storePrFixItems(currentDb, fixturePrUrl(prNumber), [
      fixtureDecision(`t${prNumber}`, { fixBranch }),
    ]);
  }

  const queryStacks = (id: string): Promise<StackDecisionsSummary[]> =>
    invokeQuery(getStackDecisions, { projectId: id });

  test('groups the decisions by stack and PR, with the number for each Decide button', async () => {
    addStack();
    addFixturePr(currentDb, 9, { reviewThreads: [unresolvedThread('t9')] });
    addDecision(2);
    addDecision(3);
    addDecision(4, 'feature-1');
    addDecision(9);

    const stacks = await queryStacks(String(projectId));
    const summary = stacks.map((stack) =>
      stack.prs.map((pr) => [pr.prNumber, pr.decisions.length, pr.scopeCount, pr.stacked])
    );
    expect(summary).toEqual([
      [
        [1, 1, 1, false],
        [2, 1, 2, true],
        [3, 1, 3, true],
        [4, 0, 1, true],
      ],
      [[9, 1, 1, false]],
    ]);
    expect(stacks[0].prs.map((pr) => pr.scopePrNumbers)).toEqual([[1], [1, 2], [1, 2, 3], [1, 4]]);
    expect(stacks[0].stackPrUrls).toEqual([1, 2, 3, 4].map(fixturePrUrl));
    expect(stacks[0].prs[0].decisions[0]).toMatchObject({
      title: 'Choose a name',
      feedbackPrNumber: 4,
      sourceUrl: `${fixturePrUrl(4)}#discussion_r104`,
    });

    // The command must collect the same number of decisions as the button shows.
    for (const pr of stacks.flatMap((stack) => stack.prs)) {
      const path = loadDecisionPath(currentDb, {
        owner: FIXTURE_OWNER,
        repo: FIXTURE_REPO,
        prNumber: pr.prNumber,
      });
      expect(countDecisions(path)).toBe(pr.scopeCount);
    }
  });

  test('shows no PRs below the decisions of a partial stack, and nothing without decisions', async () => {
    addStack();
    expect(await queryStacks('all')).toEqual([]);
    addDecision(2);
    const [stack] = await queryStacks('all');
    expect(stack.projectId).toBe(projectId);
    expect(stack.prs.map((pr) => [pr.prNumber, pr.scopeCount])).toEqual([
      [2, 1],
      [3, 1],
    ]);

    const otherProject = getOrCreateProject(currentDb, 'github.com__other__repo', {
      origin: 'created',
    }).id;
    expect(await queryStacks(String(otherProject))).toEqual([]);
  });

  test('gives the recorded items of a PR in groups', async () => {
    const url = fixturePrUrl(1);
    const loadGroups = (): Promise<PrFixItemGroups | null> =>
      invokeQuery(getPrFixItems, { prUrl: url });
    addFixturePr(currentDb, 1, {
      reviewThreads: [
        unresolvedThread('open'),
        { ...unresolvedThread('resolved'), isResolved: true },
      ],
    });
    expect(await loadGroups()).toBeNull();

    const final = { action: 'Done' } as const;
    storePrFixItems(currentDb, url, [
      fixtureDecision('open', { title: 'Open' }),
      fixtureDecision('resolved', { title: 'Resolved' }),
      fixtureDecision('a', { title: 'Fix', outcome: 'fixed', ...final }),
      fixtureDecision('b', { title: 'New', outcome: 'fixed', behaviorChange: true, ...final }),
      fixtureDecision('c', { title: 'No', outcome: 'declined', ...final }),
      fixtureDecision('d', { title: 'Same', outcome: 'duplicate', duplicateOf: 'thread:open#1' }),
    ]);
    const groups = await loadGroups();
    expect(
      Object.entries(groups!).map(([name, items]) => [
        name,
        (items as Array<{ title: string }>).map((item) => item.title),
      ])
    ).toEqual([
      ['behaviorFixes', ['New']],
      ['openDecisions', ['Open']],
      ['otherFixes', ['Fix']],
      ['declined', ['No']],
      ['duplicates', ['Same']],
      ['closedDecisions', ['Resolved']],
    ]);
  });

  describe('startPrDecide', () => {
    const start = (
      prNumber: number,
      message?: string,
      itemIds?: number[]
    ): ReturnType<typeof startPrDecide> =>
      invokeCommand(startPrDecide, { projectId, prNumber, message, itemIds }) as ReturnType<
        typeof startPrDecide
      >;

    test('starts the command, and then the stack is busy', async () => {
      addStack();
      addDecision(1);
      await expect(start(2)).resolves.toMatchObject({ status: 'started', prUrl: fixturePrUrl(2) });
      expect(spawnPrDecideProcess).toHaveBeenCalledWith(
        fixturePrUrl(2),
        '/tmp/primary-workspace',
        undefined,
        undefined
      );

      await expect(start(3)).resolves.toEqual({ status: 'already_running' });
      expect(spawnPrDecideProcess).toHaveBeenCalledTimes(1);
    });

    test('gives the text of the user to the command, but not an empty text', async () => {
      addStack();
      addDecision(1);
      await start(1, '  Use 3\n', [12, 7]);
      expect(spawnPrDecideProcess).toHaveBeenLastCalledWith(
        fixturePrUrl(1),
        '/tmp/primary-workspace',
        'Use 3',
        [12, 7]
      );
      resetLaunchLockState();
      await start(1, '  ');
      expect(spawnPrDecideProcess).toHaveBeenLastCalledWith(
        fixturePrUrl(1),
        '/tmp/primary-workspace',
        undefined,
        undefined
      );
    });

    test('gives the active session of a different PR in the stack', async () => {
      addStack();
      addDecision(1);
      vi.spyOn(sessionManager, 'hasActiveSessionForPr').mockImplementation((url) =>
        url === fixturePrUrl(3) ? { active: true, connectionId: 'conn-3' } : { active: false }
      );
      await expect(start(1)).resolves.toEqual({
        status: 'already_running',
        connectionId: 'conn-3',
      });
      expect(spawnPrDecideProcess).not.toHaveBeenCalled();
    });

    test('refuses a PR without decisions in its scope, and a PR that is not open', async () => {
      addStack();
      addDecision(3);
      await expect(start(2)).rejects.toMatchObject({ status: 400 });
      addFixturePr(currentDb, 8, { state: 'merged' });
      await expect(start(8)).rejects.toMatchObject({ status: 400 });
      await expect(start(77)).rejects.toMatchObject({ status: 404 });
    });
  });
});
