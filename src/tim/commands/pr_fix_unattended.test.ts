import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { constructGitHubRepositoryId } from '../../common/github/pull_requests.js';
import type { PrIssueComment } from '../../common/github/pr_status.js';
import { openDatabase } from '../db/database.js';
import { listRecentInboxItems } from '../db/inbox_item.js';
import { storePrFixItems } from '../db/pr_fix_item.js';
import { getPrStatusByUrl } from '../db/pr_status.js';
import { getOrCreateProject } from '../db/project.js';
import {
  addFixturePr,
  FIXTURE_OWNER,
  FIXTURE_REPO,
  fixtureDecision,
  fixturePrUrl,
  unresolvedThread,
} from '../shepherd_bot/test_fixtures.js';
import { handlePrFixCommand, type PrFixCommandOptions } from './pr.js';

// GitHub, the workspace, and the agent are not available in a test. All other code is real.
const mocks = vi.hoisted(() => ({
  db: { current: null as unknown },
  log: vi.fn<(...args: unknown[]) => void>(),
  refreshPrStatus: vi.fn<(db: Database, prUrl: string) => Promise<unknown>>(),
  fetchPrIssueComments: vi.fn<() => Promise<unknown[]>>(async () => []),
  setupWorkspace: vi.fn(async () => ({ baseDir: '/tmp/workspace', planFile: '' })),
  runWithHeadlessAdapter: vi.fn(async (options: { callback: () => Promise<unknown> }) =>
    options.callback()
  ),
  buildExecutorAndLog: vi.fn(),
  execute: vi.fn<(prompt: string) => Promise<void>>(async () => {}),
}));

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  log: mocks.log,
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
vi.mock('../../common/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/git.js')>()),
  fetchRemoteBranch: async () => true,
  trackJjStackBookmarks: vi.fn(),
  remoteBranchExists: async () => true,
  isBranchBehindRemoteBase: async () => false,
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
  loadEffectiveConfig: async () => ({}),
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

const PR_URL = fixturePrUrl(42);

describe('tim pr fix --unattended', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    mocks.buildExecutorAndLog.mockReturnValue({ execute: mocks.execute });
    mocks.refreshPrStatus.mockImplementation(async (database, prUrl) =>
      getPrStatusByUrl(database, prUrl)
    );
    db = openDatabase(':memory:');
    mocks.db.current = db;
    projectId = getOrCreateProject(db, constructGitHubRepositoryId(FIXTURE_OWNER, FIXTURE_REPO), {
      origin: 'created',
    }).id;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    db.close(false);
  });

  function addPr(threadIds: string[]): void {
    addFixturePr(db, 42, {
      lastFetchedAt: new Date().toISOString(),
      reviewThreads: threadIds.map(unresolvedThread),
    });
  }

  function runFix(options: PrFixCommandOptions = { unattended: true }): Promise<void> {
    return handlePrFixCommand(
      undefined,
      { pr: PR_URL, ...options },
      { parent: { parent: { opts: () => ({}) } } }
    );
  }

  const inboxSummaries = (): Array<string | null> =>
    listRecentInboxItems(db, { projectId, includeRead: true }).map((item) => item.summary);

  test('runs one turn without user input', async () => {
    addPr(['thread-1']);
    await runFix();

    expect(mocks.buildExecutorAndLog.mock.calls[0][1]).toMatchObject({
      noninteractive: true,
      terminalInput: false,
      closeTerminalInputOnResult: true,
      endSessionTool: false,
      disableInactivityTimeout: false,
    });
    expect(mocks.runWithHeadlessAdapter).toHaveBeenCalledWith(
      expect.objectContaining({ interactive: false })
    );
    const prompt = mocks.execute.mock.calls[0][0];
    expect(prompt).toContain('This session is unattended');
    expect(prompt).toContain(
      `tim pr record-fix-items ${PR_URL} --input /tmp/workspace/.tim/tmp/pr-fix-items-42-`
    );
    expect(inboxSummaries()).toEqual([]);
  });

  test('keeps the session open for the user without the option', async () => {
    addPr(['thread-1']);
    await runFix({});
    expect(mocks.buildExecutorAndLog.mock.calls[0][1]).toMatchObject({
      closeTerminalInputOnResult: false,
      endSessionTool: true,
      disableInactivityTimeout: true,
    });
    expect(mocks.execute.mock.calls[0][0]).toContain('## After the User Decides');
  });

  test('ends without a workspace when all threads wait for a decision', async () => {
    addPr(['thread-1']);
    storePrFixItems(db, PR_URL, [fixtureDecision('thread-1')]);

    await runFix();
    expect(mocks.setupWorkspace).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.log.mock.calls.flat().join('\n')).toContain(
      'All 1 unresolved review threads wait for a decision of the user.'
    );

    // The user can still decide in an interactive session.
    await runFix({});
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  test.each([{ unattended: true }, {}])(
    'runs with %j for a comment without unresolved threads',
    async (options) => {
      addPr([]);
      mocks.fetchPrIssueComments.mockResolvedValueOnce([
        {
          databaseId: 7,
          author: 'alice',
          body: 'Please fix the typo.',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          url: null,
        } satisfies PrIssueComment,
      ]);
      await runFix(options);
      expect(mocks.execute.mock.calls[0][0]).toContain('Please fix the typo.');

      await runFix(options);
      expect(mocks.execute).toHaveBeenCalledTimes(1);
    }
  );

  test('reuses conversation comments returned by the PR refresh', async () => {
    addFixturePr(db, 42);
    const issueComments: PrIssueComment[] = [
      {
        databaseId: 7,
        author: 'alice',
        body: 'Please fix the typo from the refresh.',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: null,
        url: null,
      },
    ];
    mocks.refreshPrStatus.mockResolvedValueOnce({
      ...getPrStatusByUrl(db, PR_URL)!,
      issueComments,
    });

    await runFix();

    expect(mocks.execute.mock.calls[0][0]).toContain(issueComments[0].body);
    expect(mocks.fetchPrIssueComments).not.toHaveBeenCalled();
  });

  test('refreshes the PR and writes no inbox item for new decisions, also when the session fails', async () => {
    addPr(['thread-1', 'thread-2']);
    mocks.execute.mockImplementationOnce(async () => {
      storePrFixItems(db, PR_URL, [fixtureDecision('thread-1')]);
      throw new Error('The executor failed');
    });
    await expect(runFix()).rejects.toThrow('The executor failed');
    expect(mocks.refreshPrStatus).toHaveBeenLastCalledWith(db, PR_URL);
    expect(inboxSummaries()).toEqual([]);
  });

  test('an interactive session writes no inbox item', async () => {
    addPr(['thread-1']);
    mocks.execute.mockImplementationOnce(async () => {
      storePrFixItems(db, PR_URL, [fixtureDecision('thread-1')]);
    });
    await runFix({});
    expect(inboxSummaries()).toEqual([]);
  });
});
