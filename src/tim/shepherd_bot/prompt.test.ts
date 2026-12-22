import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Database } from 'bun:sqlite';

import { constructGitHubRepositoryId } from '../../common/github/pull_requests.js';
import { openDatabase } from '../db/database.js';
import { recordJobStart } from '../db/job.js';
import { storePrFixItems } from '../db/pr_fix_item.js';
import { setPrShepherdBotEnabled } from '../db/pr_shepherd.js';
import { linkPlanToPr, setPrMergeQueueDequeue } from '../db/pr_status.js';
import { upsertPlanInTransaction } from '../db/plan.js';
import { insertProofRun } from '../db/proof_run.js';
import { getOrCreateProject } from '../db/project.js';
import { insertShepherdBotTrigger, listPendingShepherdBotTriggers } from '../db/shepherd_bot.js';
import { upsertBranchMergeRequirements } from '../db/branch_merge_requirements.js';
import {
  buildShepherdBotPrompt,
  formatPrCheckLines,
  formatProofLine,
  loadShepherdBotContext,
  parseShepherdBotOutput,
} from './prompt.js';
import { loadOpenStacksForRepo } from './stack.js';
import {
  addFixturePr,
  FAILING_CHECKS,
  FIXTURE_OWNER,
  FIXTURE_REPO,
  fixtureDecision,
  fixturePrUrl,
  unresolvedThread,
} from './test_fixtures.js';

const VALID_OUTPUT = {
  summary: 'Fixed CI on the root PR.',
  stateMarkdown: '# Notes',
  stateJson: { waitingFor: [1] },
  actions: [
    { type: 'ci_fix', pr: 1, reason: 'Lint fails' },
    { type: 'recheck', afterMinutes: 15, reason: 'Checks still running' },
  ],
};

describe('parseShepherdBotOutput', () => {
  test('parses a bare JSON object', () => {
    expect(parseShepherdBotOutput(JSON.stringify(VALID_OUTPUT))).toEqual(VALID_OUTPUT);
  });

  test('parses the last fenced JSON block', () => {
    const text = `Some thoughts.\n\n\`\`\`json\n{"not": "it"}\n\`\`\`\n\n\`\`\`json\n${JSON.stringify(VALID_OUTPUT, null, 2)}\n\`\`\``;
    expect(parseShepherdBotOutput(text)).toEqual(VALID_OUTPUT);
  });

  test('parses an object inside other text', () => {
    expect(parseShepherdBotOutput(`Here it is: ${JSON.stringify(VALID_OUTPUT)} Done.`)).toEqual(
      VALID_OUTPUT
    );
  });

  test('rejects invalid actions and missing fields', () => {
    expect(() =>
      parseShepherdBotOutput(
        JSON.stringify({ ...VALID_OUTPUT, actions: [{ type: 'merge', pr: 1 }] })
      )
    ).toThrow(/valid output object/);
    expect(() =>
      parseShepherdBotOutput(
        JSON.stringify({ ...VALID_OUTPUT, actions: [{ type: 'recheck', afterMinutes: 0 }] })
      )
    ).toThrow(/valid output object/);
    expect(() => parseShepherdBotOutput('{"summary": "x"}')).toThrow(/valid output object/);
    expect(() => parseShepherdBotOutput('')).toThrow(/valid output object/);
  });
});

function requireChecksOnMain(db: Database, checks: string[]): void {
  upsertBranchMergeRequirements(db, {
    owner: FIXTURE_OWNER,
    repo: FIXTURE_REPO,
    branchName: 'main',
    lastFetchedAt: '2026-01-01T00:00:00.000Z',
    requirements: [
      {
        sourceKind: 'legacy_branch_protection',
        sourceId: 0,
        sourceName: null,
        strict: true,
        checks: checks.map((context) => ({ context })),
      },
    ],
  });
}

describe('shepherd bot prompt', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, constructGitHubRepositoryId(FIXTURE_OWNER, FIXTURE_REPO), {
      origin: 'created',
    }).id;
  });

  afterEach(() => {
    db.close(false);
  });

  test('includes watched stacks, triggers, sessions, and saved state', () => {
    const root = addFixturePr(db, 1, { ...FAILING_CHECKS, head: 'stack-1' });
    addFixturePr(db, 2, {
      base: 'stack-1',
      head: 'stack-2',
      reviewThreads: [unresolvedThread('thread-a')],
    });
    // A stack without watched PRs is left out.
    addFixturePr(db, 3, { head: 'other' });
    setPrShepherdBotEnabled(db, root, true, null);

    insertShepherdBotTrigger(db, {
      projectId,
      prUrl: fixturePrUrl(1),
      kind: 'session_ended',
      details: { command: 'ci-fix', outcome: 'failed' },
      dueAt: new Date(),
    });
    recordJobStart(db, { projectId, jobType: 'ci-fix', prUrl: fixturePrUrl(1), prNumber: 1 });

    const context = loadShepherdBotContext(
      db,
      projectId,
      listPendingShepherdBotTriggers(db, projectId)
    );
    expect(context.stacks).toHaveLength(1);
    expect(
      context.stacks[0].map((entry) => [entry.pr.status.pr_number, entry.depth, entry.botEnabled])
    ).toEqual([
      [1, 0, true],
      [2, 1, false],
    ]);

    const prompt = buildShepherdBotPrompt(
      context,
      { markdown: 'Waiting for #1 CI.', json: '{"a":1}' },
      { dir: '/state', markdown: '/state/state.md', json: '/state/state.json' }
    );
    expect(prompt).toContain('example/repo');
    expect(prompt).toContain('A `ci-fix` session for PR #1 ended (outcome: failed).');
    expect(prompt).toContain('- #1 PR 1');
    expect(prompt).toContain('Failing checks: test');
    expect(prompt).toContain('Watched by the bot: no (do not act on this PR)');
    expect(prompt).toContain('src/index.ts:10 (reviewer, 1 comment): Please rename this.');
    expect(prompt).toContain('A `ci-fix` session is reported as running since');
    expect(prompt).toContain('Waiting for #1 CI.');
    expect(prompt).toContain('/state/state.md');
    expect(prompt).not.toContain('- #3 PR 3');
  });

  test('shows the proof result of a linked plan in one line', () => {
    const root = addFixturePr(db, 1, { head: 'feature' });
    setPrShepherdBotEnabled(db, root, true, null);
    upsertPlanInTransaction(db, projectId, { uuid: 'plan-uuid', planId: 7 });
    linkPlanToPr(db, 'plan-uuid', root);
    insertProofRun(db, {
      runId: 'run-1',
      planUuid: 'plan-uuid',
      projectId,
      overall: 'passed_with_gaps',
      result: {
        scenarios: [
          {
            id: 'AS-1',
            source: 'acceptance',
            title: 'Widget',
            checks: [
              { title: 'Shows', state: 'pass' },
              { title: 'Slack', state: 'not_verified', reason: 'external_service' },
            ],
          },
        ],
      },
      checkedCommit: null,
      baseCommit: null,
    });

    const context = loadShepherdBotContext(db, projectId, []);
    const createdAt = context.stacks[0][0].proof[0].summary.createdAt;
    const prompt = buildShepherdBotPrompt(
      context,
      { markdown: '', json: '{}' },
      { dir: '/state', markdown: '/state/state.md', json: '/state/state.json' }
    );
    // tim did not compare the result yet, so the line has no currency.
    expect(prompt).toContain(
      `  - Proof result of plan 7: Passed with gaps, from ${createdAt}, 1 open gap\n`
    );
  });

  test('the proof line gives the currency when tim knows it', () => {
    const summary = {
      kind: 'result' as const,
      runId: 'run-1',
      overall: 'accepted_by_hand' as const,
      counts: { pass: 1, fail: 1, not_verified: 0, outdated: 0 },
      createdAt: '2026-12-17T10:00:00.000Z',
      fixSessions: 0,
      fixableFailures: 0,
      manualChecks: 1,
      openFailures: 0,
      openGaps: 0,
    };
    expect(
      formatProofLine(3, {
        ...summary,
        currency: { state: 'stale', changedFiles: ['src/a.ts'], baseMoved: 0, reason: '' },
      })
    ).toBe(
      'Proof result of plan 3: Accepted by hand, from 2026-12-17T10:00:00.000Z, stale (changed after proof: src/a.ts), 0 open gaps'
    );
    expect(
      formatProofLine(3, {
        ...summary,
        currency: { state: 'current', changedFiles: [], baseMoved: 0, reason: '' },
      })
    ).toContain('current for the head commit');
  });

  test('shows branched stacks as trees and running sessions for each stack', () => {
    // Stack A branches: #1 <- #2 <- #4, and #1 <- #3.
    const a = addFixturePr(db, 1, { head: 'a-1' });
    addFixturePr(db, 2, { base: 'a-1', head: 'a-2' });
    addFixturePr(db, 3, { base: 'a-1', head: 'a-3' });
    addFixturePr(db, 4, { base: 'a-2', head: 'a-4' });
    // Stack B is linear: #5 <- #6. Its session must not show in stack A.
    const b = addFixturePr(db, 5, { head: 'b-5' });
    addFixturePr(db, 6, { base: 'b-5', head: 'b-6' });
    setPrShepherdBotEnabled(db, a, true, null);
    setPrShepherdBotEnabled(db, b, true, null);
    recordJobStart(db, { projectId, jobType: 'pr-fix', prUrl: fixturePrUrl(6), prNumber: 6 });

    const prompt = buildShepherdBotPrompt(
      loadShepherdBotContext(db, projectId, []),
      { markdown: '', json: '{}' },
      { dir: '/state', markdown: '/state/state.md', json: '/state/state.json' }
    );

    const sectionFor = (header: string): string => {
      const start = prompt.indexOf(header);
      expect(start).toBeGreaterThanOrEqual(0);
      const end = prompt.indexOf('\n### ', start + 1);
      return prompt.slice(start, end === -1 ? undefined : end);
    };

    const stackA = sectionFor('### Stack: #1, #2, #4, #3 (branched)');
    expect(stackA).toContain(
      [
        '#1 (on `main`)',
        '├─ #2 [not watched]',
        '│  └─ #4 [not watched]',
        '└─ #3 [not watched]',
      ].join('\n')
    );
    expect(stackA).toContain('Running sessions in this stack: none.');
    expect(stackA).toContain('Stacked on: #2');
    expect(stackA).toContain('PRs stacked on this PR: #2, #3');
    expect(stackA).not.toContain('pr-fix');

    const stackB = sectionFor('### Stack: #5 → #6');
    expect(stackB).toMatch(/Running sessions in this stack: `pr-fix` on #6 since /);
    expect(prompt).not.toMatch(/### Stack \d/);
  });

  test('puts failing and running checks in required and optional groups', () => {
    requireChecksOnMain(db, ['build', 'test']);
    const root = addFixturePr(db, 1, {
      head: 'stack-1',
      checkRollupState: 'failure',
      checks: [
        { name: 'test', source: 'check_run', status: 'completed', conclusion: 'failure' },
        { name: 'lint', source: 'check_run', status: 'completed', conclusion: 'failure' },
        { name: 'coverage', source: 'check_run', status: 'in_progress', conclusion: null },
      ],
    });
    setPrShepherdBotEnabled(db, root, true, null);

    const [stack] = loadOpenStacksForRepo(db, FIXTURE_OWNER, FIXTURE_REPO);
    const lines = formatPrCheckLines(stack[0].pr);
    const lineWith = (prefix: string): string | undefined =>
      lines.find((line) => line.startsWith(prefix));

    expect(lineWith('Required checks:')).toContain('build, test');
    expect(lineWith('Failing required checks:')).toMatch(/: test$/);
    expect(lineWith('Required checks with no result yet:')).toMatch(/: build$/);
    expect(lineWith('Failing optional checks')).toMatch(/: lint$/);
    expect(lineWith('Optional checks still running')).toMatch(/: 1$/);
    expect(lineWith('Required checks still running')).toBeUndefined();
  });

  test('lists failing checks from ciFix.ignoredChecks apart from the other failing checks', () => {
    requireChecksOnMain(db, ['test', 'review-bot']);
    const root = addFixturePr(db, 1, {
      head: 'stack-1',
      checkRollupState: 'failure',
      checks: [
        { name: 'test', source: 'check_run', status: 'completed', conclusion: 'success' },
        { name: 'review-bot', source: 'check_run', status: 'completed', conclusion: 'failure' },
      ],
    });
    setPrShepherdBotEnabled(db, root, true, null);

    const context = loadShepherdBotContext(db, projectId, [], new Date(), {
      ignoredCheckPatterns: ['review-*'],
    });
    const lines = formatPrCheckLines(context.stacks[0][0].pr);

    expect(lines.some((line) => line.startsWith('Failing required checks'))).toBe(false);
    expect(lines.find((line) => line.startsWith('Failing checks that ci_fix ignores'))).toMatch(
      /: review-bot$/
    );
  });

  test('lists ignored failing checks when no branch has required checks', () => {
    const root = addFixturePr(db, 1, {
      head: 'stack-1',
      checkRollupState: 'failure',
      checks: [
        { name: 'test', source: 'check_run', status: 'completed', conclusion: 'failure' },
        { name: 'review-bot', source: 'check_run', status: 'completed', conclusion: 'failure' },
      ],
    });
    setPrShepherdBotEnabled(db, root, true, null);

    const context = loadShepherdBotContext(db, projectId, [], new Date(), {
      ignoredCheckPatterns: ['review-bot'],
    });
    const lines = formatPrCheckLines(context.stacks[0][0].pr);

    expect(lines.find((line) => line.startsWith('Failing checks:'))).toMatch(/: test$/);
    expect(lines.find((line) => line.startsWith('Failing checks that ci_fix ignores'))).toMatch(
      /: review-bot$/
    );
  });

  test('a stacked PR with only optional failures shows passing required checks', () => {
    requireChecksOnMain(db, ['test']);
    const root = addFixturePr(db, 1, { head: 'stack-1' });
    addFixturePr(db, 2, {
      base: 'stack-1',
      head: 'stack-2',
      checkRollupState: 'failure',
      checks: [
        { name: 'test', source: 'check_run', status: 'completed', conclusion: 'success' },
        { name: 'lint', source: 'check_run', status: 'completed', conclusion: 'failure' },
      ],
    });
    setPrShepherdBotEnabled(db, root, true, null);

    const context = loadShepherdBotContext(db, projectId, []);
    const stacked = context.stacks[0].find((entry) => entry.pr.status.pr_number === 2)!.pr;
    const lines = formatPrCheckLines(stacked);

    expect(lines.find((line) => line.startsWith('Required checks:'))).toContain('`main`');
    expect(lines).toContain('Required checks state: success');
    expect(lines.find((line) => line.startsWith('Failing optional checks'))).toMatch(/: lint$/);
    expect(lines.some((line) => line.startsWith('Failing required checks'))).toBe(false);
  });

  test('shows the merge queue removal of an open PR that is not queued again', () => {
    const root = addFixturePr(db, 1, { head: 'stack-1' });
    const stacked = addFixturePr(db, 2, {
      base: 'stack-1',
      head: 'stack-2',
      mergeQueueEnqueuedAt: '2026-10-29T13:00:00.000Z',
    });
    setPrMergeQueueDequeue(db, root, {
      dequeuedAt: '2026-10-29T12:30:00.000Z',
      reason: 'CI_FAILURE',
    });
    // Back in the queue, so the old removal is not shown.
    setPrMergeQueueDequeue(db, stacked, {
      dequeuedAt: '2026-10-29T12:00:00.000Z',
      reason: 'MANUAL',
    });
    setPrShepherdBotEnabled(db, root, true, null);

    const prompt = buildShepherdBotPrompt(
      loadShepherdBotContext(db, projectId, []),
      { markdown: '', json: '' },
      { dir: '/state', markdown: '/state/state.md', json: '/state/state.json' }
    );
    const removalLines = prompt.split('\n').filter((line) => line.includes('2026-10-29T12:'));
    expect(removalLines).toHaveLength(1);
    expect(removalLines[0]).toContain('2026-10-29T12:30:00.000Z');
    expect(removalLines[0]).toContain('CI_FAILURE');
  });

  test('marks the unresolved threads that wait for a decision of the user', () => {
    const root = addFixturePr(db, 1, {
      reviewThreads: [unresolvedThread('thread-a'), unresolvedThread('thread-b')],
    });
    setPrShepherdBotEnabled(db, root, true, null);
    storePrFixItems(db, fixturePrUrl(1), [fixtureDecision('thread-a')]);

    const prompt = buildShepherdBotPrompt(
      loadShepherdBotContext(db, projectId, []),
      { markdown: '', json: '' },
      { dir: '/state', markdown: '/state/state.md', json: '/state/state.json' }
    );
    expect(prompt).toContain('Unresolved review threads: 2 (1 open for a decision of the user)');
    expect(prompt.match(/- \[open decision\] src\/index\.ts:10/g)).toHaveLength(1);
    expect(prompt).toContain('- src/index.ts:10 (reviewer');
    expect(prompt).toContain('When all unresolved threads in the stack have this mark');
    expect(prompt).toContain('do not start a fix session for the stack');
    expect(prompt).toContain('Do not `notify` the user about open decisions.');
    expect(prompt).not.toContain('asks the user to decide');
  });

  test('throws for a project that is not a GitHub repository', () => {
    const other = getOrCreateProject(db, 'local-repo', { origin: 'created' }).id;
    expect(() => loadShepherdBotContext(db, other, [])).toThrow(/not a GitHub repository/);
  });
});
