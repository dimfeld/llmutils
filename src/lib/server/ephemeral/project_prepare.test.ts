import { $ } from 'bun';
import type { Subprocess } from 'bun';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { RunnerTestServer, waitUntil } from '#lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { getManagedMachine, linkManagedMachineHost } from '$tim/db/managed_machine.js';
import { addLocationsFromReport, getProjectHostLocation } from '$tim/db/project_host_location.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { getWorkspaceLock } from '$tim/db/workspace_lock.js';
import {
  createManagedGuest,
  writeExecutable,
  writeGuestRunnerConfig,
  type ManagedGuest,
} from './managed_guest.test-helpers.js';
import {
  prepareManagedMachine,
  type PrepareManagedMachineInput,
  type PreparedProject,
} from './project_prepare.js';

const REPOSITORY_ID = 'example.test__owner__repo';
/** A fake SSH transport gives real Git transport with a remote that is not a server path. */
const REMOTE_URL = 'git@example.test:owner/repo.git';

let guest: ManagedGuest;
let server: RunnerTestServer;
let runner: Subprocess;
/** The bare origin, and a clone that pushes changes to it. */
let origin: string;
let author: string;

const git = (...args: string[]): Promise<unknown> =>
  $`git -c user.name=Test -c user.email=test@example.test ${args}`.cwd(author).quiet();

async function push(files: Record<string, string>, branch: string = 'main'): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(author, name)), { recursive: true });
    await fs.writeFile(path.join(author, name), content);
  }
  await git('add', '-A');
  await git('commit', '-m', 'change', '--allow-empty');
  await git('push', 'origin', `HEAD:${branch}`);
}

const projectConfig = (script: string): Record<string, string> => ({
  '.tim/config/tim.yml': `managedMachineSetupScript: ${script}\n`,
});
/** Each run adds a line to a file of the guest home. */
const script = (label: string, extra: string = ''): string =>
  `echo "${label} $NPM_TOKEN $CLAUDE_CODE_OAUTH_TOKEN" >>"$HOME/runs"\necho output-of-script\n${extra}`;

const runs = async (): Promise<string[]> =>
  (await fs.readFile(path.join(guest.home, 'runs'), 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ')[0]);

function input(changes: Partial<PrepareManagedMachineInput> = {}): PrepareManagedMachineInput {
  return {
    db: guest.db,
    config: {
      managedMachines: {
        agents: { claudeCode: { oauthToken: { env: 'TEST_CLAUDE_TOKEN' } } },
        environment: { NPM_TOKEN: { env: 'TEST_NPM_TOKEN' } },
      },
    } as TimConfig,
    adapter: guest.adapter,
    deps: { hub: server.hub, client: server.client },
    machineId: guest.machineId,
    executablePath: guest.executable,
    executors: ['claude-code'],
    tools: { binDir: guest.binDir },
    ...changes,
  };
}

const prepare = (changes: Partial<PrepareManagedMachineInput> = {}): Promise<PreparedProject> =>
  prepareManagedMachine(input(changes));
const location = () => getProjectHostLocation(guest.db, guest.projectId, guest.resourceName);
const machine = () => getManagedMachine(guest.db, guest.machineId)!;

/** The fake provider runs the guest commands, and a real `tim runner` answers for the host. */
describe.skipIf(process.platform !== 'linux')('prepareManagedMachine', { timeout: 120_000 }, () => {
  beforeEach(async () => {
    vi.stubEnv('TEST_CLAUDE_TOKEN', 'claude-oauth-secret');
    vi.stubEnv('TEST_NPM_TOKEN', 'npm-secret-value');
    guest = await createManagedGuest(REPOSITORY_ID, REMOTE_URL);
    await guest.installFakeTools();

    const remotes = path.join(guest.directory, 'remotes');
    origin = path.join(remotes, 'owner/repo.git');
    author = path.join(guest.directory, 'author');
    await $`git init --bare --initial-branch=main ${origin}`.quiet();
    await $`git clone ${origin} ${author}`.quiet();
    await git('checkout', '-b', 'main');
    await push({ 'setup.sh': script('first'), ...projectConfig('setup.sh') });
    await writeExecutable(
      path.join(guest.binDir, 'fake-ssh'),
      `#!/bin/sh\nfor last; do :; done\ncd '${remotes}' && eval "git \${last#git-}"\n`
    );
    await fs.writeFile(
      path.join(guest.home, '.gitconfig'),
      `[core]\n\tsshCommand = ${guest.binDir}/fake-ssh\n[ssh]\n\tvariant = simple\n`
    );

    server = new RunnerTestServer(guest.db);
    const token = server.addHost(guest.resourceName);
    linkManagedMachineHost(guest.db, guest.machineId, guest.resourceName);
    await writeGuestRunnerConfig(guest, {
      serverUrl: server.url,
      hostId: guest.resourceName,
      token,
    });
    runner = Bun.spawn([guest.executable, 'runner'], {
      env: guest.env,
      cwd: guest.home,
      stdout: 'ignore',
      stderr: 'ignore',
    });
    await waitUntil(() => server.hub.isOnline(guest.resourceName), 30_000);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    runner.kill('SIGKILL');
    await runner.exited;
    server.stop();
    await guest.stop();
  });

  test('clones, runs the script once, and again after a change of its content or path', async () => {
    const [first, second] = await Promise.all([prepare(), prepare()]);
    expect(second).toBe(first);
    expect(first).toMatchObject({ baseBranch: 'main', ranSetupScript: true });
    expect(first.workspacePath).not.toBe(first.checkoutPath);
    expect(location()).toMatchObject({ state: 'ready', path: first.checkoutPath });
    expect(machine()).toMatchObject({ setup_script_path: 'setup.sh', last_error: null });
    expect(await fs.readFile(path.join(guest.home, 'runs'), 'utf8')).toBe(
      'first npm-secret-value \n'
    );

    const unchanged = await prepare();
    expect(unchanged).toMatchObject({ workspacePath: first.workspacePath, ranSetupScript: false });

    const hash = machine().setup_script_hash;
    await push({ 'setup.sh': script('second') });
    expect((await prepare()).ranSetupScript).toBe(true);
    expect(machine().setup_script_hash).not.toBe(hash);

    await push({ 'scripts/other.sh': script('third'), ...projectConfig('scripts/other.sh') });
    expect((await prepare()).ranSetupScript).toBe(true);
    expect(machine().setup_script_path).toBe('scripts/other.sh');
    expect(await runs()).toEqual(['first', 'second', 'third']);

    // Without a script, the record is removed.
    await push({ '.tim/config/tim.yml': '{}\n' });
    expect((await prepare()).ranSetupScript).toBe(false);
    expect(machine()).toMatchObject({ setup_script_path: null, setup_script_hash: null });

    const guestDb = openDatabase(path.join(guest.env.XDG_CONFIG_HOME, 'tim/tim.db'));
    const workspace = guestDb
      .prepare<{ id: number }, [string]>('SELECT id FROM workspace WHERE workspace_path = ?')
      .get(first.workspacePath)!;
    expect(getWorkspaceLock(guestDb, workspace.id)).toBeNull();
    guestDb.close(false);
  });

  test('a failed script leaves the project not ready, and a retry runs it again', async () => {
    await prepare();
    await push({
      'setup.sh': script(
        'broken',
        'echo "token $NPM_TOKEN"\n[ -f "$HOME/dependency" ] || exit 7\n'
      ),
    });

    const error = await prepare().catch((error: Error) => error.message);
    expect(error).toContain('The setup script failed with exit code 7');
    expect(error).toContain('output-of-script\ntoken [redacted]');
    expect(location()).toMatchObject({ state: 'failed' });
    expect(location()!.path).not.toBe('');
    expect(machine()).toMatchObject({ setup_script_path: null, setup_script_hash: null });
    expect(`${machine().last_error} ${location()!.error}`).not.toContain('npm-secret-value');

    // A report of the runner does not make the location ready, also with a primary workspace.
    recordWorkspace(guest.db, {
      projectId: guest.projectId,
      workspacePath: location()!.path,
      workspaceType: 'primary',
    });
    addLocationsFromReport(guest.db, guest.resourceName, {
      workspaces: [
        {
          repositoryId: REPOSITORY_ID,
          path: location()!.path,
          name: null,
          branch: null,
          workspaceType: 1,
          locked: false,
          disabled: false,
        },
      ],
    });
    expect(location()).toMatchObject({ state: 'failed' });

    await fs.writeFile(path.join(guest.home, 'dependency'), '');
    expect((await prepare()).ranSetupScript).toBe(true);
    expect(location()).toMatchObject({ state: 'ready', error: null });
    expect(machine().last_error).toBeNull();
  });

  test('a failure before the script keeps the record, and a missing base is an error', async () => {
    await prepare();
    const record = machine().setup_script_hash;

    await expect(prepare({ baseBranch: 'not-pushed' })).rejects.toThrow(
      'The base branch "not-pushed" is not on origin. Push it'
    );
    expect(location()).toMatchObject({ state: 'failed' });
    expect(machine().setup_script_hash).toBe(record);

    await push({ 'setup.sh': script('on-branch') }, 'feature');
    expect(await prepare({ baseBranch: 'feature' })).toMatchObject({
      baseBranch: 'feature',
      ranSetupScript: true,
    });
  });

  test('runs an unchanged script in a workspace that an earlier failure left unprepared', async () => {
    const first = await prepare();
    const record = machine().setup_script_hash;
    await fs.rm(first.workspacePath, { recursive: true });
    await push(projectConfig('missing.sh'));
    await expect(prepare()).rejects.toThrow('does not exist');
    expect(machine().setup_script_hash).toBe(record);

    await push(projectConfig('setup.sh'));
    const retried = await prepare();
    expect(retried.workspacePath).not.toBe(first.workspacePath);
    expect(retried.ranSetupScript).toBe(true);
    expect((await prepare()).ranSetupScript).toBe(false);
    expect(await runs()).toEqual(['first', 'first']);
  });

  test.each(['../outside.sh', 'link.sh', 'missing.sh'])(
    'refuses the script path %s',
    async (configured) => {
      await writeExecutable(path.join(guest.directory, 'outside.sh'), '#!/bin/sh\n');
      await fs.symlink(path.join(guest.directory, 'outside.sh'), path.join(author, 'link.sh'));
      await push(projectConfig(configured));

      await expect(prepare()).rejects.toThrow(/managedMachineSetupScript|repository/);
      expect(location()).toMatchObject({ state: 'failed' });
      expect(await runs()).toEqual([]);
    }
  );

  test('refuses a different repository at the location, and does not change it', async () => {
    const { checkoutPath } = await prepare();
    await $`git remote set-url origin git@example.test:owner/other.git`.cwd(checkoutPath).quiet();

    await expect(prepare()).rejects.toThrow('is a different repository');
    expect(location()).toMatchObject({ state: 'failed', path: checkoutPath });
    await fs.access(path.join(checkoutPath, 'setup.sh'));
  });

  test('uses jj in the checkout when the server project uses jj', async () => {
    await guest.link('jj');
    const primary = path.join(guest.directory, 'primary');
    await fs.mkdir(path.join(primary, '.jj'), { recursive: true });
    recordWorkspace(guest.db, {
      projectId: guest.projectId,
      workspacePath: primary,
      workspaceType: 'primary',
    });

    const first = await prepare();
    await fs.access(path.join(first.checkoutPath, '.jj'));
    await fs.access(path.join(first.workspacePath, '.jj'));

    await push({ 'setup.sh': script('second') });
    expect(await prepare()).toMatchObject({
      workspacePath: first.workspacePath,
      ranSetupScript: true,
    });
    expect(await runs()).toEqual(['first', 'second']);
  });

  test('refuses a project that a new machine cannot clone, before a guest action', async () => {
    const before = guest.sprites.requests.length;
    for (const remote of [null, '/srv/repo.git', 'file:///srv/repo.git']) {
      guest.db
        .prepare('UPDATE project SET remote_url = ? WHERE id = ?')
        .run(remote, guest.projectId);
      await expect(prepare()).rejects.toThrow('cannot clone it');
    }
    expect(guest.sprites.requests).toHaveLength(before);
    expect(location()).toBeNull();
  });
});
