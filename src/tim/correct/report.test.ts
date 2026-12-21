import type { Database } from 'bun:sqlite';
import type { Nodes } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { runWithLogger } from '../../logging.js';
import { createRecordingAdapter } from '../../logging/test_helpers.js';
import {
  getCorrectRun,
  listCorrectClasses,
  startCorrectRun,
  type CorrectRunRow,
} from '../db/correct.js';
import { openDatabase } from '../db/database.js';
import { recordJobStart } from '../db/job.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import { listRecentInboxItems, type InboxItemRow } from '../db/inbox_item.js';
import { getOrCreateProject } from '../db/project.js';
import type { CorrectFinding } from './findings.js';
import type { CorrectReport } from './report.js';
import { executeCorrectRun, type CorrectRunResult } from './run.js';
import { createTestFinding, storeTestClass } from './test_helpers.js';

const OLD = '2026-11-20T10:00:00.000Z';
const DECIDED = '2026-11-25T10:00:00.000Z';
const PLAN_UUID = '11111111-1111-4111-8111-111111111111';

describe('the report of a run', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
  });

  afterEach(() => {
    db.close(false);
  });

  function addClass(title: string, findings: Array<[number, Partial<CorrectFinding>]>): number {
    return storeTestClass(
      db,
      projectId,
      title,
      findings.map(([pr, overrides], index) =>
        createTestFinding(`${title}-${index}`, pr, {
          url: `https://github.com/owner/repo/pull/${pr}#discussion_r${pr}${index}`,
          path: `src/pr${pr}.ts`,
          outcome: 'fixed',
          ...overrides,
        })
      )
    );
  }

  function setClass(classId: number, values: Record<string, string | number>): void {
    for (const [name, value] of Object.entries(values)) {
      db.query(`UPDATE correct_class SET ${name} = ? WHERE id = ?`).run(value, classId);
    }
  }

  function startRun(reason: 'manual' | 'interval' = 'manual'): CorrectRunRow {
    const since = new Date('2026-11-15T00:00:00Z');
    return getCorrectRun(db, startCorrectRun(db, { projectId, reason, since })!)!;
  }

  async function execute(run: CorrectRunRow = startRun()): Promise<CorrectRunResult> {
    const unused = async (): Promise<string> => {
      throw new Error('not used');
    };
    return runWithLogger(createRecordingAdapter().adapter, () =>
      executeCorrectRun(db, {
        run,
        authors: ['dimfeld'],
        limit: 10,
        models: { label: unused, cluster: unused, propose: () => unused },
      })
    );
  }

  /** Store a current proposal, as an earlier run does. */
  function setProposal(classId: number, kind: string, proposal: object): void {
    const example = db
      .prepare('SELECT MIN(finding_id) AS id FROM correct_class_finding WHERE class_id = ?')
      .get(classId) as { id: number };
    const row = listCorrectClasses(db, projectId).find((item) => item.id === classId)!;
    const basis = {
      kind,
      userContext: row.user_context,
      decidedAt: row.completed_at ?? row.decided_at,
    };
    const stored = {
      basis,
      createdAt: OLD,
      proposal: { exampleFindingId: example.id, ...proposal },
    };
    setClass(classId, { proposal: JSON.stringify(stored) });
  }

  const check = {
    type: 'check',
    level: 'lint',
    reason: 'A lint rule can find each call.',
    whyNotHigher: { architecture: 'The calls are in many modules.', types: 'Both types agree.' },
    change: 'Add the rule `no-raw-query` to the lint plugin.',
    errorMessage: 'Do not call `db.run()` in a loop. Use `runBatch()`.',
    existingCheck: null,
    currentViolations: 4,
    baseline: 'Record the 4 places in a baseline file.',
    reviewerInstruction: null,
    scopeQuestion: null,
  };

  function addOneOfEachKind(): Record<
    'mistake' | 'decision' | 'rule' | 'returned' | 'again',
    number
  > {
    const mistake = addClass('Query in a loop', [
      [1, { severity: 'major', origin: 'human' }],
      [2, { origin: 'human' }],
    ]);
    setProposal(mistake, 'mistake', check);
    recordJobStart(db, { jobType: 'pr-fix', prUrl: 'https://github.com/owner/repo/pull/1' });

    const decision = addClass('Missing input validation', [
      [3, { outcomeReason: 'The check was added.' }],
      [4, { outcome: 'declined', outcomeReason: 'Only tests call this.' }],
      [5, { outcome: 'declined', outcomeReason: 'The caller checks it.' }],
    ]);
    setProposal(decision, 'needs-decision', {
      ...check,
      level: 'test',
      scopeQuestion: 'Does this apply to internal functions?',
    });

    const rule = addClass(
      'Claims that a migration needs a down step',
      [6, 7, 8, 9, 10].map((pr) => [
        pr,
        { outcome: 'incorrect', outcomeReason: 'Migrations only go up.' },
      ])
    );
    setProposal(rule, 'review-rule', {
      type: 'review-rule',
      reason: 'The reviewers do not know the migration policy.',
      file: 'docs/review.md',
      existingRule: null,
      change: 'Migrations:\n\n- Migrations only go up. Do not ask for a down step.',
    });

    const returned = addClass('Test name does not match', [
      [11, { createdAt: OLD }],
      [12, { createdAt: OLD }],
      [13, {}],
    ]);
    nonSyncedUpsertPlan(db, projectId, { uuid: PLAN_UUID, planId: 45, title: 'Add the check' });
    setClass(returned, {
      state: 'completed',
      completed_at: DECIDED,
      decided_at: OLD,
      plan_uuid: PLAN_UUID,
      first_run_id: getCorrectRun(db, 1)?.id ?? startRun().id,
    });
    db.prepare(`UPDATE correct_run SET status = 'completed'`).run();

    const again = addClass('Log without context', [
      [14, { createdAt: OLD }],
      [15, {}],
      [16, {}],
    ]);
    setClass(again, {
      state: 'rejected',
      decided_at: DECIDED,
      decision_reason: 'Judgment call',
      first_run_id: 1,
    });

    const accepted = addClass('Wrong import', [
      [17, {}],
      [18, {}],
    ]);
    setClass(accepted, { state: 'accepted', plan_uuid: PLAN_UUID });
    const rejected = addClass('Bad comment', [
      [19, {}],
      [20, {}],
    ]);
    setClass(rejected, { state: 'rejected', permanent: 1, decided_at: OLD });
    addClass('One PR', [[21, {}]]);
    return { mistake, decision, rule, returned, again };
  }

  function section(markdown: string, title: string): string {
    const start = markdown.indexOf(`\n## ${title}\n`);
    expect(start).toBeGreaterThan(-1);
    const end = markdown.indexOf('\n## ', start + 1);
    return markdown.slice(start, end === -1 ? undefined : end);
  }

  test('has one section for each kind, in order', async () => {
    const ids = addOneOfEachKind();
    const { report, markdown } = await execute();

    expect([...markdown.matchAll(/^## (.*)$/gm)].map((match) => match[1])).toEqual([
      'Returned',
      'Mistakes',
      'Classes that need a decision',
      'Review rules',
      'Accepted',
    ]);

    const returned = section(markdown, 'Returned');
    expect(returned).toContain('### Test name does not match');
    expect(returned).toContain('**Check added** by plan 45 on 2026-11-25.');
    expect(returned).toContain(
      '**New evidence on 1 PR after that:** [PR #13](https://github.com/owner/repo/pull/13#discussion_r132)'
    );

    const mistakes = section(markdown, 'Mistakes');
    expect(mistakes).toContain(
      `Class ${ids.mistake} · 2 PRs · score 12 · 1 fix session on these PRs · **new, missed by the review bots**`
    );
    expect(mistakes).toContain(
      '- [PR #1](https://github.com/owner/repo/pull/1#discussion_r10) src/pr1.ts:10, fixed'
    );
    expect(mistakes).toContain('**Proposed prevention:** lint');
    expect(mistakes).toContain('- architecture: The calls are in many modules.');
    expect(mistakes).toContain('**Baseline:** Record the 4 places');
    expect(mistakes).toContain('### Log without context');
    expect(mistakes).toContain('**Rejected before** on 2026-11-25: Judgment call');
    expect(mistakes).toContain('New evidence on 2 PRs after that');

    const decision = section(markdown, 'Classes that need a decision');
    expect(decision).toMatch(
      /\*\*Fixed, or not declined:\*\*\n\n- \[PR #3\].*src\/pr3\.ts:10, fixed: The check was added\.\n\n\*\*Declined:\*\*\n\n- \[PR #4\].*src\/pr4\.ts:10, declined: Only tests call this\.\n- \[PR #5\]/
    );
    expect(decision).toContain('**Question for you:** Does this apply to internal functions?');

    const rules = section(markdown, 'Review rules');
    expect(rules).toContain('**Proposed change to the reviewer instructions:** docs/review.md');
    expect(rules).toContain('**Change:**\n\n```text\nMigrations:');

    expect(section(markdown, 'Accepted')).toContain(': Wrong import (plan 45)');
    expect(markdown).not.toContain('Bad comment');
    expect(markdown).not.toContain('One PR');

    expect(report.returnedClassIds).toEqual([ids.returned]);
    expect(report.newClassIds.toSorted()).toEqual([ids.mistake, ids.decision, ids.rule].toSorted());
  });

  test('is stored on the run, and the classes get their kind and first run', async () => {
    const ids = addOneOfEachKind();
    const run = startRun();
    const { report, markdown, isStored } = await execute(run);

    expect(isStored).toBe(true);
    const stored = getCorrectRun(db, run.id)!;
    expect(stored).toMatchObject({ status: 'completed', report: markdown, error: null });
    expect(stored.summary).toContain('5 classes');
    expect(JSON.parse(stored.report_data!) as CorrectReport).toEqual(report);

    const rows = new Map(listCorrectClasses(db, projectId).map((row) => [row.id, row]));
    expect(rows.get(ids.rule)).toMatchObject({ kind: 'review-rule', first_run_id: run.id });
    expect(rows.get(ids.decision)).toMatchObject({ kind: 'needs-decision', first_run_id: run.id });
    expect(rows.get(ids.returned)).toMatchObject({ kind: 'mistake', first_run_id: 1 });
    const notReported = [...rows.values()].filter((row) => row.first_run_id === null);
    expect(notReported.map((row) => row.title)).toEqual(['Wrong import', 'Bad comment', 'One PR']);

    // The next report has the same classes, and none of them is new.
    expect((await execute()).report).toMatchObject({
      newClassIds: [],
      classes: report.classes.map(({ classId, kind }) => ({ classId, kind, isNew: false })),
    });
  });

  describe('the news of a scheduled run', () => {
    const inbox = (): InboxItemRow[] => listRecentInboxItems(db, { projectId });
    const scheduled = async (): Promise<string | null> =>
      (await execute(startRun('interval'))).notice;

    test('one inbox item has the new and the returned classes, and no class twice', async () => {
      const { again } = addOneOfEachKind();
      expect(await scheduled()).toBe('Repeated review mistakes: 3 new, 1 returned, 1 shown again');
      const first = inbox();
      expect(first).toMatchObject([
        {
          kind: 'correct_report',
          dedupe_key: `correct_report:${projectId}`,
          pr_url: null,
          repo: 'owner/repo',
          pr_title: 'Repeated review mistakes: 3 new, 1 returned, 1 shown again',
          summary: '5 classes wait for a decision',
          event_count: 1,
        },
      ]);

      // The next report has the same classes, so it has no news.
      expect(await scheduled()).toBeNull();
      expect(inbox()).toEqual(first);

      // A second rejection, and then more evidence.
      setClass(again, { decided_at: '2026-11-30T00:00:00.000Z' });
      expect(await scheduled()).toBe('Repeated review mistakes: 1 shown again');
      expect(inbox()).toMatchObject([
        { id: first[0].id, pr_title: 'Repeated review mistakes: 1 shown again', event_count: 2 },
      ]);
    });

    test('a class that a manual run already showed is not news', async () => {
      addOneOfEachKind();
      const { report, notice } = await execute();
      expect(report.newClassIds).toHaveLength(3);
      expect(notice).toBeNull();
      expect(inbox()).toEqual([]);

      expect(await scheduled()).toBeNull();
      expect(inbox()).toEqual([]);
    });

    test('a run that had ended has no news', async () => {
      addOneOfEachKind();
      const run = startRun('interval');
      db.prepare(`UPDATE correct_run SET status = 'interrupted' WHERE id = ?`).run(run.id);
      expect(await execute(run)).toMatchObject({ isStored: false, notice: null });
      expect(inbox()).toEqual([]);
    });
  });

  test('a run that had ended is not changed, and its classes are not marked as reported', async () => {
    const classId = addClass('One', [
      [1, {}],
      [2, {}],
    ]);
    const run = startRun();
    db.prepare(`UPDATE correct_run SET status = 'interrupted'`).run();
    expect((await execute(run)).isStored).toBe(false);
    expect(getCorrectRun(db, run.id)).toMatchObject({ status: 'interrupted', report: null });
    expect(listCorrectClasses(db, projectId)).toMatchObject([{ id: classId, first_run_id: null }]);
  });

  test('says why a class has no proposal', async () => {
    addClass('One', [
      [1, {}],
      [2, {}],
    ]);
    const { report, markdown } = await execute();
    expect(report.notes).toEqual([expect.stringContaining('no primary workspace')]);
    expect(markdown).toContain('**Note:** The project has no primary workspace');
    expect(markdown).toContain('**No proposal:** See the note');
  });

  test('an empty report says that nothing was found', async () => {
    const { report, markdown } = await execute();
    expect(report).toMatchObject({ classes: [], accepted: [], newClassIds: [], findingCount: 0 });
    expect(markdown).toContain('No class waits for a decision.');
    expect(markdown).not.toContain('\n## ');
  });

  test('long source lists are cut in the Markdown, and complete in the data', async () => {
    addClass(
      'Many',
      Array.from({ length: 13 }, (_, index): [number, object] => [index + 1, {}])
    );
    const { report, markdown } = await execute();
    expect(report.classes[0].findings).toHaveLength(13);
    expect(markdown.match(/^- \[PR #/gm)).toHaveLength(10);
    expect(markdown).toContain('- 3 more. Use `tim correct show 1`');
  });

  test('text from comments and models does not change the structure', async () => {
    const attack =
      'x\n\n# Injected\n\n<img src=x> [a](https://evil.example) https://evil.example ```';
    const classId = addClass(attack, [
      [1, { outcomeReason: attack, path: attack }],
      [2, { outcomeReason: attack }],
    ]);
    setProposal(classId, 'mistake', { ...check, reason: attack, change: attack });
    const { markdown } = await execute();
    const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown);
    const allNodes = (node: Nodes): Nodes[] => [
      node,
      ...('children' in node ? node.children.flatMap(allNodes) : []),
    ];
    const nodes = allNodes(tree);
    expect(nodes.filter((node) => node.type === 'html' || node.type === 'image')).toEqual([]);
    expect(nodes.filter((node) => node.type === 'heading').map((node) => node.depth)).toEqual([
      1, 2, 3,
    ]);
    const urls = nodes.flatMap((node) => (node.type === 'link' ? [node.url] : []));
    expect(urls).toHaveLength(3);
    expect(urls.every((url) => url.startsWith('https://github.com/owner/repo/'))).toBe(true);
  });
});
