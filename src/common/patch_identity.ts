import { createHash } from 'node:crypto';

import { parsePatchFiles, type PatchFile } from './review_guide_patch.js';

/**
 * The patch identity of a branch: one hash for each changed file. The functions use plain Git
 * commands, so they also work in colocated jj repositories.
 */

const GIT_TIMEOUT_MS = 60_000;

/** Map of file path to patch hash. Renamed files use the new path, deleted files the old path. */
export type PatchMap = Record<string, string>;

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Runs Git and returns the output. It does not throw for a non-zero exit code. */
export async function runGitCommand(gitRoot: string, args: string[]): Promise<GitResult> {
  const proc = Bun.spawn(['git', ...args], {
    cwd: gitRoot,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/** Runs Git and throws when the exit code is not 0. */
export async function runGit(gitRoot: string, args: string[]): Promise<string> {
  const { stdout, stderr, exitCode } = await runGitCommand(gitRoot, args);
  if (exitCode !== 0) {
    throw new Error(`git ${args[0]} failed: ${stderr.trim() || `exit code ${exitCode}`}`);
  }
  return stdout;
}

export async function hasCommit(gitRoot: string, sha: string): Promise<boolean> {
  const { exitCode } = await runGitCommand(gitRoot, ['cat-file', '-e', `${sha}^{commit}`]);
  return exitCode === 0;
}

/**
 * Get the commits into the object store of the clone. This makes no refs and does not touch the
 * working copy, so it is safe in a clone that is in use, also with jj.
 */
export async function ensureCommits(gitRoot: string, shas: string[]): Promise<void> {
  const present = await Promise.all(shas.map((sha) => hasCommit(gitRoot, sha)));
  const missing = shas.filter((_sha, index) => !present[index]);
  if (missing.length === 0) return;
  await runGit(gitRoot, [
    'fetch',
    '--quiet',
    '--no-tags',
    '--no-write-fetch-head',
    'origin',
    ...missing,
  ]);
}

/** Like ensureCommits(), but returns false when a commit is not available. */
export async function tryEnsureCommits(gitRoot: string, shas: string[]): Promise<boolean> {
  try {
    await ensureCommits(gitRoot, shas);
    return true;
  } catch {
    return false;
  }
}

/**
 * Hash of the changed code of one file, without line numbers. A rebase that only moves the lines
 * does not change it. A change within the context lines does.
 */
export function hashPatch(file: PatchFile): string {
  const hash = createHash('sha256');
  hash.update(`${file.changeType}\0${file.oldPath ?? ''}\0`);
  if (file.hunks.length === 0) {
    // Binary and mode changes have no hunks. The header has the blob hashes.
    hash.update(file.headerLines.join('\n'));
  }
  for (const hunk of file.hunks) {
    hash.update(hunk.lines.join('\n'));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** The diff between two commits or trees, with each option set that has an effect on parsing. */
export async function readGitDiff(gitRoot: string, from: string, to: string): Promise<string> {
  return await runGit(gitRoot, [
    '-c',
    'core.quotePath=false',
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--find-renames',
    '--unified=3',
    '--submodule=short',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    from,
    to,
    '--',
  ]);
}

export async function readPatchFiles(
  gitRoot: string,
  from: string,
  to: string
): Promise<PatchFile[]> {
  return parsePatchFiles(await readGitDiff(gitRoot, from, to));
}

const IGNORED_EXTENSIONS = /\.(?:md|mdx)$/i;
// `x.test.ts`, `x.spec.js`, `x_test.go`, `x_test.py`, `test_x.py`, `x_spec.rb`
const TEST_FILE_NAMES = /(?:\.(?:test|spec)\.[^/]+|_test\.(?:go|py)|_spec\.rb)$|^test_[^/]*\.py$/;
const TEST_DIRECTORIES = new Set([
  '__tests__',
  '__snapshots__',
  '__mocks__',
  'test',
  'tests',
  'spec',
]);

/**
 * True for files that do not make a proof result stale: Markdown files and test files. Lockfiles
 * and configuration files are relevant.
 */
export function isPatchIdentityIgnored(filePath: string): boolean {
  const segments = filePath.split('/');
  const name = segments.at(-1) ?? '';
  if (IGNORED_EXTENSIONS.test(name) || TEST_FILE_NAMES.test(name)) {
    return true;
  }
  return segments.slice(0, -1).some((segment) => TEST_DIRECTORIES.has(segment));
}

/** A rename is relevant when one of its two paths is relevant. */
function isRelevantPatchFile(file: { path: string; oldPath: string | null }): boolean {
  return (
    !isPatchIdentityIgnored(file.path) ||
    (file.oldPath != null && !isPatchIdentityIgnored(file.oldPath))
  );
}

export function buildPatchMap(files: readonly PatchFile[]): PatchMap {
  const map: PatchMap = {};
  for (const file of files) {
    if (isRelevantPatchFile(file)) {
      map[file.path] = hashPatch(file);
    }
  }
  return map;
}

/** The patch map of the changes from `base` to `head`, without the ignored files. */
export async function computePatchMap(
  gitRoot: string,
  base: string,
  head: string
): Promise<PatchMap> {
  return buildPatchMap(await readPatchFiles(gitRoot, base, head));
}

/** The sorted paths that are different in the two maps. */
export function comparePatchMaps(a: PatchMap, b: PatchMap): string[] {
  const paths = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...paths].filter((filePath) => a[filePath] !== b[filePath]).toSorted();
}

export interface NameStatusEntry {
  path: string;
  oldPath: string | null;
}

/** Parses `git diff --name-status -z`. */
export function parseNameStatusZ(output: string): NameStatusEntry[] {
  const parts = output.split('\0');
  const entries: NameStatusEntry[] = [];
  let index = 0;
  while (index < parts.length) {
    const status = parts[index++];
    if (!status) continue;
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = parts[index++] ?? '';
      const newPath = parts[index++] ?? '';
      entries.push({ path: newPath, oldPath });
    } else {
      entries.push({ path: parts[index++] ?? '', oldPath: null });
    }
  }
  return entries;
}

/** The files that are different between two commits or trees. */
export async function listChangedPaths(
  gitRoot: string,
  from: string,
  to: string
): Promise<NameStatusEntry[]> {
  return parseNameStatusZ(
    await runGit(gitRoot, ['diff', '--name-status', '-z', '--find-renames', from, to, '--'])
  );
}

/** The relevant paths of the entries, sorted. A rename gives both paths. */
export function relevantPaths(entries: readonly NameStatusEntry[]): string[] {
  const paths = new Set<string>();
  for (const entry of entries) {
    if (!isRelevantPatchFile(entry)) continue;
    paths.add(entry.path);
    if (entry.oldPath) paths.add(entry.oldPath);
  }
  return [...paths].toSorted();
}

let mergeTreeSupport: Promise<boolean> | undefined;

/** `git merge-tree --write-tree --merge-base` needs Git 2.40 or later. */
export function supportsMergeTreeMergeBase(): Promise<boolean> {
  mergeTreeSupport ??= (async () => {
    const proc = Bun.spawn(['git', '--version'], { stdout: 'pipe', stderr: 'ignore' });
    const output = await new Response(proc.stdout).text();
    await proc.exited;
    const match = /git version (\d+)\.(\d+)/.exec(output);
    if (!match) return false;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    return major > 2 || (major === 2 && minor >= 40);
  })();
  return mergeTreeSupport;
}

export type MergedTreeResult =
  | { status: 'clean'; tree: string }
  /** The new base changed the same lines. The tree has conflict markers. */
  | { status: 'conflict'; tree: string }
  | { status: 'error'; message: string };

/**
 * Applies the changes from `oldBase` to `checkedCommit` onto `newBase`. The tree has the code that
 * proof checked, as it would look after a rebase onto the new base. All commits must be present.
 */
export async function mergeOntoNewBase(
  gitRoot: string,
  options: { oldBase: string; newBase: string; checkedCommit: string }
): Promise<MergedTreeResult> {
  if (!(await supportsMergeTreeMergeBase())) {
    return { status: 'error', message: 'git merge-tree --merge-base needs Git 2.40 or later' };
  }
  const { stdout, stderr, exitCode } = await runGitCommand(gitRoot, [
    'merge-tree',
    '--write-tree',
    `--merge-base=${options.oldBase}`,
    options.newBase,
    options.checkedCommit,
  ]);
  const tree = stdout.split('\n')[0]?.trim() ?? '';
  if ((exitCode === 0 || exitCode === 1) && /^[0-9a-f]{40,64}$/.test(tree)) {
    return { status: exitCode === 0 ? 'clean' : 'conflict', tree };
  }
  return { status: 'error', message: stderr.trim() || `exit code ${exitCode}` };
}

/** The merge base of two commits, or null when there is none. */
export async function findMergeBase(gitRoot: string, a: string, b: string): Promise<string | null> {
  const { stdout, exitCode } = await runGitCommand(gitRoot, ['merge-base', a, b]);
  return exitCode === 0 ? stdout.trim() || null : null;
}

/** Resolves a revision to a commit ID, or null. */
export async function resolveCommit(gitRoot: string, rev: string): Promise<string | null> {
  const { stdout, exitCode } = await runGitCommand(gitRoot, [
    'rev-parse',
    '--verify',
    '--quiet',
    `${rev}^{commit}`,
  ]);
  return exitCode === 0 ? stdout.trim() || null : null;
}

/** The commit of a base branch: `origin/<branch>` first, then the local branch. */
export async function resolveBaseBranchCommit(
  gitRoot: string,
  baseBranch: string
): Promise<string | null> {
  return (
    (await resolveCommit(gitRoot, `refs/remotes/origin/${baseBranch}`)) ??
    (await resolveCommit(gitRoot, `refs/heads/${baseBranch}`))
  );
}

/** The commit of a plan branch in a clone: the local branch first, then `origin/<branch>`. */
export async function resolveBranchHead(gitRoot: string, branch: string): Promise<string | null> {
  return (
    (await resolveCommit(gitRoot, `refs/heads/${branch}`)) ??
    (await resolveCommit(gitRoot, `refs/remotes/origin/${branch}`))
  );
}

/** The number of commits in `to` that are not in `from`, or null when Git cannot count them. */
export async function countCommitsBetween(
  gitRoot: string,
  from: string,
  to: string
): Promise<number | null> {
  const { stdout, exitCode } = await runGitCommand(gitRoot, [
    'rev-list',
    '--count',
    `${from}..${to}`,
  ]);
  return exitCode === 0 ? Number(stdout.trim()) : null;
}
