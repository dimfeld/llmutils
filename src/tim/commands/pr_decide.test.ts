import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { fetchPrIssueComments } from '../../common/github/pr_status.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { getOrCreateProject } from '../db/project.js';
import { openDatabase } from '../db/database.js';
import { markJobFinished, recordJobStart } from '../db/job.js';
import { storePrFixItems } from '../db/pr_fix_item.js';
import { linkPlanToPr } from '../db/pr_status.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import type { UpsertPrStatusInput } from '../db/pr_status.js';
import {
  addFixturePr,
  fixtureDecision,
  fixturePrUrl,
  unresolvedThread,
} from '../shepherd_bot/test_fixtures.js';
import { loadDecisionPath } from '../shepherd_bot/decisions.js';
import { handlePrDecideCommand, type PrDecideCommandOptions } from './pr_decide.js';
import { buildPrDecidePrompt } from './pr_decide_prompt.js';

// GitHub, the workspace, and the agent are not available in a test. All other code is real.
const mocks = vi.hoisted(() => ({
  db: { current: null as unknown },
  config: {} as Record<string, unknown>,
  usingJj: true,
  log: vi.fn<(...args: unknown[]) => void>(),
  warn: vi.fn<(...args: unknown[]) => void>(),
  fetchPrIssueComments: vi.fn<typeof fetchPrIssueComments>(),
  refreshPrStatus: vi.fn<(db: unknown, url: string) => Promise<void>>(async () => {}),
  fetchRemoteBranch: vi.fn<(path: string, branch: string) => Promise<boolean>>(async () => true),
  ensureLocalJjBookmark: vi.fn<(path: string, branch: string) => Promise<void>>(async () => {}),
  setupWorkspace: vi.fn(async (_options: unknown) => ({ baseDir: '/tmp/workspace', planFile: '' })),
  runWithHeadlessAdapter: vi.fn(async (options: { callback: () => Promise<unknown> }) =>
    options.callback()
  ),
  buildExecutorAndLog: vi.fn(),
  execute: vi.fn<(prompt: string) => Promise<void>>(async () => {}),
}));

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  log: mocks.log,
  warn: mocks.warn,
}));
vi.mock('../db/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/database.js')>()),
  getDatabase: () => mocks.db.current,
}));
vi.mock('../../common/github/pr_status.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/github/pr_status.js')>()),
  fetchPrIssueComments: mocks.fetchPrIssueComments,
}));
vi.mock('../../common/github/pr_status_service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/github/pr_status_service.js')>()),
  refreshPrStatus: mocks.refreshPrStatus,
}));
vi.mock('./pr_decide_refresh.js', () => ({
  refreshDecisionStatuses: async (db: unknown, prs: Array<{ url: string }>) => {
    await Promise.all(prs.map((pr) => mocks.refreshPrStatus(db, pr.url)));
  },
  refreshDecisionThreads: async () => 0,
}));
vi.mock('../../common/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/git.js')>()),
  getGitRepository: async () => 'example/repo',
  getUsingJj: async () => mocks.usingJj,
  fetchRemoteBranch: mocks.fetchRemoteBranch,
  ensureLocalJjBookmark: mocks.ensureLocalJjBookmark,
  fetchRemoteBranches: async (path: string, branches: string[]) => {
    const fetched = new Set<string>();
    for (const branch of branches) {
      if (await mocks.fetchRemoteBranch(path, branch)) fetched.add(branch);
    }
    return fetched;
  },
  ensureLocalJjBookmarks: async (path: string, branches: string[]) => {
    for (const branch of branches) await mocks.ensureLocalJjBookmark(path, branch);
    return new Set(branches);
  },
  remoteBranchExists: async () => true,
}));
vi.mock('../assignments/workspace_identifier.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../assignments/workspace_identifier.js')>()),
  getRepositoryIdentity: async () => ({
    repositoryId: 'github.com__example__repo',
    remoteUrl: 'https://github.com/example/repo.git',
    gitRoot: '/tmp/repo',
  }),
}));
vi.mock('../configLoader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../configLoader.js')>()),
  loadEffectiveConfig: async () => mocks.config,
}));
vi.mock('../headless.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../headless.js')>()),
  runWithHeadlessAdapterIfEnabled: mocks.runWithHeadlessAdapter,
}));
vi.mock('../workspace/workspace_setup.js', () => ({ setupWorkspace: mocks.setupWorkspace }));
vi.mock('../workspace/workspace_roundtrip.js', () => ({
  prepareWorkspaceRoundTrip: async () => null,
  runPreExecutionWorkspaceSync: async () => {},
  materializePlansForExecution: async () => undefined,
  runPostExecutionWorkspaceSync: async () => {},
}));
vi.mock('../executors/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../executors/index.js')>()),
  buildExecutorAndLog: mocks.buildExecutorAndLog,
}));

describe('tim pr decide', () => {
  let db: Database;
  let server: PlanServerFixture | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    mocks.buildExecutorAndLog.mockReturnValue({ execute: mocks.execute });
    mocks.refreshPrStatus.mockImplementation(async () => {});
    mocks.config = {};
    mocks.usingJj = true;
    db = openDatabase(':memory:');
    mocks.db.current = db;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    server?.close();
    server = undefined;
    db.close(false);
  });

  type Threads = NonNullable<UpsertPrStatusInput['reviewThreads']>;

  /** Three stacked PRs, each with the thread `t<number>`. */
  function addStack(threads: Record<number, Threads> = {}): void {
    for (const prNumber of [1, 2, 3]) {
      addFixturePr(db, prNumber, {
        base: prNumber === 1 ? 'main' : `feature-${prNumber - 1}`,
        reviewThreads: threads[prNumber] ?? [unresolvedThread(`t${prNumber}`)],
      });
    }
  }

  function addDecision(
    prNumber: number,
    overrides: Parameters<typeof fixtureDecision>[1] = {}
  ): void {
    storePrFixItems(db, fixturePrUrl(prNumber), [
      fixtureDecision(`t${prNumber}`, {
        title: `Decision of PR ${prNumber}`,
        fixBranch: `feature-${prNumber}`,
        ...overrides,
      }),
    ]);
  }

  async function runDecide(
    prNumber: number,
    options: PrDecideCommandOptions = {}
  ): Promise<string> {
    await handlePrDecideCommand(String(prNumber), options, { opts: () => ({}) });
    return mocks.execute.mock.calls.at(-1)?.[0] ?? '';
  }

  /** The text from one heading of the prompt to the next heading of the same or a higher level. */
  function section(prompt: string, heading: string): string {
    const start = prompt.indexOf(heading);
    expect(start).toBeGreaterThanOrEqual(0);
    const text = prompt.slice(start);
    const end = text.search(new RegExp(`\\n#{1,${heading.split(' ')[0].length}} `));
    return end === -1 ? text : text.slice(0, end);
  }

  test('gives the agent the decisions of the PR and of the PRs below it', async () => {
    addStack();
    for (const prNumber of [1, 2, 3]) {
      addDecision(prNumber);
    }

    const prompt = await runDecide(2);
    expect(section(prompt, '#### 1. Decision of PR 1')).toContain('- Fix branch: `feature-1`');
    expect(section(prompt, '#### 2. Decision of PR 2')).toContain('- Fix branch: `feature-2`');
    expect(prompt).not.toContain('Decision of PR 3');
    expect(prompt).toContain('left 2 items that need a decision');
    expect(section(prompt, '## Stack')).toContain('- `feature-3` (based on `feature-2`)');
    for (const prNumber of [1, 2]) {
      expect(prompt).toContain(
        `tim pr record-fix-items ${fixturePrUrl(prNumber)} --input /tmp/workspace/.tim/tmp/pr-decisions-${prNumber}-`
      );
    }
    expect(prompt).toContain('--update-items');

    const tipPrompt = await runDecide(3);
    expect(tipPrompt).toContain('#### 3. Decision of PR 3');
    expect(tipPrompt).toContain('No other open PRs are stacked on these PRs.');
  });

  test('uses decisions and the open stack from the server, and adds the linked plan to session info', async () => {
    const planUuid = '33333333-3333-4333-8333-333333333333';
    const project = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' });
    nonSyncedUpsertPlan(db, project.id, {
      uuid: planUuid,
      planId: 77,
      title: 'Server linked plan',
    });
    addFixturePr(db, 1);
    server = new PlanServerFixture();
    await server.adoptLocalData(db);

    const serverPr1Id = addFixturePr(server.db, 1, { head: 'feature-1' });
    addFixturePr(server.db, 2, { base: 'feature-1', head: 'feature-2' });
    linkPlanToPr(server.db, planUuid, serverPr1Id);
    storePrFixItems(server.db, fixturePrUrl(2), [
      fixtureDecision('server-thread', { title: 'Decision copied from server' }),
    ]);

    mocks.refreshPrStatus.mockImplementation(async (_database, prUrl) => {
      const number = Number(prUrl.split('/').at(-1));
      addFixturePr(db, number, {
        base: number === 1 ? 'main' : 'feature-1',
        head: `feature-${number}`,
        reviewThreads: number === 2 ? [unresolvedThread('server-thread')] : [],
      });
    });

    const prompt = await runDecide(1);

    expect(server.requests).toContain('pr-state');
    expect(mocks.refreshPrStatus).toHaveBeenCalledWith(db, fixturePrUrl(2));
    expect(prompt).toContain('Decision copied from server');
    expect(prompt).toContain('- `feature-2` (based on `feature-1`)');
    expect(mocks.runWithHeadlessAdapter.mock.calls[0]?.[0].sessionInfo).toMatchObject({
      linkedPlanId: 77,
      linkedPlanUuid: planUuid,
      linkedPlanTitle: 'Server linked plan',
    });
  });

  test('gives the agent the message of the user, when there is one', async () => {
    addStack();
    addDecision(1);
    const prompt = await runDecide(1, { message: '  Use 3\n\nBut only for the API  ' });
    expect(section(prompt, '## Message From the User')).toContain('But only for the API\n');
    expect(await runDecide(1, { message: '  ' })).not.toContain('## Message From the User');
  });

  test('keeps the numbers that the user saw when the list of items changed', async () => {
    addStack();
    for (const prNumber of [1, 2, 3]) {
      addDecision(prNumber);
    }
    const [first, second, third] = loadDecisionPath(db, {
      owner: 'example',
      repo: 'repo',
      prNumber: 3,
    }).flatMap(({ decisions }) => decisions.map(({ item }) => item.id));

    // The user saw a closed item (999) as item 2, and did not see the decision of PR 1.
    const prompt = await runDecide(3, { message: '3. A', itemIds: [second, 999, third] });
    expect(first).toBeDefined();
    expect(prompt.match(/^#### \d+\. Decision of PR \d$/gm)).toEqual([
      '#### 4. Decision of PR 1',
      '#### 1. Decision of PR 2',
      '#### 3. Decision of PR 3',
    ]);
  });

  test('resolves item references of a different machine to the local items', async () => {
    addStack();
    for (const prNumber of [1, 2, 3]) {
      addDecision(prNumber);
    }
    const ref = (prNumber: number) => ({
      prNumber,
      sourceKey: `thread:t${prNumber}`,
      itemNumber: 1,
    });

    // The second item of the user is closed now, and the user did not see the decision of PR 1.
    const prompt = await runDecide(3, {
      message: '3. A',
      itemRefs: [ref(2), { ...ref(9), sourceKey: 'thread:closed' }, ref(3)],
    });

    expect(prompt.match(/^#### \d+\. Decision of PR \d$/gm)).toEqual([
      '#### 4. Decision of PR 1',
      '#### 1. Decision of PR 2',
      '#### 3. Decision of PR 3',
    ]);
  });

  test('prepares the branches of the whole stack and starts an interactive session', async () => {
    addStack();
    addDecision(1);
    await runDecide(2);

    expect(mocks.setupWorkspace.mock.calls[0][0]).toMatchObject({
      autoWorkspace: true,
      checkoutBranch: 'feature-2',
    });
    expect(mocks.fetchRemoteBranch.mock.calls.map(([, branch]) => branch)).toEqual([
      'main',
      'feature-1',
      'feature-3',
    ]);
    expect(mocks.ensureLocalJjBookmark.mock.calls.map(([, branch]) => branch)).toEqual([
      'feature-1',
      'feature-3',
    ]);
    expect(mocks.buildExecutorAndLog.mock.calls[0][1]).toMatchObject({
      closeTerminalInputOnResult: false,
      endSessionTool: true,
      disableInactivityTimeout: true,
    });
    expect(mocks.buildExecutorAndLog.mock.calls[0][1].noninteractive).toBeUndefined();
    expect(mocks.runWithHeadlessAdapter).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'pr-decide',
        interactive: true,
        sessionInfo: expect.objectContaining({ linkedPrUrl: fixturePrUrl(2) }),
      })
    );
  });

  test('includes the sibling branches of the stack, but not their decisions', async () => {
    // PRs 2 and 4 are based on PR 1. PR 3 is based on PR 2, and PR 5 on PR 4.
    addStack({ 2: [unresolvedThread('t2')] });
    addFixturePr(db, 4, { base: 'feature-1', reviewThreads: [unresolvedThread('t4')] });
    addFixturePr(db, 5, { base: 'feature-4', reviewThreads: [unresolvedThread('t5')] });
    for (const prNumber of [1, 2, 3, 4, 5]) {
      addDecision(prNumber);
    }

    const prompt = await runDecide(2);
    const branches = [
      '- `feature-1` (based on `main`)',
      '- `feature-2` (based on `feature-1`)',
      '- `feature-4` (based on `feature-1`)',
      '- `feature-3` (based on `feature-2`)',
      '- `feature-5` (based on `feature-4`)',
    ].join('\n');
    expect(section(prompt, '### Commands (jj)')).toContain(branches);
    expect(section(prompt, '## Stack')).toContain(branches.split('\n').slice(2).join('\n'));
    expect(prompt).toContain(
      `jj git push ${[1, 2, 4, 3, 5].map((n) => `--bookmark "feature-${n}"`).join(' ')}\``
    );
    expect(mocks.ensureLocalJjBookmark.mock.calls.map(([, branch]) => branch)).toEqual([
      'feature-1',
      'feature-4',
      'feature-3',
      'feature-5',
    ]);

    expect(prompt).toContain('left 2 items that need a decision');
    for (const prNumber of [3, 4, 5]) {
      expect(prompt).not.toContain(`Decision of PR ${prNumber}`);
    }
  });

  test('stops when a branch below the PR is not available, but not for a branch above', async () => {
    addStack();
    addDecision(2);
    mocks.fetchRemoteBranch.mockImplementation(async (_path, branch) => branch !== 'feature-3');
    expect(section(await runDecide(2), '## Stack')).not.toContain('`feature-3`');

    mocks.execute.mockClear();
    mocks.fetchRemoteBranch.mockImplementation(async (_path, branch) => branch !== 'feature-1');
    await expect(runDecide(2)).rejects.toThrow('A branch below the PR could not be prepared');
    expect(mocks.execute).not.toHaveBeenCalled();
    mocks.fetchRemoteBranch.mockImplementation(async () => true);
  });

  test('uses the prFix config, and the options override it', async () => {
    addStack();
    addDecision(1);
    mocks.config = { prFix: { executor: 'codex-cli', model: 'configured-model', effort: 'high' } };
    await runDecide(1);
    await runDecide(1, { executor: 'claude-code', model: 'other-model', effort: 'low' });
    expect(
      mocks.buildExecutorAndLog.mock.calls.map(([name, shared, , specific]) => [
        name,
        shared.model,
        specific,
      ])
    ).toEqual([
      ['codex-cli', 'configured-model', { reasoning: { default: 'high' } }],
      ['claude-code', 'other-model', { reasoningEffort: 'low' }],
    ]);
  });

  test('shows the feedback PR and the duplicate sources of a decision', async () => {
    addStack({ 2: [unresolvedThread('t2'), unresolvedThread('t2b')] });
    storePrFixItems(db, fixturePrUrl(2), [
      fixtureDecision('t2', { fixBranch: 'feature-1', title: 'Shared limit', author: 'bot[bot]' }),
      fixtureDecision('t2b', { outcome: 'duplicate', duplicateOf: 'thread:t2#1' }),
    ]);

    const item = section(await runDecide(1), '#### 1. Shared limit');
    expect(item).toContain(`- Fix PR: ${fixturePrUrl(1)}`);
    expect(item).toContain(`- Feedback PR: ${fixturePrUrl(2)} (different from the fix PR`);
    expect(item).toContain('- Author: bot[bot] (bot)');
    expect(item).toContain('- Location: src/index.ts:10');
    expect(item).toContain('- A: Rename it');
    expect(item).toContain('- `thread:t2b`, item 1');
    expect(item).toContain('  - Author: reviewer (person)');
    // The feedback PR is above the selected PR, but its threads must also be current.
    expect(mocks.refreshPrStatus.mock.calls.map(([, url]) => url)).toEqual([
      fixturePrUrl(1),
      fixturePrUrl(2),
    ]);
  });

  test('tells the agent when the recorded fix branch has no open PR', async () => {
    addStack();
    addDecision(2, { fixBranch: 'merged-branch' });
    const item = section(await runDecide(2), '#### 1. Decision of PR 2');
    expect(item).toContain('- Fix branch: `feature-2`');
    expect(item).toContain('the recorded fix branch was `merged-branch`');
  });

  test('includes only the comments of people from after the record', async () => {
    const comment = (
      id: string,
      day: number,
      body: string
    ): NonNullable<Threads[number]['comments']>[number] => ({
      commentId: id,
      author: 'alice',
      body,
      createdAt: `2026-01-0${day}T00:00:00.000Z`,
    });
    addStack({
      1: [
        {
          ...unresolvedThread('t1'),
          comments: [
            comment('c1', 1, 'The first comment'),
            comment('c2', 3, 'AI Response: these are the options'),
            comment('c3', 4, 'Use option B.\nIt is simpler.'),
          ],
        },
      ],
    });
    addDecision(1, { sourceUpdatedAt: '2026-01-01T00:00:00.000Z' });

    const item = section(await runDecide(1), '#### 1. Decision of PR 1');
    expect(item).toContain('New comments after the record:');
    expect(item).toContain(
      '- alice (person), 2026-01-04T00:00:00.000Z:\n      Use option B.\n      It is simpler.'
    );
    expect(item).toContain('Original text:\n\n  The first comment');
    expect(item).not.toContain('AI Response');
  });

  test('shows full feedback and falls back to the saved text when the source is missing', async () => {
    const time = '2026-01-01T00:00:00.000Z';
    const fullMessage = 'Please rename this.\n\nThe current name is also used by the public API.';
    const thread = unresolvedThread('t1');
    addFixturePr(db, 1, {
      reviewThreads: [{ ...thread, comments: [{ ...thread.comments[0], body: fullMessage }] }],
      reviews: [{ author: 'reviewer', state: 'COMMENTED', submittedAt: time, body: fullMessage }],
    });
    mocks.fetchPrIssueComments.mockResolvedValueOnce([
      {
        databaseId: 42,
        author: 'reviewer',
        body: fullMessage,
        createdAt: time,
        updatedAt: time,
        url: null,
      },
    ]);
    storePrFixItems(db, fixturePrUrl(1), [
      fixtureDecision('t1', { title: 'Thread' }),
      fixtureDecision('t1', { title: 'Review', sourceKey: `review:reviewer:${time}` }),
      fixtureDecision('t1', { title: 'Conversation', sourceKey: 'comment:42' }),
      fixtureDecision('t1', { title: 'Missing message', sourceKey: 'comment:43' }),
    ]);

    const prompt = await runDecide(1);
    expect(mocks.fetchPrIssueComments).toHaveBeenCalledExactlyOnceWith('example', 'repo', 1);
    for (const title of ['Thread', 'Review', 'Conversation']) {
      const heading = prompt.match(new RegExp(String.raw`#### \d+\. ${title}\n`))?.[0].trimEnd();
      expect(heading).toBeDefined();
      expect(section(prompt, heading!)).toContain(
        'Original text:\n\n  Please rename this.\n  \n  The current name is also used by the public API.'
      );
    }
    const heading = prompt.match(/#### \d+\. Missing message/)?.[0];
    expect(heading).toBeDefined();
    expect(section(prompt, heading!)).toContain('Original text:\n\n  Please rename this.\n\n');
  });

  test('gives the commands for the version control system', async () => {
    addStack();
    addDecision(1);
    const jjPrompt = await runDecide(1);
    expect(jjPrompt).toContain(
      'jj git push --bookmark "feature-1" --bookmark "feature-2" --bookmark "feature-3"'
    );
    expect(jjPrompt).not.toContain('--force-with-lease');

    const gitPrompt = buildPrDecidePrompt({
      path: loadDecisionPath(db, { owner: 'example', repo: 'repo', prNumber: 1 }),
      otherBranches: [],
      threads: new Map(),
      feedbackBodies: new Map(),
      recordTargets: [],
      usingJj: false,
    });
    expect(gitPrompt).toContain('--force-with-lease');
    expect(gitPrompt).not.toContain('jj ');
  });

  test('ends without a workspace when there are no open decisions', async () => {
    addStack();
    // Only PR 3 has a decision, and PR 2 is below it.
    addDecision(3);
    await runDecide(2);
    expect(mocks.setupWorkspace).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.log.mock.calls.flat().join('\n')).toContain('have no open decisions');
  });

  test('refreshes the selected PR first, then refreshes the other PRs concurrently', async () => {
    addStack();
    addDecision(1);
    const selected = Promise.withResolvers<void>();
    const lower = Promise.withResolvers<void>();
    let lowerStarted = 0;
    mocks.refreshPrStatus.mockImplementation(async (_db, url) => {
      if (url === fixturePrUrl(3)) {
        await selected.promise;
      } else {
        lowerStarted += 1;
        await lower.promise;
      }
    });

    const run = runDecide(3);
    try {
      await vi.waitFor(() => expect(mocks.refreshPrStatus).toHaveBeenCalledTimes(1));
      expect(mocks.refreshPrStatus.mock.calls[0][1]).toBe(fixturePrUrl(3));
      selected.resolve();
      await vi.waitFor(() => expect(lowerStarted).toBe(2));
      expect(mocks.execute).not.toHaveBeenCalled();
    } finally {
      selected.resolve();
      lower.resolve();
      await run;
      mocks.refreshPrStatus.mockImplementation(async () => {});
    }

    expect(mocks.log.mock.calls.flat().join('\n')).toContain('related PR statuses');
  });

  test('gets the threads from GitHub before it collects the decisions', async () => {
    addStack();
    addDecision(1);
    mocks.refreshPrStatus.mockImplementation(async (_db, url) => {
      if (url === fixturePrUrl(1)) {
        addFixturePr(db, 1, { reviewThreads: [{ ...unresolvedThread('t1'), isResolved: true }] });
      }
    });
    await runDecide(2);
    expect(mocks.execute).not.toHaveBeenCalled();

    mocks.refreshPrStatus.mockRejectedValue(new Error('GitHub is down'));
    addDecision(2);
    await runDecide(2);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(mocks.warn.mock.calls.flat().join('\n')).toContain('GitHub is down');
    mocks.refreshPrStatus.mockImplementation(async () => {});
  });

  test('refuses a PR that is not open', async () => {
    addFixturePr(db, 1, { state: 'merged' });
    await expect(runDecide(1)).rejects.toThrow('PR #1 is merged');
  });

  test('refuses to start while a different session runs in the stack', async () => {
    addStack();
    addDecision(1);
    const jobId = recordJobStart(db, {
      jobType: 'pr-fix',
      prUrl: fixturePrUrl(3),
      pid: process.pid,
    });
    await expect(runDecide(1)).rejects.toThrow(
      `A pr-fix session for ${fixturePrUrl(3)} already runs in this stack`
    );

    markJobFinished(db, jobId, 'completed');
    // A chat does not change the stack, and a process that is gone does not either.
    recordJobStart(db, { jobType: 'chat', prUrl: fixturePrUrl(3), pid: process.pid });
    recordJobStart(db, { jobType: 'pr-decide', prUrl: fixturePrUrl(3), pid: 2 ** 30 });
    await runDecide(1);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });
});
