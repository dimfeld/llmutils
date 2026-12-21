import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { computePatchMap, runGit } from '$common/patch_identity.js';
import { openDatabase } from '$tim/db/database.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { listProofManualChecks } from '$tim/db/proof_manual_check.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { insertProofRun } from '$tim/db/proof_run.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { StoredProofResult } from '$tim/proof/results_schema.js';
import { invokeCommand } from '$lib/test-utils/invoke_command.js';

let currentDb: Database;
const updatePlanMetadataFromWebMock = vi.fn();
const updateProofResultInPrMock = vi.fn();

vi.mock('$lib/server/init.js', () => ({
  getServerContext: async () => ({ config: {} as never, db: currentDb }),
}));

// The plan note write path and GitHub are outside this test. They have their own tests.
vi.mock('$lib/server/plan_metadata.js', () => ({
  updatePlanMetadataFromWeb: (...args: unknown[]) => updatePlanMetadataFromWebMock(...args),
}));
vi.mock('$tim/proof/pr_body_update.js', () => ({
  updateProofResultInPr: (...args: unknown[]) => updateProofResultInPrMock(...args),
}));

import { addProofManualCheck, removeProofManualCheck } from './proof_manual_checks.remote.js';
import { clearProofCurrencyCache, loadProofPageResult } from '$lib/server/proof_currency.js';

const PLAN_UUID = '44444444-4444-4444-8444-444444444444';
const NOTE_BLOCK = '<!-- tim:proof-failures:start -->\nold\n<!-- tim:proof-failures:end -->';

const RESULT: StoredProofResult = {
  scenarios: [
    {
      id: 'AS-1',
      source: 'acceptance',
      title: 'Save',
      checkedByRunId: 'run-1',
      checks: [
        { title: 'Saves', state: 'pass' },
        { title: 'Shows a toast', state: 'fail' },
      ],
    },
    {
      id: 'AS-2',
      source: 'acceptance',
      title: 'Slack',
      checkedByRunId: 'run-1',
      checks: [{ title: 'Message arrives', state: 'not_verified', reason: 'external_service' }],
    },
  ],
};

let repo: string;
let projectId: number;

async function git(...args: string[]): Promise<string> {
  return (await runGit(repo, args)).trim();
}

async function commitFile(file: string, content: string): Promise<string> {
  await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
  await fs.writeFile(path.join(repo, file), content);
  await git('add', '-A');
  await git('commit', '-q', '-m', `change ${file}`);
  return await git('rev-parse', 'HEAD');
}

function storeRun(runId: string, result: StoredProofResult, checked: string, base: string): void {
  insertProofRun(currentDb, {
    runId,
    planUuid: PLAN_UUID,
    projectId,
    overall: 'failed',
    result,
    checkedCommit: checked,
    baseCommit: base,
    patchFiles: {},
  });
}

const ACCEPT = {
  planUuid: PLAN_UUID,
  scenarioId: 'AS-1',
  checkTitle: 'Shows a toast',
  kind: 'accepted' as const,
  note: '  The toast comes in a later release.  ',
};

beforeEach(async () => {
  clearProofCurrencyCache();
  updatePlanMetadataFromWebMock.mockReset();
  updateProofResultInPrMock.mockReset();
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-manual-check-'));
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'Test');
  await git('config', 'commit.gpgsign', 'false');
  const base = await commitFile('src/base.ts', 'base\n');
  await git('checkout', '-q', '-b', 'feature');
  const checked = await commitFile('src/app.ts', 'app\n');

  currentDb = openDatabase(':memory:');
  projectId = getOrCreateProject(currentDb, 'github.com__example__manual', {
    origin: 'created',
  }).id;
  recordWorkspace(currentDb, { projectId, workspacePath: repo, workspaceType: 'primary' });
  nonSyncedUpsertPlan(currentDb, projectId, {
    uuid: PLAN_UUID,
    planId: 7,
    title: 'Plan',
    branch: 'feature',
    note: `${NOTE_BLOCK}\n\nMy own note.`,
  });
  storeRun('run-1', RESULT, checked, base);
  expect(await computePatchMap(repo, base, checked)).toHaveProperty('src/app.ts');
});

afterEach(async () => {
  currentDb.close(false);
  await fs.rm(repo, { recursive: true, force: true });
});

async function pageResult(): Promise<NonNullable<Awaited<ReturnType<typeof loadProofPageResult>>>> {
  clearProofCurrencyCache();
  const page = await loadProofPageResult(currentDb, { planUuid: PLAN_UUID });
  if (!page) throw new Error('no proof result');
  return page;
}

describe('addProofManualCheck', () => {
  test('accepting the only failure gives Accepted by hand, and updates the note and the PR', async () => {
    await expect(invokeCommand(addProofManualCheck, ACCEPT)).resolves.toEqual({ ok: true });

    const [stored] = listProofManualChecks(currentDb, PLAN_UUID);
    expect(stored).toMatchObject({
      kind: 'accepted',
      note: 'The toast comes in a later release.',
      runId: 'run-1',
      scenarioCheckedByRunId: 'run-1',
      headCommit: await git('rev-parse', 'HEAD'),
      patchFiles: { 'src/app.ts': expect.any(String) },
    });
    expect(updatePlanMetadataFromWebMock).toHaveBeenCalledWith(currentDb, {
      projectId,
      planUuid: PLAN_UUID,
      note: 'My own note.',
    });
    expect(updateProofResultInPrMock).toHaveBeenCalledWith(
      expect.objectContaining({ uuid: PLAN_UUID })
    );

    const page = await pageResult();
    expect(page.summary).toMatchObject({
      overall: 'accepted_by_hand',
      manualChecks: 1,
      fixableFailures: 0,
    });
    expect(page.manualChecks).toEqual([
      expect.objectContaining({ checkTitle: 'Shows a toast', status: 'active' }),
    ]);
  });

  test('a code change makes the manual check stale', async () => {
    await invokeCommand(addProofManualCheck, ACCEPT);
    await commitFile('src/app.ts', 'app changed\n');

    const page = await pageResult();
    expect(page.summary.overall).toBe('failed');
    expect(page.manualChecks[0]).toMatchObject({
      status: 'stale',
      reason: expect.stringContaining('src/app.ts'),
    });
  });

  test('a later run of the scenario replaces the manual check', async () => {
    await invokeCommand(addProofManualCheck, ACCEPT);
    storeRun(
      'run-2',
      { scenarios: [{ ...RESULT.scenarios[0]!, checkedByRunId: 'run-2' }, RESULT.scenarios[1]!] },
      await git('rev-parse', 'HEAD'),
      await git('rev-parse', 'main')
    );

    const page = await pageResult();
    expect(page.summary.overall).toBe('failed');
    expect(page.manualChecks[0]).toMatchObject({ status: 'replaced' });
  });

  test('a gap checked by hand keeps Passed with gaps and is not a pass', async () => {
    await invokeCommand(addProofManualCheck, {
      planUuid: PLAN_UUID,
      scenarioId: 'as-2',
      checkTitle: 'Message arrives',
      kind: 'checked',
      note: 'I sent a message in the test workspace.',
    });
    const page = await pageResult();
    expect(page.result.scenarios[1]!.checks[0]).toMatchObject({
      state: 'not_verified',
      manualCheck: { kind: 'checked', note: 'I sent a message in the test workspace.' },
    });
    // The failure is still open.
    expect(page.summary).toMatchObject({ overall: 'failed', manualChecks: 1 });
  });

  test('a new manual check replaces the earlier one', async () => {
    await invokeCommand(addProofManualCheck, ACCEPT);
    await invokeCommand(addProofManualCheck, { ...ACCEPT, note: 'Second reason' });
    expect(listProofManualChecks(currentDb, PLAN_UUID)).toEqual([
      expect.objectContaining({ note: 'Second reason' }),
    ]);
  });

  test('rejects an empty note, a check with another state, and a missing plan', async () => {
    await expect(invokeCommand(addProofManualCheck, { ...ACCEPT, note: '   ' })).rejects.toThrow();
    await expect(
      invokeCommand(addProofManualCheck, { ...ACCEPT, kind: 'checked' })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: 'The newest proof result has no gap with this title' },
    });
    await expect(
      invokeCommand(addProofManualCheck, { ...ACCEPT, checkTitle: 'Saves' })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: 'The newest proof result has no failed check with this title' },
    });
    await expect(
      invokeCommand(addProofManualCheck, { ...ACCEPT, planUuid: 'missing' })
    ).rejects.toMatchObject({ status: 404 });
    expect(listProofManualChecks(currentDb, PLAN_UUID)).toEqual([]);
    expect(updateProofResultInPrMock).not.toHaveBeenCalled();
  });

  test('a GitHub error does not fail the command', async () => {
    updateProofResultInPrMock.mockRejectedValue(new Error('GitHub is down'));
    await expect(invokeCommand(addProofManualCheck, ACCEPT)).resolves.toEqual({ ok: true });
  });
});

describe('removeProofManualCheck', () => {
  test('removes the manual check and updates the note and the PR again', async () => {
    await invokeCommand(addProofManualCheck, ACCEPT);
    updatePlanMetadataFromWebMock.mockClear();
    updateProofResultInPrMock.mockClear();

    await expect(
      invokeCommand(removeProofManualCheck, {
        planUuid: PLAN_UUID,
        scenarioId: 'AS-1',
        checkTitle: 'Shows a toast',
      })
    ).resolves.toEqual({ ok: true });
    expect(listProofManualChecks(currentDb, PLAN_UUID)).toEqual([]);
    expect(updateProofResultInPrMock).toHaveBeenCalledTimes(1);
    expect((await pageResult()).summary.overall).toBe('failed');

    await expect(
      invokeCommand(removeProofManualCheck, {
        planUuid: PLAN_UUID,
        scenarioId: 'AS-1',
        checkTitle: 'Shows a toast',
      })
    ).rejects.toMatchObject({ status: 404 });
  });
});

test('a manual check on an epic with two tips records and compares the patch of each tip', async () => {
  const base = await git('rev-parse', 'main');
  const tips = [{ id: 8, branch: 'feature', commit: await git('rev-parse', 'feature') }];
  await git('checkout', '-q', '-b', 'second', 'main');
  tips.push({ id: 9, branch: 'second', commit: await commitFile('src/second.ts', 'second\n') });
  nonSyncedUpsertPlan(currentDb, projectId, {
    uuid: PLAN_UUID,
    planId: 7,
    title: 'Epic',
    epic: true,
  });
  for (const { id, branch } of tips) {
    nonSyncedUpsertPlan(currentDb, projectId, {
      uuid: `88888888-8888-4888-8888-00000000000${id}`,
      planId: id,
      title: `Child ${id}`,
      branch,
      status: 'needs_review',
      parentUuid: PLAN_UUID,
    });
  }
  const scope = {
    plans: tips.map(({ id }) => ({ id, title: `Child ${id}` })),
    tips: tips.map((tip) => ({ ...tip, title: `Child ${tip.id}`, merged: false })),
  };
  storeRun('run-epic', { ...RESULT, scope }, tips[0].commit, base);

  // A fix session cannot work on several tips.
  expect((await pageResult()).summary).toMatchObject({ openFailures: 1, fixableFailures: 0 });

  await invokeCommand(addProofManualCheck, ACCEPT);
  expect(listProofManualChecks(currentDb, PLAN_UUID)[0]).toMatchObject({
    headCommit: tips[0].commit,
    patchFiles: {
      '#8:src/app.ts': expect.any(String),
      '#9:src/second.ts': expect.any(String),
    },
  });
  expect((await pageResult()).manualChecks[0]).toMatchObject({ status: 'active' });

  await commitFile('src/second.ts', 'changed\n');
  expect((await pageResult()).manualChecks[0]).toMatchObject({
    status: 'stale',
    reason: expect.stringContaining('#9:src/second.ts'),
  });
});
