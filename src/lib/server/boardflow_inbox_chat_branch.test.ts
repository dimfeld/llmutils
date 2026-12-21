import type { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { BoardflowApi, type BoardflowIssuePullRequest } from '$common/boardflow/api.js';
import { openDatabase } from '$tim/db/database.js';
import { upsertPrStatus, type PrStatusRow } from '$tim/db/pr_status.js';
import { getOrCreateProject } from '$tim/db/project.js';

import {
  findInboxChatPullRequest,
  selectInboxChatPullRequest,
  type InboxChatPrCandidate,
} from './boardflow_inbox_chat_branch.js';

function pr(
  number: number,
  baseBranch: string,
  overrides: Partial<InboxChatPrCandidate> = {}
): InboxChatPrCandidate {
  return {
    owner: 'owner',
    repo: 'repo',
    pr_number: number,
    pr_url: `https://github.com/owner/repo/pull/${number}`,
    state: 'open',
    head_branch: `b${number}`,
    base_branch: baseBranch,
    latest_commit_pushed_at: null,
    pr_updated_at: null,
    ...overrides,
  };
}

describe('selectInboxChatPullRequest', () => {
  function select(
    linked: InboxChatPrCandidate[],
    openPrs: InboxChatPrCandidate[] = linked
  ): number | null {
    return selectInboxChatPullRequest(linked, openPrs)?.number ?? null;
  }

  test('gives null without an open PR', () => {
    expect(select([])).toBeNull();
    expect(select([pr(1, 'main', { state: 'merged' }), pr(2, 'main', { state: 'closed' })])).toBe(
      null
    );
  });

  test('uses the branch of a single open PR', () => {
    expect(
      selectInboxChatPullRequest([pr(1, 'main'), pr(2, 'b1', { state: 'merged' })], [])
    ).toEqual({ number: 1, url: 'https://github.com/owner/repo/pull/1', headBranch: 'b1' });
  });

  test('uses the top of a stack, also when a lower branch is newer', () => {
    const linked = [
      pr(3, 'b2', { latest_commit_pushed_at: '2026-12-01T00:00:00Z' }),
      pr(1, 'main', { latest_commit_pushed_at: '2026-12-09T00:00:00Z' }),
      pr(2, 'b1'),
    ];
    expect(select(linked)).toBe(3);
  });

  test('follows an unlinked PR in the middle of the stack, and does not select unlinked PRs', () => {
    const linked = [
      pr(1, 'main', { latest_commit_pushed_at: '2026-12-09T00:00:00Z' }),
      pr(3, 'b2'),
    ];
    expect(select(linked, [...linked, pr(2, 'b1'), pr(4, 'b3')])).toBe(3);
  });

  test('uses the most recently updated branch when the stack splits', () => {
    const base = pr(1, 'main', { latest_commit_pushed_at: '2026-12-09T00:00:00Z' });
    const left = pr(2, 'b1', { latest_commit_pushed_at: '2026-12-05T00:00:00Z' });
    // Without a push time, the update time of the PR counts.
    const right = pr(3, 'b1', { pr_updated_at: '2026-12-06T00:00:00Z' });
    expect(select([base, left, right])).toBe(3);
    expect(
      select([base, { ...left, latest_commit_pushed_at: '2026-12-07T00:00:00Z' }, right])
    ).toBe(2);
  });

  test('stops at a branch cycle', () => {
    const a = pr(1, 'b2', { latest_commit_pushed_at: '2026-12-01T00:00:00Z' });
    const b = pr(2, 'b1', { latest_commit_pushed_at: '2026-12-02T00:00:00Z' });
    expect(select([a, b])).toBe(2);
  });
});

describe('findInboxChatPullRequest', () => {
  let server: ReturnType<typeof Bun.serve>;
  let pullRequests: BoardflowIssuePullRequest[] | null;
  let db: Database;
  let projectId: number;
  let refreshed: string[];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch: (req) =>
        pullRequests && new URL(req.url).pathname === '/api/v1/issues/BF-12'
          ? Response.json({ data: { pull_requests: pullRequests } })
          : Response.json({ error: { code: 'internal', message: 'down' } }, { status: 500 }),
    });
  });

  afterAll(() => {
    server.stop(true);
  });

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__Owner__Repo', { origin: 'created' }).id;
    pullRequests = [];
    refreshed = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close(false);
  });

  function link(
    number: number,
    options: { repository?: string; state?: BoardflowIssuePullRequest['state'] } = {}
  ): BoardflowIssuePullRequest {
    return {
      url: `https://github.com/${options.repository ?? 'owner/repo'}/pull/${number}`,
      state: options.state ?? 'unknown',
      relation: 'closing',
      source: 'auto',
    };
  }

  function store(number: number, baseBranch: string, state = 'open'): { status: PrStatusRow } {
    return upsertPrStatus(db, {
      prUrl: `https://github.com/Owner/Repo/pull/${number}`,
      owner: 'Owner',
      repo: 'Repo',
      prNumber: number,
      title: `PR ${number}`,
      state,
      draft: false,
      headBranch: `b${number}`,
      baseBranch,
      lastFetchedAt: '2026-12-01T10:00:00.000Z',
    });
  }

  async function find(
    refreshPr: (db: Database, prUrl: string) => Promise<{ status: PrStatusRow }> = async () => {
      throw new Error('GitHub is down');
    }
  ): Promise<number | null> {
    const result = await findInboxChatPullRequest(db, projectId, 'BF-12', {
      createApi: async () => new BoardflowApi({ baseUrl: `http://localhost:${server.port}` }),
      refreshPr: (database, prUrl) => {
        refreshed.push(prUrl);
        return refreshPr(database, prUrl);
      },
    });
    return result?.number ?? null;
  }

  test('uses the stored stack and the stored state, without a request to GitHub', async () => {
    store(1, 'main');
    store(2, 'b1');
    store(3, 'b2');
    store(4, 'b3', 'merged');
    pullRequests = [link(1), link(3), link(4, { state: 'open' })];
    expect(await find()).toBe(3);
    expect(refreshed).toEqual([]);
  });

  test('ignores PRs of other repositories and PRs that are merged', async () => {
    pullRequests = [link(5, { repository: 'owner/other' }), link(6, { state: 'merged' })];
    expect(await find()).toBeNull();
    expect(refreshed).toEqual([]);
  });

  test('fetches a PR that is not stored', async () => {
    store(1, 'main');
    pullRequests = [link(1), link(2)];
    expect(await find(async () => store(2, 'b1'))).toBe(2);
    expect(refreshed).toEqual(['https://github.com/owner/repo/pull/2']);
  });

  test('uses the PRs that it can read when GitHub fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store(1, 'main');
    pullRequests = [link(1), link(2)];
    expect(await find()).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('uses trunk when Boardflow fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store(1, 'main');
    pullRequests = null;
    expect(await find()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
