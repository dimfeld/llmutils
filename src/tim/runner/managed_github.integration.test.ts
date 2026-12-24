import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { upsertAppInstallation } from '$common/github/app_auth.js';
import { FakeGitHub } from '#lib/test-utils/fake_github.js';
import { createBareRepository } from '#lib/test-utils/git_remote.js';
import { RunnerTestServer } from '#lib/test-utils/runner_connection.js';
import { openDatabase } from '$tim/db/database.js';
import { createManagedMachine, linkManagedMachineHost } from '$tim/db/managed_machine.js';
import { getOrCreateProject } from '$tim/db/project.js';

const TIM_SOURCE = path.resolve('src/tim/tim.ts');
const BUN = Bun.which('bun')!;
const PERSONAL_TOKENS = {
  GITHUB_TOKEN: 'ghp_personal_github_token',
  GH_TOKEN: 'ghp_personal_gh_token',
  GH_ENTERPRISE_TOKEN: 'ghp_personal_enterprise_token',
};
/** A little more than the time that a process keeps a token. */
const SHORT_LIFETIME_MS = 5 * 60_000 + 3_000;

/** Reads an issue and creates a PR with GH_TOKEN. It also records what it received. */
const FAKE_GH = `#!${BUN}
const args = process.argv.slice(2);
await Bun.write(process.env.FAKE_GH_LOG, JSON.stringify({
  args,
  tokens: Object.keys(process.env).filter((name) => /^(GH|GITHUB).*TOKEN$/.test(name)).sort(),
}));
if (args[0] === 'exit') process.exit(Number(args[1]));
if (args[0] === 'kill') { process.kill(process.pid, args[1]); await Bun.sleep(5000); }
const api = async (route, init = {}) => {
  const response = await fetch('https://api.github.com/repos/acme/app' + route, {
    ...init,
    headers: { Authorization: 'token ' + process.env.GH_TOKEN },
  });
  if (!response.ok) { console.error('HTTP ' + response.status); process.exit(1); }
  return response.json();
};
if (args[0] === 'issue') console.log((await api('/issues/1')).title);
if (args[0] === 'pr' && args[1] === 'create') {
  const body = { title: args[3], head: args[5], base: 'main' };
  console.log((await api('/pulls', { method: 'POST', body: JSON.stringify(body) })).number);
}
`;

/** A long-lived tim process: it reads the open PRs for each line of its input. */
const PR_READER = `
import { activatePlanServer } from '${path.resolve('src/tim/plan_server/activation.ts')}';
import { fetchOpenPullRequests } from '${path.resolve('src/common/github/pull_requests.ts')}';
await activatePlanServer('runner');
for await (const _line of console) {
  const pulls = await fetchOpenPullRequests('acme', 'app');
  console.log(JSON.stringify(pulls.map((pull) => pull.title)));
}
process.exit(0);
`;

interface CommandResult {
  exitCode: number;
  signal: string | null;
  stdout: string;
  stderr: string;
}

describe.skipIf(process.platform !== 'linux')(
  'GitHub access of a managed machine',
  { timeout: 90_000 },
  () => {
    let directory: string;
    let home: string;
    let fakeBin: string;
    let checkout: string;
    let env: Record<string, string>;
    let db: Database;
    let server: RunnerTestServer;
    let github: FakeGitHub;
    let hostToken: string;
    let mintedTokens: string[];
    let tokenLifetimeMs: number;
    /** All output of guest programs, for the check that no token is printed. */
    let outputs: string[];
    let appNumber = 0;
    const savedEnv: Record<string, string | undefined> = {};

    async function run(
      argv: string[],
      {
        cwd = directory,
        input,
        extraEnv,
      }: { cwd?: string; input?: string; extraEnv?: Record<string, string> } = {}
    ): Promise<CommandResult> {
      const child = Bun.spawn(argv, {
        cwd,
        env: { ...env, ...extraEnv },
        stdin: new TextEncoder().encode(input ?? ''),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      outputs.push(stdout, stderr);
      return { exitCode, signal: child.signalCode, stdout, stderr };
    }

    async function succeed(
      argv: string[],
      options: Parameters<typeof run>[1] = {}
    ): Promise<string> {
      const result = await run(argv, options);
      expect(result.exitCode, `${argv.join(' ')}: ${result.stderr}`).toBe(0);
      return result.stdout.trim();
    }

    const tim = (...args: string[]): string[] => [path.join(home, '.local/bin/tim'), ...args];
    const launcher = (): string => path.join(home, '.local/share/tim-runner/bin/gh');
    const git = (...args: string[]): Promise<string> =>
      succeed(['git', ...args], { cwd: checkout });
    const ghLog = async (): Promise<{ args: string[]; tokens: string[] }> =>
      JSON.parse(await fs.readFile(env.FAKE_GH_LOG, 'utf8'));

    async function commitFile(name: string): Promise<void> {
      await fs.writeFile(path.join(checkout, name), `${name}\n`);
      await git('add', name);
      await git('-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-m', name);
    }

    function configure(...flags: string[]): Promise<string> {
      return succeed(
        tim(
          'runner',
          'configure',
          '--server',
          server.url,
          '--host-id',
          'machine',
          '--name',
          'machine',
          ...flags
        ),
        { extraEnv: { TIM_RUNNER_TOKEN: hostToken } }
      );
    }

    async function readGuestFiles(root: string): Promise<string> {
      let content = '';
      for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        content += await fs.readFile(path.join(entry.parentPath, entry.name), 'latin1');
      }
      return content;
    }

    beforeEach(async () => {
      directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-github-'));
      home = path.join(directory, "guest's home");
      fakeBin = path.join(directory, 'fake-bin');
      await fs.mkdir(path.join(home, '.local/bin'), { recursive: true });
      await fs.mkdir(fakeBin);
      await fs.writeFile(
        path.join(home, '.local/bin/tim'),
        `#!/bin/sh\nexec '${BUN}' run '${TIM_SOURCE}' "$@"\n`,
        { mode: 0o755 }
      );
      await fs.writeFile(path.join(fakeBin, 'gh'), FAKE_GH, { mode: 0o755 });

      const remote = await createBareRepository(directory, 'app');
      const repositories = path.join(directory, 'repositories');
      await fs.mkdir(path.join(repositories, 'acme'), { recursive: true });
      await fs.rename(remote, path.join(repositories, 'acme/app.git'));
      github = await FakeGitHub.start(directory, repositories);

      const appId = `guest-app-${++appNumber}`;
      for (const [name, value] of [
        ['TIM_GITHUB_APP_ID', appId],
        ['TIM_GITHUB_APP_PRIVATE_KEY', 'private-key'],
      ]) {
        savedEnv[name] = process.env[name];
        process.env[name] = value;
      }
      db = openDatabase(':memory:');
      const projectId = getOrCreateProject(db, 'github.com__acme__app', { origin: 'created' }).id;
      upsertAppInstallation({ appId, installationId: 5, account: 'acme' }, db);
      mintedTokens = [];
      outputs = [];
      tokenLifetimeMs = 60 * 60_000;
      server = new RunnerTestServer(db, {
        mintRepositoryToken: async () => {
          const token = `ghs_installation_token_${mintedTokens.length + 1}`;
          mintedTokens.push(token);
          github.acceptToken(token);
          return { token, expiresAt: new Date(Date.now() + tokenLifetimeMs).toISOString() };
        },
      });
      hostToken = server.addHost('machine');
      const machine = createManagedMachine(db, {
        provider: 'sprites',
        resourceName: 'machine',
        ownerId: 'server',
        projectId,
      });
      linkManagedMachineHost(db, machine.id, 'machine');

      env = {
        ...PERSONAL_TOKENS,
        HOME: home,
        PATH: `${fakeBin}:${path.dirname(BUN)}:/usr/bin:/bin`,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_DATA_HOME: path.join(home, '.local/share'),
        XDG_CACHE_HOME: path.join(home, '.cache'),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_SSL_CAINFO: github.certificatePath,
        NODE_EXTRA_CA_CERTS: github.certificatePath,
        HTTPS_PROXY: github.proxyUrl,
        https_proxy: github.proxyUrl,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        FAKE_GH_LOG: path.join(directory, 'gh-log.json'),
      };
      checkout = path.join(home, 'app');
    });

    afterEach(async () => {
      server.stop();
      await github.stop();
      db.close(false);
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await fs.rm(directory, { recursive: true, force: true });
    });

    test('setup is repeatable, keeps other settings, and works in a login shell', async () => {
      // /etc/profile replaces PATH, so the user settings add the test programs again.
      const profile = `export PATH="${fakeBin}:$PATH"\n`;
      await fs.writeFile(path.join(home, '.bash_profile'), profile);
      await fs.writeFile(
        path.join(home, '.gitconfig'),
        '[user]\n\tname = Kept\n[url "https://github.com/"]\n\tinsteadOf = gh:\n'
      );
      await configure('--managed');
      expect(JSON.parse(await succeed(tim('runner', 'check', '--json')))).toMatchObject({
        status: 'ok',
        managed: true,
      });

      await succeed(tim('runner', 'setup-github'));
      const files = ['.gitconfig', '.bash_profile'].map((name) => path.join(home, name));
      const read = (): Promise<string[]> =>
        Promise.all(files.map((file) => fs.readFile(file, 'utf8')));
      const first = await read();
      await succeed(tim('runner', 'setup-github'));
      expect(await read()).toEqual(first);

      expect(await succeed(['git', 'config', '--global', 'user.name'])).toBe('Kept');
      expect(
        await succeed([
          'git',
          'config',
          '--global',
          '--get-all',
          'url.https://github.com/.insteadOf',
        ])
      ).toBe('gh:\ngit@github.com:\nssh://git@github.com/');
      expect(first[1].startsWith(profile)).toBe(true);
      await expect(fs.stat(path.join(home, '.profile'))).rejects.toThrow('ENOENT');
      expect(await succeed(['bash', '-lc', 'command -v gh'])).toBe(launcher());
      expect(await succeed(['bash', '-lc', 'gh issue view 1'])).toBe('The issue');
    });

    test('git, gh and tim get a new token after the first token expires', async () => {
      tokenLifetimeMs = SHORT_LIFETIME_MS;
      await configure('--managed');
      await succeed(tim('runner', 'setup-github'));
      // A stored project remote can use SSH.
      await succeed(['git', 'clone', 'git@github.com:acme/app.git', checkout]);
      await commitFile('first.txt');
      await git('push', 'origin', 'HEAD:first');
      expect(await succeed([launcher(), 'issue', 'view', '1'], { cwd: checkout })).toBe(
        'The issue'
      );

      const script = path.join(directory, 'read_prs.ts');
      await fs.writeFile(script, PR_READER);
      const reader = Bun.spawn(
        [BUN, 'run', `--tsconfig-override=${path.resolve('tsconfig.json')}`, script],
        {
          cwd: directory,
          env,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        }
      );
      const lines = reader.stdout.getReader();
      const readPulls = async (): Promise<unknown> => {
        reader.stdin.write('read\n');
        await reader.stdin.flush();
        const { value, done } = await lines.read();
        if (done) throw new Error(await new Response(reader.stderr).text());
        const text = new TextDecoder().decode(value);
        outputs.push(text);
        return JSON.parse(text);
      };
      try {
        expect(await readPulls()).toEqual([]);
        const readerToken = github.requests.at(-1)!.token;
        const usedBefore = new Set(mintedTokens);

        github.expireTokens();
        await Bun.sleep(3_500);

        await commitFile('second.txt');
        await git('push', 'origin', 'HEAD:second');
        await git('fetch', 'origin');
        expect(await git('rev-parse', 'origin/second')).toBe(await git('rev-parse', 'HEAD'));
        await succeed([launcher(), 'pr', 'create', '--title', 'The change', '--head', 'second'], {
          cwd: checkout,
        });
        expect(await readPulls()).toEqual(['The change']);
        expect(github.requests.at(-1)!.token).not.toBe(readerToken);
        expect(usedBefore.has(github.requests.at(-1)!.token!)).toBe(false);
      } finally {
        reader.stdin.end();
        await reader.exited;
      }

      expect((await ghLog()).tokens).toEqual(['GH_TOKEN']);
      for (const request of github.requests) {
        expect(Object.values(PERSONAL_TOKENS)).not.toContain(request.token);
      }
      expect(new Set(github.connects)).toEqual(new Set(['github.com:443', 'api.github.com:443']));
      expect(await git('remote', 'get-url', 'origin')).not.toContain('ghs_');
      expect(await readGuestFiles(home)).not.toContain('ghs_installation_token');
      expect(outputs.join('')).not.toContain('ghs_installation_token');
    });

    test('the git helper gives a token only for the repository of the machine', async () => {
      await configure('--managed');
      await succeed(tim('runner', 'setup-github'));
      const get = (input: string): Promise<CommandResult> =>
        run(tim('runner', 'git-credential', 'get'), { input });

      const answer = await get('protocol=https\nhost=github.com\npath=Acme/App.git\n');
      expect(answer.stdout).toBe(`username=x-access-token\npassword=${mintedTokens[0]}\n`);
      for (const input of ['protocol=http\nhost=github.com\n', 'protocol=https\nhost=x.com\n']) {
        expect((await get(input)).stdout).toBe('');
      }
      const store = await run(tim('runner', 'git-credential', 'store'), { input: 'password=a\n' });
      expect(store).toMatchObject({ exitCode: 0, stdout: '' });

      const other = await run(['git', 'clone', 'https://github.com/acme/other.git', 'other'], {
        cwd: home,
      });
      expect(other.exitCode).not.toBe(0);
      expect(other.stderr).toContain('access to only acme/app, not to acme/other');
      expect(github.requests.every((request) => request.token === null)).toBe(true);
    });

    test('the gh launcher passes arguments, exit codes and signals to gh', async () => {
      await configure('--managed');
      await succeed(tim('runner', 'setup-github'));
      // The launcher is first on PATH and must not start itself.
      env.PATH = `${path.dirname(launcher())}:${env.PATH}`;

      for (const args of [
        ['--help'],
        ['--version'],
        ['-c', 'two words', '--debug', '--', '--config', ''],
      ]) {
        await succeed(['gh', ...args]);
        expect((await ghLog()).args).toEqual(args);
      }
      expect((await run(['gh', 'exit', '7'])).exitCode).toBe(7);
      expect((await run(['gh', 'kill', 'SIGTERM'])).signal).toBe('SIGTERM');
    });

    test('nothing uses a personal token or login when the server refuses', async () => {
      await configure('--managed');
      await succeed(tim('runner', 'setup-github'));
      db.prepare('UPDATE managed_machine SET project_id = NULL').run();

      const gh = await run([launcher(), 'issue', 'view', '1']);
      expect(gh.exitCode).toBe(1);
      expect(gh.stderr).toContain('has no project');
      await expect(fs.stat(env.FAKE_GH_LOG)).rejects.toThrow('ENOENT');

      const clone = await run(['git', 'clone', 'https://github.com/acme/app.git', checkout]);
      expect(clone.exitCode).not.toBe(0);
      expect(clone.stderr).toContain('has no project');
      expect(mintedTokens).toEqual([]);
      expect(github.requests.every((request) => request.token === null)).toBe(true);
    });

    test('the gh launcher says when gh is not installed', async () => {
      await configure('--managed');
      await succeed(tim('runner', 'setup-github'));
      env.PATH = `${path.dirname(BUN)}:${path.join(directory, 'empty')}`;

      const result = await run(tim('runner', 'gh', '--', 'issue', 'list'));
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('gh is not installed');
    });

    test('an ordinary remote host cannot use the managed commands', async () => {
      await configure();

      const setup = await run(tim('runner', 'setup-github'));
      expect(setup.exitCode).toBe(1);
      expect(setup.stderr).toContain('only on a managed machine');
      const helper = await run(tim('runner', 'git-credential', 'get'), {
        input: 'protocol=https\nhost=github.com\npath=acme/app.git\n',
      });
      expect(helper.stdout).toBe('quit=1\n');
      await expect(fs.stat(path.join(home, '.gitconfig'))).rejects.toThrow('ENOENT');
      expect(mintedTokens).toEqual([]);
    });
  }
);
