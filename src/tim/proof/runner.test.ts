import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

import { clearAllTimCaches } from '../../testing.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getLatestProofRun, insertProofRun } from '../db/proof_run.js';
import { upsertProofManualCheck } from '../db/proof_manual_check.js';
import { getDefaultConfig } from '../configSchema.js';
import type { PlanSchemaInput } from '../planSchema.js';
import { resolvePlanByUuid, writePlanToDb } from '../plans.js';
import { MAX_ARTIFACT_BYTES } from '../artifacts/constants.js';
import { listArtifactsForPlanUuid } from '../artifacts/service.js';
import { sendPendingResults } from '../results/send.js';
import { runProofWithFixes } from './fix_loop.js';
import { loadProofReviewContext } from './review_context.js';
import type { Executor } from '../executors/types.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { getChangedFilesOnBranch } from '../../common/git.js';
import { agentProofResultsSchema } from './results_schema.js';
import { getWorkspaceProofCurrency, proofRefName } from './currency.js';
import { loadEpicProofScope } from './epic_tips.js';
import {
  decideAutomaticProof,
  ProofNotConfiguredError,
  ProofRunError,
  runProofGeneration,
  updateStoredProofResult,
  type ProofResult,
} from './runner.js';

// Controllable max size for the oversized-file test. Undefined → use real value.
// Must use vi.hoisted so this value is available inside the vi.mock factory (which is hoisted).
const maxBytesState = vi.hoisted(() => ({ override: undefined as number | undefined }));

vi.mock('../artifacts/constants.js', () => ({
  get MAX_ARTIFACT_BYTES() {
    return maxBytesState.override ?? 100 * 1024 * 1024;
  },
}));

vi.mock('../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(),
  DEFAULT_EXECUTOR: 'codex-cli',
  defaultModelForExecutor: vi.fn(() => 'test-model'),
}));

vi.mock('../../common/git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/git.js')>();
  return {
    ...actual,
    getChangedFilesOnBranch: vi.fn(async () => []),
  };
});

const PLAN_UUID = '11111111-1111-1111-8111-111111111111';
const PLAN_GOAL = 'Add a widget to the dashboard';
const PLAN_DETAILS = `The widget should display real-time data.

## Manual Testing Runbooks

### Dashboard widget renders
1. Start the web app.
2. Open the dashboard.
3. Confirm the real-time widget is visible.`;
const PLAN_TASKS = [
  {
    uuid: 'aaaa0001-0000-1000-8000-000000000001',
    title: 'Create widget component',
    description: '',
    done: true,
  },
  {
    uuid: 'aaaa0002-0000-1000-8000-000000000002',
    title: 'Wire up data source',
    description: '',
    done: true,
  },
];
const SCENARIO_DETAILS = `## Acceptance Scenarios

### AS-1: Save an order

Action: Save the order.
Expected result: The order is stored.

### AS-2: Notify the channel

Action: Submit the order.
Expected result: Slack shows a message.
`;
const CHANGED_FILES = ['src/components/Widget.svelte', 'src/routes/+page.svelte'];
const PROOF_INSTRUCTIONS =
  'Start dev server with `bun dev`. Use Playwright to capture screenshots.';

const PASS = { title: 'Widget shows', state: 'pass', observed: 'The widget shows.' };
const FAIL = {
  title: 'Widget shows',
  state: 'fail',
  observed: 'The widget is absent.',
  reproduction: 'Open the dashboard.',
};

function scenario(id: string, checks: unknown[], source = 'acceptance') {
  return { id, source, title: `Agent title ${id}`, expected: `Expected ${id}`, checks };
}

describe('runProofGeneration', () => {
  let tempDir: string;
  let proofArtifactsDir: string;
  let savedXdgDataHome: string | undefined;
  let savedXdgConfigHome: string | undefined;

  const makeLogger = () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  });

  const makeConfig = (instructionsOverride?: string | null) => ({
    ...getDefaultConfig(),
    proofGeneration: {
      instructions:
        instructionsOverride === null ? undefined : (instructionsOverride ?? PROOF_INSTRUCTIONS),
    },
  });

  const makeOptions = (configOverride?: ReturnType<typeof makeConfig>) => ({
    planUuid: PLAN_UUID,
    gitRoot: tempDir,
    workspacePath: tempDir,
    config: configOverride ?? makeConfig(),
    runId: 'run-00000000-0000-0000-0000-000000000001',
    logger: makeLogger(),
  });

  /**
   * Creates a mock executor whose `execute` writes fake files into `targetDir`
   * (defaults to `proofArtifactsDir`) and returns the captured prompt.
   */
  function makeFakeExecutor(options?: { getTargetDir?: () => string; extraFiles?: string[] }): {
    executor: Executor;
    getPrompt: () => string;
  } {
    const { getTargetDir = () => proofArtifactsDir, extraFiles = [] } = options ?? {};
    let capturedPrompt = '';
    const executor: Executor = {
      execute: vi.fn(async (prompt: string) => {
        capturedPrompt = prompt;
        const artDir = getTargetDir();
        await fs.writeFile(path.join(artDir, 'screenshot.png'), 'FAKEPNG');
        await writeResults([scenario('RB-1', [PASS])]);
        for (const file of extraFiles) {
          await fs.writeFile(path.join(artDir, file), 'extra content');
        }
        return undefined;
      }),
    };
    return { executor, getPrompt: () => capturedPrompt };
  }

  function runWith(execute: (prompt: string) => Promise<undefined>): void {
    vi.mocked(buildExecutorAndLog).mockReturnValue({ execute: vi.fn(execute) } as Executor);
  }

  async function writeProofFile(name: string, content: string): Promise<void> {
    const filePath = path.join(proofArtifactsDir, name);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
  }

  async function writeResults(scenarios: unknown[]): Promise<void> {
    await writeProofFile('results.json', JSON.stringify({ scenarios }));
  }

  async function readProofFile(name: string): Promise<string> {
    return await fs.readFile(path.join(proofArtifactsDir, name), 'utf8');
  }

  async function activeProofArtifacts(): Promise<Map<string, string>> {
    const artifacts = await listArtifactsForPlanUuid({ planUuid: PLAN_UUID });
    return new Map(
      await Promise.all(
        artifacts.map(
          async (artifact) =>
            [artifact.filename, await fs.readFile(artifact.storagePath, 'utf8')] as const
        )
      )
    );
  }

  async function activeProofFiles(): Promise<string[]> {
    return (await listArtifactsForPlanUuid({ planUuid: PLAN_UUID })).map(
      (artifact) => artifact.filename
    );
  }

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.resetAllMocks();
    maxBytesState.override = undefined;

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-proof-runner-test-'));
    proofArtifactsDir = path.join(tempDir, '.tim', 'proofs');

    // Redirect artifact storage to the temp dir
    savedXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = tempDir;
    // Give each test its own database
    savedXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');

    // Set up a minimal git repo so resolveProjectContext / resolvePlanByUuid work
    await Bun.$`git init`.cwd(tempDir).quiet();
    await Bun.$`git remote add origin https://example.com/test/proof-test-repo.git`
      .cwd(tempDir)
      .quiet();

    // Seed a plan into the DB associated with this tempDir repo
    await writePlanToDb(
      {
        id: 1,
        uuid: PLAN_UUID,
        title: 'Proof test plan',
        goal: PLAN_GOAL,
        details: PLAN_DETAILS,
        status: 'needs_review',
        tasks: PLAN_TASKS,
        dependencies: [],
        issue: [],
        docs: [],
        tags: [],
        epic: false,
        temp: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      { cwdForIdentity: tempDir, skipUpdatedAt: true }
    );

    // Default mock: changed files
    vi.mocked(getChangedFilesOnBranch).mockResolvedValue(CHANGED_FILES);
  });

  afterEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    maxBytesState.override = undefined;

    // Restore XDG_DATA_HOME
    if (savedXdgDataHome === undefined) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete process.env.XDG_DATA_HOME;
    } else {
      process.env.XDG_DATA_HOME = savedXdgDataHome;
    }

    if (savedXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = savedXdgConfigHome;
    }

    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  // ─── ProofNotConfiguredError ──────────────────────────────────────────────

  test('throws ProofNotConfiguredError when instructions is missing', async () => {
    const config = makeConfig(null);
    await expect(runProofGeneration(makeOptions(config))).rejects.toBeInstanceOf(
      ProofNotConfiguredError
    );
  });

  test('throws ProofNotConfiguredError when instructions is empty/whitespace', async () => {
    const config = makeConfig('   ');
    await expect(runProofGeneration(makeOptions(config))).rejects.toBeInstanceOf(
      ProofNotConfiguredError
    );
  });

  test('throws ProofNotConfiguredError when proofGeneration block is absent', async () => {
    const config = { ...getDefaultConfig() } as ReturnType<typeof makeConfig>;
    delete (config as any).proofGeneration;
    await expect(runProofGeneration(makeOptions(config))).rejects.toBeInstanceOf(
      ProofNotConfiguredError
    );
  });

  // ─── Prompt assembly ─────────────────────────────────────────────────────

  test('prompt contains plan goal, details, task titles, changed files, and instructions', async () => {
    const { executor, getPrompt } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration(makeOptions());

    const prompt = getPrompt();
    expect(prompt).toContain(PLAN_GOAL);
    expect(prompt).toContain(PLAN_DETAILS);
    expect(prompt).toContain('- RB-1: Dashboard widget renders');
    expect(prompt).not.toContain('Create widget component');
    expect(prompt).not.toContain('Wire up data source');
    expect(prompt).not.toContain('### Tasks');
    expect(prompt).not.toMatch(/- \[[ x]\]/);
    for (const file of CHANGED_FILES) {
      expect(prompt).toContain(file);
    }
    expect(prompt).toContain(PROOF_INSTRUCTIONS);
    expect(prompt).not.toContain('## Epic');
    expect(getLatestProofRun(getDatabase(), PLAN_UUID)?.result).not.toHaveProperty('scope');
  });

  test('prompt says automated checks do not count as proof', async () => {
    const { executor, getPrompt } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration(makeOptions());

    const prompt = getPrompt();
    expect(prompt).toContain(
      'Tests, type checking, linting, formatting, and other automated quality gates do not count as proof'
    );
  });

  test('prompt does not add a checklist for done follow-up items', async () => {
    const { executor, getPrompt } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration(makeOptions());

    const prompt = getPrompt();
    expect(prompt).not.toContain('### Tasks');
    expect(prompt).not.toContain('### Open follow-up items');
    expect(prompt).not.toMatch(/- \[[ x]\]/);
  });

  test('runner passes open follow-up items as context and leaves out done items', async () => {
    await writePlanToDb(
      {
        id: 1,
        uuid: PLAN_UUID,
        title: 'Proof test plan',
        goal: PLAN_GOAL,
        details: PLAN_DETAILS,
        status: 'needs_review',
        tasks: [
          { title: 'Open proof follow-up', description: 'Check the empty state.', done: false },
          { title: 'Done proof follow-up', description: '', done: true },
        ],
        dependencies: [],
        issue: [],
        docs: [],
        tags: [],
        epic: false,
        temp: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      { cwdForIdentity: tempDir, skipUpdatedAt: true }
    );
    const { executor, getPrompt } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration(makeOptions());

    const prompt = getPrompt();
    expect(prompt).toContain('### Open follow-up items');
    expect(prompt).toContain('- Open proof follow-up');
    expect(prompt).toContain('  Check the empty state.');
    expect(prompt).not.toContain('Done proof follow-up');
    expect(prompt).not.toContain('### Tasks');
    expect(prompt).not.toMatch(/- \[[ x]\]/);
  });

  test('prompt notes when no changed files are available', async () => {
    vi.mocked(getChangedFilesOnBranch).mockResolvedValue([]);

    const { executor, getPrompt } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration(makeOptions());

    expect(getPrompt()).toContain('(none)');
  });

  test('prompt includes absolute artifacts directory path', async () => {
    const { executor, getPrompt } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration(makeOptions());

    const expectedDir = path.resolve(tempDir, '.tim/proofs');
    expect(getPrompt()).toContain(expectedDir);
  });

  // ─── Artifact attachment ──────────────────────────────────────────────────

  test('attaches artifacts with tim-proof:{runId} message', async () => {
    const { executor } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    const runId = 'run-test-attach-00000000-0001';
    const result = await runProofGeneration({ ...makeOptions(), runId });

    expect(result.runId).toBe(runId);
    // The screenshot, and the report and results that tim writes.
    expect(result.attachedArtifactUuids).toHaveLength(3);
    expect(result.skippedFiles).toHaveLength(0);

    const config = makeConfig();
    const attached = await listArtifactsForPlanUuid({ planUuid: PLAN_UUID, config });
    const notDeleted = attached.filter((a) => !a.deletedAt);
    expect(notDeleted).toHaveLength(3);
    for (const artifact of notDeleted) {
      expect(artifact.message).toBe(`tim-proof:${runId}`);
    }
  });

  test('sends a remote proof result with its evidence and fix-loop result', async () => {
    const server = new PlanServerFixture();
    try {
      const db = getDatabase();
      await server.adoptLocalData(db);
      runWith(async () => {
        await writeProofFile('evidence.png', 'proof evidence');
        await writeResults([scenario('RB-1', [{ ...PASS, evidence: ['evidence.png'] }])]);
        return undefined;
      });

      const runId = crypto.randomUUID();
      const proof = await runProofGeneration({ ...makeOptions(), runId });
      const result = {
        ...proof.proofRun.result,
        fixLoop: { sessions: 2, stopReason: 'no_change' as const },
      };
      await updateStoredProofResult({
        proofRun: proof.proofRun,
        result,
        config: makeConfig(),
        logger: makeLogger(),
        artifactsDir: proof.artifactsDir,
      });

      expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 0 });
      const remoteRun = getLatestProofRun(server.db, PLAN_UUID)!;
      expect(remoteRun.result.fixLoop).toEqual({ sessions: 2, stopReason: 'no_change' });
      expect(remoteRun.result.scenarios[0]?.checks[0]?.evidence).toEqual(['evidence.png']);
      const artifacts = await listArtifactsForPlanUuid({ db: server.db, planUuid: PLAN_UUID });
      expect(artifacts.map((artifact) => artifact.filename)).toEqual(
        expect.arrayContaining(['evidence.png', 'report.md', 'results.json'])
      );
      expect(artifacts.every((artifact) => artifact.fileExists)).toBe(true);
    } finally {
      server.close();
    }
  });

  test('a proof run keeps an earlier failure that is only stored on the server', async () => {
    const server = new PlanServerFixture();
    try {
      const db = getDatabase();
      await server.adoptLocalData(db);
      const plan = server.readPlan(PLAN_UUID);
      insertProofRun(server.db, {
        runId: crypto.randomUUID(),
        planUuid: PLAN_UUID,
        projectId: plan.project_id,
        overall: 'failed',
        result: {
          scenarios: [
            {
              id: 'RB-1',
              source: 'added',
              title: 'Earlier failure',
              checks: [{ title: 'Fails', state: 'fail' }],
            },
          ],
        },
        checkedCommit: null,
        baseCommit: null,
      });
      runWith(async () => {
        await writeResults([scenario('RB-2', [PASS])]);
        return undefined;
      });

      const result = await runProofWithFixes(makeOptions());

      expect(result.run.result.scenarios).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'RB-1',
            checks: [expect.objectContaining({ title: 'Fails', state: 'fail' })],
          }),
          expect.objectContaining({
            id: 'RB-2',
            checks: [expect.objectContaining({ title: PASS.title, state: 'pass' })],
          }),
        ])
      );
    } finally {
      server.close();
    }
  });

  test('keeps the local result pending when artifact upload is unavailable, then sends it later', async () => {
    const server = new PlanServerFixture();
    try {
      const db = getDatabase();
      await server.adoptLocalData(db);
      runWith(async () => {
        await writeProofFile('evidence.png', 'proof evidence');
        await writeResults([scenario('RB-1', [{ ...PASS, evidence: ['evidence.png'] }])]);
        return undefined;
      });

      const first = await runProofGeneration({ ...makeOptions(), runId: crypto.randomUUID() });
      expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 0 });
      const priorArtifacts = await listArtifactsForPlanUuid({ db: server.db, planUuid: PLAN_UUID });
      expect(priorArtifacts.length).toBeGreaterThan(0);

      server.mode = 'down';
      const logger = makeLogger();
      const secondRunId = crypto.randomUUID();
      const second = await runProofGeneration({ ...makeOptions(), runId: secondRunId, logger });
      expect(second.proofRun.runId).toBe(secondRunId);
      expect(second.attachedArtifactUuids).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('its evidence files were not uploaded')
      );
      expect(await sendPendingResults(db, { retry: false })).toEqual({
        sent: 0,
        pending: 1,
        refused: 0,
      });
      expect(getLatestProofRun(server.db, PLAN_UUID)?.runId).toBe(first.runId);

      server.mode = 'normal';
      expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 0 });
      expect(getLatestProofRun(server.db, PLAN_UUID)?.runId).toBe(secondRunId);
      const artifactsAfter = await listArtifactsForPlanUuid({ db: server.db, planUuid: PLAN_UUID });
      expect(artifactsAfter.filter((artifact) => !artifact.deletedAt).length).toBeGreaterThan(0);
      for (const prior of priorArtifacts) {
        expect(
          artifactsAfter.find((artifact) => artifact.uuid === prior.uuid)?.deletedAt
        ).toBeNull();
      }
    } finally {
      server.close();
    }
  }, 30_000);

  describe('with commits', () => {
    async function git(...args: string[]): Promise<string> {
      return (await Bun.$`git ${args}`.cwd(tempDir).quiet().text()).trim();
    }

    async function commitFile(file: string, content: string): Promise<string> {
      await fs.mkdir(path.dirname(path.join(tempDir, file)), { recursive: true });
      await fs.writeFile(path.join(tempDir, file), content);
      await git('add', file);
      await git('commit', '-q', '-m', `change ${file}`);
      return await git('rev-parse', 'HEAD');
    }

    beforeEach(async () => {
      await git('config', 'user.email', 'test@example.com');
      await git('config', 'user.name', 'Test');
      await git('config', 'commit.gpgsign', 'false');
      await git('checkout', '-q', '-b', 'main');
      await commitFile('src/base.ts', 'base\n');
      await git('checkout', '-q', '-b', 'feature');
    });

    test('stores the patch identity and keeps the checked commit', async () => {
      const checked = await commitFile('src/widget.ts', 'widget\n');
      await commitFile('docs/widget.md', 'docs\n');
      const head = await git('rev-parse', 'HEAD');
      runWith(async () => {
        await writeResults([scenario('RB-1', [PASS])]);
        return undefined;
      });
      const result = await runProofGeneration(makeOptions());

      expect(result.proofRun.checkedCommit).toBe(head);
      expect(Object.keys(result.proofRun.patchFiles ?? {})).toEqual(['src/widget.ts']);
      expect(await git('rev-parse', proofRefName(PLAN_UUID))).toBe(head);
      expect(checked).not.toBe(head);
    });

    test('the automatic proof phase skips only a current result that is not Failed', async () => {
      const options = { planUuid: PLAN_UUID, gitRoot: tempDir, config: makeConfig() };
      await commitFile('src/widget.ts', 'widget\n');
      expect(await decideAutomaticProof(options)).toEqual({
        skip: false,
        reason: 'the plan has no proof result',
      });

      runWith(async () => {
        await writeResults([scenario('RB-1', [FAIL])]);
        return undefined;
      });
      await runProofGeneration({ ...makeOptions(), runId: 'run-1' });
      expect(await decideAutomaticProof(options)).toEqual({
        skip: false,
        reason: 'the stored result is Failed',
      });

      runWith(async () => {
        await writeResults([scenario('RB-1', [PASS])]);
        return undefined;
      });
      await runProofGeneration({ ...makeOptions(), runId: 'run-2' });
      expect(await decideAutomaticProof(options)).toEqual({
        skip: true,
        reason: 'the result is current and not Failed',
      });

      await commitFile('README.md', 'docs\n');
      expect((await decideAutomaticProof(options)).skip).toBe(true);

      await commitFile('src/widget.ts', 'widget changed\n');
      expect(await decideAutomaticProof(options)).toEqual({
        skip: false,
        reason: 'the result is stale: src/widget.ts',
      });
    });

    test('the automatic proof phase gets a current result that only exists on the server', async () => {
      const server = new PlanServerFixture();
      try {
        const db = getDatabase();
        await server.adoptLocalData(db);
        await commitFile('src/widget.ts', 'widget\n');
        runWith(async () => {
          await writeResults([scenario('RB-1', [PASS])]);
          return undefined;
        });
        const run = await runProofGeneration({ ...makeOptions(), runId: crypto.randomUUID() });
        expect(await sendPendingResults(db)).toMatchObject({ sent: 1, pending: 0 });
        db.prepare('DELETE FROM proof_run WHERE run_id = ?').run(run.proofRun.runId);

        await expect(
          decideAutomaticProof({ planUuid: PLAN_UUID, gitRoot: tempDir, config: makeConfig() })
        ).resolves.toEqual({ skip: true, reason: 'the result is current and not Failed' });
        expect(getLatestProofRun(db, PLAN_UUID)?.runId).toBe(run.proofRun.runId);
      } finally {
        server.close();
      }
    });

    test('the review context gets an accepted failure from the server', async () => {
      const server = new PlanServerFixture();
      try {
        const db = getDatabase();
        await server.adoptLocalData(db);
        await commitFile('src/widget.ts', 'widget\n');
        runWith(async () => {
          await writeResults([scenario('RB-1', [FAIL])]);
          return undefined;
        });
        const result = await runProofGeneration({ ...makeOptions(), runId: crypto.randomUUID() });
        expect(await sendPendingResults(db)).toMatchObject({ sent: 1, pending: 0 });
        const serverPlan = server.readPlan(PLAN_UUID);
        upsertProofManualCheck(server.db, {
          planUuid: PLAN_UUID,
          projectId: serverPlan.project_id,
          scenarioId: 'RB-1',
          checkTitle: FAIL.title,
          kind: 'accepted',
          note: 'This failure is accepted for this release.',
          runId: result.proofRun.runId,
          scenarioCheckedByRunId: result.proofRun.result.scenarios[0]?.checkedByRunId ?? null,
          headCommit: result.proofRun.checkedCommit,
          baseCommit: result.proofRun.baseCommit,
          patchFiles: result.proofRun.patchFiles,
        });
        db.prepare('DELETE FROM proof_run WHERE run_id = ?').run(result.proofRun.runId);

        const { plan } = await resolvePlanByUuid(PLAN_UUID, tempDir);
        const context = await loadProofReviewContext(plan, {
          gitRoot: tempDir,
          config: makeConfig(),
        });

        expect(context).toContain('Accepted by hand');
        expect(context).toContain('This failure is accepted for this release.');
      } finally {
        server.close();
      }
    });

    test('the automatic proof phase skips a current result when the user accepted each failure', async () => {
      const options = { planUuid: PLAN_UUID, gitRoot: tempDir, config: makeConfig() };
      await commitFile('src/widget.ts', 'widget\n');
      runWith(async () => {
        await writeResults([scenario('RB-1', [FAIL])]);
        return undefined;
      });
      await runProofGeneration({ ...makeOptions(), runId: 'run-1' });
      const run = getLatestProofRun(getDatabase(), PLAN_UUID)!;
      upsertProofManualCheck(getDatabase(), {
        planUuid: PLAN_UUID,
        projectId: run.projectId,
        scenarioId: 'RB-1',
        checkTitle: FAIL.title,
        kind: 'accepted',
        note: 'The widget is not in this release.',
        runId: run.runId,
        scenarioCheckedByRunId: run.result.scenarios[0].checkedByRunId ?? null,
        headCommit: run.checkedCommit,
        baseCommit: run.baseCommit,
        patchFiles: run.patchFiles,
      });

      expect(await decideAutomaticProof(options)).toEqual({
        skip: true,
        reason: 'the result is current, and the user accepted each failure by hand',
      });

      // A code change makes the manual check stale, so the failure is open again.
      await commitFile('src/widget.ts', 'widget changed\n');
      expect(await decideAutomaticProof(options)).toEqual({
        skip: false,
        reason: 'the stored result is Failed',
      });
    });
  });

  describe('with an epic', () => {
    function childUuid(id: number): string {
      return `22222222-2222-4222-8222-${String(id).padStart(12, '0')}`;
    }

    async function git(...args: string[]): Promise<string> {
      return (await Bun.$`git ${args}`.cwd(tempDir).quiet().text()).trim();
    }

    /** Commits a file on a branch, and goes back to the branch that was checked out. */
    async function commitOn(branch: string, file: string, content = file): Promise<string> {
      const current = await git('branch', '--show-current');
      await git('checkout', '-q', branch);
      await fs.mkdir(path.dirname(path.join(tempDir, file)), { recursive: true });
      await fs.writeFile(path.join(tempDir, file), content);
      await git('add', file);
      await git('commit', '-q', '-m', `change ${file}`);
      const commit = await git('rev-parse', 'HEAD');
      await git('checkout', '-q', current);
      return commit;
    }

    async function writeChild(id: number, overrides: Partial<PlanSchemaInput>): Promise<void> {
      await writePlanToDb(
        {
          id,
          uuid: childUuid(id),
          title: `Child ${id}`,
          goal: `Goal of child ${id}`,
          details: '',
          status: 'needs_review',
          parent: 1,
          tasks: [],
          ...overrides,
        },
        { cwdForIdentity: tempDir }
      );
    }

    async function runEpic(
      runId = 'run-1',
      scenarios: unknown[] = [scenario('AS-1', [PASS])]
    ): Promise<{ prompt: string; proofRun: ProofResult['proofRun'] }> {
      let prompt = '';
      runWith(async (text) => {
        prompt = text;
        await writeResults(scenarios);
        return undefined;
      });
      const epicScope = loadEpicProofScope(getDatabase(), PLAN_UUID)!;
      const { proofRun } = await runProofGeneration({ ...makeOptions(), runId, epicScope });
      return { prompt, proofRun };
    }

    async function currency(): Promise<{ state: string; changedFiles: string[] }> {
      const { plan } = await resolvePlanByUuid(PLAN_UUID, tempDir);
      return await getWorkspaceProofCurrency({
        run: getLatestProofRun(getDatabase(), PLAN_UUID)!,
        plan,
        gitRoot: tempDir,
        config: makeConfig(),
      });
    }

    let mainCommit: string;

    beforeEach(async () => {
      await git('config', 'user.email', 'test@example.com');
      await git('config', 'user.name', 'Test');
      await git('config', 'commit.gpgsign', 'false');
      await git('checkout', '-q', '-b', 'main');
      await git('commit', '-q', '--allow-empty', '-m', 'base');
      mainCommit = await git('rev-parse', 'HEAD');
      await git('branch', 'lower');
      await commitOn('lower', 'src/lower.ts');
      await git('branch', 'tip', 'lower');
      await commitOn('tip', 'src/tip.ts');
      await git('branch', 'other', 'main');
      await commitOn('other', 'src/other.ts');
      await git('checkout', '-q', 'tip');

      await writePlanToDb(
        {
          id: 1,
          uuid: PLAN_UUID,
          title: 'Epic',
          goal: PLAN_GOAL,
          details: SCENARIO_DETAILS,
          status: 'in_progress',
          epic: true,
          tasks: [],
        },
        { cwdForIdentity: tempDir }
      );
      await writeChild(2, {
        branch: 'lower',
        details: `${SCENARIO_DETAILS}
## Changes Made During Implementation

Notifications go to email, and not to Slack.
`,
      });
      await writeChild(3, { branch: 'tip', dependencies: [2] });
    });

    test('one tip: stores the result on the epic with the code of the tip', async () => {
      await writeChild(4, { status: 'pending', dependencies: [3] });
      const { prompt, proofRun } = await runEpic();

      const tipCommit = await git('rev-parse', 'tip');
      expect(proofRun).toMatchObject({
        planUuid: PLAN_UUID,
        checkedCommit: tipCommit,
        baseCommit: mainCommit,
      });
      expect(Object.keys(proofRun.patchFiles ?? {}).toSorted()).toEqual([
        'src/lower.ts',
        'src/tip.ts',
      ]);
      expect(proofRun.result.scope).toEqual({
        plans: [
          { id: 2, title: 'Child 2' },
          { id: 3, title: 'Child 3' },
        ],
        tips: [{ id: 3, title: 'Child 3', branch: 'tip', commit: tipCommit, merged: false }],
      });
      // Only the scenarios of the epic are necessary.
      expect(proofRun.result.scenarios.map(({ id }) => id)).toEqual(['AS-1', 'AS-2']);
      expect(await readProofFile('report.md')).toContain('- Plan 3: Child 3 (`tip`, commit');

      expect(prompt).toContain('## Changed files on this branch\nsrc/lower.ts\nsrc/tip.ts\n');
      expect(prompt).toContain('Goal of child 2');
      expect(prompt).toContain('tim show 2 --full');
      expect(prompt).toContain('- AS-1: Save an order — Expected: The order is stored.');
      expect(prompt).toContain('- Plan 4 (Child 4): not implemented');
      expect(prompt).not.toContain('There is more than one tip');
      const [, options, , toolOptions] = vi.mocked(buildExecutorAndLog).mock.calls[0];
      expect(options.timEnvironment?.context).toMatchObject({ branch: 'tip' });
      expect(JSON.stringify(toolOptions)).toContain('Bash(tim show:*)');
      expect(JSON.stringify(toolOptions)).not.toContain('Bash(git:*)');

      expect(await currency()).toMatchObject({ state: 'current' });
      await commitOn('tip', 'src/tip.ts', 'changed');
      expect(await currency()).toMatchObject({ state: 'stale', changedFiles: ['src/tip.ts'] });
    });

    test('several tips: the prompt has the checkouts, and the patch map has each tip', async () => {
      await writeChild(4, { branch: 'other' });
      const { prompt, proofRun } = await runEpic();

      const [tipCommit, otherCommit] = [
        await git('rev-parse', 'tip'),
        await git('rev-parse', 'other'),
      ];
      expect(proofRun.checkedCommit).toBe(tipCommit);
      expect(Object.keys(proofRun.patchFiles ?? {}).toSorted()).toEqual([
        '#3:src/lower.ts',
        '#3:src/tip.ts',
        '#4:src/other.ts',
      ]);
      expect(proofRun.result.scope?.tips.map(({ commit }) => commit)).toEqual([
        tipCommit,
        otherCommit,
      ]);
      expect(prompt).toContain(`- Plan 4: \`git checkout --detach ${otherCommit}\``);
      expect(prompt).toContain('go back to the first tip: `git checkout tip`');
      expect(prompt).toContain('### Plan 4 (Child 4)\nsrc/other.ts');
      expect(JSON.stringify(vi.mocked(buildExecutorAndLog).mock.calls[0][3])).toContain(
        'Bash(git:*)'
      );

      expect(await currency()).toMatchObject({ state: 'current' });
      // A commit on the tip that is not checked out.
      await commitOn('other', 'src/other.ts', 'changed');
      expect(await currency()).toMatchObject({
        state: 'stale',
        changedFiles: ['#4:src/other.ts'],
      });
    });

    test('accepts the recorded decision of a child plan, and a new run replaces the scope', async () => {
      const outdated = (decision: string): unknown[] => [
        scenario('AS-2', [{ title: 'Slack', state: 'outdated', decision }]),
      ];
      const first = await runEpic(
        'run-1',
        outdated('Notifications go to email, and not to Slack.')
      );
      const slackState = ({ result }: ProofResult['proofRun']): string | undefined =>
        result.scenarios.find(({ id }) => id === 'AS-2')?.checks[0].state;
      expect(slackState(first.proofRun)).toBe('outdated');

      await writeChild(4, { branch: 'other' });
      const second = await runEpic('run-2', outdated('Nobody recorded this.'));
      expect(slackState(second.proofRun)).toBe('fail');
      expect(second.proofRun.result.scope?.tips.map(({ id }) => id)).toEqual([3, 4]);
    });

    test('a tip without code fails before tim removes the earlier files', async () => {
      await runEpic();
      await writeChild(3, { branch: 'absent', dependencies: [2] });
      await expect(runEpic('run-2')).rejects.toThrow('The branch absent of plan 3');
      expect(await readProofFile('results.json')).toContain('AS-1');
    });
  });

  // ─── Directory management ─────────────────────────────────────────────────

  test('clears artifacts directory before running executor', async () => {
    // Write a stale file that should be removed before the run
    await fs.mkdir(proofArtifactsDir, { recursive: true });
    const staleFilePath = path.join(proofArtifactsDir, 'stale_file_from_prior_run.png');
    await fs.writeFile(staleFilePath, 'stale content');

    let seenStaleFileAtExecuteTime = false;
    const executor: Executor = {
      execute: vi.fn(async () => {
        try {
          await fs.access(staleFilePath);
          seenStaleFileAtExecuteTime = true;
        } catch {
          // Expected: file was removed before executor runs
        }
        await fs.writeFile(path.join(proofArtifactsDir, 'screenshot.png'), 'FAKEPNG');
        await fs.writeFile(path.join(proofArtifactsDir, 'report.md'), '# Done');
        return undefined;
      }),
    };
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration(makeOptions());

    expect(seenStaleFileAtExecuteTime).toBe(false);
  });

  // ─── Rerun idempotency ────────────────────────────────────────────────────

  test('rerun: soft-deletes prior tim-proof artifacts before attaching new ones', async () => {
    // First run
    const run1Id = 'run-00000000-0000-0000-0001';
    const { executor: executor1 } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor1);
    await runProofGeneration({ ...makeOptions(), runId: run1Id });

    // Second run
    const run2Id = 'run-00000000-0000-0000-0002';
    const { executor: executor2 } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor2);
    await runProofGeneration({ ...makeOptions(), runId: run2Id });

    const config = makeConfig();
    const all = await listArtifactsForPlanUuid({
      planUuid: PLAN_UUID,
      config,
      includeDeleted: true,
    });

    // Run 1 artifacts should be soft-deleted
    const run1Artifacts = all.filter((a) => a.message === `tim-proof:${run1Id}`);
    expect(run1Artifacts.length).toBeGreaterThan(0);
    for (const artifact of run1Artifacts) {
      expect(artifact.deletedAt).not.toBeNull();
    }

    // Run 2 artifacts should be active
    const run2Artifacts = all.filter((a) => a.message === `tim-proof:${run2Id}`);
    expect(run2Artifacts.length).toBeGreaterThan(0);
    for (const artifact of run2Artifacts) {
      expect(artifact.deletedAt).toBeNull();
    }
  });

  test('rerun: stale files from prior run are not re-attached in new run', async () => {
    // First run writes an extra file
    const firstRunExtraFile = 'stale_from_run1.png';
    const { executor: executor1 } = makeFakeExecutor({ extraFiles: [firstRunExtraFile] });
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor1);
    await runProofGeneration({ ...makeOptions(), runId: 'run1' });

    // Second run: executor sees an empty dir (stale file cleared) and writes only 2 files
    let filesSeenByExecutor2: string[] = [];
    const executor2: Executor = {
      execute: vi.fn(async () => {
        filesSeenByExecutor2 = await fs.readdir(proofArtifactsDir);
        await fs.writeFile(path.join(proofArtifactsDir, 'screenshot2.png'), 'FAKEPNG2');
        await writeResults([scenario('RB-1', [PASS])]);
        return undefined;
      }),
    };
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor2);
    const result2 = await runProofGeneration({ ...makeOptions(), runId: 'run2' });

    // The stale file from run 1 should NOT be present when executor2 starts
    expect(filesSeenByExecutor2).not.toContain(firstRunExtraFile);

    // Only the fresh files should be attached: the screenshot, the report, and the results
    expect(result2.attachedArtifactUuids).toHaveLength(3);
    expect(result2.skippedFiles).toHaveLength(0);
  });

  // ─── Oversized file handling ──────────────────────────────────────────────

  test('skips oversized files and records them in skippedFiles', async () => {
    // Use a tiny MAX_ARTIFACT_BYTES so we can test with real small files
    maxBytesState.override = 10_000;

    const executor: Executor = {
      execute: vi.fn(async () => {
        // small.png: 5 bytes — should be attached
        await fs.writeFile(path.join(proofArtifactsDir, 'small.png'), 'small');
        // huge.webm: 10,001 bytes — should be skipped
        await fs.writeFile(path.join(proofArtifactsDir, 'huge.webm'), 'x'.repeat(10_001));
        return undefined;
      }),
    };
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    const logger = makeLogger();
    const result = await runProofGeneration({ ...makeOptions(), logger });

    // small.png attached, huge.webm skipped
    expect((await activeProofFiles()).toSorted()).toEqual([
      'report.md',
      'results.json',
      'small.png',
    ]);
    expect(result.skippedFiles).toHaveLength(1);
    expect(result.skippedFiles[0].path).toContain('huge.webm');
    expect(result.skippedFiles[0].size).toBe(10_001);

    // warn should mention the skipped file
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('huge.webm'));
  });

  // ─── Executor failure handling ────────────────────────────────────────────

  test('an executor error saves the result and the files, and returns the error', async () => {
    const originalError = new Error('some tool crashed');
    runWith(async () => {
      await fs.writeFile(path.join(proofArtifactsDir, 'partial.png'), 'PARTIAL');
      await writeResults([scenario('RB-1', [PASS])]);
      throw originalError;
    });

    const result = await runProofGeneration(makeOptions());

    expect(result.runError).toBeInstanceOf(ProofRunError);
    expect(result.runError?.cause).toBe(originalError);
    expect(result.proofRun.overall).toBe('not_verified');
    expect(result.proofRun.runError).toBe('some tool crashed');
    expect(getLatestProofRun(getDatabase(), PLAN_UUID)).toEqual(result.proofRun);
    expect(await activeProofFiles()).toContain('partial.png');
    expect(await readProofFile('report.md')).toContain('some tool crashed');
  });

  test('an executor error keeps a failure', async () => {
    runWith(async () => {
      await writeResults([scenario('RB-1', [FAIL])]);
      throw new Error('stopped');
    });
    const result = await runProofGeneration(makeOptions());
    expect(result.proofRun.overall).toBe('failed');
  });

  test('no files give a warning and a result that is not verified', async () => {
    runWith(async () => undefined);
    const logger = makeLogger();
    const result = await runProofGeneration({ ...makeOptions(), logger });

    expect(result.proofRun.overall).toBe('not_verified');
    expect(result.proofRun.result.validationError).toContain('did not write results.json');
    expect((await activeProofFiles()).toSorted()).toEqual(['report.md', 'results.json']);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no artifacts'));
  });

  // ─── Executor configuration ───────────────────────────────────────────────

  test('passes executor name from config to buildExecutorAndLog', async () => {
    const config = {
      ...makeConfig(),
      proofGeneration: { ...makeConfig().proofGeneration, executor: 'claude-code' },
    };

    const { executor } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration({ ...makeOptions(), config });

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledWith(
      'claude-code',
      expect.anything(),
      expect.anything()
    );
  });

  test('gives the proof executor the ShowImage tool', async () => {
    const { executor } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration(makeOptions());

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ showImageTool: true }),
      expect.anything()
    );
  });

  test('falls back to DEFAULT_EXECUTOR when no executor configured', async () => {
    const { executor } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration(makeOptions());

    // getDefaultConfig() has defaultExecutor: 'claude-code'; that takes precedence over DEFAULT_EXECUTOR
    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledWith(
      'claude-code',
      expect.anything(),
      expect.anything()
    );
  });

  test('CLI executor override takes precedence over config.proofGeneration.executor', async () => {
    const config = {
      ...makeConfig(),
      proofGeneration: { ...makeConfig().proofGeneration, executor: 'claude-code' },
    };
    const { executor } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration({ ...makeOptions(), config, executor: 'codex-cli' });

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledWith(
      'codex-cli',
      expect.anything(),
      expect.anything()
    );
  });

  test('CLI model override is passed to executor options', async () => {
    const { executor } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration({ ...makeOptions(), model: 'override-model' });

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ model: 'override-model' }),
      expect.anything()
    );
  });

  test('terminal input option is passed to executor options', async () => {
    const { executor } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration({ ...makeOptions(), terminalInput: false });

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ terminalInput: false }),
      expect.anything()
    );
  });

  test('passes proof workspace and plan context through tim environment options', async () => {
    const config = {
      ...makeConfig(),
      environment: {
        TIM_PROOF_MARKER: 'proof_{{workspacePath}}_{{planId}}_{{planUuid}}',
      },
    };
    const { executor } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    await runProofGeneration({ ...makeOptions(config), config });

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        baseDir: tempDir,
        timEnvironment: {
          environment: config.environment,
          context: expect.objectContaining({
            repoPath: tempDir,
            workspacePath: tempDir,
            planId: '1',
            planUuid: PLAN_UUID,
          }),
        },
      }),
      expect.anything()
    );
  });

  // ─── Structured results ──────────────────────────────────────────────────

  async function usePlan(overrides: Partial<PlanSchemaInput>): Promise<void> {
    await writePlanToDb(
      {
        id: 1,
        uuid: PLAN_UUID,
        title: 'Proof test plan',
        goal: PLAN_GOAL,
        details: SCENARIO_DETAILS,
        status: 'needs_review',
        tasks: PLAN_TASKS,
        ...overrides,
      },
      { cwdForIdentity: tempDir }
    );
  }

  test('stores the result and writes the report and results files', async () => {
    await usePlan({});
    runWith(async () => {
      await writeProofFile('AS-1/order.txt', 'stored');
      await writeProofFile('report.md', 'Mixed results');
      await writeResults([
        scenario('AS-1', [
          {
            ...PASS,
            evidence: [
              path.join(proofArtifactsDir, 'AS-1/order.txt'),
              'AS-1/absent.png',
              '../../secret.txt',
            ],
          },
        ]),
      ]);
      return undefined;
    });

    const { proofRun } = await runProofGeneration(makeOptions());

    expect(proofRun).toMatchObject({ planUuid: PLAN_UUID, overall: 'passed_with_gaps' });
    expect(proofRun.result.scenarios[0]).toMatchObject({
      title: 'Save an order',
      expected: 'The order is stored.',
      checkedByRunId: proofRun.runId,
    });
    expect(proofRun.result.scenarios[0].checks[0]).toMatchObject({
      evidence: ['AS-1/order.txt', 'AS-1/absent.png', '../../secret.txt'],
      missingEvidence: ['AS-1/absent.png', '../../secret.txt'],
    });
    const files = await activeProofArtifacts();
    expect([...files.keys()].toSorted()).toEqual(['AS-1/order.txt', 'report.md', 'results.json']);
    expect(JSON.parse(files.get('results.json')!)).toEqual(
      JSON.parse(JSON.stringify(proofRun.result))
    );
    expect(files.get('report.md')).toMatch(/^# Proof result: Passed with gaps\n/);
    expect(files.get('report.md')).not.toContain('(../../secret.txt)');
  });

  test('a run with no finished check keeps the earlier artifacts and an earlier failure', async () => {
    await usePlan({});
    runWith(async () => {
      await writeProofFile('AS-1/log.txt', 'first');
      await writeResults([scenario('AS-1', [{ ...FAIL, evidence: ['AS-1/log.txt'] }])]);
      return undefined;
    });
    await runProofGeneration({ ...makeOptions(), runId: 'run-1' });
    const before = await activeProofArtifacts();

    runWith(async () => {
      await writeProofFile('AS-1/log.txt', 'second');
      await writeProofFile('results.json', '{ not json');
      return undefined;
    });
    const second = await runProofGeneration({ ...makeOptions(), runId: 'run-2' });

    expect(second.attachedArtifactUuids).toEqual([]);
    expect(second.proofRun.overall).toBe('failed');
    expect(second.proofRun.result.validationError).toContain('not valid JSON');
    expect(getLatestProofRun(getDatabase(), PLAN_UUID)?.runId).toBe('run-2');
    expect(await activeProofArtifacts()).toEqual(before);
    expect(await readProofFile('results.invalid.txt')).toBe('{ not json');
  });

  test('a selected run keeps the results and files of the other scenarios', async () => {
    await usePlan({});
    runWith(async () => {
      await writeProofFile('seed.ts', 'seed');
      await writeProofFile('AS-1/log.txt', 'first');
      await writeProofFile('AS-2/log.txt', 'first');
      await writeProofFile('AS-2/old.txt', 'first');
      await writeProofFile('shared/one.txt', 'first');
      await writeResults([
        scenario('AS-1', [{ ...PASS, evidence: ['AS-1/log.txt', 'shared/one.txt'] }]),
        scenario('AS-2', [{ ...FAIL, evidence: ['AS-2/old.txt'] }]),
      ]);
      return undefined;
    });
    await runProofGeneration({ ...makeOptions(), runId: 'run-1' });

    let prompt = '';
    runWith(async (text) => {
      prompt = text;
      await writeProofFile('AS-2/log.txt', 'second');
      await writeResults([scenario('AS-2', [{ ...PASS, evidence: ['AS-2/log.txt'] }])]);
      return undefined;
    });
    const { proofRun } = await runProofGeneration({
      ...makeOptions(),
      runId: 'run-2',
      selection: { scenarioIds: ['AS-2'], context: 'The fix changed notify.ts.' },
    });

    expect(proofRun.overall).toBe('passed');
    expect(proofRun.result.scenarios.map((entry) => [entry.id, entry.checkedByRunId])).toEqual([
      ['AS-1', 'run-1'],
      ['AS-2', 'run-2'],
    ]);
    expect(proofRun.result.fixedFailures).toEqual([
      expect.objectContaining({ scenarioId: 'AS-2', failedRunId: 'run-1', fixedRunId: 'run-2' }),
    ]);
    const files = await activeProofArtifacts();
    expect([...files.keys()].toSorted()).toEqual([
      'AS-1/log.txt',
      'AS-2/log.txt',
      'report.md',
      'results.json',
      'shared/one.txt',
    ]);
    expect(files.get('AS-2/log.txt')).toBe('second');
    expect(files.get('report.md')).toContain('[AS-1/log.txt](AS-1/log.txt)');

    expect(prompt).toContain('- AS-1: Save an order [optional]');
    expect(prompt).toContain('- AS-2: Notify the channel [necessary]');
    expect(prompt).toContain('- AS-2 (Notify the channel): "Widget shows"');
    expect(prompt).toContain('The fix changed notify.ts.');
  });

  test('a selected run without an earlier result is complete, and an unknown ID is an error', async () => {
    await usePlan({});
    let prompt = '';
    runWith(async (text) => {
      prompt = text;
      await writeResults([scenario('AS-2', [PASS])]);
      return undefined;
    });
    const options = { ...makeOptions(), selection: { scenarioIds: ['AS-2'] } };
    const { proofRun } = await runProofGeneration(options);
    expect(prompt).not.toContain('[necessary]');
    expect(proofRun.overall).toBe('passed_with_gaps');

    await expect(
      runProofGeneration({ ...options, selection: { scenarioIds: ['AS-7'] } })
    ).rejects.toThrow('Unknown proof scenarios: AS-7');
  });

  test('uses the base of a stacked plan for the changed files', async () => {
    const { getChangedFilesOnBranch: realGetChangedFiles } =
      await vi.importActual<typeof import('../../common/git.js')>('../../common/git.js');
    vi.mocked(getChangedFilesOnBranch).mockImplementation(realGetChangedFiles);
    await Bun.$`git config user.email test@test.com && git config user.name Test`
      .cwd(tempDir)
      .quiet();
    for (const branch of ['main', 'parent-plan', 'child-plan']) {
      await Bun.$`git checkout -q -b ${branch}`.cwd(tempDir).quiet();
      await fs.writeFile(path.join(tempDir, `${branch}.ts`), branch);
      await Bun.$`git add ${branch}.ts && git commit -q -m ${branch}`.cwd(tempDir).quiet();
    }
    await usePlan({ branch: 'child-plan', baseBranch: 'parent-plan' });
    const { executor, getPrompt } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);

    const { proofRun } = await runProofGeneration(makeOptions());

    const changedFiles = getPrompt().split('## Changed files on this branch\n')[1];
    expect(changedFiles).toMatch(/^child-plan\.ts\n\n/);
    const commits = (await Bun.$`git rev-parse HEAD parent-plan`.cwd(tempDir).text()).split('\n');
    expect(proofRun.checkedCommit).toBe(commits[0]);
    expect(proofRun.baseCommit).toBe(commits[1]);
  });

  test('the prompt gives a results example that tim accepts', async () => {
    const { executor, getPrompt } = makeFakeExecutor();
    vi.mocked(buildExecutorAndLog).mockReturnValue(executor);
    await runProofGeneration(makeOptions());

    const prompt = getPrompt();
    const example = /```json\n([\s\S]*?)\n```/.exec(prompt)?.[1];
    expect(agentProofResultsSchema.safeParse(JSON.parse(example ?? '')).success).toBe(true);
    expect(prompt).toContain('- RB-1: Dashboard widget renders');
    expect(prompt).toContain('The steps and commands in a runbook are only hints');
    expect(prompt).toContain('Do not write report.md');
    expect(prompt).toContain('Do not modify source files');
  });

  // ─── artifacts directory safety ──────────────────────────────────────────

  test('rejects .tim/proofs when it is a symlink pointing outside the workspace', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-proof-outside-'));
    const sentinelPath = path.join(outsideDir, 'sentinel.txt');
    await fs.writeFile(sentinelPath, 'do not delete');

    await fs.mkdir(path.join(tempDir, '.tim'), { recursive: true });
    const linkPath = path.join(tempDir, '.tim', 'proofs');
    await fs.symlink(outsideDir, linkPath, 'dir');

    try {
      await expect(runProofGeneration(makeOptions())).rejects.toThrow(/symlinked component/i);
      await fs.access(sentinelPath);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  test('rejects .tim/proofs when it is a symlink pointing inside the workspace', async () => {
    // Create an in-workspace sibling dir with a sentinel file
    const innerTargetDir = path.join(tempDir, 'src');
    await fs.mkdir(innerTargetDir, { recursive: true });
    const sentinelPath = path.join(innerTargetDir, 'sentinel.txt');
    await fs.writeFile(sentinelPath, 'do not delete');

    // Symlink .tim/proofs → ../src (in-workspace, but unsafe to clear)
    await fs.mkdir(path.join(tempDir, '.tim'), { recursive: true });
    const linkPath = path.join(tempDir, '.tim', 'proofs');
    await fs.symlink(innerTargetDir, linkPath, 'dir');

    await expect(runProofGeneration(makeOptions())).rejects.toThrow(/symlinked component/i);
    // Sentinel still present
    await fs.access(sentinelPath);
  });
});
