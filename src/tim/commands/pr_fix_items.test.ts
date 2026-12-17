import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { PLAN_ARTIFACTS_MARKER_PREFIX } from '../../common/github/comment_markers.js';
import { constructGitHubRepositoryId } from '../../common/github/pull_requests.js';
import { appendIssuesToBody } from '../../common/github/pr_reviews.js';
import type { PrIssueComment } from '../../common/github/pr_status.js';
import {
  AUTO_REVIEW_MARKER,
  isReviewGuideCommentBody,
  REVIEW_GUIDE_COMMENT_MARKER,
} from '../../common/github/review_guide_comment_marker.js';
import { openDatabase } from '../db/database.js';
import {
  getPrDecisionsDedupeKey,
  listRecentInboxItems,
  upsertInboxItem,
} from '../db/inbox_item.js';
import {
  requestPrDraftPreparations,
  updatePrDraftPreparation,
} from '../db/pr_draft_preparation.js';
import { listOpenPrDecisions, listPrFixItems, storePrFixItems } from '../db/pr_fix_item.js';
import { getPrStatusByUrl, type PrReviewRow, type PrStatusDetail } from '../db/pr_status.js';
import { getOrCreateProject } from '../db/project.js';
import {
  addFixturePr,
  FIXTURE_OWNER,
  FIXTURE_REPO,
  fixtureDecision,
  fixturePrUrl,
  unresolvedThread,
} from '../shepherd_bot/test_fixtures.js';
import {
  handlePrRecordFixItemsCommand,
  notifyNewPrDecisions,
  recordPrFixItems,
  selectPrFixWork,
  type PrFixMode,
  type PrFixWork,
  type RecordPrFixItemsDependencies,
  type RecordPrFixItemsOptions,
} from './pr_fix_items.js';

const URL = fixturePrUrl(1);
const TIME = '2026-01-01T10:00:00.000Z';
const LATER = '2026-01-02T10:00:00.000Z';

function comment(overrides: Partial<PrIssueComment> = {}): PrIssueComment {
  return {
    databaseId: 42,
    author: 'person',
    body: 'Please fix the typo.',
    createdAt: TIME,
    updatedAt: TIME,
    url: `${URL}#issuecomment-42`,
    ...overrides,
  } as PrIssueComment;
}

function review(overrides: Partial<PrReviewRow> = {}): PrReviewRow {
  return {
    id: 1,
    pr_status_id: 1,
    author: 'reviewer',
    state: 'COMMENTED',
    body: 'The retry limit is not correct.',
    submitted_at: TIME,
    ...overrides,
  } as PrReviewRow;
}

const DECISION = {
  outcome: 'needs_decision',
  title: 'Choose a name',
  originalText: 'Please rename this.',
  options: ['A: Rename it', 'B: Keep it'],
  recommendation: 'A',
};
const FIXED = { outcome: 'fixed', title: 'Null check', action: 'Added the check' };

describe('pr_fix_items', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, constructGitHubRepositoryId(FIXTURE_OWNER, FIXTURE_REPO)).id;
  });

  afterEach(() => {
    db.close(false);
  });

  function addThread(
    threadId: string,
    createdAt: string = TIME
  ): ReturnType<typeof unresolvedThread> {
    const thread = unresolvedThread(threadId);
    return { ...thread, comments: [{ ...thread.comments![0], createdAt }] };
  }

  describe('selectPrFixWork', () => {
    function select(
      mode: PrFixMode,
      feedback: { comments?: PrIssueComment[]; reviews?: PrReviewRow[] } = {}
    ): PrFixWork {
      const detail = getPrStatusByUrl(db, URL, { includeReviewThreads: true }) as PrStatusDetail;
      return selectPrFixWork(
        db,
        [detail],
        [
          {
            prUrl: URL,
            issueComments: feedback.comments ?? [],
            reviewSummaries: feedback.reviews ?? [],
          },
        ],
        mode
      );
    }
    const threadIds = (threads: PrFixWork['threads']): string[] =>
      threads.map(({ thread }) => thread.thread.thread_id);

    test('an unattended session gets held threads only as context', () => {
      addFixturePr(db, 1, { reviewThreads: [addThread('t1'), addThread('t2')] });
      storePrFixItems(db, URL, [fixtureDecision('t1', { sourceUpdatedAt: TIME })]);

      const unattended = select('unattended');
      expect(threadIds(unattended.threads)).toEqual(['t2']);
      expect(threadIds(unattended.context.threads)).toEqual(['t1']);
      const interactive = select('interactive');
      expect(threadIds(interactive.threads)).toEqual(['t1', 't2']);
      expect(interactive.context.threads).toEqual([]);

      addFixturePr(db, 1, { reviewThreads: [addThread('t1')] });
      expect(select('unattended').hasWork).toBe(false);
      expect(select('interactive').hasWork).toBe(true);

      // A new comment opens the thread again.
      addFixturePr(db, 1, { reviewThreads: [addThread('t1', LATER)] });
      expect(threadIds(select('unattended').threads)).toEqual(['t1']);
    });

    test('a comment or a review summary is work until it is handled', () => {
      addFixturePr(db, 1);
      const comments = [comment()];
      const reviews = [review()];
      expect(select('unattended', { comments }).hasWork).toBe(true);
      expect(select('unattended', { reviews }).hasWork).toBe(true);
      expect(select('interactive', { comments }).hasWork).toBe(true);
      expect(select('interactive').hasWork).toBe(false);

      const handled = { outcome: 'fixed', action: 'Done', sourceUpdatedAt: TIME } as const;
      storePrFixItems(db, URL, [
        { ...fixtureDecision('', handled), sourceKey: 'comment:42' },
        { ...fixtureDecision('', handled), sourceKey: `review:reviewer:${TIME}` },
      ]);
      for (const mode of ['unattended', 'interactive'] as const) {
        const work = select(mode, { comments, reviews });
        expect(work.hasWork).toBe(false);
        expect(work.context.feedback[0].issueComments).toEqual(comments);
        expect(work.context.feedback[0].reviewSummaries).toEqual(reviews);
        // An edit makes it work again.
        expect(select(mode, { comments: [comment({ updatedAt: LATER })] }).hasWork).toBe(true);
      }
    });

    test('a comment with an open decision is work only for an interactive session', () => {
      addFixturePr(db, 1);
      storePrFixItems(db, URL, [
        { ...fixtureDecision('', { sourceUpdatedAt: TIME }), sourceKey: 'comment:42' },
      ]);
      expect(select('unattended', { comments: [comment()] }).hasWork).toBe(false);
      expect(select('interactive', { comments: [comment()] }).hasWork).toBe(true);
    });

    test('the output of tim itself is no reason for a session', () => {
      addFixturePr(db, 1);
      const guide = comment({ body: `${REVIEW_GUIDE_COMMENT_MARKER}\nGuide` });
      expect(isReviewGuideCommentBody(guide.body)).toBe(true);
      const comments = [
        guide,
        comment({ body: 'AI Response: done' }),
        comment({ body: `${PLAN_ARTIFACTS_MARKER_PREFIX} x -->\nProof` }),
      ];
      const autoReview = `${AUTO_REVIEW_MARKER}\nNo issues found`;
      const work = select('unattended', { comments, reviews: [review({ body: autoReview })] });
      expect(work.hasWork).toBe(false);

      const withIssue = appendIssuesToBody(autoReview, [
        {
          id: 1,
          file: 'src/a.ts',
          line: '2',
          start_line: null,
          side: 'RIGHT',
          severity: 'major',
          content: 'A problem',
          suggestion: null,
        },
      ]);
      const other = select('unattended', { comments, reviews: [review({ body: withIssue })] });
      expect(other.hasWork).toBe(true);
      // The guide can help the agent when there is other work.
      expect(other.feedback[0].issueComments).toEqual([guide]);
    });
  });

  describe('recordPrFixItems', () => {
    const refreshPrStatus = vi.fn(async (): Promise<void> => {});
    const fetchPrIssueComments = vi.fn(async (): Promise<PrIssueComment[]> => [comment()]);
    const deps: RecordPrFixItemsDependencies = { refreshPrStatus, fetchPrIssueComments };

    beforeEach(() => {
      refreshPrStatus.mockReset();
      fetchPrIssueComments.mockClear();
      addFixturePr(db, 1, {
        reviewThreads: [addThread('t1'), addThread('t2')],
        reviews: [{ author: 'reviewer', state: 'COMMENTED', submittedAt: TIME }],
      });
    });

    function record(items: unknown[], options: RecordPrFixItemsOptions = {}): Promise<unknown> {
      return recordPrFixItems(db, URL, { items }, options, deps);
    }

    test('records all source types, several items of one source, and duplicates', async () => {
      await record(
        [
          { ...FIXED, sourceKey: 'comment:42', itemNumber: 1, sourceUpdatedAt: TIME },
          { ...DECISION, sourceKey: 'comment:42', itemNumber: 2, sourceUpdatedAt: TIME },
          { ...FIXED, sourceKey: 'thread:t1', itemNumber: 1 },
          {
            sourceKey: `review:reviewer:${TIME}`,
            itemNumber: 1,
            outcome: 'duplicate',
            title: 'Same',
            duplicateOf: 'comment:42#2',
          },
        ],
        {}
      );
      expect(
        listPrFixItems(db, URL).map((i) => [
          i.source_key,
          i.item_number,
          i.outcome,
          i.source_updated_at,
          i.thread_id,
          i.fix_branch,
          i.duplicate_of,
        ])
      ).toEqual([
        ['comment:42', 1, 'fixed', TIME, null, 'feature-1', null],
        ['comment:42', 2, 'needs_decision', TIME, null, 'feature-1', null],
        // The time of the latest comment, and the time in the review key.
        ['thread:t1', 1, 'fixed', TIME, 't1', 'feature-1', null],
        [`review:reviewer:${TIME}`, 1, 'duplicate', TIME, null, 'feature-1', 'comment:42#2'],
      ]);
      expect(refreshPrStatus).not.toHaveBeenCalled();
      expect(fetchPrIssueComments).toHaveBeenCalledTimes(1);
    });

    test.each<[string, Record<string, unknown>, RegExp]>([
      ['an unknown outcome', { ...FIXED, outcome: 'done' }, /outcome/],
      ['an unknown field', { ...FIXED, extra: 1 }, /extra/],
      ['a malformed key', { ...FIXED, sourceKey: 'PRRT_1' }, /must be a source key/],
      ['item number 0', { ...FIXED, itemNumber: 0 }, /itemNumber/],
      ['no title', { ...FIXED, title: undefined }, /"title" is necessary/],
      ['no action', { ...FIXED, action: undefined }, /"action" is necessary/],
      ['no options', { ...DECISION, options: [] }, /"options"/],
      ['no first item', { outcome: 'duplicate', title: 'Same' }, /"duplicateOf" is necessary/],
      [
        'an unknown first item',
        { outcome: 'duplicate', title: 'Same', duplicateOf: 'thread:t9#1' },
        /"thread:t9#1", which does not exist/,
      ],
      [
        'a comment without its time',
        { ...FIXED, sourceKey: 'comment:42' },
        /"sourceUpdatedAt" is necessary/,
      ],
      ['a comment of another PR', { ...FIXED, sourceKey: 'comment:7' }, /does not belong to/],
      ['a review of another PR', { ...FIXED, sourceKey: `review:x:${TIME}` }, /does not belong/],
      ['an unknown branch', { ...FIXED, fixBranch: 'other' }, /Use one of: feature-1/],
    ])('rejects the file for %s and stores nothing', async (_name, item, error) => {
      await expect(
        record([
          { ...FIXED, sourceKey: 'thread:t2', itemNumber: 1 },
          { sourceKey: 'thread:t1', itemNumber: 1, ...item },
        ])
      ).rejects.toThrow(error);
      expect(listPrFixItems(db, URL)).toEqual([]);
    });

    test('rejects the same item twice, and a duplicate of a duplicate', async () => {
      const item = { ...FIXED, sourceKey: 'thread:t1', itemNumber: 1 };
      await expect(record([item, item])).rejects.toThrow(/more than one time/);
      const same = { outcome: 'duplicate', title: 'Same' };
      await expect(
        record([
          item,
          { ...same, sourceKey: 'thread:t1', itemNumber: 2, duplicateOf: 'thread:t1#1' },
          { ...same, sourceKey: 'thread:t2', itemNumber: 1, duplicateOf: 'thread:t1#2' },
        ])
      ).rejects.toThrow(/is also a duplicate/);
    });

    test('refreshes the PR one time for a thread that is not in the cache', async () => {
      const items = [
        { ...DECISION, sourceKey: 'thread:new1', itemNumber: 1 },
        { ...DECISION, sourceKey: 'thread:new2', itemNumber: 1 },
      ];
      await expect(record(items)).rejects.toThrow(/thread:new1#1: the source does not belong/);
      expect(refreshPrStatus).toHaveBeenCalledTimes(1);

      refreshPrStatus.mockImplementationOnce(async () => {
        addFixturePr(db, 1, { reviewThreads: [addThread('new1'), addThread('new2')] });
      });
      await record(items);
      expect(refreshPrStatus).toHaveBeenCalledTimes(2);
      expect(listOpenPrDecisions(db, URL)).toHaveLength(2);
    });

    test('accepts the branches of the open stack, and only the own branch of a closed PR', async () => {
      const item = { ...FIXED, sourceKey: 'thread:t1', itemNumber: 1 };
      addFixturePr(db, 2, { base: 'feature-1', head: 'stack-2' });
      await record([{ ...item, fixBranch: 'stack-2' }]);
      expect(listPrFixItems(db, URL)[0].fix_branch).toBe('stack-2');

      addFixturePr(db, 1, { state: 'merged', reviewThreads: [addThread('t1')] });
      await expect(record([{ ...item, fixBranch: 'stack-2' }])).rejects.toThrow(
        /not in the open stack/
      );
      await record([{ ...item, fixBranch: 'feature-1' }]);
      expect(listPrFixItems(db, URL)[0].fix_branch).toBe('feature-1');
    });

    test('replaces the items of a source by default', async () => {
      await record([
        { ...FIXED, sourceKey: 'thread:t1', itemNumber: 1 },
        { ...DECISION, sourceKey: 'thread:t1', itemNumber: 2 },
        { ...DECISION, sourceKey: 'thread:t2', itemNumber: 1 },
      ]);
      // The item that the duplicate names goes away with this file.
      await expect(
        record([
          { ...FIXED, sourceKey: 'thread:t1', itemNumber: 1 },
          {
            sourceKey: 'thread:t2',
            itemNumber: 1,
            outcome: 'duplicate',
            title: 'Same',
            duplicateOf: 'thread:t1#2',
          },
        ])
      ).rejects.toThrow(/does not exist/);
      await record([{ ...FIXED, sourceKey: 'thread:t1', itemNumber: 1 }]);
      expect(listPrFixItems(db, URL).map((i) => [i.source_key, i.item_number])).toEqual([
        ['thread:t2', 1],
        ['thread:t1', 1],
      ]);
    });

    test('closes a decision with only the key, outcome, and action with updateItems', async () => {
      await record([
        { ...DECISION, sourceKey: 'thread:t1', itemNumber: 1, path: 'src/a.ts', line: 3 },
        { ...DECISION, sourceKey: 'thread:t1', itemNumber: 2 },
      ]);
      const update = { sourceKey: 'thread:t1', itemNumber: 1, outcome: 'fixed', action: 'Done' };
      await expect(record([update])).rejects.toThrow(/"title" is necessary/);
      await record([update], { updateItems: true });

      const [first, second] = listPrFixItems(db, URL);
      expect(first).toMatchObject({
        outcome: 'fixed',
        action: 'Done',
        title: DECISION.title,
        original_text: DECISION.originalText,
        path: 'src/a.ts',
        line: 3,
        options: DECISION.options,
        source_updated_at: TIME,
      });
      expect(second.outcome).toBe('needs_decision');
    });

    test('the command reports a file that it cannot read', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-pr-fix-items-'));
      try {
        const input = path.join(dir, 'items.json');
        await fs.writeFile(input, '{ not json');
        await expect(handlePrRecordFixItemsCommand(URL, { input })).rejects.toThrow(
          /Could not read the JSON file/
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('notifyNewPrDecisions', () => {
    const refreshPrStatus = async (): Promise<void> => {};

    test('writes one inbox item with the number of decisions of this session', async () => {
      addFixturePr(db, 1, { reviewThreads: [addThread('t1'), addThread('t2'), addThread('t3')] });
      addFixturePr(db, 2);
      storePrFixItems(db, URL, [fixtureDecision('t1')]);
      db.run("UPDATE pr_fix_item SET updated_at = '2020-01-01T00:00:00.000Z'");
      const since = new Date(Date.now() - 1000);
      const urls = [URL, fixturePrUrl(2)];
      expect(await notifyNewPrDecisions(db, urls, since, { refreshPrStatus })).toEqual([]);

      storePrFixItems(db, URL, [fixtureDecision('t2'), fixtureDecision('t3')]);
      expect(await notifyNewPrDecisions(db, urls, since, { refreshPrStatus })).toEqual([URL]);
      const inbox = listRecentInboxItems(db, { projectId, includeRead: true });
      expect(inbox.map((item) => [item.kind, item.summary])).toEqual([
        ['shepherd_bot', 'A PR fix session for #1 left 2 review items that need your decision.'],
      ]);
    });

    test('does not replace a message of the shepherd bot for the same PR', async () => {
      addFixturePr(db, 1, { reviewThreads: [addThread('t1')] });
      upsertInboxItem(db, { projectId, kind: 'shepherd_bot', prUrl: URL, summary: 'Merge it' });
      const since = new Date(Date.now() - 1000);
      storePrFixItems(db, URL, [fixtureDecision('t1')]);
      await notifyNewPrDecisions(db, [URL], since, { refreshPrStatus });
      await notifyNewPrDecisions(db, [URL], since, { refreshPrStatus });

      const inbox = listRecentInboxItems(db, { projectId, includeRead: true });
      expect(inbox.map((item) => [item.dedupe_key, item.event_count]).toSorted()).toEqual([
        [getPrDecisionsDedupeKey(URL), 2],
        [`shepherd_bot:${URL}`, 1],
      ]);
    });

    test('writes no item for the session of a draft preparation', async () => {
      const addPr = (draft: boolean): number =>
        addFixturePr(db, 1, { draft, reviewThreads: [addThread('t1')] });
      const id = addPr(true);
      requestPrDraftPreparations(db, {
        prStatusIds: [id],
        projectId,
        planUuid: null,
        batchId: 'batch',
        agentEndedAt: TIME,
      });
      updatePrDraftPreparation(db, id, { state: 'fixing', fix_started_at: TIME });
      const since = new Date(Date.now() - 1000);
      storePrFixItems(db, URL, [fixtureDecision('t1')]);
      const notify = (): Promise<string[]> =>
        notifyNewPrDecisions(db, [URL], since, { refreshPrStatus });
      expect(await notify()).toEqual([]);
      expect(listRecentInboxItems(db, { projectId, includeRead: true })).toEqual([]);

      // The preparation gives no result for a PR that became ready during the session.
      addPr(false);
      expect(await notify()).toEqual([URL]);
      addPr(true);

      // A later session of the same PR is not a session of the preparation.
      updatePrDraftPreparation(db, id, { state: 'prepared' });
      expect(await notify()).toEqual([URL]);
      updatePrDraftPreparation(db, id, { state: 'fixing', fix_started_at: null });
      expect(await notify()).toEqual([URL]);
    });

    test('does not count a thread that is resolved after the refresh', async () => {
      addFixturePr(db, 1, { reviewThreads: [addThread('t1')] });
      const since = new Date(Date.now() - 1000);
      storePrFixItems(db, URL, [fixtureDecision('t1')]);
      const resolve = async (): Promise<void> => {
        addFixturePr(db, 1, { reviewThreads: [{ ...addThread('t1'), isResolved: true }] });
      };
      expect(await notifyNewPrDecisions(db, [URL], since, { refreshPrStatus: resolve })).toEqual(
        []
      );
      expect(listRecentInboxItems(db, { projectId, includeRead: true })).toEqual([]);
    });
  });
});
