import { describe, expect, test } from 'vitest';

import { openDatabase } from '../db/database.js';
import { listOpenPrDecisions } from '../db/pr_fix_item.js';
import type { PrReviewThreadDetail } from '../db/pr_status.js';
import { buildPrReviewThreadFixPrompt, type PullRequestFixTarget } from './pr.js';
import { addFixturePr, fixturePrUrl, unresolvedThread } from '../shepherd_bot/test_fixtures.js';
import {
  recordPrFixItems,
  type PrAdditionalFeedback,
  type PrFixMode,
  type PrFixThread,
} from './pr_fix_items.js';

const URL = 'https://github.com/example/repo/pull/42';
const TIME = '2026-01-01T00:00:00Z';
const INPUT = '/workspace/.tim/tmp/items.json';

function makeThread(threadId: string, author: string, body: string): PrFixThread {
  return {
    prUrl: URL,
    thread: {
      thread: { thread_id: threadId, path: 'src/a.ts', line: 5, is_resolved: 0 },
      comments: [{ author, body, created_at: TIME }],
    } as unknown as PrReviewThreadDetail,
  };
}

function makeFeedback(body: string): PrAdditionalFeedback {
  return {
    prUrl: URL,
    reviewSummaries: [
      { author: 'reviewer[bot]', state: 'COMMENTED', body, submitted_at: TIME },
    ] as PrAdditionalFeedback['reviewSummaries'],
    issueComments: [
      { databaseId: 9, author: 'alice', body, createdAt: TIME, updatedAt: TIME, url: URL },
    ],
  };
}

/** The full prompt with every optional section. */
function buildPrompt(mode: PrFixMode): string {
  const target = {
    kind: 'pr',
    repoRoot: '/repo',
    canonicalPrUrl: URL,
    prNumber: 42,
    owner: 'example',
    repo: 'repo',
    title: 'Title',
    baseBranch: 'main',
    headBranch: 'feature',
  } as PullRequestFixTarget;
  return buildPrReviewThreadFixPrompt(
    target,
    [
      makeThread('PRRT_bot', 'reviewer[bot]', 'Bot text'),
      makeThread('PRRT_person', 'alice', 'Person text'),
    ],
    [makeFeedback('Summary text')],
    { baseBranch: 'main' },
    undefined,
    {
      mode,
      endSessionTool: mode === 'interactive',
      changesRequested: { reviewers: ['alice'], resolvedThreads: [] },
      context: {
        threads: [makeThread('PRRT_held', 'reviewer[bot]', 'Held text')],
        feedback: [makeFeedback('Old text')],
      },
      recordTargets: [{ prUrl: URL, inputPath: INPUT, jobId: 3 }],
    }
  );
}

function section(prompt: string, heading: string): string {
  const start = prompt.indexOf(`\n${heading}\n`);
  expect(start, heading).toBeGreaterThan(-1);
  const end = prompt.indexOf('\n## ', start + 2);
  return prompt.slice(start, end === -1 ? undefined : end);
}

describe('tim pr fix prompt modes', () => {
  test('no sentence of the unattended prompt asks the user or waits for the user', () => {
    const prompt = buildPrompt('unattended');
    const sentences = prompt.split(/(?<=[.:?])\s+|\n/);
    const forbidden = [
      /\bask(s|ing)? the user\b/i,
      /\bwait(s|ing)? (for|until)\b/i,
      /\btell the user\b/i,
      /\bafter the user\b/i,
      /\b(when|until|if) the user (decide|agree|answer|repl|already)/i,
      /\buser (can|cannot) reply\b/i,
      /\blgtm\b/i,
      /EndTimSession/,
      /after all of the (review feedback|items) (is|are) handled/i,
      /\bwithout the agreement\b/i,
    ];
    const allowed = [
      // These sentences say that no question is necessary.
      /^Do not ask the user for confirmation/,
      /^You do not need to ask the user/,
      // This describes the context threads, which the session must not touch.
      /^The unresolved threads in this section wait for a decision of the user/,
    ];
    const found = sentences.filter(
      (sentence) =>
        forbidden.some((pattern) => pattern.test(sentence)) &&
        !allowed.some((pattern) => pattern.test(sentence))
    );
    expect(found).toEqual([]);
  });

  test('the unattended prompt pushes at once and ends by itself', () => {
    const prompt = buildPrompt('unattended');
    expect(prompt).not.toContain('## After the User Decides');
    expect(section(prompt, '## Pushing the Fixes')).toContain(
      'The items that need a decision do not delay the push.'
    );
    expect(section(prompt, '## Ending the Session')).toContain('This session ends by itself');
  });

  test('the unattended prompt has the rules for each source of an open decision', () => {
    const prompt = buildPrompt('unattended');
    const rules = section(prompt, '## Items That Need a Decision');
    expect(rules).toMatch(/Review thread from a bot\*\*: reply .* Leave the thread unresolved/);
    expect(rules).toMatch(/Review thread from a person\*\*: do not reply/);
    expect(rules).toMatch(/Item from a bot without a thread.*make a new review thread/);
    expect(rules).toMatch(/Item from a person without a thread\*\*: do not reply/);
    expect(rules).toContain('stays unresolved while one of its items needs a decision');
    expect(prompt).toContain('Never decline an item from a person.');
    expect(prompt).toContain('addPullRequestReviewThread(');
    expect(prompt).toContain('subjectType:FILE');
  });

  test('the interactive prompt keeps the decision of the user in the session', () => {
    const prompt = buildPrompt('interactive');
    expect(prompt).toContain('## After the User Decides');
    expect(prompt).toContain('Wait for the answer of the user');
    expect(prompt).toContain('EndTimSession');
    expect(prompt).not.toContain('## Items That Need a Decision');
    expect(prompt).not.toContain('addPullRequestReviewThread(');
    expect(section(prompt, '## Recording the Items')).toMatch(
      /When the user decided the open items .* record the final outcomes/
    );
  });

  test.each(['interactive', 'unattended'] as const)(
    'the %s prompt shows the keys and tells the agent to record the items',
    (mode) => {
      const prompt = buildPrompt(mode);
      const threadBlock = (id: string): string =>
        prompt.slice(prompt.indexOf(`PRRT thread ID: ${id}`)).split('Related comments')[0];
      expect(threadBlock('PRRT_bot')).toContain('- Author type: bot');
      expect(threadBlock('PRRT_person')).toContain('- Author type: person');
      expect(threadBlock('PRRT_person')).toContain(`- Source key: thread:PRRT_person`);
      expect(threadBlock('PRRT_person')).toContain(`- Updated at: ${TIME}`);
      expect(prompt).toContain('- Source key: comment:9');
      expect(prompt).toContain(`- Source key: review:reviewer[bot]:${TIME}`);

      const record = section(prompt, '## Recording the Items');
      expect(record).toContain(`tim pr record-fix-items ${URL} --input ${INPUT} --job-id 3`);
      expect(record).toContain('number them from 1');
      expect(record).toContain('duplicateOf');

      const context = section(prompt, '## Feedback for Context Only');
      expect(context).toContain('PRRT_held');
      expect(context).toContain('Old text');
      expect(context).not.toContain('Summary text');
    }
  );

  test('the record command accepts the example in the prompt', async () => {
    const record = section(buildPrompt('unattended'), '## Recording the Items');
    const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(record)![1]) as unknown;
    const db = openDatabase(':memory:');
    try {
      addFixturePr(db, 1, { reviewThreads: [unresolvedThread('PRRT_example1')] });
      await recordPrFixItems(
        db,
        fixturePrUrl(1),
        example,
        {},
        {
          fetchPrIssueComments: async () => [
            {
              databaseId: 123456,
              author: 'octocat',
              body: '',
              createdAt: TIME,
              updatedAt: TIME,
              url: null,
            },
          ],
        }
      );
      expect(listOpenPrDecisions(db, fixturePrUrl(1))).toHaveLength(1);
    } finally {
      db.close(false);
    }
  });
});
