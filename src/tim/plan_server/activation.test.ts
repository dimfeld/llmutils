import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createCheckout } from '../../lib/test-utils/git_remote.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { waitUntil } from '../../lib/test-utils/runner_connection.js';
import { warn } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import { writeRunnerConfig } from '../commands/runner.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getJobById, getJobByUuid, recordJobStart } from '../db/job.js';
import { getPlanByUuid } from '../db/plan.js';
import { globalConfigFilePath } from '../global_config_file.js';
import { listPendingResults } from '../results/pending.js';
import { program } from '../tim.js';
import {
  activatePlanServer,
  COMMANDS_ALLOWED_ON_REMOTE_HOST,
  COMMANDS_ONLY_ON_SERVER,
  COMMANDS_WITHOUT_PLAN_SERVER,
  COMMANDS_WITHOUT_REFRESH,
  finishBackgroundRefresh,
  getFullCommandName,
  loadMachineRunnerConfig,
  refreshBeforeRead,
  runsOnlyOnServer,
  skipsRefresh,
  stopBackgroundRefresh,
  type ActivationOptions,
} from './activation.js';
import { getPlanServer } from './mode.js';

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  warn: vi.fn(),
}));

const RUNNER = { serverUrl: 'ws://server:8123', hostId: 'laptop', token: 'timh_1' };

let tempDir: string;
let originalCwd: string;

beforeEach(async () => {
  vi.mocked(warn).mockClear();
  clearAllTimCaches();
  closeDatabaseForTesting();
  tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-activation-')));
  vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
  vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
  vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', '1');
  originalCwd = process.cwd();
});

afterEach(async () => {
  stopBackgroundRefresh();
  process.chdir(originalCwd);
  closeDatabaseForTesting();
  clearAllTimCaches();
  vi.unstubAllEnvs();
  await fs.rm(tempDir, { recursive: true, force: true });
});

async function writeGlobalConfig(content: string): Promise<void> {
  await fs.mkdir(path.dirname(globalConfigFilePath()), { recursive: true });
  await fs.writeFile(globalConfigFilePath(), content);
}

function runnerSection(values: Record<string, string>): string {
  return `runner:\n${Object.entries(values)
    .map(([key, value]) => `  ${key}: ${value}\n`)
    .join('')}`;
}

/** Finds a command by its canonical names. An alias does not match. */
function findCommand(fullName: string): Command | undefined {
  let command: Command | undefined = program;
  for (const name of fullName.split(' ')) {
    command = command?.commands.find((child) => child.name() === name);
  }
  return command;
}

describe('loadMachineRunnerConfig', () => {
  test('gives the complete section, with the overrides of the environment', async () => {
    await writeGlobalConfig(runnerSection(RUNNER));
    expect(await loadMachineRunnerConfig()).toEqual(RUNNER);

    vi.stubEnv('TIM_RUNNER_SERVER_URL', 'ws://other:1');
    vi.stubEnv('TIM_RUNNER_TOKEN', 'timh_2');
    expect(await loadMachineRunnerConfig()).toEqual({
      serverUrl: 'ws://other:1',
      hostId: 'laptop',
      token: 'timh_2',
    });
  });

  test('gives null without a file, a section, or a value, or when the file is turned off', async () => {
    expect(await loadMachineRunnerConfig()).toBeNull();
    for (const content of ['', 'headless: {}\n', 'runner:\n']) {
      await writeGlobalConfig(content);
      expect(await loadMachineRunnerConfig()).toBeNull();
    }
    for (const missing of Object.keys(RUNNER)) {
      const values = Object.entries(RUNNER).filter(([key]) => key !== missing);
      await writeGlobalConfig(runnerSection(Object.fromEntries(values)));
      expect(await loadMachineRunnerConfig()).toBeNull();
    }
    await writeGlobalConfig(runnerSection(RUNNER));
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', '0');
    expect(await loadMachineRunnerConfig()).toBeNull();
  });

  test.each([
    ['YAML', 'runner: [\n', ''],
    ['a value', runnerSection({ ...RUNNER, serverUrl: 'http://server' }), 'runner.serverUrl'],
    ['the section', 'runner: text\n', 'runner'],
  ])('names the file when %s is not valid', async (_name, content, problem) => {
    await writeGlobalConfig(content);
    const err = await loadMachineRunnerConfig().catch((error: unknown) => error as Error);
    expect((err as Error).message).toContain(globalConfigFilePath());
    expect((err as Error).message).toContain(problem);

    await expect(activatePlanServer('show')).rejects.toThrow(globalConfigFilePath());
    await expect(activatePlanServer('host add')).rejects.toThrow(globalConfigFilePath());
    await expect(activatePlanServer('slack map')).rejects.toThrow(globalConfigFilePath());
    await activatePlanServer('runner configure');
    await activatePlanServer('slack disable');
    expect(getPlanServer(getDatabase())).toBeNull();
  });

  test('ignores a runner section in the config of a repository', async () => {
    const checkout = await createCheckout(path.join(tempDir, 'app'));
    await fs.mkdir(path.join(checkout, '.tim', 'config'), { recursive: true });
    await fs.writeFile(path.join(checkout, '.tim', 'config', 'tim.yml'), runnerSection(RUNNER));
    process.chdir(checkout);
    expect(await loadMachineRunnerConfig()).toBeNull();
  });
});

describe('the command lists', () => {
  test.each([
    ...COMMANDS_WITHOUT_PLAN_SERVER,
    ...COMMANDS_WITHOUT_REFRESH,
    ...COMMANDS_ONLY_ON_SERVER,
    ...COMMANDS_ALLOWED_ON_REMOTE_HOST,
  ])('%s is a command of tim', (name) => {
    const command = findCommand(name);
    expect(command).toBeDefined();
    expect(getFullCommandName(command!)).toBe(name);
  });

  test('server-only entries apply to their subcommands, except the permitted ones', () => {
    for (const name of [
      ...COMMANDS_ONLY_ON_SERVER,
      'host add',
      'triage-bot prompt',
      'correct list',
      'scheduled-task run',
      'slack digest update',
    ]) {
      expect(runsOnlyOnServer(name), name).toBe(true);
    }
    for (const name of [
      ...COMMANDS_ALLOWED_ON_REMOTE_HOST,
      'slack',
      'slack enable',
      'slack disable',
      'slack test',
      'pr status',
      'pr prepare',
      'pr review-guide',
      'runner configure',
    ]) {
      expect(runsOnlyOnServer(name), name).toBe(false);
    }
  });

  test('an entry applies to its subcommands, and only to complete names', () => {
    for (const name of ['runner', 'runner configure', 'workspace list', 'storage clean']) {
      expect(skipsRefresh(name)).toBe(true);
    }
    const others = ['workspace', 'workspace add', 'workspace register', 'list', 'project', 'run'];
    for (const name of [...others, 'project location', 'scheduled-task run', 'subagent reviewer']) {
      expect(skipsRefresh(name)).toBe(false);
    }
  });

  test('an alias gives the canonical name', () => {
    const project = findCommand('project')!;
    const deleteCommand = project.commands.find((child) => child.aliases().includes('rm'))!;
    expect(getFullCommandName(deleteCommand)).toBe('project delete');
  });

  test('an internal command does not read the config or open the database', async () => {
    await writeGlobalConfig('runner: [\n');
    await activatePlanServer('__daemon-monitor');
    await expect(fs.access(path.join(tempDir, 'config', 'tim', 'tim.test.db'))).rejects.toThrow();
  });
});

describe('refresh during a command', () => {
  let server: PlanServerFixture;
  let planUuid: string;

  beforeEach(async () => {
    server = new PlanServerFixture();
    const project = server.addProject('github.com__acme__app', 'App');
    planUuid = await server.addPlan(project, 1);
    const { serverUrl, hostId, token } = server.runner;
    await writeRunnerConfig({ server: serverUrl, hostId, token });
    process.chdir(
      await createCheckout(path.join(tempDir, 'app'), 'https://github.com/acme/app.git')
    );
  });

  afterEach(() => {
    stopBackgroundRefresh();
    server.close();
  });

  function activate(commandName = 'show', options: ActivationOptions = {}): Promise<void> {
    return activatePlanServer(commandName, { refreshIntervalMs: 20, ...options });
  }

  function localDetails(): string | null | undefined {
    return getPlanByUuid(getDatabase(), planUuid)?.details;
  }

  function warnings(): string[] {
    return vi.mocked(warn).mock.calls.map((call) => call.join(' '));
  }

  test('brings a server change into the copy, and stops', async () => {
    await activate();
    expect(localDetails()).toBe('First text');
    await server.setText(planUuid, 'details', 'Second text');
    await waitUntil(() => localDetails() === 'Second text');

    stopBackgroundRefresh();
    const { length } = server.requests;
    await Bun.sleep(100);
    expect(server.requests).toHaveLength(length);

    // The MCP server works after its command ended.
    await server.setText(planUuid, 'details', 'Third text');
    await refreshBeforeRead();
    expect(localDetails()).toBe('Third text');
    expect(warnings()).toEqual([]);
  });

  test('a new activation stops the old timer', async () => {
    await activate();
    await activate('show', { refreshIntervalMs: 60_000 });
    const { length } = server.requests;
    await Bun.sleep(100);
    expect(server.requests).toHaveLength(length);
  });

  test('a slow answer does not cause a second request at the same time', async () => {
    await activate();
    let current = 0;
    let highest = 0;
    let finished = 0;
    server.beforeRequest = async () => {
      current += 1;
      highest = Math.max(highest, current);
      await Bun.sleep(80);
      current -= 1;
      finished += 1;
    };
    await waitUntil(() => finished >= 2);
    expect(highest).toBe(1);
  });

  test('gives one warning for each problem, and then current data', async () => {
    await activate();
    server.mode = 'down';
    await waitUntil(() => warnings().length > 0);
    await refreshBeforeRead();
    await waitUntil(() => server.manifestCount >= 6);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(server.runner.serverUrl.replace('ws:', 'http:'));
    expect(warnings()[0]).toMatch(/Last refresh: \d{4}-\d\d-\d\dT/);

    await server.setText(planUuid, 'details', 'Second text');
    server.mode = 'normal';
    await waitUntil(() => localDetails() === 'Second text');
    expect(warnings()).toHaveLength(1);
    server.mode = 'down';
    await waitUntil(() => warnings().length === 2);
  });

  test('the warning at the start is the warning of the background refresh', async () => {
    await activate();
    server.mode = 'down';
    vi.mocked(warn).mockClear();
    await activate();
    const { manifestCount } = server;
    await waitUntil(() => server.manifestCount >= manifestCount + 3);
    expect(warnings()).toHaveLength(1);
  });

  test('a stop during a request gives no warning and sends no other request', async () => {
    await activate();
    server.mode = 'hang';
    const { manifestCount } = server;
    await waitUntil(() => server.manifestCount > manifestCount);
    stopBackgroundRefresh();
    const { length } = server.requests;
    await Bun.sleep(100);
    expect(server.requests).toHaveLength(length);
    expect(warnings()).toEqual([]);
  });

  test('refreshBeforeRead() works for a command without a refresh, and never throws', async () => {
    await activate('run-prompt');
    expect(server.requests).toEqual([]);
    await refreshBeforeRead();
    expect(localDetails()).toBe('First text');

    server.stopServer();
    await refreshBeforeRead();
    expect(warnings()).toHaveLength(1);
  });

  test('only the manifest has the short time limit', async () => {
    server.beforeRequest = async (action) => {
      if (action === 'plan-snapshots') await Bun.sleep(400);
    };
    await activate('show', { manifestTimeoutMs: 200, refreshIntervalMs: 60_000 });
    expect(localDetails()).toBe('First text');
  });

  describe('pending results', () => {
    let jobUuid: string;

    /** Makes a pending job on this host, without the server. */
    async function addPendingJob(): Promise<void> {
      await activate('run-prompt');
      const db = getDatabase();
      jobUuid = getJobById(db, recordJobStart(db, { jobType: 'agent' }))!.uuid;
    }

    function isPending(): boolean {
      return listPendingResults(getDatabase()).length > 0;
    }

    function resultRequests(): number {
      return server.requests.filter((action) => action === 'result-write').length;
    }

    beforeEach(addPendingJob);

    test('the start of a command sends them, but does not wait', async () => {
      let answer = (): void => undefined;
      server.beforeRequest = (action) =>
        action === 'result-write' ? new Promise<void>((resolve) => (answer = resolve)) : undefined;
      await activate('show', { refreshIntervalMs: 60_000 });
      expect(isPending()).toBe(true);
      await waitUntil(() => resultRequests() === 1);
      answer();
      await waitUntil(() => !isPending());
      expect(getJobByUuid(server.db, jobUuid)).not.toBeNull();
    });

    test('each background refresh sends them', async () => {
      await activate();
      await waitUntil(() => !isPending());
      server.mode = 'down';
      recordJobStart(getDatabase(), { jobType: 'proof' });
      await waitUntil(() => warnings().length > 0);
      expect(isPending()).toBe(true);
      server.mode = 'normal';
      await waitUntil(() => !isPending());
      expect(warnings()).toHaveLength(1);
    });

    test('the end of a short command lets the send finish', async () => {
      server.beforeRequest = (action) => (action === 'result-write' ? Bun.sleep(150) : undefined);
      await activate('show', { refreshIntervalMs: 60_000 });
      await finishBackgroundRefresh();
      expect(isPending()).toBe(false);
    });

    test('the end of a command stops a slow send, and the entry stays', async () => {
      server.beforeRequest = (action) => {
        if (action === 'result-write') server.mode = 'hang';
      };
      await activate('show', { refreshIntervalMs: 60_000 });
      const start = performance.now();
      await finishBackgroundRefresh(100);
      expect(performance.now() - start).toBeLessThan(1000);
      expect(listPendingResults(getDatabase())).toMatchObject([
        { record_uuid: jobUuid, last_error: null },
      ]);
      expect(warnings()).toEqual([]);
    });

    test('a command without a refresh sends nothing', async () => {
      await finishBackgroundRefresh();
      expect(server.requests).toEqual([]);
      expect(isPending()).toBe(true);
    });

    // AS-4: the second command. It uses the real CLI, with its short run time.
    test('a short CLI command sends them, with only its own output on stdout', async () => {
      // The request takes longer than the command.
      server.beforeRequest = (action) => (action === 'result-write' ? Bun.sleep(500) : undefined);
      const child = Bun.spawn(
        [process.execPath, path.join(import.meta.dirname, '../tim.ts'), 'list', '--all'],
        {
          stdout: 'pipe',
          stderr: 'pipe',
          cwd: process.cwd(),
          env: {
            ...process.env,
            // The child must open the database of this test.
            TIM_DATABASE_FILENAME: path.basename(getDatabase().filename),
            // Without this, a process that a test starts writes no console output.
            TEST_ALLOW_CONSOLE: 'true',
          },
        }
      );
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: '' });
      expect(stdout).toContain('Plan 1');
      expect(stdout).not.toContain(jobUuid);
      expect(isPending()).toBe(false);
      expect(getJobByUuid(server.db, jobUuid)).toMatchObject({ host_id: 'laptop' });
    });
  });

  test('a request in progress does not keep the process alive', async () => {
    const script = path.join(tempDir, 'command.ts');
    await fs.writeFile(
      script,
      `import { activatePlanServer, stopBackgroundRefresh } from ${JSON.stringify(path.join(import.meta.dirname, 'activation.ts'))};
await activatePlanServer('show', { refreshIntervalMs: 20 });
console.log('ready');
await Bun.sleep(300);
stopBackgroundRefresh();
console.log('done');
`
    );
    const child = Bun.spawn([process.execPath, script], { stdout: 'pipe', stderr: 'pipe' });
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let output = '';
    let doneAt = 0;
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      output += decoder.decode(chunk.value);
      if (output.includes('ready')) server.mode = 'hang';
      if (output.includes('done')) doneAt ||= performance.now();
    }
    expect(await child.exited).toBe(0);
    expect(output).toBe('ready\ndone\n');
    // The time limit of the request is 5 seconds.
    expect(performance.now() - doneAt).toBeLessThan(2000);
    expect(await new Response(child.stderr).text()).toBe('');
  });
});
