import { $ } from 'bun';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createCheckout } from '../lib/test-utils/git_remote.js';
import { loadProjectData } from '../lib/test-utils/plan_copy.js';
import { PlanServerFixture } from '../lib/test-utils/plan_server_fixture.js';
import { runWithLogger } from '../logging.js';
import { SilentAdapter } from '../logging/silent.js';
import { clearAllTimCaches } from '../testing.js';
import { writeRunnerConfig } from './commands/runner.js';
import { handleSetCommand } from './commands/set.js';
import { closeDatabaseForTesting, getDatabase } from './db/database.js';
import { listHosts, revokeHost } from './db/host.js';
import { getPlansByProject, getPlanTasksByUuid } from './db/plan.js';
import { getPlanCopyProject } from './db/plan_copy.js';
import { setProjectHostLocation } from './db/project_host_location.js';
import { listProjects, type Project } from './db/project.js';
import { getProjectSetting, setProjectSetting } from './db/project_settings.js';
import { createReview, getReviewIssueById, insertReviewIssues } from './db/review.js';
import { activatePlanServer, stopBackgroundRefresh } from './plan_server/activation.js';
import { getPlanServer } from './plan_server/mode.js';
import { resolvePlanByNumericId } from './plans.js';
import { program } from './tim.js';

const ORIGIN = 'https://github.com/acme/app.git';

/** The rows of all tables. */
function dumpDatabase(db: Database): Record<string, unknown[]> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[];
  return Object.fromEntries(
    tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()])
  );
}

/** Runs the real commands of a remote host against a real server. */
describe('tim commands on a remote host', () => {
  let tempDir: string;
  let checkout: string;
  let originalCwd: string;
  let server: PlanServerFixture;
  let project: Project;
  let planUuid: string;
  let stdout: string;
  let warnings: string[];
  let errors: string[];

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-remote-host-')));
    vi.stubEnv('HOME', tempDir);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', '1');
    server = new PlanServerFixture();
    project = server.addProject('github.com__acme__app', 'App');
    planUuid = await server.addPlan(project, 1, { title: 'Server plan' });
    await configureRunner();
    checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
    await fs.mkdir(path.join(checkout, '.tim', 'config'), { recursive: true });
    await fs.writeFile(path.join(checkout, '.tim', 'config', 'tim.yml'), '{}\n');
    originalCwd = process.cwd();
    process.chdir(checkout);

    stdout = '';
    warnings = [];
    errors = [];
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}: ${errors.join('\n')}`);
    });
  });

  afterEach(async () => {
    stopBackgroundRefresh();
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    server.close();
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function configureRunner(): Promise<void> {
    const { serverUrl, hostId, token } = server.runner;
    await writeRunnerConfig({ server: serverUrl, hostId, token });
  }

  /** Each `tim` command is a new process, so it does not have the caches of the last one. */
  async function tim(...args: string[]): Promise<string> {
    clearAllTimCaches();
    stdout = '';
    warnings = [];
    errors = [];
    await withCapturedOutput(async () => {
      await program.parseAsync(['node', 'tim', ...args]);
    });
    return stdout;
  }

  /** Uses the same streams as the console adapter, which is silent in tests. */
  function withCapturedOutput<T>(run: () => Promise<T>): Promise<T> {
    const adapter = new SilentAdapter();
    adapter.log = (...args): void => void (stdout += `${args.join(' ')}\n`);
    adapter.writeStdout = (data): void => void (stdout += data);
    adapter.warn = (...args): void => void warnings.push(args.join(' '));
    adapter.error = (...args): void => void errors.push(args.join(' '));
    return runWithLogger(adapter, run);
  }

  function expectCopyEqualsServer(): void {
    expect(loadProjectData(getDatabase(), project.uuid)).toEqual(
      loadProjectData(server.db, project.uuid)
    );
  }

  test('add, set, and follow-up change the server', async () => {
    await tim('add', 'Laptop plan');
    const added = getPlansByProject(server.db, project.id).find(({ plan_id }) => plan_id === 2)!;
    expect(added.title).toBe('Laptop plan');
    expectCopyEqualsServer();

    await tim('set', '2', '--priority', 'urgent');
    expect(server.readPlan(added.uuid).priority).toBe('urgent');

    await tim('follow-up', 'add', '2', 'Check it');
    expect(getPlanTasksByUuid(server.db, added.uuid)).toMatchObject([{ done: 0 }]);
    await tim('follow-up', 'done', '2', '--title', 'Check it');
    expect(getPlanTasksByUuid(server.db, added.uuid)).toMatchObject([{ done: 1 }]);
    expectCopyEqualsServer();
    expect(warnings).toEqual([]);
  });

  test('show gives the current server data', async () => {
    expect(await tim('show', '1')).toContain('First text');
    await server.setText(planUuid, 'details', 'Text of the server');
    expect(await tim('show', '1')).toContain('Text of the server');
    expect(warnings).toEqual([]);
  });

  test('without a server, show uses the copy, and writes change nothing', async () => {
    await tim('show', '1');
    server.stopServer();
    expect(await tim('show', '1')).toContain('Server plan');
    const lastRefresh = getPlanCopyProject(getDatabase(), project.uuid).last_refreshed_at!;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(server.runner.serverUrl.replace('ws:', 'http:'));
    expect(warnings[0]).toContain(lastRefresh);
    expect(stdout).not.toContain('Last refresh');

    // The hook attached a client that tries for 30 seconds. Use a shorter time for the write.
    const before = loadProjectData(getDatabase(), project.uuid);
    server.attach(getDatabase());
    await expect(handleSetCommand(1, { priority: 'urgent' }, {})).rejects.toThrow(
      'The change was not saved'
    );
    expect(loadProjectData(getDatabase(), project.uuid)).toEqual(before);
  });

  test('stops before the first connection, and after an interrupted first refresh', async () => {
    server.mode = 'down';
    await expect(tim('list')).rejects.toThrow('This machine has no complete copy');
    expect(listProjects(getDatabase())).toEqual([]);

    server.mode = 'normal';
    server.beforeRequest = (action) => {
      if (action === 'plan-snapshots') server.mode = 'down';
    };
    await expect(tim('list')).rejects.toThrow('This machine has no complete copy');
    await expect(tim('list')).rejects.toThrow('This machine has no complete copy');

    server.beforeRequest = null;
    server.mode = 'normal';
    expect(await tim('list')).toContain('Server plan');
  });

  test('an interrupted first refresh stops the command also when another project has a copy', async () => {
    await tim('list');
    const tool = server.addProject('github.com__acme__tool', 'Tool');
    await server.addPlan(tool, 1);
    process.chdir(
      await createCheckout(path.join(tempDir, 'tool'), 'https://github.com/acme/tool.git')
    );
    server.beforeRequest = (action) => {
      if (action === 'plan-snapshots') server.mode = 'down';
    };
    await expect(tim('list')).rejects.toThrow('This machine has no complete copy');
    await expect(tim('list')).rejects.toThrow('This machine has no complete copy');
  });

  test('without a server, continues in a directory that is not a server project', async () => {
    await tim('list');
    server.stopServer();
    for (const directory of [
      await createCheckout(path.join(tempDir, 'other'), 'https://github.com/acme/other.git'),
      tempDir,
    ]) {
      process.chdir(directory);
      await tim('list');
      expect(warnings.filter((text) => text.includes('Last refresh: 2'))).toHaveLength(1);
    }
  });

  test('sends one request to a server that does not answer', async () => {
    await tim('list');
    server.mode = 'hang';
    server.requests.length = 0;
    const start = performance.now();
    await withCapturedOutput(() => activatePlanServer('show', { manifestTimeoutMs: 200 }));
    expect(performance.now() - start).toBeLessThan(2000);
    expect(server.requests).toEqual(['plan-manifest']);
    expect(warnings).toHaveLength(1);
  });

  test('a revoked token stops commands and changes nothing', async () => {
    await tim('list');
    const before = loadProjectData(getDatabase(), project.uuid);
    revokeHost(server.db, 'laptop');
    await expect(tim('show', '1')).rejects.toThrow('was revoked');
    await expect(tim('set', '1', '--priority', 'urgent')).rejects.toThrow('was revoked');
    expect(loadProjectData(getDatabase(), project.uuid)).toEqual(before);
    expect(loadProjectData(server.db, project.uuid)).toEqual(before);
  });

  test('a command without a refresh sends no request, but its writes go to the server', async () => {
    server.mode = 'hang';
    await tim('workspace', 'list');
    await tim('config-path');
    expect(server.requests).toEqual([]);
    expect(warnings.filter((text) => text.includes('Last refresh'))).toEqual([]);
    expect(getPlanServer(getDatabase())).not.toBeNull();
  });

  test('project location add and runner refresh work with the attached client', async () => {
    await tim('project', 'location', 'add', '--yes');
    expect(getPlansByProject(getDatabase(), listProjects(getDatabase())[0].id)).toHaveLength(1);
    await server.setText(planUuid, 'details', 'Text of the server');
    expect(await tim('runner', 'refresh')).toContain('App: stored 1 plan, deleted 0 plans');
    expectCopyEqualsServer();
  });

  test('finds a directory project from its location', async () => {
    const directory = path.join(tempDir, 'notes');
    await fs.mkdir(directory);
    const notes = server.addProject('local__notes', 'Notes');
    await server.addPlan(notes, 1, { title: 'Directory plan' });
    server.db.prepare("UPDATE project SET kind = 'directory' WHERE id = ?").run(notes.id);
    setProjectHostLocation(server.db, {
      projectId: notes.id,
      hostId: 'laptop',
      path: directory,
      state: 'ready',
    });
    process.chdir(directory);

    expect(await tim('list')).toContain('Directory plan');
    expect(
      listProjects(getDatabase())
        .map(({ uuid }) => uuid)
        .sort()
    ).toEqual([project.uuid, notes.uuid].sort());
  });

  test.each(['remote', 'local'] as const)(
    'a launched command finds its plan in a %s project that this host does not know',
    async (kind) => {
      let directory = checkout;
      let repositoryId = 'github.com__acme__app';
      if (kind === 'local') {
        directory = await createCheckout(path.join(tempDir, 'scratch'));
        repositoryId = 'local__scratch';
        const scratch = server.addProject(repositoryId, 'Scratch');
        await server.addPlan(scratch, 1, { title: 'Server plan' });
        setProjectHostLocation(server.db, {
          projectId: scratch.id,
          hostId: 'laptop',
          path: directory,
          state: 'ready',
        });
        await fs.mkdir(path.join(directory, '.tim', 'config'), { recursive: true });
        await fs.writeFile(path.join(directory, '.tim', 'config', 'tim.yml'), '{}\n');
        process.chdir(directory);
      }
      vi.stubEnv('TIM_PROJECT_REPOSITORY_ID', repositoryId);

      expect(await tim('show', '1')).toContain('Server plan');
      // `generate` and `agent` start with this plan server setup and plan lookup. Each one starts
      // here with an empty database.
      for (const command of ['generate', 'agent']) {
        stopBackgroundRefresh();
        closeDatabaseForTesting();
        await fs.rm(path.join(tempDir, 'data'), { recursive: true, force: true });
        clearAllTimCaches();
        await activatePlanServer(command);
        expect((await resolvePlanByNumericId(1, directory)).plan.title).toBe('Server plan');
      }
    }
  );

  test('the review guide commands use the server, and stop without it', async () => {
    const prUrl = 'https://github.com/acme/app/pull/7';
    const review = createReview(server.db, {
      projectId: project.id,
      prUrl,
      reviewGuide: '# Server guide',
      status: 'complete',
    });
    const [issue] = insertReviewIssues(server.db, {
      reviewId: review.id,
      issues: [{ severity: 'major', category: 'bug', content: 'Server issue' }],
    });

    expect(await tim('review-guide', 'list-issues', prUrl)).toContain(`#${issue.id} [open]`);
    await tim('review-guide', 'diffview', prUrl);
    await tim('pr', 'review-guide', 'materialize', prUrl);
    expect(await fs.readFile('review-guide.json', 'utf8')).toContain('Server guide');
    expect(await fs.readFile('.tim/reviews/review-issues.md', 'utf8')).toContain('Server issue');
    await tim('review-guide', 'resolve-issue', String(issue.id), prUrl);
    expect(getReviewIssueById(server.db, issue.id)?.resolved).toBe(1);

    server.stopServer();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(tim('review-guide', 'list-issues', prUrl)).rejects.toThrow('exit 1');
    expect(consoleError.mock.calls.join('\n')).toContain(
      `Cannot reach the tim server at ${server.runner.serverUrl.replace('ws:', 'http:')}`
    );
  });

  test('stdout has only valid JSON, with a current and with an old copy', async () => {
    const cli = path.join(import.meta.dirname, 'tim.ts');
    const getPlan = async (): Promise<{ stdout: string; stderr: string }> => {
      const input = new Response(JSON.stringify({ plan: 1 }));
      const result = await $`${process.execPath} ${cli} tools get-plan --json < ${input}`
        .cwd(checkout)
        .env({ ...process.env, NODE_ENV: 'production' })
        .quiet()
        .nothrow();
      return { stdout: result.stdout.toString(), stderr: result.stderr.toString() };
    };
    const current = await getPlan();
    expect(JSON.stringify(JSON.parse(current.stdout))).toContain('Server plan');
    expect(current.stderr).toBe('');

    server.stopServer();
    const old = await getPlan();
    expect(JSON.parse(old.stdout)).toEqual(JSON.parse(current.stdout));
    expect(old.stderr.match(/Last refresh: 2/g)).toHaveLength(1);
  });

  test('server-only commands stop, send no request, and change no data', async () => {
    await tim('list');
    const hostData = dumpDatabase(getDatabase());
    const serverData = dumpDatabase(server.db);
    server.requests.length = 0;

    const commands: [name: string, ...args: string[]][] = [
      ['host add', 'Desktop'],
      ['shepherd-bot run', '1'],
      ['triage-bot run', '1'],
      ['correct list'],
      ['boardflow-inbox prepare', '1'],
      ['boardflow-kb run-pending'],
      ['scheduled-task add', '--name', 'Tests', '--cron', '@daily', '--prompt', 'Run the tests'],
      ['slack map', 'octocat', 'U1', '--workspace', 'work'],
      ['slack unmap', 'octocat', '--workspace', 'work'],
      ['slack list'],
      ['slack mark-closed-notified'],
      ['slack digest'],
      ['slack digest update'],
      ['pr review-guide-comment', '1'],
    ];
    const serverUrl = server.runner.serverUrl.replace('ws:', 'http:');
    for (const [name, ...args] of commands) {
      const err = await tim(...name.split(' '), ...args).catch((error: unknown) => error as Error);
      expect((err as Error).message).toBe(
        `\`tim ${name}\` works only on the server, because the server has the data. Run it on the server at ${serverUrl}.`
      );
    }
    await expect(tim('host', 'rm', 'laptop')).rejects.toThrow('`tim host remove` works only');

    expect(server.requests).toEqual([]);
    expect(dumpDatabase(getDatabase())).toEqual(hostData);
    expect(dumpDatabase(server.db)).toEqual(serverData);
  });

  test('commands for project settings change the server', async () => {
    setProjectSetting(server.db, project.id, 'slack', {
      enabled: true,
      workspace: 'work',
      channel: '#reviews',
    });
    await fs.appendFile(
      path.join(tempDir, 'config', 'tim', 'config.yml'),
      'slack:\n  workspaces:\n    work:\n      token: xoxb-test\n'
    );
    await tim('list');

    await tim('slack', 'digest', 'enable');
    expect(getProjectSetting(server.db, project.id, 'slack')).toMatchObject({ dailyDigest: true });
    await tim('slack', 'digest', 'disable');
    expect(getProjectSetting(server.db, project.id, 'slack')).toMatchObject({
      enabled: true,
      dailyDigest: false,
    });
    await tim('slack', 'disable');
    expect(getProjectSetting(server.db, project.id, 'slack')).toMatchObject({
      enabled: false,
      channel: '#reviews',
    });

    await tim('pr', 'review-guide-comment', 'enable');
    expect(getProjectSetting(server.db, project.id, 'reviewGuideComment')).toMatchObject({
      enabled: true,
    });
    expect(await tim('pr', 'review-guide-comment', 'status')).toContain('comments are enabled');
    await tim('pr', 'review-guide-comment', 'disable');
    expect(getProjectSetting(server.db, project.id, 'reviewGuideComment')).toMatchObject({
      enabled: false,
    });
    expectCopyEqualsServer();
  });

  test('the agent part of a scheduled task run starts', async () => {
    const specFile = path.join(tempDir, 'spec.json');
    await fs.writeFile(specFile, '{}');
    const output = path.join(tempDir, 'output.json');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      tim('scheduled-task', 'agent-run', '--spec-file', specFile, '--output', output)
    ).rejects.toThrow('exit 1');
    // The command itself reports the spec, so it was not refused.
    expect(consoleError.mock.calls.join('\n')).toContain(`The spec file ${specFile} is not valid`);
  });

  test('without a runner config, server-only commands use the local database', async () => {
    await fs.rm(path.join(tempDir, 'config', 'tim', 'config.yml'));
    await tim('add', 'Local plan');
    expect(await tim('host', 'add', 'Desktop', '--host-id', 'desktop')).toContain('desktop');
    expect(listHosts(getDatabase()).map(({ host_id }) => host_id)).toContain('desktop');
    expect(await tim('scheduled-task', 'list')).toContain('no scheduled tasks');
    expect(server.requests).toEqual([]);
  });

  test('without a runner config, the same commands use the local database', async () => {
    await fs.rm(path.join(tempDir, 'config', 'tim', 'config.yml'));
    await tim('add', 'Local plan');
    await tim('set', '1', '--priority', 'urgent');
    await tim('follow-up', 'add', '1', 'Check it');
    await tim('follow-up', 'done', '1', '--title', 'Check it');
    expect(await tim('show', '1')).toContain('Local plan');
    expect(getPlanServer(getDatabase())).toBeNull();
    expect(server.requests).toEqual([]);
    expect(warnings).toEqual([]);
  });
});
