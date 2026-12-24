/**
 * A fake managed machine for tests: a Sprite of `FakeSprites` whose commands run as real processes
 * with their own HOME and a restricted PATH, so that they cannot use the programs of this machine.
 */
import { $ } from 'bun';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { FAKE_ORGANIZATION, FAKE_TOKEN, FakeSprites } from './fake_sprites.test-helpers.js';
import { SpritesAdapter } from './sprites_adapter.js';
import { SpritesClient } from './sprites_client.js';

const TIM_SOURCE = path.resolve('src/tim/tim.ts');

/** The basic programs of a machine. */
const BASIC_TOOLS = [
  'bash',
  'cat',
  'chmod',
  'curl',
  'dirname',
  'env',
  'find',
  'grep',
  'gzip',
  'head',
  'install',
  'ln',
  'ls',
  'mkdir',
  'mktemp',
  'mv',
  'rm',
  'sed',
  'setsid',
  'sh',
  'sha256sum',
  'sleep',
  'tail',
  'tar',
  'touch',
  'tr',
  'uname',
  'unzip',
  'wc',
];

export async function writeExecutable(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, { mode: 0o755 });
}

const FAKE_GH = `#!/bin/sh
echo "gh version 0"
`;

const FAKE_CLAUDE = `#!/bin/sh
case "$1 $2" in
  "auth status")
    if [ -n "$CLAUDE_CODE_OAUTH_TOKEN$ANTHROPIC_API_KEY" ]; then exit 0; fi
    echo "not logged in" >&2
    exit 1 ;;
esac
echo "claude 0"
`;

/** `refuse-login` in FAKE_DIR makes the status check fail, with the key in its output. */
const FAKE_CODEX = `#!/bin/sh
case "$1 $2" in
  "login status")
    if [ -e "$FAKE_DIR/refuse-login" ]; then cat "$HOME/.codex/auth.json" >&2; exit 1; fi
    [ -f "$HOME/.codex/auth.json" ] || { echo "Not logged in" >&2; exit 1; } ;;
  "login --with-api-key")
    mkdir -p "$HOME/.codex"
    { printf 'key:'; cat; } >"$HOME/.codex/auth.json" ;;
  *) echo "codex 0" ;;
esac
`;

export interface ManagedGuest {
  directory: string;
  home: string;
  /** The place of the programs that root installs. */
  binDir: string;
  /** A directory for the state of fake programs. */
  fakeDir: string;
  /** The installed tim: the real CLI from source. */
  executable: string;
  env: Record<string, string>;
  db: Database;
  projectId: number;
  sprites: FakeSprites;
  adapter: SpritesAdapter;
  machineId: string;
  resourceName: string;
  /** Adds programs of this machine to the guest. */
  link: (...tools: string[]) => Promise<void>;
  /** Adds the programs that provisioning would install, as fakes. */
  installFakeTools: () => Promise<void>;
  stop: () => Promise<void>;
}

export async function createManagedGuest(
  repositoryId: string = 'github.com__owner__repo',
  remoteUrl: string = 'https://github.com/owner/repo.git'
): Promise<ManagedGuest> {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-guest-')));
  const [home, binDir, toolsDir, fakeDir, tmpDir] = await Promise.all(
    ['home', 'bin', 'tools', 'fake', 'tmp'].map(async (name) => {
      const created = path.join(directory, name);
      await fs.mkdir(created);
      return created;
    })
  );
  const link = async (...tools: string[]): Promise<void> => {
    for (const tool of tools) {
      await fs.symlink(Bun.which(tool)!, path.join(toolsDir, tool));
    }
  };
  await link(...BASIC_TOOLS);

  const executable = path.join(directory, 'tim');
  await writeExecutable(
    executable,
    `#!/bin/sh\nexec '${Bun.which('bun')}' run '${TIM_SOURCE}' "$@"\n`
  );
  await fs.mkdir(path.join(home, '.local/bin'), { recursive: true });
  await fs.symlink(executable, path.join(home, '.local/bin/tim'));

  const env = {
    HOME: home,
    PATH: `${binDir}:${toolsDir}`,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local/state'),
    TMPDIR: tmpDir,
    FAKE_DIR: fakeDir,
  };

  const db = openDatabase(':memory:');
  const projectId = getOrCreateProject(db, repositoryId, { origin: 'created', remoteUrl }).id;
  const sprites = new FakeSprites();
  const adapter = new SpritesAdapter({
    db,
    ownerId: 'server',
    organization: FAKE_ORGANIZATION,
    client: new SpritesClient({ token: FAKE_TOKEN, baseUrl: sprites.url }),
  });
  const { id, resource_name } = adapter.registerMachine(projectId);
  await adapter.createMachine(id);
  sprites.sprites.get(resource_name)!.env = env;

  return {
    directory,
    home,
    binDir,
    fakeDir,
    executable,
    env,
    db,
    projectId,
    sprites,
    adapter,
    machineId: id,
    resourceName: resource_name,
    link,
    installFakeTools: async () => {
      await link('git', 'bun');
      await writeExecutable(path.join(binDir, 'gh'), FAKE_GH);
      await writeExecutable(path.join(home, '.local/bin/claude'), FAKE_CLAUDE);
      await writeExecutable(path.join(home, '.local/bin/codex'), FAKE_CODEX);
    },
    stop: async () => {
      await sprites.stop();
      db.close(false);
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}

/** Writes the runner settings of a managed machine, as `tim runner configure --managed` does. */
export async function writeGuestRunnerConfig(
  guest: ManagedGuest,
  runner: { serverUrl: string; hostId: string; token: string }
): Promise<void> {
  const file = path.join(guest.home, '.config/tim/config.yml');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    JSON.stringify({ runner: { ...runner, name: runner.hostId, managed: true } })
  );
}

export const FAKE_TAILNET_TAG = 'tag:tim-runner';

/** Keeps its state in FAKE_TS_DIR. */
export const FAKE_TAILSCALED = `#!/bin/sh
env >"$FAKE_TS_DIR/daemon-env"
echo $$ >"$FAKE_TS_DIR/daemon.pid"
exec sleep 600
`;

/** `refuse-up` in FAKE_TS_DIR makes the join fail, with the key in its output. */
export const FAKE_TAILSCALE = `#!/bin/sh
shift
command=$1
shift
kill -0 "$(cat "$FAKE_TS_DIR/daemon.pid" 2>/dev/null)" 2>/dev/null || exit 1
case $command in
  status)
    cat "$FAKE_TS_DIR/status.json" 2>/dev/null || echo '{"BackendState":"NeedsLogin"}' ;;
  up)
    echo "$*" >>"$FAKE_TS_DIR/up-args"
    for argument; do
      case $argument in --auth-key=file:*) key=$(cat "\${argument#--auth-key=file:}") ;; esac
    done
    echo "$key" >>"$FAKE_TS_DIR/keys"
    if [ -e "$FAKE_TS_DIR/refuse-up" ]; then echo "invalid key: $key" >&2; exit 1; fi
    echo '{"BackendState":"Running","Self":{"Online":true,"Tags":["${FAKE_TAILNET_TAG}"]}}' >"$FAKE_TS_DIR/status.json" ;;
esac
`;

export interface FakeOrigin {
  /** The clone that pushes to origin. */
  author: string;
  /** Commits the files and pushes them to a branch of origin. */
  push: (files: Record<string, string>, branch?: string) => Promise<void>;
}

/**
 * A bare origin with a `main` branch for a `git@example.test:owner/repo.git` remote. A fake SSH
 * transport gives real Git transport with a remote that is not a server path.
 */
export async function createFakeOrigin(guest: ManagedGuest): Promise<FakeOrigin> {
  const remotes = path.join(guest.directory, 'remotes');
  const origin = path.join(remotes, 'owner/repo.git');
  const author = path.join(guest.directory, 'author');
  const git = (...args: string[]): Promise<unknown> =>
    $`git -c user.name=Test -c user.email=test@example.test ${args}`.cwd(author).quiet();
  await $`git init --bare --initial-branch=main ${origin}`.quiet();
  await $`git clone ${origin} ${author}`.quiet();
  await git('checkout', '-b', 'main');
  await writeExecutable(
    path.join(guest.binDir, 'fake-ssh'),
    `#!/bin/sh\nfor last; do :; done\ncd '${remotes}' && eval "git \${last#git-}"\n`
  );
  await fs.writeFile(
    path.join(guest.home, '.gitconfig'),
    `[core]\n\tsshCommand = ${guest.binDir}/fake-ssh\n[ssh]\n\tvariant = simple\n`
  );
  return {
    author,
    push: async (files, branch = 'main') => {
      for (const [name, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(author, name)), { recursive: true });
        await fs.writeFile(path.join(author, name), content);
      }
      await git('add', '-A');
      await git('commit', '-m', 'change', '--allow-empty');
      await git('push', 'origin', `HEAD:${branch}`);
    },
  };
}
