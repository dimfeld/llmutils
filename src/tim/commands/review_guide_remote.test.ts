import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createCheckout } from '../../lib/test-utils/git_remote.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { log, warn } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { linkPlanToPr, upsertPrStatus } from '../db/pr_status.js';
import { setProjectHostLocation } from '../db/project_host_location.js';
import { getOrCreateProject, listProjects, type Project } from '../db/project.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import {
  createReview,
  getReviewIssueById,
  insertReviewIssues,
  updateReview,
  type CreateReviewInput,
  type InsertReviewIssueInput,
} from '../db/review.js';
import { replaceReviewFiles } from '../db/review_file.js';
import { refreshPlanData } from '../plan_server/refresh.js';
import { listPendingResults } from '../results/pending.js';
import { handleReviewGuideDiffviewCommand } from './review_guide_diffview_command.js';
import {
  handleReviewGuideListIssuesCommand,
  handleReviewGuideResolveIssueCommand,
} from './review_guide_manage.js';
import { handleMaterializeCommand } from './review_pr.js';

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  log: vi.fn(),
  warn: vi.fn(),
}));

const REPOSITORY_ID = 'github.com__acme__app';
const PR_URL = 'https://github.com/acme/app/pull/7';
const BRANCH = 'feature/guide';
const GUIDE = `# Guide title

## Core

Text.

\`\`\`unified-diff
--- a/src/shown.ts
+++ b/src/shown.ts
@@ -1,1 +1,1 @@
-old
+new
\`\`\`
`;
const OPEN: InsertReviewIssueInput = { severity: 'major', category: 'bug', content: 'Open issue' };
const RESOLVED: InsertReviewIssueInput = {
  severity: 'minor',
  category: 'style',
  content: 'Resolved issue',
  resolved: true,
};
const NOTE: InsertReviewIssueInput = { severity: 'note', category: 'other', content: 'A note' };
const command = { parent: { opts: (): { config?: string } => ({}) } } as Parameters<
  typeof handleMaterializeCommand
>[2];

/** The commands with the review guides. The acceptance scenarios are those of plan 499. */
describe('review guide commands', () => {
  let tempDir: string;
  let repo: string;
  let originalCwd: string;
  let server: PlanServerFixture;
  let project: Project;
  let planUuid: string;
  /** The database of the commands. */
  let db: Database;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.mocked(log).mockClear();
    vi.mocked(warn).mockClear();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-review-remote-')));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    repo = await createCheckout(path.join(tempDir, 'app'), 'https://github.com/acme/app.git');
    await fs.mkdir(path.join(repo, '.tim', 'config'), { recursive: true });
    await fs.writeFile(path.join(repo, '.tim', 'config', 'tim.yml'), '{}\n');
    originalCwd = process.cwd();
    process.chdir(repo);
    server = new PlanServerFixture();
    project = server.addProject(REPOSITORY_ID, 'App');
    planUuid = await server.addPlan(project, 1, { title: 'Guide plan' });
    await server.setField(planUuid, 'branch', BRANCH);
    db = getDatabase();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    server.close();
    closeDatabaseForTesting();
    clearAllTimCaches();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function becomeRemoteHost(): Promise<void> {
    server.attach(db);
    await refreshPlanData(db, { projects: [{ repositoryId: REPOSITORY_ID }] });
    server.requests.length = 0;
  }

  /** Adds a review in the order of a real run. Returns its ID and the IDs of its issues. */
  function addReview(
    target: Database,
    projectId: number,
    values: Partial<CreateReviewInput>,
    issues: InsertReviewIssueInput[] = [OPEN, RESOLVED, NOTE]
  ): { id: number; issueIds: number[] } {
    const { id } = createReview(target, { projectId, status: 'in_progress', ...values });
    replaceReviewFiles(target, id, [
      { path: 'src/shown.ts', kind: 'changed', patch: 'patch' },
      { path: 'src/other.ts', kind: 'changed', patch: 'patch' },
      { path: 'src/context.ts', kind: 'context', newContent: 'text' },
    ]);
    const rows = insertReviewIssues(target, { reviewId: id, issues });
    updateReview(target, id, { status: 'complete', reviewGuide: GUIDE });
    return { id, issueIds: rows.map((row) => row.id) };
  }

  function addServerPr(): void {
    const { status } = upsertPrStatus(server.db, {
      prUrl: PR_URL,
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      title: 'Guide PR',
      state: 'open',
      draft: false,
      headBranch: BRANCH,
      lastFetchedAt: new Date().toISOString(),
    });
    linkPlanToPr(server.db, planUuid, status.id, 'auto');
  }

  function rows(target: Database): unknown[] {
    return ['review', 'review_issue', 'review_file'].map((table) =>
      target.query(`SELECT * FROM ${table} ORDER BY rowid`).all()
    );
  }

  async function list(target: string, options: { all?: boolean } = {}): Promise<string> {
    vi.mocked(log).mockClear();
    await handleReviewGuideListIssuesCommand(target, options);
    return vi.mocked(log).mock.calls.join('\n');
  }

  function warnings(): string {
    return vi.mocked(warn).mock.calls.join('\n');
  }

  async function readExports(): Promise<{ json: unknown; guide: string; issues: string }> {
    const read = (file: string): Promise<string> => fs.readFile(path.join(repo, file), 'utf8');
    return {
      json: JSON.parse(await read('review-guide.json')),
      guide: await read('.tim/reviews/review-guide.md'),
      issues: await read('.tim/reviews/review-issues.md'),
    };
  }

  async function expectCompleteExports(): Promise<void> {
    const { json, guide, issues } = await readExports();
    expect(json).toMatchObject({
      title: 'Guide title',
      groups: [
        { name: 'Core', files: [{ path: 'src/shown.ts' }] },
        { name: 'Other changes', files: [{ path: 'src/other.ts' }] },
      ],
    });
    expect(guide).toBe(GUIDE);
    // The file has all issues, also the notes and the resolved issues.
    expect(issues).toContain('## Major (1)\n\n### 1. Open issue');
    expect(issues).toContain('### 1. Resolved issue\n- Category: style\n');
    expect(issues).toContain('- Resolved: yes');
    expect(issues).toContain('## Note (1)\n\n### 1. A note');
    expect(await fs.readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8')).toContain(
      '.tim/reviews'
    );
  }

  // AS-1, AS-2
  test('lists and resolves the issues of a guide that only the server has', async () => {
    await becomeRemoteHost();
    // Makes the IDs of the server different from new IDs of the host.
    addReview(server.db, project.id, { prUrl: 'https://github.com/acme/app/pull/1' });
    const { id, issueIds } = addReview(server.db, project.id, { planUuid }, [OPEN, OPEN, NOTE]);

    const output = await list('1');
    expect(output).toContain(`plan 1: Guide plan\nReview #${id}: 2 unresolved / 2 total issue(s)`);
    expect(output).toContain(`#${issueIds[0]} [open] major/bug (no file)`);
    expect(output).toContain(`#${issueIds[1]} [open]`);
    expect(output).not.toContain('A note');

    await handleReviewGuideResolveIssueCommand(String(issueIds[0]), '1', {});
    expect(log).toHaveBeenLastCalledWith(`Issue #${issueIds[0]} marked resolved.`);
    expect(issueIds.map((issueId) => getReviewIssueById(server.db, issueId)?.resolved)).toEqual([
      1, 0, 0,
    ]);
    expect(await list('1')).not.toContain(`#${issueIds[0]} `);
    expect(await list('1', { all: true })).toContain(`#${issueIds[0]} [resolved]`);

    await handleReviewGuideResolveIssueCommand(String(issueIds[0]), undefined, {
      unresolved: true,
    });
    expect(getReviewIssueById(server.db, issueIds[0])?.resolved).toBe(0);
    // The host stores no copy.
    expect(rows(db)).toEqual([[], [], []]);
  });

  // AS-3
  test('a local issue with the same number does not change', async () => {
    // The host was not a remote host then, so it does not send this review.
    const local = getOrCreateProject(db, REPOSITORY_ID, { origin: 'created' });
    nonSyncedUpsertPlan(db, local.id, { uuid: planUuid, planId: 1, title: 'Local' });
    const localReview = addReview(db, local.id, { prUrl: PR_URL }, [NOTE]);
    await becomeRemoteHost();
    const { issueIds } = addReview(server.db, project.id, { planUuid }, [OPEN]);
    expect(issueIds).toEqual(localReview.issueIds);
    const before = rows(db);

    // The local issue is a note, so a local check would refuse this.
    await handleReviewGuideResolveIssueCommand(String(issueIds[0]), undefined, {});
    expect(getReviewIssueById(server.db, issueIds[0])).toMatchObject({
      content: 'Open issue',
      resolved: 1,
    });
    expect(rows(db)).toEqual(before);
  });

  // AS-4
  test('sends a pending guide of the host first', async () => {
    await becomeRemoteHost();
    addReview(server.db, project.id, { planUuid, createdAt: '2026-01-01T00:00:00.000Z' });
    server.mode = 'down';
    const projectId = listProjects(db)[0].id;
    addReview(db, projectId, { planUuid }, [{ ...OPEN, content: 'New issue' }]);
    expect(listPendingResults(db)).toHaveLength(1);
    server.mode = 'normal';

    const output = await list('1');
    expect(server.requests).toEqual(['result-write', 'review-list']);
    expect(output).toContain('New issue');
    expect(output).not.toContain('Open issue');
    expect(output).toContain('Review #2:');
    expect(listPendingResults(db)).toEqual([]);
    expect(warnings()).toBe('');
  });

  test('warns when a new guide stays pending, and shows the guide of the server', async () => {
    await becomeRemoteHost();
    addReview(server.db, project.id, { planUuid });
    addReview(db, listProjects(db)[0].id, { planUuid }, [{ ...OPEN, content: 'New issue' }]);
    server.beforeRequest = (action) => {
      server.mode = action === 'result-write' ? 'down' : 'normal';
    };
    expect(await list('1')).toContain('Open issue');
    expect(warnings()).toContain('The tim server does not have all results of this machine');
  });

  test('a refused guide gives only a warning', async () => {
    await becomeRemoteHost();
    addReview(server.db, project.id, { planUuid });
    const local = getOrCreateProject(db, 'github.com__acme__local', { origin: 'discovered' });
    addReview(db, local.id, { prUrl: 'https://github.com/acme/local/pull/1' });
    expect(await list('1')).toContain('Open issue');
    expect(warnings()).toContain('Cannot send the result of review');
  });

  // AS-5
  test('finds a guide by plan, branch, and PR without PR data on the host', async () => {
    await becomeRemoteHost();
    addServerPr();
    const { id, issueIds } = addReview(server.db, project.id, { prUrl: PR_URL });
    for (const target of ['1', BRANCH, PR_URL, `${PR_URL}/files`]) {
      const output = await list(target);
      expect(output).toContain(`Review #${id}: 1 unresolved / 2 total issue(s)`);
      expect(output).toContain(`#${issueIds[0]} [open]`);
    }
    expect(db.query('SELECT * FROM pr_status').all()).toEqual([]);
  });

  test('finds the project of a repository without a remote by its location', async () => {
    const directory = await createCheckout(path.join(tempDir, 'local'));
    const local = server.addProject('local__on-server', 'Local');
    const localPlan = await server.addPlan(local, 3, { title: 'Local plan' });
    setProjectHostLocation(server.db, {
      projectId: local.id,
      hostId: 'laptop',
      path: directory,
      state: 'ready',
    });
    addReview(server.db, local.id, { planUuid: localPlan });
    await becomeRemoteHost();
    process.chdir(directory);
    expect(await list('3')).toContain('plan 3: Local plan');
  });

  // AS-6
  test('diffview and materialize write the guide of the server', async () => {
    await becomeRemoteHost();
    addServerPr();
    addReview(server.db, project.id, { prUrl: PR_URL });
    await $`git checkout -b ${BRANCH}`.cwd(repo).quiet();
    await handleReviewGuideDiffviewCommand(undefined, {});
    await handleMaterializeCommand('7', {}, command);
    await expectCompleteExports();
    expect(rows(db)).toEqual([[], [], []]);
  });

  test('a PR URL works when the project is not on the server, and adds no local project', async () => {
    server.attach(db);
    process.chdir(
      await createCheckout(path.join(tempDir, 'other'), 'https://github.com/acme/other.git')
    );
    repo = process.cwd();
    addReview(server.db, project.id, { prUrl: PR_URL });
    expect(await list(PR_URL)).toContain('Open issue');
    await handleReviewGuideDiffviewCommand(PR_URL, {});
    await handleMaterializeCommand(PR_URL, {}, command);
    await expectCompleteExports();
    expect(listProjects(db)).toEqual([]);

    await expect(list('1')).rejects.toThrow(/The tim server at http.* has no project for/);
    await expect(list(BRANCH)).rejects.toThrow(/The tim server at http.* has no project for/);
    expect(listProjects(db).map(({ repository_id }) => repository_id)).not.toContain(
      'github.com__acme__other'
    );
  });

  test('a target without a guide gives the normal messages and writes no file', async () => {
    await becomeRemoteHost();
    await expect(list('1')).rejects.toThrow('No stored review guide found for plan 1: Guide plan.');
    await expect(handleReviewGuideDiffviewCommand('1', {})).rejects.toThrow(
      "No stored review guide found for plan 1: Guide plan. Run 'tim review-guide generate <planId>' or 'tim pr review-guide' first."
    );
    await expect(handleMaterializeCommand('7', {}, command)).rejects.toThrow(
      `No completed review found for ${PR_URL}. Run 'tim pr review-guide 7' first.`
    );
    expect(await fs.readdir(repo)).toEqual(expect.not.arrayContaining(['review-guide.json']));
    expect(await fs.readdir(path.join(repo, '.tim'))).toEqual(['config']);
  });

  // AS-7
  test('without the server, each command stops and changes nothing', async () => {
    const local = getOrCreateProject(db, REPOSITORY_ID, { origin: 'created' });
    const { issueIds } = addReview(db, local.id, { prUrl: PR_URL });
    await becomeRemoteHost();
    const before = rows(db);
    server.stopServer();
    const { serverUrl } = server.runner;
    const message = `Cannot reach the tim server at ${serverUrl.replace('ws:', 'http:')}`;
    for (const run of [
      () => list('1'),
      () => list(PR_URL),
      () => handleReviewGuideResolveIssueCommand(String(issueIds[0]), undefined, {}),
      () => handleReviewGuideResolveIssueCommand(String(issueIds[0]), PR_URL, {}),
      () => handleReviewGuideDiffviewCommand(PR_URL, {}),
      () => handleMaterializeCommand(PR_URL, {}, command),
    ]) {
      await expect(run()).rejects.toThrow(message);
    }
    expect(log).not.toHaveBeenCalled();
    expect(rows(db)).toEqual(before);
    expect(await fs.readdir(path.join(repo, '.tim'))).toEqual(['config']);
  });

  // AS-8
  test('refuses a note, an unknown issue, and an issue of an older guide', async () => {
    await becomeRemoteHost();
    const old = addReview(server.db, project.id, {
      planUuid,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const latest = addReview(server.db, project.id, { planUuid });
    const before = rows(server.db);
    const resolve = (issueId: number, target?: string): Promise<void> =>
      handleReviewGuideResolveIssueCommand(String(issueId), target, {});
    await expect(resolve(latest.issueIds[2])).rejects.toThrow('Notes cannot be resolved.');
    await expect(resolve(999)).rejects.toThrow('Review issue 999 was not found.');
    await expect(resolve(old.issueIds[0], '1')).rejects.toThrow(
      `Review issue ${old.issueIds[0]} does not belong to latest review #${latest.id}.`
    );
    expect(rows(server.db)).toEqual(before);
  });

  // AS-9
  test('a machine without a server uses its own guide and sends no request', async () => {
    const local = getOrCreateProject(db, REPOSITORY_ID, { origin: 'created' });
    const localPlan = crypto.randomUUID();
    nonSyncedUpsertPlan(db, local.id, { uuid: localPlan, planId: 1, title: 'Local plan' });
    const old = addReview(db, local.id, {
      planUuid: localPlan,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const { id, issueIds } = addReview(db, local.id, { planUuid: localPlan });
    addReview(db, local.id, { prUrl: PR_URL });

    expect(await list('1')).toBe(
      `plan 1: Local plan\nReview #${id}: 1 unresolved / 2 total issue(s)\n\n#${issueIds[0]} [open] major/bug (no file)\n  Open issue`
    );
    const resolve = (issueId: number, target?: string): Promise<void> =>
      handleReviewGuideResolveIssueCommand(String(issueId), target, {});
    await resolve(issueIds[0], '1');
    expect(getReviewIssueById(db, issueIds[0])?.resolved).toBe(1);
    expect(await list('1')).toContain('No unresolved issues found.');

    await expect(resolve(issueIds[2])).rejects.toThrow('Notes cannot be resolved.');
    await expect(resolve(999, 'https://example.com/1')).rejects.toThrow(
      'Review issue 999 was not found.'
    );
    await expect(resolve(old.issueIds[0], '1')).rejects.toThrow(
      `does not belong to latest review #${id}.`
    );

    await handleReviewGuideDiffviewCommand('1', {});
    await handleMaterializeCommand('7', {}, command);
    await expectCompleteExports();
    await expect(handleMaterializeCommand('8', {}, command)).rejects.toThrow(
      "No completed review found for https://github.com/acme/app/pull/8. Run 'tim pr review-guide 8' first."
    );
    expect(server.requests).toEqual([]);
    expect(listPendingResults(db)).toEqual([]);
  });
});
