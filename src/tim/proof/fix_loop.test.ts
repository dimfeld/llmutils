import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { ArtifactTestServer } from '../../lib/test-utils/artifact_server.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { clearAllTimCaches } from '../../testing.js';
import { getDefaultConfig, type TimConfig } from '../configSchema.js';
import { listArtifactsForPlanUuid } from '../artifacts/service.js';
import { getArtifactByUuid } from '../db/artifact.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getPlanByUuid } from '../db/plan.js';
import { getLatestProofRun } from '../db/proof_run.js';
import { buildExecutorAndLog } from '../executors/index.js';
import type { Executor } from '../executors/types.js';
import {
  getMaterializedPlanPath,
  materializePlan,
  syncMaterializedPlan,
} from '../plan_materialize.js';
import { readPlanFile, resolvePlanByUuid, writePlanToDb } from '../plans.js';
import { getProjectUuidForId } from '../sync/write_router.js';
import {
  runProofWithFixes,
  type ProofFixOptions,
  type RunProofWithFixesOptions,
} from './fix_loop.js';
import { PROOF_FAILURE_MARKERS } from './marked_block.js';

vi.mock('../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(),
  DEFAULT_EXECUTOR: 'codex-cli',
  defaultModelForExecutor: vi.fn(() => 'test-model'),
}));

const PLAN_UUID = '33333333-3333-4333-8333-333333333333';
const PLAN_DETAILS = `Orders.

## Acceptance Scenarios

### AS-1: An order is stored
Expected: The order is in the list.

### AS-2: An order sends an email
Expected: The customer receives an email.
`;

type Step = (prompt: string) => Promise<void>;

interface CheckInput {
  title: string;
  state: string;
  [key: string]: unknown;
}

function pass(title: string): CheckInput {
  return { title, state: 'pass', observed: 'It works.' };
}

function fail(title: string): CheckInput {
  return { title, state: 'fail', observed: 'It does not work.', reproduction: `Do ${title}.` };
}

describe('runProofWithFixes', () => {
  let tempDir: string;
  let repo: string;
  let savedEnv: Record<string, string | undefined>;
  /** The steps of the fake executor, in order. */
  let steps: { kind: 'proof' | 'fix'; run: Step }[];
  let prompts: { kind: 'proof' | 'fix'; prompt: string }[];
  let runPostApplyCommands: ReturnType<typeof vi.fn<() => Promise<string | null>>>;

  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  function proof(scenarios: Record<string, CheckInput[]>, after?: Step): void {
    steps.push({
      kind: 'proof',
      run: async (prompt) => {
        await fs.writeFile(
          path.join(repo, '.tim/proofs/results.json'),
          JSON.stringify({
            scenarios: Object.entries(scenarios).map(([id, checks]) => ({
              id,
              source: 'acceptance',
              title: id,
              expected: 'E',
              checks,
            })),
          })
        );
        await after?.(prompt);
      },
    });
  }

  function fixSession(run: Step): void {
    steps.push({ kind: 'fix', run });
  }

  async function changeCode(content: string): Promise<void> {
    await fs.writeFile(path.join(repo, 'code.txt'), content);
  }

  async function writeNotDefects(entries: unknown[]): Promise<void> {
    await fs.writeFile(
      path.join(repo, '.tim/tmp/proof-not-defects.json'),
      JSON.stringify({ notDefects: entries })
    );
  }

  function makeConfig(maxFixRounds?: number): TimConfig {
    return {
      ...getDefaultConfig(),
      defaultExecutor: 'claude-code',
      proofGeneration: {
        instructions: 'Run the product.',
        executor: 'codex-cli',
        model: 'proof-model',
        maxFixRounds,
      },
    };
  }

  function options(
    fix: Partial<ProofFixOptions> | undefined = {},
    overrides: Partial<RunProofWithFixesOptions> = {}
  ): RunProofWithFixesOptions {
    return {
      planUuid: PLAN_UUID,
      gitRoot: repo,
      workspacePath: repo,
      config: makeConfig(),
      logger,
      fix: { runPostApplyCommands, isShuttingDown: () => false, ...fix },
      ...overrides,
    };
  }

  async function git(...args: string[]): Promise<string> {
    return (await Bun.$`git ${args}`.cwd(repo).quiet().text()).trim();
  }

  async function commitSubjects(): Promise<string[]> {
    return (await git('log', '--format=%s')).split('\n');
  }

  async function readArtifact(filename: string): Promise<string> {
    const matches = (await listArtifactsForPlanUuid({ planUuid: PLAN_UUID })).filter(
      (artifact) => artifact.filename === filename
    );
    expect(matches).toHaveLength(1);
    return await fs.readFile(matches[0].storagePath, 'utf8');
  }

  async function readNote(): Promise<string> {
    return (await resolvePlanByUuid(PLAN_UUID, repo)).plan.note ?? '';
  }

  /** The stored result and the attached files must always be the same. */
  async function expectDocumentsAgree(): Promise<void> {
    const stored = getLatestProofRun(getDatabase(), PLAN_UUID)!;
    expect(JSON.parse(await readArtifact('results.json'))).toEqual(stored.result);
  }

  beforeEach(async () => {
    savedEnv = {
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    };
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.clearAllMocks();
    steps = [];
    prompts = [];
    runPostApplyCommands = vi.fn(async () => null);

    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-proof-fix-test-')));
    repo = path.join(tempDir, 'repo');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');

    await fs.mkdir(repo);
    await git('init', '-b', 'main');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test');
    await git('config', 'commit.gpgsign', 'false');
    await git('remote', 'add', 'origin', 'https://example.com/test/proof-fix.git');
    await changeCode('broken');
    await git('add', '-A');
    await git('commit', '-m', 'Initial');

    await writePlanToDb(
      {
        id: 1,
        uuid: PLAN_UUID,
        title: 'Orders',
        goal: 'Store orders',
        details: PLAN_DETAILS,
        note: 'My own note',
        status: 'needs_review',
        tasks: [],
      },
      { cwdForIdentity: repo }
    );
    await materializePlan(1, repo);

    vi.mocked(buildExecutorAndLog).mockImplementation(
      () =>
        ({
          execute: async (prompt: string) => {
            const kind = prompt.startsWith('# Fix Proof Failures') ? 'fix' : 'proof';
            prompts.push({ kind, prompt });
            const step = steps.shift();
            expect(step?.kind).toBe(kind);
            await step!.run(prompt);
          },
        }) as unknown as Executor
    );
  });

  afterEach(async () => {
    expect(steps).toEqual([]);
    clearAllTimCaches();
    closeDatabaseForTesting();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('on a remote host, each session starts with the current plan of the server', async () => {
    const server = new PlanServerFixture();
    const titles: string[] = [];
    /** Records the title in the copy, and then changes the plan on the server. */
    const changeTitle = async (title: string): Promise<void> => {
      titles.push(getPlanByUuid(getDatabase(), PLAN_UUID)!.title!);
      await server.setText(PLAN_UUID, 'title', title);
    };
    try {
      await server.adoptLocalData(getDatabase());
      await server.setText(PLAN_UUID, 'title', 'Before proof');
      proof({ 'AS-1': [fail('Stored')] }, () => changeTitle('Before fix'));
      fixSession(async () => {
        await changeCode('fixed');
        await changeTitle('Before second proof');
      });
      proof({ 'AS-1': [pass('Stored')] }, () => changeTitle('After'));

      await runProofWithFixes(options());

      expect(titles).toEqual(['Before proof', 'Before fix', 'Before second proof']);
    } finally {
      server.close();
    }
  });

  test('fixes a failure in round one', async () => {
    await changeCode('work that is not committed');
    proof({ 'AS-1': [fail('Stored')], 'AS-2': [pass('Sent')] });
    fixSession(async () => {
      await changeCode('fixed');
    });
    runPostApplyCommands.mockImplementation(async () => {
      await fs.writeFile(path.join(repo, 'formatted.txt'), 'formatted');
      return null;
    });
    proof({ 'AS-1': [pass('Stored')] });

    const result = await runProofWithFixes(options());

    expect(result).toMatchObject({
      fixSessions: 1,
      codeChanged: true,
      stopReason: 'passed_or_gaps',
      run: { overall: 'passed' },
    });
    expect(result.run.result.fixedFailures).toHaveLength(1);
    expect(result.run.result.fixLoop).toEqual({ sessions: 1, stopReason: 'passed_or_gaps' });

    // The code was committed before each proof run, together with the post-apply changes.
    expect(await commitSubjects()).toEqual([
      'Fix proof failures (AS-1)',
      'Save work before proof',
      'Initial',
    ]);
    expect(await git('status', '--porcelain')).toBe('');
    expect(await git('show', 'HEAD:formatted.txt')).toBe('formatted');
    expect(result.run.checkedCommit).toBe(await git('rev-parse', 'HEAD'));

    const [, fixPrompt, secondProof] = prompts.map(({ prompt }) => prompt);
    expect(fixPrompt).toContain('AS-1: An order is stored');
    expect(fixPrompt).toContain('The order is in the list.');
    expect(fixPrompt).toContain('Do Stored.');
    expect(fixPrompt).toContain('Do not commit and do not push.');
    expect(fixPrompt).not.toContain('AS-2: An order sends an email');
    expect(secondProof).toContain('AS-1: An order is stored [necessary]');
    expect(secondProof).toContain('AS-2: An order sends an email [optional]');
    expect(secondProof).toContain(
      `git diff ${await git('rev-parse', 'HEAD~1')} ${await git('rev-parse', 'HEAD')}`
    );

    // The executor and the model of the proof agent do not apply to the fix session.
    const executorCalls = vi.mocked(buildExecutorAndLog).mock.calls;
    expect(executorCalls.map(([name]) => name)).toEqual(['codex-cli', 'claude-code', 'codex-cli']);
    expect(executorCalls[1][1].model).not.toBe('proof-model');

    expect(await readNote()).toBe('My own note');
    await expectDocumentsAgree();
  });

  test('stops at the default limit, and says that tim was not able to fix the failure', async () => {
    proof({ 'AS-1': [fail('Stored')], 'AS-2': [pass('Sent')] });
    for (const content of ['attempt 1', 'attempt 2']) {
      fixSession(async () => {
        await changeCode(content);
      });
      proof({ 'AS-1': [fail('Stored')] });
    }

    const result = await runProofWithFixes(options());

    expect(result).toMatchObject({
      fixSessions: 2,
      codeChanged: true,
      stopReason: 'limit',
      run: { overall: 'failed' },
    });
    const sentence = 'tim was not able to fix all failures that proof found. It ran 2 fix sessions';
    expect(await readArtifact('report.md')).toContain(sentence);
    await expectDocumentsAgree();

    const note = await readNote();
    expect(note.startsWith(PROOF_FAILURE_MARKERS.start)).toBe(true);
    expect(note).toContain(sentence);
    expect(note).toContain('- AS-1: An order is stored');
    expect(note).not.toContain('AS-2');
    expect(note.endsWith('\n\nMy own note')).toBe(true);

    // The file and the database agree, so a later sync keeps the new note.
    expect((await readPlanFile(getMaterializedPlanPath(repo, 1))).note).toBe(note);
    await syncMaterializedPlan(1, repo);
    expect(await readNote()).toBe(note);
  });

  test('a gap does not start a fix session', async () => {
    proof({
      'AS-1': [pass('Stored')],
      'AS-2': [
        { title: 'Sent', state: 'not_verified', reason: 'external_service', service: 'SES' },
      ],
    });
    const result = await runProofWithFixes(options());
    expect(result).toMatchObject({
      fixSessions: 0,
      codeChanged: false,
      stopReason: 'passed_or_gaps',
      run: { overall: 'passed_with_gaps' },
    });
    expect(await commitSubjects()).toEqual(['Initial']);
  });

  test('a limit of 0 starts no fix session', async () => {
    proof({ 'AS-1': [fail('Stored')] });
    const result = await runProofWithFixes(options({}, { config: makeConfig(0) }));
    expect(result).toMatchObject({ fixSessions: 0, stopReason: 'limit' });
    expect(result.run.result.fixLoop).toBeUndefined();
  });

  test('a run that only reports does not commit and does not say that tim tried a fix', async () => {
    await changeCode('not committed');
    proof({ 'AS-1': [fail('Stored')] });
    const result = await runProofWithFixes(options(undefined, { fix: undefined }));
    expect(result).toMatchObject({ fixSessions: 0, stopReason: 'report_only' });
    expect(await commitSubjects()).toEqual(['Initial']);
    const note = await readNote();
    expect(note).toContain('Proof found failures.');
    expect(note).not.toContain('not able to fix');
  });

  test('stops when the agent gives a reason for each failure', async () => {
    proof({ 'AS-1': [fail('Stored')], 'AS-2': [pass('Sent')] });
    fixSession(async () => {
      await writeNotDefects([
        { scenarioId: 'as-1', check: ' stored ', reason: 'The plan wants this.' },
      ]);
    });

    const result = await runProofWithFixes(options());

    expect(result).toMatchObject({
      fixSessions: 1,
      codeChanged: false,
      stopReason: 'not_a_defect',
      run: { overall: 'failed' },
    });
    expect(result.run.result.scenarios[0].checks[0]).toMatchObject({
      state: 'fail',
      notDefectReason: 'The plan wants this.',
    });
    expect(await readArtifact('report.md')).toContain('The plan wants this.');
    await expectDocumentsAgree();
    expect(runPostApplyCommands).not.toHaveBeenCalled();
    expect(await commitSubjects()).toEqual(['Initial']);

    // The reason stays when a later run reports the same failure again.
    proof({ 'AS-1': [fail('Stored')], 'AS-2': [pass('Sent')] });
    const later = await runProofWithFixes(options());
    expect(later).toMatchObject({ fixSessions: 0, stopReason: 'not_a_defect' });
    expect(later.run.result.scenarios[0].checks[0].notDefectReason).toBe('The plan wants this.');
  });

  test('runs proof for the fixed failures when the agent rejects the others', async () => {
    proof({ 'AS-1': [fail('Stored')], 'AS-2': [fail('Sent')] });
    fixSession(async () => {
      await changeCode('fixed');
      await writeNotDefects([
        { scenarioId: 'AS-2', check: 'Sent', reason: 'The plan wants this.' },
        { scenarioId: 'AS-1', check: 'Stored' },
        { scenarioId: 'AS-9', check: 'Other', reason: 'No such failure.' },
      ]);
    });
    proof({ 'AS-1': [pass('Stored')] });

    const result = await runProofWithFixes(options());

    expect(result).toMatchObject({ fixSessions: 1, stopReason: 'not_a_defect' });
    expect(prompts[2].prompt).toContain('AS-1: An order is stored [necessary]');
    expect(prompts[2].prompt).toContain('AS-2: An order sends an email [optional]');
    expect(result.run.result.scenarios.map(({ checks }) => checks[0].state)).toEqual([
      'pass',
      'fail',
    ]);
    expect(result.run.result.scenarios[1].checks[0].notDefectReason).toBe('The plan wants this.');
    expect(result.run.result.fixedFailures).toHaveLength(1);
  });

  test('ignores an invalid file of the agent, and stops when nothing changed', async () => {
    proof({ 'AS-1': [fail('Stored')] });
    fixSession(async () => {
      await fs.writeFile(path.join(repo, '.tim/tmp/proof-not-defects.json'), '{');
    });
    const result = await runProofWithFixes(options());
    expect(result).toMatchObject({ fixSessions: 1, codeChanged: false, stopReason: 'no_change' });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not valid JSON'));
  });

  test('commits the changes of a fix session that ended with an error', async () => {
    proof({ 'AS-1': [fail('Stored')] });
    fixSession(async () => {
      await changeCode('half of the fix');
      throw new Error('session limit');
    });
    const result = await runProofWithFixes(options());
    expect(result).toMatchObject({ fixSessions: 1, codeChanged: true, stopReason: 'fix_error' });
    expect(result.error?.message).toBe('session limit');
    expect(runPostApplyCommands).toHaveBeenCalledTimes(1);
    expect((await commitSubjects())[0]).toBe('Fix proof failures (AS-1)');
  });

  test('reports no code change when a fix session fails before it changes a file', async () => {
    proof({ 'AS-1': [fail('Stored')] });
    fixSession(async () => {
      throw new Error('no login');
    });
    const result = await runProofWithFixes(options());
    expect(result).toMatchObject({ fixSessions: 1, codeChanged: false, stopReason: 'fix_error' });
  });

  test('sees a change that the fix agent committed', async () => {
    proof({ 'AS-1': [fail('Stored')] });
    fixSession(async () => {
      await changeCode('fixed');
      await git('commit', '-am', 'Agent commit');
    });
    proof({ 'AS-1': [pass('Stored')] });
    const result = await runProofWithFixes(options());
    expect(result).toMatchObject({ codeChanged: true, stopReason: 'passed_or_gaps' });
    expect(await commitSubjects()).toEqual(['Agent commit', 'Initial']);
  });

  test('a check that a later run cannot verify stays a failure', async () => {
    proof({ 'AS-1': [fail('Stored')] });
    fixSession(async () => {
      await changeCode('fixed');
    });
    proof({ 'AS-1': [{ title: 'Stored', state: 'not_verified', reason: 'environment' }] });
    const result = await runProofWithFixes(options({ maxFixRounds: 1 }));
    expect(result).toMatchObject({ stopReason: 'limit', run: { overall: 'failed' } });
    expect(result.run.result.scenarios[0].checks[0]).toMatchObject({
      state: 'fail',
      carriedOver: { explanation: expect.stringContaining('did not confirm') },
    });
  });

  test('a proof error after a fix stops the loop, and the failure stays', async () => {
    proof({ 'AS-1': [fail('Stored')] });
    fixSession(async () => {
      await changeCode('fixed');
    });
    proof({ 'AS-1': [pass('Stored')] }, async () => {
      throw new Error('proof crashed');
    });
    const result = await runProofWithFixes(options());
    expect(result).toMatchObject({
      fixSessions: 1,
      codeChanged: true,
      stopReason: 'proof_error',
      run: { overall: 'failed' },
    });
    expect(result.error?.message).toContain('proof crashed');
    await expectDocumentsAgree();
  });

  test('a post-apply failure stops the loop without a commit', async () => {
    proof({ 'AS-1': [fail('Stored')] });
    fixSession(async () => {
      await changeCode('fixed');
    });
    runPostApplyCommands.mockResolvedValue('Type check');
    const result = await runProofWithFixes(options());
    expect(result).toMatchObject({
      codeChanged: true,
      stopReason: 'post_apply_failed',
      failedPostApplyCommand: 'Type check',
      run: { overall: 'failed' },
    });
    expect(await commitSubjects()).toEqual(['Initial']);
  });

  test('starts with a fix session from the stored result', async () => {
    proof({ 'AS-1': [fail('Stored')], 'AS-2': [pass('Sent')] });
    await runProofWithFixes(options(undefined, { fix: undefined }));

    fixSession(async () => {
      await changeCode('fixed');
    });
    proof({ 'AS-1': [pass('Stored')] });
    const result = await runProofWithFixes(options({}, { startFromStoredResult: true }));
    expect(prompts.map(({ kind }) => kind)).toEqual(['proof', 'fix', 'proof']);
    expect(result).toMatchObject({ fixSessions: 1, stopReason: 'passed_or_gaps' });
    expect(await readNote()).toBe('My own note');
  });

  test('a fix session on a remote host gets the evidence files of the server', async () => {
    const db = getDatabase();
    const projectUuid = getProjectUuidForId(db, getPlanByUuid(db, PLAN_UUID)!.project_id);
    const server = new ArtifactTestServer(tempDir);
    try {
      server.copyProjectFrom(db, projectUuid);
      await server.connect(db, projectUuid);
      const evidence = ['first.txt', 'second.txt'];
      proof({ 'AS-1': [{ ...fail('Stored'), evidence }] }, async () => {
        for (const name of [...evidence, 'other.txt']) {
          await fs.writeFile(path.join(repo, '.tim/proofs', name), `The content of ${name}`);
        }
      });
      await runProofWithFixes(options(undefined, { fix: undefined }));

      // The host loses all files, and the server loses the second one.
      const files = new Map<string, string>();
      for (const artifact of await listArtifactsForPlanUuid({ planUuid: PLAN_UUID })) {
        await fs.rm(artifact.storagePath);
        files.set(artifact.filename, artifact.storagePath);
        if (artifact.filename === 'second.txt') {
          await fs.rm(getArtifactByUuid(server.db, artifact.uuid)!.storagePath);
        }
      }
      logger.warn.mockClear();
      server.transfers.length = 0;
      fixSession(async (prompt) => {
        expect(prompt).toContain(files.get('first.txt'));
        expect(prompt).not.toContain(files.get('second.txt'));
        expect(await fs.readFile(files.get('first.txt')!, 'utf8')).toBe('The content of first.txt');
        expect(server.transfers).toEqual(['GET', 'GET']);
      });
      const result = await runProofWithFixes(options({}, { startFromStoredResult: true }));
      expect(result.stopReason).toBe('no_change');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('second.txt'));
    } finally {
      server.stop();
    }
  });

  test('updates the attached files when the loop stops without a proof run', async () => {
    proof({ 'AS-1': [fail('Stored')] });
    await runProofWithFixes(options(undefined, { fix: undefined }));
    fixSession(async () => {
      await writeNotDefects([{ scenarioId: 'AS-1', check: 'Stored', reason: 'Correct.' }]);
    });
    const result = await runProofWithFixes(options({}, { startFromStoredResult: true }));
    expect(result.lastProof).toBeUndefined();
    expect(result.stopReason).toBe('not_a_defect');
    expect(await readArtifact('report.md')).toContain('Correct.');
    await expectDocumentsAgree();
  });

  test('stops for a shutdown after the proof run', async () => {
    let shuttingDown = false;
    proof({ 'AS-1': [fail('Stored')] }, async () => {
      shuttingDown = true;
    });
    const result = await runProofWithFixes(options({ isShuttingDown: () => shuttingDown }));
    expect(result).toMatchObject({ fixSessions: 0, stopReason: 'shutdown' });
  });

  test('a split stack gives the branches to the agent and requires the tip at the end', async () => {
    await git('checkout', '-b', 'lower');
    await git('checkout', '-b', 'tip');
    proof({ 'AS-1': [fail('Stored')] });
    fixSession(async () => {
      await changeCode('fixed');
      await git('checkout', 'lower');
    });
    const result = await runProofWithFixes(
      options({
        stack: {
          tipBranch: 'tip',
          branches: [
            { headBranch: 'lower', baseBranch: 'main' },
            { headBranch: 'tip', baseBranch: 'lower' },
          ],
        },
      })
    );
    const fixPrompt = prompts[1].prompt;
    expect(fixPrompt).toContain('- `lower` (based on `main`)');
    expect(fixPrompt).toContain('git push --force-with-lease origin lower tip');
    expect(fixPrompt).toContain('`git checkout tip`');
    expect(fixPrompt).not.toContain('Do not commit and');
    expect(vi.mocked(buildExecutorAndLog).mock.calls[1][3]).toEqual({
      allowedTools: ['Bash(git:*)', 'Bash(jj:*)'],
    });
    expect(result).toMatchObject({ codeChanged: true, stopReason: 'fix_error' });
    expect(result.error?.message).toContain('did not check out the branch tip');
    expect(await git('log', '-1', '--format=%s', 'lower')).toBe('Initial');
  });

  test.skipIf(!Bun.which('jj'))('commits and moves the bookmark of the tip in jj', async () => {
    await Bun.$`jj git init --colocate`.cwd(repo).quiet();
    await Bun.$`jj config set --repo user.name Test`.cwd(repo).quiet();
    await Bun.$`jj config set --repo user.email test@example.com`.cwd(repo).quiet();
    await Bun.$`jj bookmark create lower tip -r @-`.cwd(repo).quiet();
    clearAllTimCaches();
    await Bun.$`jj new lower -m ${'Lower'}`.cwd(repo).quiet();
    await fs.writeFile(path.join(repo, 'feature.txt'), 'feature');
    await Bun.$`jj commit -m Tip`.cwd(repo).quiet();
    await Bun.$`jj bookmark set tip -r @-`.cwd(repo).quiet();

    proof({ 'AS-1': [fail('Stored')] });
    fixSession(async () => {
      await changeCode('fixed');
    });
    proof({ 'AS-1': [pass('Stored')] });
    const result = await runProofWithFixes(
      options({
        stack: {
          tipBranch: 'tip',
          branches: [
            { headBranch: 'lower', baseBranch: 'main' },
            { headBranch: 'tip', baseBranch: 'lower' },
          ],
        },
      })
    );
    expect(result).toMatchObject({ codeChanged: true, stopReason: 'passed_or_gaps' });
    expect(prompts[2].prompt).toContain('jj diff --git --from');
    const tip = (
      await Bun.$`jj log -r tip --no-graph -T ${'commit_id ++ " " ++ description.first_line()'}`
        .cwd(repo)
        .text()
    ).trim();
    expect(tip).toBe(`${result.run.checkedCommit} Fix proof failures (AS-1)`);
  });
});
