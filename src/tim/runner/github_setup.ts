// Configures git, gh and the login shell of a managed machine. Repeated runs change nothing.
// See `docs/runner.md`.

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

import { ghLauncherPath } from './managed_github.js';

const execFileAsync = promisify(execFile);

const PATH_BLOCK_START = '# >>> tim managed machine >>>';
const PATH_BLOCK_END = '# <<< tim managed machine <<<';

/** Stored project remotes can use SSH, and a managed machine has no SSH key. */
const SSH_PREFIXES = ['git@github.com:', 'ssh://git@github.com/'];

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

async function gitConfig(...args: string[]): Promise<void> {
  await execFileAsync('git', ['config', '--global', ...args]);
}

/** Removes all values of a key. A missing key is not an error. */
async function unsetAll(key: string): Promise<void> {
  try {
    await gitConfig('--unset-all', key);
  } catch (err) {
    // Git exits with 5 when the key does not exist.
    if ((err as { code?: unknown }).code !== 5) throw err;
  }
}

async function configureGit(timPath: string): Promise<void> {
  const helperKey = 'credential.https://github.com.helper';
  // Before the helpers, so that a repeated run keeps the order of the lines.
  await gitConfig('credential.https://github.com.useHttpPath', 'true');
  await unsetAll(helperKey);
  // The empty value removes the helpers that git read before, for example of the system config.
  await gitConfig('--add', helperKey, '');
  await gitConfig('--add', helperKey, `!${quote(timPath)} runner git-credential`);
  for (const prefix of SSH_PREFIXES) {
    await gitConfig(
      '--fixed-value',
      '--replace-all',
      'url.https://github.com/.insteadOf',
      prefix,
      prefix
    );
  }
}

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** The file that a bash login shell reads. */
async function loginProfile(home: string): Promise<string> {
  for (const name of ['.bash_profile', '.bash_login']) {
    const file = path.join(home, name);
    if ((await readIfExists(file)) !== null) return file;
  }
  return path.join(home, '.profile');
}

/**
 * Puts the launcher first on PATH of login shells. Codex runs commands with `bash -lc`, and
 * `/etc/profile` replaces PATH. The block is at the end, after other changes of PATH.
 */
async function writePathBlock(home: string, directory: string): Promise<void> {
  const file = await loginProfile(home);
  const content = (await readIfExists(file)) ?? '';
  const block = new RegExp(`${PATH_BLOCK_START}\\n[\\s\\S]*?${PATH_BLOCK_END}\\n?`, 'g');
  let kept = content.replace(block, '');
  if (kept && !kept.endsWith('\n')) kept += '\n';
  await fs.writeFile(
    file,
    `${kept}${PATH_BLOCK_START}\nexport PATH=${quote(directory)}":$PATH"\n${PATH_BLOCK_END}\n`
  );
}

/** Uses the stable link of the installation, so that a new tim build keeps the settings valid. */
export async function setupManagedGitHubAccess(home: string = os.homedir()): Promise<void> {
  const timPath = path.join(home, '.local/bin/tim');
  const launcher = ghLauncherPath(home);
  await configureGit(timPath);
  await fs.mkdir(path.dirname(launcher), { recursive: true });
  await fs.writeFile(launcher, `#!/bin/sh\nexec ${quote(timPath)} runner gh -- "$@"\n`);
  await fs.chmod(launcher, 0o755);
  await writePathBlock(home, path.dirname(launcher));
}
