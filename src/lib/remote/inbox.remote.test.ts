import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeCommand, invokeQuery } from '$lib/test-utils/invoke_command.js';
import { enrichInboxItems } from '$lib/server/inbox_enrichment.js';
import { SessionManager } from '$lib/server/session_manager.js';
import { setSessionManager } from '$lib/server/session_context.js';
import { openDatabase } from '$tim/db/database.js';
import {
  INBOX_ITEM_KINDS,
  getPrDecisionsDedupeKey,
  markInboxItemsRead as markInboxItemsReadRows,
  type InboxItemKind,
  type InboxItemRow,
  type UpsertInboxItemInput,
  upsertInboxItem,
} from '$tim/db/inbox_item.js';
import { linkPlanToPr, upsertPrStatus } from '$tim/db/pr_status.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';

let currentDb: Database;

const { refreshedScopes } = vi.hoisted(() => ({
  refreshedScopes: [] as { projectId: string; includeRead?: boolean }[],
}));

vi.mock('$app/server', () => {
  function query(
    _schema: unknown,
    fn: (arg: { projectId: string; includeRead?: boolean }) => Promise<unknown>
  ): (arg: { projectId: string; includeRead?: boolean }) => Promise<unknown> {
    const wrapper = (arg: { projectId: string; includeRead?: boolean }): Promise<unknown> => {
      const result = Promise.resolve(fn(arg)) as Promise<unknown> & {
        refresh: () => Promise<void>;
      };
      result.refresh = async (): Promise<void> => {
        refreshedScopes.push({ projectId: arg.projectId, includeRead: arg.includeRead });
      };
      return result;
    };
    Object.defineProperty(wrapper, '__', { value: { type: 'query', id: '', name: '' } });
    return wrapper;
  }

  function command(
    _schema: unknown,
    fn: (arg: unknown) => Promise<unknown>
  ): (arg: unknown) => Promise<unknown> {
    const wrapper = async (arg: unknown): Promise<unknown> => fn(arg);
    Object.defineProperty(wrapper, '__', { value: { type: 'command', id: '', name: '' } });
    return wrapper;
  }

  return { command, query };
});

vi.mock('$lib/server/init.js', () => ({
  getServerContext: async () => ({
    config: {} as never,
    db: currentDb,
  }),
}));

describe('inbox remote functions', () => {
  let projectId: number;
  let otherProjectId: number;
  let nextPrNumber: number;

  beforeEach(() => {
    currentDb = openDatabase(':memory:');
    projectId = getOrCreateProject(currentDb, 'github.com__example__repo').id;
    otherProjectId = getOrCreateProject(currentDb, 'github.com__other__repo').id;
    nextPrNumber = 1;
    refreshedScopes.length = 0;
    setSessionManager(null);
  });

  afterEach(() => {
    setSessionManager(null);
    currentDb.close(false);
  });

  function seedInboxItem(overrides: Partial<UpsertInboxItemInput> = {}): InboxItemRow {
    const prNumber = overrides.prNumber === undefined ? nextPrNumber++ : overrides.prNumber;
    return upsertInboxItem(currentDb, {
      projectId,
      kind: 'pr_comment',
      prUrl: `https://github.com/example/repo/pull/${prNumber ?? nextPrNumber++}`,
      prNumber,
      repo: 'example/repo',
      prTitle: `Pull request ${prNumber ?? 'external'}`,
      actor: 'alice',
      summary: 'Inbox summary',
      eventAt: '2026-08-01T00:00:00.000Z',
      ...overrides,
    });
  }

  function addPlanLink(
    prUrl: string,
    planUuid: string,
    planId: number,
    linkedProjectId = projectId
  ): void {
    const prNumber = Number(prUrl.split('/').at(-1));
    const pr = upsertPrStatus(currentDb, {
      prUrl,
      owner: 'example',
      repo: 'repo',
      prNumber,
      title: `Linked PR ${prNumber}`,
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-08-01T00:00:00.000Z',
    });
    nonSyncedUpsertPlan(currentDb, linkedProjectId, {
      uuid: planUuid,
      planId,
      title: `Plan ${planId}`,
      filename: `${planId}.plan.md`,
    });
    linkPlanToPr(currentDb, planUuid, pr.status.id);
  }

  test('enriches hrefs, linked plans, and action descriptors for every inbox kind', async () => {
    const singlePlanUrl = 'https://github.com/example/repo/pull/101';
    const multiplePlanUrl = 'https://github.com/example/repo/pull/102';
    const orphanUrl = 'https://github.com/example/repo/pull/108';

    addPlanLink(singlePlanUrl, 'plan-single', 1);
    addPlanLink(multiplePlanUrl, 'plan-multiple-a', 2);
    addPlanLink(multiplePlanUrl, 'plan-multiple-b', 3);

    const rows = [
      seedInboxItem({ kind: 'review_requested', prNumber: 101, prUrl: singlePlanUrl }),
      seedInboxItem({ kind: 'pr_comment', prNumber: 102, prUrl: multiplePlanUrl }),
      seedInboxItem({ kind: 'review_thread_reply', prNumber: 103 }),
      seedInboxItem({ kind: 'pr_merged', prNumber: 104 }),
      seedInboxItem({ kind: 'pr_approved', prNumber: 105 }),
      seedInboxItem({
        kind: 'ci_failure',
        prNumber: null,
        prUrl: 'https://github.com/example/repo/pull/106',
      }),
      seedInboxItem({ kind: 'merge_queue_removed', prNumber: 107 }),
      seedInboxItem({ prNumber: 108, prUrl: orphanUrl }),
    ];

    rows.push(upsertInboxItem(currentDb, { projectId, kind: 'correct_report', prTitle: '1 new' }));

    const items = enrichInboxItems(currentDb, rows);
    expect(items.at(-1)).toMatchObject({
      kind: 'correct_report',
      pr_url: null,
      viewHref: { href: `/projects/${projectId}/corrections`, external: false },
      planHref: null,
      action: { type: null },
    });

    expect(items.find((item) => item.id === rows[0].id)).toMatchObject({
      viewHref: { href: `/projects/${projectId}/prs/101`, external: false },
      planHref: `/projects/${projectId}/plans/plan-single`,
      action: {
        type: 'review-guide',
        projectId,
        prNumber: 101,
        planUuid: 'plan-single',
      },
    });

    const multiplePlanItem = items.find((item) => item.id === rows[1].id);
    expect(multiplePlanItem).toMatchObject({
      viewHref: { href: `/projects/${projectId}/prs/102`, external: false },
      planHref: null,
      action: { type: 'pr-fix', projectId, prNumber: 102 },
    });
    expect(multiplePlanItem?.action).not.toHaveProperty('planUuid');

    const expectedActions: Array<[InboxItemKind, string | null, number | null]> = [
      ['review_requested', 'review-guide', 101],
      ['pr_comment', 'pr-fix', 102],
      ['review_thread_reply', null, 103],
      ['pr_merged', null, 104],
      ['pr_approved', null, 105],
      ['ci_failure', 'ci-fix', null],
      ['merge_queue_removed', 'github', 107],
    ];
    for (const [kind, type, prNumber] of expectedActions) {
      const item = items.find((candidate) => candidate.kind === kind);
      expect(item).toBeDefined();
      expect(item?.action).toMatchObject({ type, projectId, prNumber });
    }

    const externalItem = items.find((item) => item.kind === 'ci_failure');
    expect(externalItem?.viewHref).toEqual({
      href: 'https://github.com/example/repo/pull/106',
      external: true,
    });

    const orphanItem = items.find((item) => item.pr_number === 108);
    expect(orphanItem?.viewHref).toEqual({ href: orphanUrl, external: true });
  });

  test('links only the item for new decisions to the Decisions section', () => {
    const prUrl = 'https://github.com/example/repo/pull/301';
    const notify = seedInboxItem({ kind: 'shepherd_bot', prNumber: 301, prUrl });
    const decisions = seedInboxItem({
      kind: 'shepherd_bot',
      prNumber: 301,
      prUrl,
      dedupeKey: getPrDecisionsDedupeKey(prUrl),
    });
    expect(decisions.id).not.toBe(notify.id);

    const hrefOf = (row: InboxItemRow): string | undefined =>
      enrichInboxItems(currentDb, [row])[0].viewHref?.href;
    expect(hrefOf(decisions)).toBe(`/projects/${projectId}/shepherd#decisions`);
    expect(hrefOf(notify)).not.toContain('#decisions');
  });

  test('links the result of a draft preparation to the shepherd page', () => {
    const row = seedInboxItem({
      kind: 'pr_draft_prepared',
      prNumber: 302,
      prUrl: 'https://github.com/example/repo/pull/302',
    });
    expect(enrichInboxItems(currentDb, [row])[0]).toMatchObject({
      viewHref: { href: `/projects/${projectId}/shepherd`, external: false },
      action: { type: null },
    });
  });

  test('scopes query results to one project or all projects and returns unread count', async () => {
    const { getInboxItems } = await import('./inbox.remote.js');
    const projectItem = seedInboxItem({
      prNumber: 201,
      eventAt: '2026-08-01T03:00:00.000Z',
    });
    const otherProjectItem = seedInboxItem({
      projectId: otherProjectId,
      prNumber: 202,
      prUrl: 'https://github.com/other/repo/pull/202',
      repo: 'other/repo',
      eventAt: '2026-08-01T02:00:00.000Z',
    });
    const readItem = seedInboxItem({
      prNumber: 203,
      eventAt: '2026-08-01T01:00:00.000Z',
    });
    markInboxItemsReadRows(currentDb, [readItem.id]);

    await expect(invokeQuery(getInboxItems, { projectId: 'all' })).resolves.toMatchObject({
      unreadCount: 2,
      totalCount: 3,
      items: [
        expect.objectContaining({ id: projectItem.id, project_id: projectId }),
        expect.objectContaining({ id: otherProjectItem.id, project_id: otherProjectId }),
      ],
    });

    await expect(
      invokeQuery(getInboxItems, { projectId: String(projectId) })
    ).resolves.toMatchObject({
      unreadCount: 1,
      totalCount: 2,
      items: [expect.objectContaining({ id: projectItem.id, project_id: projectId })],
    });

    await expect(
      invokeQuery(getInboxItems, { projectId: String(otherProjectId) })
    ).resolves.toMatchObject({
      unreadCount: 1,
      totalCount: 1,
      items: [expect.objectContaining({ id: otherProjectItem.id, project_id: otherProjectId })],
    });
  });

  test('returns and counts comments, replies, PR decisions, and corrections reports', async () => {
    const comment = seedInboxItem({ kind: 'pr_comment', prNumber: 501 });
    const reply = seedInboxItem({ kind: 'review_thread_reply', prNumber: 502 });
    const prUrl = 'https://github.com/example/repo/pull/503';
    const decision = seedInboxItem({
      kind: 'shepherd_bot',
      prNumber: 503,
      prUrl,
      dedupeKey: getPrDecisionsDedupeKey(prUrl),
    });
    seedInboxItem({ kind: 'shepherd_bot', prNumber: 503, prUrl });
    const report = seedInboxItem({ kind: 'correct_report', prNumber: null });
    const hiddenKinds = INBOX_ITEM_KINDS.filter(
      (kind) =>
        kind !== 'pr_comment' &&
        kind !== 'review_thread_reply' &&
        kind !== 'shepherd_bot' &&
        kind !== 'correct_report'
    );
    hiddenKinds.forEach((kind, index) => seedInboxItem({ kind, prNumber: 510 + index }));

    const { getInboxItems } = await import('./inbox.remote.js');
    for (const includeRead of [false, true]) {
      const result = await invokeQuery(getInboxItems, { projectId: 'all', includeRead });
      expect(result.items.map((item) => item.id).sort()).toEqual(
        [comment.id, reply.id, decision.id, report.id].sort()
      );
      expect(result.items.find((item) => item.id === decision.id)?.viewHref).toEqual({
        href: `/projects/${projectId}/shepherd#decisions`,
        external: false,
      });
      expect(result.items.find((item) => item.id === report.id)?.viewHref).toEqual({
        href: `/projects/${projectId}/corrections`,
        external: false,
      });
      expect(result.unreadCount).toBe(4);
      expect(result.totalCount).toBe(4);
    }
  });

  test('returns the newest 50 items while counting every unread item', async () => {
    const seededRows = Array.from({ length: 55 }, (_, index) =>
      seedInboxItem({
        prNumber: 600 + index,
        eventAt: new Date(Date.UTC(2026, 7, 1, 0, index, 0)).toISOString(),
      })
    );

    const { getInboxItems } = await import('./inbox.remote.js');
    const result = await invokeQuery(getInboxItems, { projectId: String(projectId) });

    expect(result.unreadCount).toBe(55);
    expect(result.totalCount).toBe(55);
    expect(result.items).toHaveLength(50);
    expect(result.items.map((item) => item.id)).toEqual(
      seededRows
        .slice(5)
        .reverse()
        .map((row) => row.id)
    );
    expect(result.items.map((item) => item.last_event_at)).toEqual(
      seededRows
        .slice(5)
        .reverse()
        .map((row) => row.last_event_at)
    );
  });

  test('totalCount includes read items and unreadCount never exceeds totalCount with >100 items', async () => {
    const total = 120;
    const readCount = 30;
    for (let i = 0; i < total; i++) {
      seedInboxItem({
        prNumber: 800 + i,
        eventAt: new Date(Date.UTC(2026, 7, 1, 0, i % 60, i)).toISOString(),
      });
    }

    const readIds = currentDb
      .prepare('SELECT id FROM inbox_item ORDER BY id LIMIT ?')
      .all(readCount) as Array<{ id: number }>;
    markInboxItemsReadRows(
      currentDb,
      readIds.map((row) => row.id)
    );

    const { getInboxItems } = await import('./inbox.remote.js');

    const unreadResult = await invokeQuery(getInboxItems, { projectId: String(projectId) });
    expect(unreadResult.totalCount).toBe(total);
    expect(unreadResult.unreadCount).toBe(total - readCount);
    expect(unreadResult.unreadCount).toBeLessThanOrEqual(unreadResult.totalCount);
    expect(unreadResult.items).toHaveLength(50);

    const includeReadResult = await invokeQuery(getInboxItems, {
      projectId: String(projectId),
      includeRead: true,
    });
    expect(includeReadResult.totalCount).toBe(total);
    expect(includeReadResult.unreadCount).toBe(total - readCount);
    expect(includeReadResult.items).toHaveLength(100);
  });

  test('marks selected inbox items read', async () => {
    const { markInboxItemsRead } = await import('./inbox.remote.js');
    const item = seedInboxItem({ prNumber: 301 });
    const untouchedItem = seedInboxItem({ prNumber: 302 });
    const otherProjectItem = seedInboxItem({
      projectId: otherProjectId,
      prNumber: 303,
      prUrl: 'https://github.com/other/repo/pull/303',
      repo: 'other/repo',
    });

    await invokeCommand(markInboxItemsRead, { ids: [item.id, otherProjectItem.id] });

    expect(refreshedScopes.map((s) => s.projectId)).toEqual([
      'all',
      'all',
      String(projectId),
      String(projectId),
      String(otherProjectId),
      String(otherProjectId),
    ]);
    expect(refreshedScopes.filter((s) => s.includeRead)).toHaveLength(3);

    const rows = currentDb
      .prepare('SELECT read_at, dismissed_at FROM inbox_item WHERE id = ?')
      .all(item.id) as Array<{ read_at: string | null; dismissed_at: string | null }>;
    expect(rows).toEqual([{ read_at: expect.any(String), dismissed_at: null }]);

    const untouchedRow = currentDb
      .prepare('SELECT read_at, dismissed_at FROM inbox_item WHERE id = ?')
      .get(untouchedItem.id) as { read_at: string | null; dismissed_at: string | null };
    expect(untouchedRow).toEqual({ read_at: null, dismissed_at: null });

    refreshedScopes.length = 0;
    await invokeCommand(markInboxItemsRead, { ids: [item.id, otherProjectItem.id] });
    expect(refreshedScopes.map((s) => s.projectId)).toEqual(['all', 'all']);
  });

  test('marks all items read for one project and then across all projects', async () => {
    const { markAllInboxItemsRead } = await import('./inbox.remote.js');
    const projectItem = seedInboxItem({ prNumber: 401 });
    const otherProjectItem = seedInboxItem({
      projectId: otherProjectId,
      prNumber: 402,
      prUrl: 'https://github.com/other/repo/pull/402',
      repo: 'other/repo',
    });
    const futureItem = seedInboxItem({
      prNumber: 403,
      eventAt: '2099-01-01T00:00:00.000Z',
    });

    await invokeCommand(markAllInboxItemsRead, { projectId: String(projectId) });
    expect(refreshedScopes.map((s) => s.projectId)).toEqual([
      'all',
      'all',
      String(projectId),
      String(projectId),
    ]);

    const afterProjectRead = currentDb
      .prepare('SELECT id, read_at FROM inbox_item ORDER BY id')
      .all() as Array<{ id: number; read_at: string | null }>;
    expect(afterProjectRead).toEqual([
      { id: projectItem.id, read_at: expect.any(String) },
      { id: otherProjectItem.id, read_at: null },
      { id: futureItem.id, read_at: null },
    ]);

    const globalProjectItem = seedInboxItem({
      prNumber: 404,
      eventAt: '2026-08-01T00:00:00.000Z',
    });

    refreshedScopes.length = 0;
    await invokeCommand(markAllInboxItemsRead, { projectId: 'all' });

    expect(refreshedScopes.map((s) => s.projectId)).toEqual([
      'all',
      'all',
      String(projectId),
      String(projectId),
      String(otherProjectId),
      String(otherProjectId),
    ]);

    const afterAllRead = currentDb
      .prepare('SELECT read_at FROM inbox_item ORDER BY id')
      .all() as Array<{ read_at: string | null }>;
    expect(afterAllRead).toEqual([
      { read_at: expect.any(String) },
      { read_at: expect.any(String) },
      { read_at: null },
      { read_at: expect.any(String) },
    ]);
    expect(globalProjectItem.id).toBeGreaterThan(futureItem.id);
  });

  test('dismisses an inbox item and marks it read', async () => {
    const { dismissInboxItem, getInboxItems } = await import('./inbox.remote.js');
    const item = seedInboxItem({ prNumber: 501 });

    await invokeCommand(dismissInboxItem, { id: item.id });
    expect(refreshedScopes.map((s) => s.projectId)).toEqual([
      'all',
      'all',
      String(projectId),
      String(projectId),
    ]);

    const row = currentDb
      .prepare('SELECT read_at, dismissed_at FROM inbox_item WHERE id = ?')
      .get(item.id) as { read_at: string | null; dismissed_at: string | null };
    expect(row.read_at).not.toBeNull();
    expect(row.dismissed_at).not.toBeNull();

    await expect(
      invokeQuery(getInboxItems, { projectId: String(projectId) })
    ).resolves.toMatchObject({
      unreadCount: 0,
      totalCount: 0,
      items: [],
    });
  });

  describe('inbox:updated SSE emission', () => {
    function withRecordedEmissions(): { emissions: number[][] } {
      const manager = new SessionManager(currentDb, { autoPruneIntervalMs: 0 });
      const emissions: number[][] = [];
      manager.subscribe('inbox:updated', (payload) => {
        emissions.push([...payload.projectIds]);
      });
      setSessionManager(manager);
      return { emissions };
    }

    test('does not throw when no session manager is initialized', async () => {
      const { markInboxItemsRead } = await import('./inbox.remote.js');
      const item = seedInboxItem({ prNumber: 701 });

      await expect(invokeCommand(markInboxItemsRead, { ids: [item.id] })).resolves.toBeUndefined();
    });

    test('emits inbox:updated with the affected project id on markInboxItemsRead', async () => {
      const { markInboxItemsRead } = await import('./inbox.remote.js');
      const { emissions } = withRecordedEmissions();
      const item = seedInboxItem({ prNumber: 702 });

      await invokeCommand(markInboxItemsRead, { ids: [item.id] });

      expect(emissions).toEqual([[projectId]]);
    });

    test('emits inbox:updated for both project ids when marking items across projects', async () => {
      const { markInboxItemsRead } = await import('./inbox.remote.js');
      const { emissions } = withRecordedEmissions();
      const item = seedInboxItem({ prNumber: 703 });
      const otherProjectItem = seedInboxItem({
        projectId: otherProjectId,
        prNumber: 704,
        prUrl: 'https://github.com/other/repo/pull/704',
        repo: 'other/repo',
      });

      await invokeCommand(markInboxItemsRead, { ids: [item.id, otherProjectItem.id] });

      expect(emissions).toHaveLength(1);
      expect(emissions[0]).toEqual(expect.arrayContaining([projectId, otherProjectId]));
      expect(emissions[0]).toHaveLength(2);
    });

    test('does not emit inbox:updated when nothing was actually marked read', async () => {
      const { markInboxItemsRead } = await import('./inbox.remote.js');
      const { emissions } = withRecordedEmissions();
      const item = seedInboxItem({ prNumber: 705 });
      await invokeCommand(markInboxItemsRead, { ids: [item.id] });

      emissions.length = 0;
      await invokeCommand(markInboxItemsRead, { ids: [item.id] });

      expect(emissions).toEqual([]);
    });

    test('emits inbox:updated for the affected project on markAllInboxItemsRead', async () => {
      const { markAllInboxItemsRead } = await import('./inbox.remote.js');
      const { emissions } = withRecordedEmissions();
      seedInboxItem({ prNumber: 706 });

      await invokeCommand(markAllInboxItemsRead, { projectId: String(projectId) });

      expect(emissions).toEqual([[projectId]]);
    });

    test('emits inbox:updated for every project when marking all as read across all projects', async () => {
      const { markAllInboxItemsRead } = await import('./inbox.remote.js');
      const { emissions } = withRecordedEmissions();
      seedInboxItem({ prNumber: 707 });
      seedInboxItem({
        projectId: otherProjectId,
        prNumber: 708,
        prUrl: 'https://github.com/other/repo/pull/708',
        repo: 'other/repo',
      });

      await invokeCommand(markAllInboxItemsRead, { projectId: 'all' });

      expect(emissions).toHaveLength(1);
      expect(emissions[0]).toEqual(expect.arrayContaining([projectId, otherProjectId]));
      expect(emissions[0]).toHaveLength(2);
    });

    test('emits inbox:updated for the affected project on dismissInboxItem', async () => {
      const { dismissInboxItem } = await import('./inbox.remote.js');
      const { emissions } = withRecordedEmissions();
      const item = seedInboxItem({ prNumber: 709 });

      await invokeCommand(dismissInboxItem, { id: item.id });

      expect(emissions).toEqual([[projectId]]);
    });
  });
});
