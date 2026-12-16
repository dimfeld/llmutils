import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../logging.js', () => ({
  error: vi.fn(),
}));

import { getDefaultConfig, type TimConfig } from '../../tim/configSchema.js';
import {
  addSlackReaction,
  buildDailyDigestSlackPayload,
  buildSlackTestMessagePayload,
  buildReviewRequestSlackPayload,
  clearSlackClientCache,
  createFetchSlackHistorySender,
  createFetchSlackPinSender,
  isLatestSlackMessage,
  createFetchSlackReactionSender,
  createFetchSlackSender,
  createFetchSlackUnpinSender,
  createFetchSlackUpdateSender,
  getSlackPinSender,
  getSlackPostSender,
  getSlackReactionSender,
  getSlackUnpinSender,
  getSlackUpdateSender,
  postDailyDigestMessage,
  postReviewRequestMessage,
  postSlackTestMessage,
  updateDailyDigestMessage,
  type DailyDigestPayloadInput,
  type ReviewRequestPr,
  type ReviewRequestReviewer,
  type SlackBlock,
  type SlackPostResult,
  type SlackPostSenderArgs,
  type SlackReactionSenderArgs,
  type SlackUpdateSenderArgs,
} from './slack_client.js';

function buildConfig(slack: TimConfig['slack']): TimConfig {
  return { ...getDefaultConfig(), slack };
}

const testPr: ReviewRequestPr = {
  title: 'Add feature X',
  url: 'https://github.com/owner/repo/pull/42',
  author: 'alice',
  number: 42,
  owner: 'owner',
  repo: 'repo',
};

const mappedReviewer: ReviewRequestReviewer = { githubLogin: 'bob', slackUserId: 'U123BOB' };
const unmappedReviewer: ReviewRequestReviewer = { githubLogin: 'carol', slackUserId: null };
const unmappedReviewer2: ReviewRequestReviewer = { githubLogin: 'dave' };

function sectionText(block: SlackBlock): string {
  if (block.type !== 'section') {
    throw new Error(`Expected section block, received ${block.type}`);
  }

  return block.text.text;
}

function serializedBlocks(blocks: SlackBlock[]): string {
  return JSON.stringify(blocks);
}

function buildFetchResponse(options: {
  ok: boolean;
  status: number;
  jsonBody?: unknown;
  textBody?: string;
}): Response {
  return {
    ok: options.ok,
    status: options.status,
    json: async (): Promise<unknown> => options.jsonBody,
    text: async (): Promise<string> => options.textBody ?? '',
  } as Response;
}

describe('common/slack/slack_client', () => {
  beforeEach(() => {
    clearSlackClientCache();
  });

  afterEach(() => {
    clearSlackClientCache();
  });

  describe('buildReviewRequestSlackPayload', () => {
    test('formats mapped reviewers as <@id> and unmapped as backtick code spans', () => {
      const payload = buildReviewRequestSlackPayload('#reviews', testPr, [
        mappedReviewer,
        unmappedReviewer,
      ]);
      const blockText = payload.blocks[0].text.text;
      expect(blockText).toContain('<@U123BOB>');
      expect(blockText).toContain('`carol`');
    });

    test('multiple reviewers are joined by ", "', () => {
      const payload = buildReviewRequestSlackPayload('#reviews', testPr, [
        mappedReviewer,
        unmappedReviewer,
        unmappedReviewer2,
      ]);
      const blockText = payload.blocks[0].text.text;
      expect(blockText).toContain('<@U123BOB>, `carol`, `dave`');
    });

    test('annotates mixed new and re-requested reviewers', () => {
      const payload = buildReviewRequestSlackPayload('#reviews', testPr, [
        { ...mappedReviewer, requestKind: 'new' },
        { ...unmappedReviewer, requestKind: 're-request' },
      ]);
      const blockText = payload.blocks[0].text.text;

      expect(blockText).toContain('*Review Requested:*');
      expect(blockText).toContain('<@U123BOB> (new), `carol` (re-request)');
      expect(payload.text).toContain('bob (new), carol (re-request)');
    });

    test('does not annotate reviewers when all are new', () => {
      const payload = buildReviewRequestSlackPayload('#reviews', testPr, [
        { ...mappedReviewer, requestKind: 'new' },
        { ...unmappedReviewer, requestKind: 'new' },
      ]);
      const blockText = payload.blocks[0].text.text;

      expect(blockText).toContain('*Review Requested:*');
      expect(blockText).toContain('<@U123BOB>, `carol`');
      expect(blockText).not.toContain('(new)');
      expect(payload.text).not.toContain('(new)');
    });

    test('uses re-request title when all reviewers were previously requested', () => {
      const payload = buildReviewRequestSlackPayload('#reviews', testPr, [
        { ...mappedReviewer, requestKind: 're-request' },
        { ...unmappedReviewer, requestKind: 're-request' },
      ]);
      const blockText = payload.blocks[0].text.text;

      expect(blockText).toContain('*Review Re-Requested:*');
      expect(blockText).toContain('<@U123BOB> (re-request), `carol` (re-request)');
      expect(payload.text).toContain('Review Re-Requested on #42 - Add feature X');
    });

    test('PR title is rendered as a Slack mrkdwn link prefixed with the PR number', () => {
      const payload = buildReviewRequestSlackPayload('#reviews', testPr, [mappedReviewer]);
      const blockText = payload.blocks[0].text.text;
      expect(blockText).toContain('<https://linear.review/owner/repo/pull/42|#42 - Add feature X>');
    });

    test('author is present in the block text', () => {
      const payload = buildReviewRequestSlackPayload('#reviews', testPr, [mappedReviewer]);
      const blockText = payload.blocks[0].text.text;
      expect(blockText).toContain('alice');
    });

    test('includes PR change stats when available', () => {
      const payload = buildReviewRequestSlackPayload(
        '#reviews',
        {
          ...testPr,
          changedFiles: 3,
          additions: 42,
          deletions: 17,
        },
        [mappedReviewer]
      );
      const blockText = payload.blocks[0].text.text;

      expect(blockText).toContain('*Changes:* 3 files (+42/-17)');
      expect(payload.text).toContain('(3 files (+42/-17))');
    });

    test('omits PR change stats when unavailable', () => {
      const payload = buildReviewRequestSlackPayload('#reviews', testPr, [mappedReviewer]);
      const blockText = payload.blocks[0].text.text;

      expect(blockText).not.toContain('*Changes:*');
    });

    test('top-level text fallback contains title, author, and github logins', () => {
      const payload = buildReviewRequestSlackPayload('#reviews', testPr, [
        mappedReviewer,
        unmappedReviewer,
      ]);
      expect(payload.text).toBeTruthy();
      expect(payload.text).toContain('Add feature X');
      expect(payload.text).toContain('alice');
      expect(payload.text).toContain('bob');
      expect(payload.text).toContain('carol');
    });

    test('top-level text fallback escapes Slack control sequences and mentions', () => {
      const prWithMentions: ReviewRequestPr = {
        title: 'Please review <!channel>',
        url: 'https://github.com/owner/repo/pull/43',
        author: 'dev&<@U999>',
      };
      const payload = buildReviewRequestSlackPayload('#reviews', prWithMentions, [
        { githubLogin: 'alice&<@U123>', slackUserId: null },
      ]);

      expect(payload.text).not.toContain('<!channel>');
      expect(payload.text).not.toContain('<@');
      expect(payload.text).toContain('&lt;!channel&gt;');
      expect(payload.text).toContain('dev&amp;&lt;@U999&gt;');
      expect(payload.text).toContain('alice&amp;&lt;@U123&gt;');

      const blockText = payload.blocks[0].text.text;
      expect(blockText).toContain('&lt;!channel&gt;');
      expect(blockText).toContain('dev&amp;&lt;@U999&gt;');
      expect(blockText).toContain('`alice&amp;&lt;@U123&gt;`');
    });

    test('empty reviewers list renders the placeholder text', () => {
      const payload = buildReviewRequestSlackPayload('#reviews', testPr, []);
      expect(payload.blocks[0].text.text).toContain('_No reviewers listed_');
      expect(payload.text).toBeTruthy();
    });

    test('escapes & < > in title, author, and URL', () => {
      const prWithSpecials: ReviewRequestPr = {
        title: 'Fix <foo> & bar > baz',
        url: 'https://example.com/pr?a=1&b=2',
        author: 'dev<op>',
      };
      const payload = buildReviewRequestSlackPayload('#reviews', prWithSpecials, []);
      const blockText = payload.blocks[0].text.text;
      expect(blockText).toContain('Fix &lt;foo&gt; &amp; bar &gt; baz');
      expect(blockText).toContain('dev&lt;op&gt;');
      expect(blockText).toContain('a=1&amp;b=2');
    });

    test('backticks in github login are replaced with single quotes in code span', () => {
      const quirkyReviewer: ReviewRequestReviewer = {
        githubLogin: 'bot`name',
        slackUserId: null,
      };
      const payload = buildReviewRequestSlackPayload('#reviews', testPr, [quirkyReviewer]);
      const blockText = payload.blocks[0].text.text;
      expect(blockText).toContain("`bot'name`");
    });

    test('channel is set correctly in the payload', () => {
      const payload = buildReviewRequestSlackPayload('#code-reviews', testPr, [mappedReviewer]);
      expect(payload.channel).toBe('#code-reviews');
    });

    test('block type is section with mrkdwn text type', () => {
      const payload = buildReviewRequestSlackPayload('#ch', testPr, []);
      expect(payload.blocks).toHaveLength(1);
      expect(payload.blocks[0].type).toBe('section');
      expect(payload.blocks[0].text.type).toBe('mrkdwn');
    });
  });

  describe('postReviewRequestMessage with injected sender', () => {
    const config = buildConfig({
      workspaces: {
        work: { token: 'xoxb-test-token' },
      },
    });

    test('calls sender with resolved token and returns ok:true on success', async () => {
      const calls: SlackPostSenderArgs[] = [];
      const fakeSender = async (args: SlackPostSenderArgs): Promise<SlackPostResult> => {
        calls.push(args);
        return { ok: true };
      };

      const result = await postReviewRequestMessage({
        config,
        workspace: 'work',
        channel: '#reviews',
        pr: testPr,
        reviewers: [mappedReviewer],
        sender: fakeSender,
      });

      expect(result).toEqual({ ok: true });
      expect(calls).toHaveLength(1);
      expect(calls[0].token).toBe('xoxb-test-token');
      expect(calls[0].payload.channel).toBe('#reviews');
      expect(calls[0].payload.blocks).toHaveLength(1);
    });

    test('returns failure result when sender returns ok:false, does not throw', async () => {
      const fakeSender = async (_args: SlackPostSenderArgs): Promise<SlackPostResult> => {
        return { ok: false, error: 'channel_not_found' };
      };

      const result = await postReviewRequestMessage({
        config,
        workspace: 'work',
        channel: '#reviews',
        pr: testPr,
        reviewers: [mappedReviewer],
        sender: fakeSender,
      });

      expect(result).toEqual({ ok: false, error: 'channel_not_found' });
    });

    test('passes mixed mapped and unmapped reviewers to the sender payload', async () => {
      const calls: SlackPostSenderArgs[] = [];
      const fakeSender = async (args: SlackPostSenderArgs): Promise<SlackPostResult> => {
        calls.push(args);
        return { ok: true };
      };

      await postReviewRequestMessage({
        config,
        workspace: 'work',
        channel: '#reviews',
        pr: testPr,
        reviewers: [mappedReviewer, unmappedReviewer],
        sender: fakeSender,
      });

      const blockText = calls[0].payload.blocks[0].text.text;
      expect(blockText).toContain('<@U123BOB>');
      expect(blockText).toContain('`carol`');
    });

    test('throws on misconfigured workspace (workspace not in config)', async () => {
      const fakeSender = async (_args: SlackPostSenderArgs): Promise<SlackPostResult> => {
        return { ok: true };
      };

      await expect(
        postReviewRequestMessage({
          config,
          workspace: 'nonexistent',
          channel: '#reviews',
          pr: testPr,
          reviewers: [mappedReviewer],
          sender: fakeSender,
        })
      ).rejects.toThrow('"nonexistent" is not configured');
    });
  });

  describe('buildDailyDigestSlackPayload', () => {
    const digestBothBuckets: DailyDigestPayloadInput = {
      approvedUnmerged: [
        {
          prUrl: 'https://github.com/octocat/hello-world/pull/1',
          prNumber: 1,
          title: 'Approved PR',
          author: 'alice',
          approvedMs: 86_400_000,
          approvedLabel: '24 hours',
        },
      ],
      staleAwaitingReview: [
        {
          prUrl: 'https://github.com/octocat/hello-world/pull/2',
          prNumber: 2,
          title: 'Needs review',
          author: 'bob',
          reviewers: [
            { login: 'carol', waitedMs: 90_000_000, waitedLabel: '25 hours' },
            { login: 'dave', waitedMs: 180_000_000, waitedLabel: '2 days' },
          ],
        },
      ],
      otherReadyForReview: [],
    };

    test('formats both buckets with header, approved section, divider, and stale section', () => {
      const payload = buildDailyDigestSlackPayload(
        '#reviews',
        'octocat/hello-world',
        digestBothBuckets
      );

      expect(payload.channel).toBe('#reviews');
      expect(payload.blocks.map((block) => block.type)).toEqual([
        'section',
        'section',
        'divider',
        'section',
        'section',
      ]);
      expect(sectionText(payload.blocks[0])).toBe('*Daily PR digest — octocat/hello-world*');
      expect(sectionText(payload.blocks[1])).toContain('*Approved, not yet merged*');
      expect(sectionText(payload.blocks[3])).toContain('*Awaiting review*');
      expect(sectionText(payload.blocks[4])).toBe(
        '<https://github.com/octocat/hello-world/pulls?q=is%3Apr+is%3Aopen+user-review-requested%3A%40me|View all PRs awaiting your review> · <https://linear.app/deviceflow/reviews|Linear>'
      );
      expect(payload.unfurl_links).toBe(false);
      expect(payload.unfurl_media).toBe(false);
    });

    test('renders the awaiting-review-response section with reviewer, state, and elapsed time', () => {
      const payload = buildDailyDigestSlackPayload('#reviews', 'octocat/hello-world', {
        approvedUnmerged: [],
        staleAwaitingReview: [],
        awaitingReviewResponse: [
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/3',
            prNumber: 3,
            title: 'Awaiting response',
            author: 'erin',
            reviewResponseReviewer: 'frank',
            reviewResponseState: 'CHANGES_REQUESTED',
            reviewedMs: 90_000_000,
            reviewedLabel: '25 hours',
          },
        ],
        otherReadyForReview: [],
      });

      expect(payload.blocks.map((block) => block.type)).toEqual(['section', 'section', 'section']);
      const blocks = serializedBlocks(payload.blocks);
      expect(blocks).toContain('*Awaiting Review Response > 24 hours*');
      expect(blocks).toContain('`frank` requested changes 25 hours ago');
      expect(blocks).toContain('`erin`');
    });

    test('places the awaiting-response section between awaiting-review and other-ready with dividers', () => {
      const payload = buildDailyDigestSlackPayload('#reviews', 'octocat/hello-world', {
        approvedUnmerged: [],
        staleAwaitingReview: digestBothBuckets.staleAwaitingReview,
        awaitingReviewResponse: [
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/3',
            prNumber: 3,
            title: 'Awaiting response',
            author: 'erin',
            reviewResponseReviewer: 'frank',
            reviewResponseState: 'COMMENTED',
            reviewedMs: 90_000_000,
            reviewedLabel: '25 hours',
          },
        ],
        otherReadyForReview: [
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/4',
            prNumber: 4,
            title: 'Stale ready',
            author: 'gail',
            readyForReviewMs: 4 * 86_400_000,
            readyForReviewLabel: '4 days',
          },
        ],
      });

      expect(payload.blocks.map((block) => block.type)).toEqual([
        'section', // header
        'section', // awaiting review
        'divider',
        'section', // awaiting review response
        'divider',
        'section', // other ready
        'section', // footer
      ]);
      expect(sectionText(payload.blocks[3])).toContain('*Awaiting Review Response > 24 hours*');
    });

    test('omits divider and stale section when only approved bucket is populated', () => {
      const payload = buildDailyDigestSlackPayload('#reviews', 'octocat/hello-world', {
        approvedUnmerged: digestBothBuckets.approvedUnmerged,
        staleAwaitingReview: [],
        otherReadyForReview: [],
      });

      expect(payload.blocks.map((block) => block.type)).toEqual(['section', 'section', 'section']);
      expect(serializedBlocks(payload.blocks)).toContain('Approved, not yet merged');
      expect(serializedBlocks(payload.blocks)).not.toContain('Awaiting review');
    });

    test('omits approved section and divider when only stale bucket is populated', () => {
      const payload = buildDailyDigestSlackPayload('#reviews', 'octocat/hello-world', {
        approvedUnmerged: [],
        staleAwaitingReview: digestBothBuckets.staleAwaitingReview,
        otherReadyForReview: [],
      });

      expect(payload.blocks.map((block) => block.type)).toEqual(['section', 'section', 'section']);
      expect(serializedBlocks(payload.blocks)).not.toContain('Approved, not yet merged');
      expect(serializedBlocks(payload.blocks)).toContain('Awaiting review');
    });

    test('renders PR links and plain login code spans without Slack mentions', () => {
      const payload = buildDailyDigestSlackPayload(
        '#reviews',
        'octocat/hello-world',
        digestBothBuckets
      );
      const blocks = serializedBlocks(payload.blocks);

      expect(blocks).toContain(
        '<https://linear.review/octocat/hello-world/pull/1|#1 - Approved PR>'
      );
      expect(blocks).toContain('`alice`');
      expect(blocks).toContain('approved 24 hours ago');
      expect(blocks).toContain(
        '<https://linear.review/octocat/hello-world/pull/2|#2 - Needs review>'
      );
      expect(blocks).toContain('`bob`');
      expect(blocks).not.toContain('<@');
    });

    test('renders cached PR change stats on digest lines', () => {
      const payload = buildDailyDigestSlackPayload('#reviews', 'octocat/hello-world', {
        approvedUnmerged: [
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/1',
            prNumber: 1,
            title: 'Approved PR',
            author: 'alice',
            changedFiles: 3,
            additions: 42,
            deletions: 17,
          },
        ],
        staleAwaitingReview: [
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/2',
            prNumber: 2,
            title: 'Needs review',
            author: 'bob',
            changedFiles: 1,
            additions: 8,
            deletions: 0,
            reviewers: [{ login: 'carol', waitedMs: 90_000_000, waitedLabel: '25 hours' }],
          },
        ],
        otherReadyForReview: [
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/3',
            prNumber: 3,
            title: 'Ready PR',
            author: 'dana',
            changedFiles: 5,
            additions: 100,
            deletions: 9,
            readyForReviewLabel: '4 days',
          },
        ],
      });

      const blocks = serializedBlocks(payload.blocks);

      expect(blocks).toContain('`alice` · +42/-17');
      expect(blocks).toContain('`bob` · +8/-0 — waiting on `carol`');
      expect(blocks).toContain('`dana` · +100/-9 — ready for 4 days');
      expect(blocks).not.toContain('3 files');
      expect(blocks).not.toContain('1 file');
    });

    test('lists all waiting reviewers as plain logins with a single shortest waited label', () => {
      const payload = buildDailyDigestSlackPayload(
        '#reviews',
        'octocat/hello-world',
        digestBothBuckets
      );
      const staleText = sectionText(payload.blocks[3]);

      // carol (25 hours) is shorter than dave (2 days), so the single time uses carol's label.
      expect(staleText).toContain('`carol`, `dave` (25 hours)');
      expect(staleText).not.toContain('2 days');
    });

    test('prefixes stacked PRs with a leading stacked marker and leaves others unmarked', () => {
      const digest: DailyDigestPayloadInput = {
        approvedUnmerged: [
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/1',
            prNumber: 1,
            title: 'Stacked PR',
            author: 'alice',
            isStacked: true,
          },
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/2',
            prNumber: 2,
            title: 'Normal PR',
            author: 'bob',
          },
        ],
        staleAwaitingReview: [],
        otherReadyForReview: [],
      };

      const payload = buildDailyDigestSlackPayload('#reviews', 'octocat/hello-world', digest);
      const approvedText = sectionText(payload.blocks[1]);

      // Marker leads the line (right after the bullet) so stacked PRs are easy to scan.
      expect(approvedText).toContain(
        '• 🔗 stacked · <https://linear.review/octocat/hello-world/pull/1|#1 - Stacked PR>'
      );
      // Non-stacked PRs are unchanged: no marker.
      expect(approvedText).toContain(
        '• <https://linear.review/octocat/hello-world/pull/2|#2 - Normal PR>'
      );
      expect(approvedText).not.toContain(
        '🔗 stacked · <https://linear.review/octocat/hello-world/pull/2'
      );
    });

    test('renders both sections when different PRs are approved and awaiting review', () => {
      const digest: DailyDigestPayloadInput = {
        approvedUnmerged: [
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/9',
            prNumber: 9,
            title: 'Approved but waiting',
            author: 'alice',
          },
        ],
        staleAwaitingReview: [
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/10',
            prNumber: 10,
            title: 'Needs review',
            author: 'carol',
            reviewers: [{ login: 'bob', waitedMs: 90_000_000, waitedLabel: '25 hours' }],
          },
        ],
        otherReadyForReview: [],
      };

      const payload = buildDailyDigestSlackPayload('#reviews', 'octocat/hello-world', digest);
      const approvedText = sectionText(payload.blocks[1]);
      const staleText = sectionText(payload.blocks[3]);

      expect(payload.blocks.map((block) => block.type)).toEqual([
        'section',
        'section',
        'divider',
        'section',
        'section',
      ]);
      expect(approvedText).toContain(
        '<https://linear.review/octocat/hello-world/pull/9|#9 - Approved but waiting>'
      );
      expect(staleText).toContain(
        '<https://linear.review/octocat/hello-world/pull/10|#10 - Needs review>'
      );
      expect(staleText).toContain('`bob` (25 hours)');
      expect(staleText).toContain('— waiting on `bob` (25 hours)');
      expect(serializedBlocks(payload.blocks)).not.toContain('<@');
    });

    test('renders other ready PRs with ready duration and previous review timing', () => {
      const payload = buildDailyDigestSlackPayload('#reviews', 'octocat/hello-world', {
        approvedUnmerged: [],
        staleAwaitingReview: [],
        otherReadyForReview: [
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/11',
            prNumber: 11,
            title: 'Quiet ready PR',
            author: 'dana',
            readyForReviewMs: 4 * 24 * 3_600_000,
            readyForReviewLabel: '4 days',
            previousReviewMs: 25 * 3_600_000,
            previousReviewLabel: '25 hours',
          },
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/12',
            prNumber: 12,
            title: 'Never reviewed PR',
            author: 'erin',
            readyForReviewMs: 5 * 24 * 3_600_000,
            readyForReviewLabel: '5 days',
          },
        ],
      });

      const otherReadyText = sectionText(payload.blocks[1]);

      expect(payload.blocks.map((block) => block.type)).toEqual(['section', 'section', 'section']);
      expect(otherReadyText).toContain('*Other PRs ready for review for > 3 days*');
      expect(otherReadyText).toContain(
        '<https://linear.review/octocat/hello-world/pull/11|#11 - Quiet ready PR>'
      );
      expect(otherReadyText).toContain('ready for 4 days; previous review 25 hours ago');
      expect(otherReadyText).toContain('ready for 5 days; no previous review');
      expect(serializedBlocks(payload.blocks)).not.toContain('<@');
    });

    test('escapes Slack mrkdwn control characters in titles, authors, reviewers, and wait labels', () => {
      const payload = buildDailyDigestSlackPayload('#reviews', 'octo&cat/repo<main>', {
        approvedUnmerged: [
          {
            prUrl: 'https://github.com/octo/repo/pull/3?x=1&y=<bad>',
            prNumber: 3,
            title: 'Fix & <broken> > thing',
            author: 'dev&<@U999>`name',
          },
        ],
        staleAwaitingReview: [
          {
            prUrl: 'https://github.com/octo/repo/pull/4',
            prNumber: 4,
            title: 'Review <this> & that',
            author: 'author<raw>',
            reviewers: [
              {
                login: 'reviewer&<@U123>`name',
                waitedMs: 90_000_000,
                waitedLabel: '25 <hours> & counting',
              },
            ],
          },
        ],
        otherReadyForReview: [],
      });
      const blocks = serializedBlocks(payload.blocks);

      expect(blocks).toContain('octo&amp;cat/repo&lt;main&gt;');
      expect(blocks).toContain('Fix &amp; &lt;broken&gt; &gt; thing');
      expect(blocks).toContain("`dev&amp;&lt;@U999&gt;'name`");
      expect(blocks).toContain('Review &lt;this&gt; &amp; that');
      expect(blocks).toContain("`reviewer&amp;&lt;@U123&gt;'name`");
      expect(blocks).toContain('25 &lt;hours&gt; &amp; counting');
      expect(blocks).not.toContain('Fix & <broken>');
      expect(blocks).not.toContain('repo<main>');
      expect(blocks).not.toContain('<@U123>');
      expect(blocks).not.toContain('<@U999>');
    });

    test('chunks a large bucket across multiple section blocks under the Slack size limit', () => {
      const approvedUnmerged = Array.from({ length: 200 }, (_, index) => ({
        prUrl: `https://github.com/octocat/hello-world/pull/${index}`,
        prNumber: index,
        title: `A reasonably long pull request title number ${index} that takes up space`,
        author: `contributor-${index}`,
      }));

      const payload = buildDailyDigestSlackPayload('#reviews', 'octocat/hello-world', {
        approvedUnmerged,
        staleAwaitingReview: [],
        otherReadyForReview: [],
      });

      const sectionBlocks = payload.blocks.filter((block) => block.type === 'section');
      // header + multiple approved sections
      expect(sectionBlocks.length).toBeGreaterThan(2);
      for (const block of sectionBlocks) {
        expect(sectionText(block).length).toBeLessThanOrEqual(2900);
      }
      // Every PR line is still present across the chunked blocks.
      const allText = serializedBlocks(payload.blocks);
      expect(allText).toContain('/pull/0|');
      expect(allText).toContain('/pull/199|');
      // Title only appears on the first approved section block, not repeated per chunk.
      const titleOccurrences = sectionBlocks.filter((block) =>
        sectionText(block).includes('*Approved, not yet merged*')
      ).length;
      expect(titleOccurrences).toBe(1);
    });

    describe('prioritized review groups', () => {
      const groupedDigest: DailyDigestPayloadInput = {
        approvedUnmerged: [],
        otherReadyForReview: [],
        staleAwaitingReview: [
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/10',
            prNumber: 10,
            title: 'Critical fix',
            author: 'alice',
            labels: ['review-p-0'],
            reviewers: [{ login: 'carol', waitedMs: 90_000_000, waitedLabel: '25 hours' }],
          },
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/11',
            prNumber: 11,
            title: 'Important change',
            author: 'bob',
            labels: ['review-p-1'],
            reviewers: [{ login: 'dave', waitedMs: 90_000_000, waitedLabel: '25 hours' }],
          },
          {
            prUrl: 'https://github.com/octocat/hello-world/pull/12',
            prNumber: 12,
            title: 'Routine cleanup',
            author: 'erin',
            labels: ['chore'],
            reviewers: [{ login: 'frank', waitedMs: 90_000_000, waitedLabel: '25 hours' }],
          },
        ],
      };
      const grouping = {
        reviewGroups: [
          { name: 'ASAP', label: 'review-p-0' },
          { name: 'High Priority', label: 'review-p-1' },
        ],
        defaultGroupName: 'Regular Priority',
      };

      test('renders configured groups in priority order with a default group for the rest', () => {
        const payload = buildDailyDigestSlackPayload(
          '#reviews',
          'octocat/hello-world',
          groupedDigest,
          grouping
        );
        const text = serializedBlocks(payload.blocks);

        expect(text).toContain('*Awaiting review — ASAP (review-p-0)*');
        expect(text).toContain('*Awaiting review — High Priority (review-p-1)*');
        // The trailing default group has no label suffix.
        expect(text).toContain('*Awaiting review — Regular Priority*');
        // No ungrouped "Awaiting review" title when grouping is active.
        expect(text).not.toContain('*Awaiting review*');

        // Sections appear in configured order, default last.
        const asapIndex = text.indexOf('— ASAP');
        const highIndex = text.indexOf('— High Priority');
        const regularIndex = text.indexOf('— Regular Priority');
        expect(asapIndex).toBeLessThan(highIndex);
        expect(highIndex).toBeLessThan(regularIndex);

        // Each PR lands under its group.
        const asapText = sectionText(
          payload.blocks.find((block) => sectionText(block).includes('— ASAP'))
        );
        expect(asapText).toContain('Critical fix');
        expect(asapText).not.toContain('Important change');
      });

      test('places a PR matching multiple labels in the highest-priority group only', () => {
        const payload = buildDailyDigestSlackPayload(
          '#reviews',
          'octocat/hello-world',
          {
            ...groupedDigest,
            staleAwaitingReview: [
              {
                prUrl: 'https://github.com/octocat/hello-world/pull/20',
                prNumber: 20,
                title: 'Double labeled',
                author: 'alice',
                labels: ['review-p-1', 'review-p-0'],
                reviewers: [{ login: 'carol', waitedMs: 90_000_000, waitedLabel: '25 hours' }],
              },
            ],
          },
          grouping
        );

        const asapText = sectionText(
          payload.blocks.find((block) => sectionText(block).includes('— ASAP'))
        );
        expect(asapText).toContain('Double labeled');
        // Only one section carries the PR title (no High Priority duplicate).
        const occurrences = payload.blocks.filter((block) =>
          sectionText(block).includes('Double labeled')
        ).length;
        expect(occurrences).toBe(1);
      });

      test('omits empty groups', () => {
        const payload = buildDailyDigestSlackPayload(
          '#reviews',
          'octocat/hello-world',
          {
            ...groupedDigest,
            staleAwaitingReview: [groupedDigest.staleAwaitingReview[2]],
          },
          grouping
        );
        const text = serializedBlocks(payload.blocks);

        expect(text).not.toContain('— ASAP');
        expect(text).not.toContain('— High Priority');
        expect(text).toContain('— Regular Priority');
      });

      test('falls back to the ungrouped section when no review groups are configured', () => {
        const payload = buildDailyDigestSlackPayload(
          '#reviews',
          'octocat/hello-world',
          groupedDigest,
          { reviewGroups: [] }
        );
        const text = serializedBlocks(payload.blocks);

        expect(text).toContain('*Awaiting review*');
        expect(text).not.toContain('— ASAP');
      });
    });
  });

  describe('postDailyDigestMessage with injected sender', () => {
    const config = buildConfig({
      workspaces: {
        work: { token: 'xoxb-test-token' },
      },
    });

    test('returns ok without invoking sender when all digest sections are empty', async () => {
      const calls: SlackPostSenderArgs[] = [];
      const fakeSender = async (args: SlackPostSenderArgs): Promise<SlackPostResult> => {
        calls.push(args);
        return { ok: true };
      };

      const result = await postDailyDigestMessage({
        config,
        workspace: 'work',
        channel: '#reviews',
        repoFullName: 'octocat/hello-world',
        digest: { approvedUnmerged: [], staleAwaitingReview: [], otherReadyForReview: [] },
        sender: fakeSender,
      });

      expect(result).toEqual({ ok: true });
      expect(calls).toHaveLength(0);
    });

    test('applies the workspace reviewGroups config to the posted payload', async () => {
      const groupedConfig = buildConfig({
        workspaces: {
          work: {
            token: 'xoxb-test-token',
            dailyDigest: {
              reviewGroups: [{ name: 'ASAP', label: 'review-p-0' }],
            },
          },
        },
      });
      const calls: SlackPostSenderArgs[] = [];
      const fakeSender = async (args: SlackPostSenderArgs): Promise<SlackPostResult> => {
        calls.push(args);
        return { ok: true };
      };

      const result = await postDailyDigestMessage({
        config: groupedConfig,
        workspace: 'work',
        channel: '#reviews',
        repoFullName: 'octocat/hello-world',
        digest: {
          approvedUnmerged: [],
          otherReadyForReview: [],
          staleAwaitingReview: [
            {
              prUrl: 'https://github.com/octocat/hello-world/pull/2',
              prNumber: 2,
              title: 'Critical fix',
              author: 'bob',
              labels: ['review-p-0'],
              reviewers: [{ login: 'carol', waitedMs: 90_000_000, waitedLabel: '25 hours' }],
            },
            {
              prUrl: 'https://github.com/octocat/hello-world/pull/3',
              prNumber: 3,
              title: 'Routine change',
              author: 'erin',
              labels: [],
              reviewers: [{ login: 'frank', waitedMs: 90_000_000, waitedLabel: '25 hours' }],
            },
          ],
        },
        sender: fakeSender,
      });

      expect(result).toEqual({ ok: true });
      const text = serializedBlocks(calls[0].payload.blocks);
      expect(text).toContain('*Awaiting review — ASAP (review-p-0)*');
      expect(text).toContain('*Awaiting review — Regular Priority*');
    });

    test('calls sender once with the built payload when content is present', async () => {
      const calls: SlackPostSenderArgs[] = [];
      const fakeSender = async (args: SlackPostSenderArgs): Promise<SlackPostResult> => {
        calls.push(args);
        return { ok: true };
      };

      const result = await postDailyDigestMessage({
        config,
        workspace: 'work',
        channel: '#reviews',
        repoFullName: 'octocat/hello-world',
        digest: {
          approvedUnmerged: [
            {
              prUrl: 'https://github.com/octocat/hello-world/pull/1',
              prNumber: 1,
              title: 'Approved PR',
              author: 'alice',
            },
          ],
          staleAwaitingReview: [],
          otherReadyForReview: [],
        },
        sender: fakeSender,
      });

      expect(result).toEqual({ ok: true });
      expect(calls).toHaveLength(1);
      expect(calls[0].token).toBe('xoxb-test-token');
      expect(calls[0].payload.channel).toBe('#reviews');
      expect(calls[0].payload.unfurl_links).toBe(false);
      expect(calls[0].payload.unfurl_media).toBe(false);
      expect(serializedBlocks(calls[0].payload.blocks)).toContain('Approved PR');
    });
  });

  describe('postSlackTestMessage with injected sender', () => {
    const config = buildConfig({
      workspaces: {
        work: { token: 'xoxb-test-token' },
      },
    });

    test('builds a simple Slack payload and escapes mrkdwn control sequences in the block', () => {
      const payload = buildSlackTestMessagePayload('#reviews', 'Hello <!channel> & <@U123>');

      expect(payload.channel).toBe('#reviews');
      expect(payload.text).toBe('Hello <!channel> & <@U123>');
      expect(payload.blocks[0].text.text).toBe('Hello &lt;!channel&gt; &amp; &lt;@U123&gt;');
    });

    test('calls sender with resolved token and requested channel', async () => {
      const calls: SlackPostSenderArgs[] = [];
      const fakeSender = async (args: SlackPostSenderArgs): Promise<SlackPostResult> => {
        calls.push(args);
        return { ok: true };
      };

      const result = await postSlackTestMessage({
        config,
        workspace: 'work',
        channel: '#reviews',
        message: 'test from tim',
        sender: fakeSender,
      });

      expect(result).toEqual({ ok: true });
      expect(calls).toHaveLength(1);
      expect(calls[0].token).toBe('xoxb-test-token');
      expect(calls[0].payload.channel).toBe('#reviews');
      expect(calls[0].payload.blocks[0].text.text).toBe('test from tim');
    });

    test('returns failure result when sender returns ok:false', async () => {
      const fakeSender = async (_args: SlackPostSenderArgs): Promise<SlackPostResult> => {
        return { ok: false, error: 'not_in_channel' };
      };

      const result = await postSlackTestMessage({
        config,
        workspace: 'work',
        channel: '#reviews',
        message: 'test from tim',
        sender: fakeSender,
      });

      expect(result).toEqual({ ok: false, error: 'not_in_channel' });
    });
  });

  describe('getSlackPostSender caching', () => {
    test('returns the same sender instance for the same token', () => {
      const sender1 = getSlackPostSender('xoxb-token-a');
      const sender2 = getSlackPostSender('xoxb-token-a');
      expect(sender1).toBe(sender2);
    });

    test('returns different instances for different tokens', () => {
      const sender1 = getSlackPostSender('xoxb-token-a');
      const sender2 = getSlackPostSender('xoxb-token-b');
      expect(sender1).not.toBe(sender2);
    });

    test('clearSlackClientCache causes a fresh sender to be returned', () => {
      const sender1 = getSlackPostSender('xoxb-token-a');
      clearSlackClientCache();
      const sender2 = getSlackPostSender('xoxb-token-a');
      expect(sender1).not.toBe(sender2);
    });
  });

  describe('getSlackUpdateSender caching', () => {
    test('returns the same updater instance for the same token', () => {
      const sender1 = getSlackUpdateSender('xoxb-token-a');
      const sender2 = getSlackUpdateSender('xoxb-token-a');
      expect(sender1).toBe(sender2);
    });
  });

  describe('getSlackPinSender caching', () => {
    test('returns the same pin sender instance for the same token', () => {
      const sender1 = getSlackPinSender('xoxb-token-a');
      const sender2 = getSlackPinSender('xoxb-token-a');
      expect(sender1).toBe(sender2);
    });
  });

  describe('getSlackUnpinSender caching', () => {
    test('returns the same unpin sender instance for the same token', () => {
      const sender1 = getSlackUnpinSender('xoxb-token-a');
      const sender2 = getSlackUnpinSender('xoxb-token-a');
      expect(sender1).toBe(sender2);
    });
  });

  describe('createFetchSlackSender', () => {
    const payload = buildReviewRequestSlackPayload('#reviews', testPr, [mappedReviewer]);

    test('returns ok:true with message coordinates when Slack returns them', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: true,
          status: 200,
          jsonBody: { ok: true, channel: 'C123', ts: '1710000000.000100' },
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackSender('xoxb-token', fetchImpl);

      const result = await sender({ token: 'xoxb-token', payload });

      expect(result).toEqual({ ok: true, channel: 'C123', ts: '1710000000.000100' });
      expect(fetchImpl).toHaveBeenCalledOnce();
    });

    test('returns failure result on non-2xx HTTP response without throwing', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: false,
          status: 500,
          jsonBody: { ok: false },
          textBody: 'server exploded',
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackSender('xoxb-token', fetchImpl);

      const result = await sender({ token: 'xoxb-token', payload });

      expect(result.ok).toBe(false);
      expect(result.error).toContain('HTTP 500');
      expect(result.error).toContain('server exploded');
    });

    test('returns failure result on Slack ok:false body without throwing', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: true,
          status: 200,
          jsonBody: { ok: false, error: 'channel_not_found' },
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackSender('xoxb-token', fetchImpl);

      const result = await sender({ token: 'xoxb-token', payload });

      expect(result).toEqual({ ok: false, error: 'channel_not_found' });
    });

    test('returns failure result on network exceptions without throwing', async () => {
      const fetchImpl = vi.fn(async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch;
      const sender = createFetchSlackSender('xoxb-token', fetchImpl);

      const result = await sender({ token: 'xoxb-token', payload });

      expect(result).toEqual({ ok: false, error: 'network down' });
    });
  });

  describe('createFetchSlackUpdateSender', () => {
    const payload = buildDailyDigestSlackPayload('#reviews', 'octocat/hello-world', {
      approvedUnmerged: [
        {
          prUrl: 'https://github.com/octocat/hello-world/pull/1',
          prNumber: 1,
          title: 'Approved PR',
          author: 'alice',
        },
      ],
      staleAwaitingReview: [],
      otherReadyForReview: [],
    });

    test('calls chat.update with channel, ts, and payload', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: true,
          status: 200,
          jsonBody: { ok: true, channel: 'C123', ts: '1710000000.000100' },
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackUpdateSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        payload,
      });

      expect(result).toEqual({ ok: true, channel: 'C123', ts: '1710000000.000100' });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const request = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)) as {
        channel: string;
        ts: string;
        text: string;
        unfurl_links: boolean;
        unfurl_media: boolean;
      };
      expect(request.channel).toBe('C123');
      expect(request.ts).toBe('1710000000.000100');
      expect(request.text).toContain('Daily PR digest');
      expect(request.unfurl_links).toBe(false);
      expect(request.unfurl_media).toBe(false);
    });

    test('returns failure result on Slack ok:false body without throwing', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: true,
          status: 200,
          jsonBody: { ok: false, error: 'message_not_found' },
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackUpdateSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        payload,
      });

      expect(result).toEqual({ ok: false, error: 'message_not_found' });
    });

    test('includes response body on non-2xx HTTP response', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: false,
          status: 400,
          textBody: 'invalid timestamp',
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackUpdateSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        payload,
      });

      expect(result).toEqual({
        ok: false,
        error: 'Slack chat.update failed with HTTP 400: invalid timestamp',
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
    });

    test('marks empty non-2xx HTTP response body explicitly', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: false,
          status: 400,
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackUpdateSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        payload,
      });

      expect(result).toEqual({
        ok: false,
        error: 'Slack chat.update failed with HTTP 400: <empty response body>',
      });
    });

    test('retries once for retryable HTTP response codes', async () => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(
          buildFetchResponse({
            ok: false,
            status: 500,
            textBody: 'temporary Slack failure',
          })
        )
        .mockResolvedValueOnce(
          buildFetchResponse({
            ok: true,
            status: 200,
            jsonBody: { ok: true, channel: 'C123', ts: '1710000000.000100' },
          })
        ) as unknown as typeof fetch;
      const sender = createFetchSlackUpdateSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        payload,
      });

      expect(result).toEqual({ ok: true, channel: 'C123', ts: '1710000000.000100' });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    test('returns the second failure when retryable HTTP response fails twice', async () => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(
          buildFetchResponse({
            ok: false,
            status: 500,
            textBody: 'first failure',
          })
        )
        .mockResolvedValueOnce(
          buildFetchResponse({
            ok: false,
            status: 503,
            textBody: 'second failure',
          })
        ) as unknown as typeof fetch;
      const sender = createFetchSlackUpdateSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        payload,
      });

      expect(result).toEqual({
        ok: false,
        error: 'Slack chat.update failed with HTTP 503: second failure',
      });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    test('retries once when fetch throws a network error', async () => {
      const fetchImpl = vi
        .fn()
        .mockRejectedValueOnce(
          new Error('ECONNRESET: The socket connection was closed unexpectedly.')
        )
        .mockResolvedValueOnce(
          buildFetchResponse({
            ok: true,
            status: 200,
            jsonBody: { ok: true, channel: 'C123', ts: '1710000000.000100' },
          })
        ) as unknown as typeof fetch;
      const sender = createFetchSlackUpdateSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        payload,
      });

      expect(result).toEqual({ ok: true, channel: 'C123', ts: '1710000000.000100' });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    test('returns the second error when fetch throws twice', async () => {
      const fetchImpl = vi
        .fn()
        .mockRejectedValueOnce(new Error('ECONNRESET: first'))
        .mockRejectedValueOnce(new Error('ECONNRESET: second')) as unknown as typeof fetch;
      const sender = createFetchSlackUpdateSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        payload,
      });

      expect(result).toEqual({ ok: false, error: 'ECONNRESET: second' });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
  });

  describe('createFetchSlackHistorySender', () => {
    const args = { token: 'xoxb-token', channel: 'C123', oldest: '1710000000.000100' };

    test('requests messages after the timestamp and returns them', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: true,
          status: 200,
          jsonBody: {
            ok: true,
            messages: [
              { type: 'message', ts: '1710000002.000100', text: 'hi' },
              { type: 'message', subtype: 'pinned_item', ts: '1710000001.000100' },
            ],
            has_more: true,
          },
        })
      ) as unknown as typeof fetch;

      const result = await createFetchSlackHistorySender('xoxb-token', fetchImpl)(args);

      expect(result).toEqual({
        ok: true,
        messages: [
          { ts: '1710000002.000100', subtype: undefined },
          { ts: '1710000001.000100', subtype: 'pinned_item' },
        ],
        hasMore: true,
      });
      const url = new URL(String(vi.mocked(fetchImpl).mock.calls[0][0]));
      expect(url.origin + url.pathname).toBe('https://slack.com/api/conversations.history');
      expect(url.searchParams.get('channel')).toBe('C123');
      expect(url.searchParams.get('oldest')).toBe('1710000000.000100');
    });

    test.each([
      ['ok:false body', { ok: true, status: 200, jsonBody: { ok: false, error: 'missing_scope' } }],
      ['missing messages', { ok: true, status: 200, jsonBody: { ok: true } }],
      ['HTTP error', { ok: false, status: 500, jsonBody: {} }],
    ])('returns a failure result on %s', async (_name, response) => {
      const fetchImpl = vi.fn(async () => buildFetchResponse(response)) as unknown as typeof fetch;

      const result = await createFetchSlackHistorySender('xoxb-token', fetchImpl)(args);

      expect(result.ok).toBe(false);
      expect(result.error).toBeTruthy();
    });

    test('returns a failure result when fetch throws', async () => {
      const fetchImpl = vi.fn(async () => {
        throw new Error('socket closed');
      }) as unknown as typeof fetch;

      const result = await createFetchSlackHistorySender('xoxb-token', fetchImpl)(args);

      expect(result).toEqual({ ok: false, error: 'socket closed' });
    });
  });

  describe('isLatestSlackMessage', () => {
    const none = new Set<string>();

    test('accepts an empty history, notices, and ignored messages', () => {
      expect(isLatestSlackMessage({ ok: true, messages: [] }, none)).toBe(true);
      expect(
        isLatestSlackMessage(
          {
            ok: true,
            messages: [
              { ts: '3', subtype: 'channel_join' },
              { ts: '2', subtype: 'pinned_item' },
              { ts: '1' },
            ],
          },
          new Set(['1'])
        )
      ).toBe(true);
    });

    test('rejects newer messages, further pages, and failed lookups', () => {
      expect(isLatestSlackMessage({ ok: true, messages: [{ ts: '1' }] }, none)).toBe(false);
      expect(
        isLatestSlackMessage({ ok: true, messages: [{ ts: '1', subtype: 'bot_message' }] }, none)
      ).toBe(false);
      expect(isLatestSlackMessage({ ok: true, messages: [], hasMore: true }, none)).toBe(false);
      expect(isLatestSlackMessage({ ok: false, error: 'missing_scope' }, none)).toBe(false);
    });
  });

  describe('createFetchSlackPinSender', () => {
    test('calls pins.add with channel and timestamp', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: true,
          status: 200,
          jsonBody: { ok: true },
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackPinSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
      });

      expect(result).toEqual({ ok: true, channel: 'C123', ts: '1710000000.000100' });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(String(fetchImpl.mock.calls[0][0])).toBe('https://slack.com/api/pins.add');
      const request = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)) as {
        channel: string;
        timestamp: string;
      };
      expect(request).toEqual({ channel: 'C123', timestamp: '1710000000.000100' });
    });

    test('returns failure result on Slack ok:false body without throwing', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: true,
          status: 200,
          jsonBody: { ok: false, error: 'missing_scope' },
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackPinSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
      });

      expect(result).toEqual({ ok: false, error: 'missing_scope' });
    });
  });

  describe('createFetchSlackUnpinSender', () => {
    test('calls pins.remove with channel and timestamp', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: true,
          status: 200,
          jsonBody: { ok: true },
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackUnpinSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
      });

      expect(result).toEqual({ ok: true, channel: 'C123', ts: '1710000000.000100' });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(String(fetchImpl.mock.calls[0][0])).toBe('https://slack.com/api/pins.remove');
      const request = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)) as {
        channel: string;
        timestamp: string;
      };
      expect(request).toEqual({ channel: 'C123', timestamp: '1710000000.000100' });
    });
  });

  describe('createFetchSlackReactionSender', () => {
    test('calls reactions.add with channel, timestamp, and emoji name', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: true,
          status: 200,
          jsonBody: { ok: true },
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackReactionSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        name: 'white_check_mark',
      });

      expect(result).toEqual({ ok: true, channel: 'C123', ts: '1710000000.000100' });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(String(fetchImpl.mock.calls[0][0])).toBe('https://slack.com/api/reactions.add');
      const request = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)) as {
        channel: string;
        timestamp: string;
        name: string;
      };
      expect(request).toEqual({
        channel: 'C123',
        timestamp: '1710000000.000100',
        name: 'white_check_mark',
      });
    });

    test('treats already_reacted as success', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: true,
          status: 200,
          jsonBody: { ok: false, error: 'already_reacted' },
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackReactionSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        name: 'speech_balloon',
      });

      expect(result).toEqual({ ok: true, channel: 'C123', ts: '1710000000.000100' });
    });

    test('returns failure result on Slack ok:false body without throwing', async () => {
      const fetchImpl = vi.fn(async () =>
        buildFetchResponse({
          ok: true,
          status: 200,
          jsonBody: { ok: false, error: 'message_not_found' },
        })
      ) as unknown as typeof fetch;
      const sender = createFetchSlackReactionSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        name: 'speech_balloon',
      });

      expect(result).toEqual({ ok: false, error: 'message_not_found' });
    });

    test('returns failure result on network exceptions without throwing', async () => {
      const fetchImpl = vi.fn(async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch;
      const sender = createFetchSlackReactionSender('xoxb-token', fetchImpl);

      const result = await sender({
        token: 'xoxb-token',
        channel: 'C123',
        ts: '1710000000.000100',
        name: 'speech_balloon',
      });

      expect(result).toEqual({ ok: false, error: 'network down' });
    });
  });

  describe('getSlackReactionSender caching', () => {
    test('returns the same sender for the same token', () => {
      const first = getSlackReactionSender('xoxb-token');
      const second = getSlackReactionSender('xoxb-token');
      const other = getSlackReactionSender('xoxb-other');

      expect(second).toBe(first);
      expect(other).not.toBe(first);
    });
  });

  describe('addSlackReaction with injected sender', () => {
    const config = buildConfig({
      workspaces: {
        work: { token: 'xoxb-work-token' },
      },
    });

    test('resolves the workspace token and forwards reaction coordinates', async () => {
      const calls: SlackReactionSenderArgs[] = [];
      const sender = async (args: SlackReactionSenderArgs): Promise<SlackPostResult> => {
        calls.push(args);
        return { ok: true, channel: args.channel, ts: args.ts };
      };

      const result = await addSlackReaction({
        config,
        workspace: 'work',
        channel: 'C123',
        ts: '1710000000.000100',
        name: 'white_check_mark',
        sender,
      });

      expect(result.ok).toBe(true);
      expect(calls).toEqual([
        {
          token: 'xoxb-work-token',
          channel: 'C123',
          ts: '1710000000.000100',
          name: 'white_check_mark',
        },
      ]);
    });

    test('throws on an unknown workspace', async () => {
      await expect(
        addSlackReaction({
          config,
          workspace: 'missing',
          channel: 'C123',
          ts: '1710000000.000100',
          name: 'white_check_mark',
          sender: async () => ({ ok: true }),
        })
      ).rejects.toThrow(/missing/);
    });
  });

  describe('updateDailyDigestMessage with injected sender', () => {
    const config = buildConfig({
      workspaces: {
        work: { token: 'xoxb-test-token' },
      },
    });

    test('calls updater with resolved token and existing timestamp', async () => {
      const calls: SlackUpdateSenderArgs[] = [];
      const fakeSender = async (args: SlackUpdateSenderArgs): Promise<SlackPostResult> => {
        calls.push(args);
        return { ok: true, channel: args.channel, ts: args.ts };
      };

      const result = await updateDailyDigestMessage({
        config,
        workspace: 'work',
        channel: 'C123',
        ts: '1710000000.000100',
        repoFullName: 'octocat/hello-world',
        digest: {
          approvedUnmerged: [],
          staleAwaitingReview: [],
          otherReadyForReview: [],
        },
        sender: fakeSender,
      });

      expect(result).toEqual({ ok: true, channel: 'C123', ts: '1710000000.000100' });
      expect(calls).toHaveLength(1);
      expect(calls[0].token).toBe('xoxb-test-token');
      expect(calls[0].payload.unfurl_links).toBe(false);
      expect(calls[0].payload.unfurl_media).toBe(false);
      expect(calls[0].payload.text).toContain('0 approved');
    });
  });
});
