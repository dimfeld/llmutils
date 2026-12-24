import { $ } from 'bun';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  createManagedGuest,
  writeExecutable,
  writeGuestRunnerConfig,
  type ManagedGuest,
} from './managed_guest.test-helpers.js';
import { provisionTools, type PinnedTool, type ToolOptions } from './tool_install.js';

/** The fake releases and installers. */
let downloads: ReturnType<typeof Bun.serve>;
let requests: string[];
let files: Map<string, Uint8Array<ArrayBuffer>>;
let guest: ManagedGuest;

const CLAUDE_INSTALLER = `echo "#!/bin/sh
echo claude $1" >"$HOME/.local/bin/claude"
chmod 755 "$HOME/.local/bin/claude"
`;

/** The real installer can also add a PATH block to the login profile. */
const CODEX_INSTALLER = `[ "$CODEX_NON_INTERACTIVE" = 1 ] || exit 1
printf '#!/bin/sh\\necho codex\\n' >"$HOME/.local/bin/codex"
chmod 755 "$HOME/.local/bin/codex"
echo 'export PATH="$HOME/.local/bin:$PATH"' >>"$HOME/.profile"
`;

async function archive(tool: string): Promise<PinnedTool> {
  const source = path.join(guest.directory, `release-${tool}`);
  await writeExecutable(path.join(source, 'nested', tool), `#!/bin/sh\necho "${tool} 1"\n`);
  const file = path.join(guest.directory, `${tool}.tar.gz`);
  await $`tar -czf ${file} -C ${source} nested`.quiet();
  const content = await Bun.file(file).bytes();
  files.set(`/${tool}.tar.gz`, content);
  const pinned = {
    url: `http://localhost:${downloads.port}/${tool}.tar.gz`,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
  return { amd64: pinned, arm64: pinned };
}

async function options(): Promise<ToolOptions> {
  const url = `http://localhost:${downloads.port}`;
  return {
    binDir: guest.binDir,
    releases: { gh: await archive('gh'), jj: await archive('jj'), bun: await archive('bun') },
    installers: { claude: `${url}/claude.sh`, codex: `${url}/codex.sh` },
  };
}

const provision = (tools: ToolOptions, jj = true): Promise<void> =>
  provisionTools(guest.adapter, guest.machineId, {
    ...tools,
    executablePath: guest.executable,
    jj,
  });

describe.skipIf(process.platform !== 'linux')('provisionTools', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    requests = [];
    files = new Map([
      ['/claude.sh', new TextEncoder().encode(CLAUDE_INSTALLER)],
      ['/codex.sh', new TextEncoder().encode(CODEX_INSTALLER)],
    ]);
    downloads = Bun.serve({
      port: 0,
      fetch: (request) => {
        const { pathname } = new URL(request.url);
        requests.push(pathname);
        const content = files.get(pathname);
        return content ? new Response(content) : new Response('missing', { status: 404 });
      },
    });
    guest = await createManagedGuest();
    await writeGuestRunnerConfig(guest, {
      serverUrl: 'ws://127.0.0.1:1',
      hostId: guest.resourceName,
      token: 'timh_test',
    });
    // Root installs git with apt-get.
    await writeExecutable(
      path.join(guest.binDir, 'apt-get'),
      `#!/bin/sh
echo "$*" >>"$FAKE_DIR/apt"
case "$*" in *" install "* | install*) ln -sf '${Bun.which('git')}' '${guest.binDir}/git' ;; esac
`
    );
  });

  afterEach(async () => {
    await guest.stop();
    await downloads.stop(true);
  });

  test('installs the missing programs, and gh uses the launcher in a login shell', async () => {
    const tools = await options();
    await provision(tools);

    expect(requests.toSorted()).toEqual([
      '/bun.tar.gz',
      '/claude.sh',
      '/codex.sh',
      '/gh.tar.gz',
      '/jj.tar.gz',
    ]);
    expect(await fs.readFile(path.join(guest.fakeDir, 'apt'), 'utf8')).toContain(
      'install -y -qq --no-install-recommends git'
    );
    expect((await fs.readdir(guest.binDir)).toSorted()).toEqual([
      'apt-get',
      'bun',
      'gh',
      'git',
      'jj',
    ]);
    const shell = await guest.adapter.runCommand(guest.machineId, {
      argv: ['bash', '-lc', 'command -v gh'],
    });
    expect(shell.stdout.trim()).toBe(path.join(guest.home, '.local/share/tim-runner/bin/gh'));

    // A repeated run installs nothing.
    requests.length = 0;
    await provision(tools);
    expect(requests).toEqual([]);
  });

  test('installs jj only when the project needs it', async () => {
    await guest.installFakeTools();

    await provision(await options(), false);

    expect(requests).toEqual([]);
  });

  test('a failed installer names the program', async () => {
    await guest.installFakeTools();
    await fs.rm(path.join(guest.home, '.local/bin/claude'));
    files.delete('/claude.sh');

    await expect(provision(await options(), false)).rejects.toThrow('tim could not install claude');
  });

  test('refuses a download with the wrong checksum', async () => {
    await guest.installFakeTools();
    const tools = await options();
    files.set('/jj.tar.gz', new TextEncoder().encode('changed'));

    await expect(provision(tools)).rejects.toThrow(
      /tim could not install jj[\s\S]*The download has the wrong checksum/
    );
  });

  test('names a program that does not start', async () => {
    await guest.installFakeTools();
    await writeExecutable(path.join(guest.binDir, 'gh'), '#!/bin/sh\nexit 3\n');

    await expect(provision(await options(), false)).rejects.toThrow(
      'gh does not start on the machine (exit code 3)'
    );
  });
});
