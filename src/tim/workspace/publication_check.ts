// Finds repository work of a checkout that origin does not have. It reads all local work, not only
// the branch of a session. Ignored files are not repository work. See `docs/runner.md`.
//
// `tim runner` uses this module, so it must use relative imports only.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { $ } from 'bun';

import {
  captureRepositoryState,
  compareRepositoryStates,
  type RepositoryState,
} from '../../common/git.js';

/** The number of commits that an error message names. */
const MAX_LISTED_COMMITS = 5;
/** Git accepts a long argument list, but it has a limit. */
const COMMIT_ID_PATTERN = /^[0-9a-f]{40,64}$/;

/** The local work of a checkout before a launch, so that the launch is not blamed for it. */
export interface CheckoutBaseline {
  path: string;
  state: RepositoryState;
  /** The local commits and the origin commits. A later commit that is not in these is new work. */
  knownCommits: string[];
  /** The non-empty commits that origin did not have, for example of the setup script. */
  unpublished: string[];
}

export interface PublicationCheckResult {
  /** Why the checkout has work that is not on origin. Null when all work is on origin. */
  problem: string | null;
  /** True when the checkout has commits or changes that it did not have at the baseline. */
  hasNewWork: boolean;
}

function isJj(checkout: string): boolean {
  return fs.existsSync(path.join(checkout, '.jj'));
}

function hasGitDirectory(checkout: string): boolean {
  return fs.existsSync(path.join(checkout, '.git'));
}

async function run(checkout: string, command: string[]): Promise<string> {
  const result = await $`${command}`.cwd(checkout).quiet().nothrow();
  if (result.exitCode !== 0) {
    throw new Error(
      `\`${command.slice(0, 3).join(' ')}\` failed in ${checkout}: ${result.stderr.toString().trim()}`
    );
  }
  return result.stdout.toString();
}

function lines(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Gets the state of origin. A branch that was deleted there is removed here. */
export async function fetchOrigin(checkout: string): Promise<void> {
  await run(
    checkout,
    isJj(checkout)
      ? ['jj', 'git', 'fetch', '--remote', 'origin']
      : ['git', 'fetch', '--prune', 'origin']
  );
}

/** The commits of Git branches, of HEAD (also detached), and of the stash. */
async function gitLocalTips(checkout: string): Promise<string[]> {
  const branches = lines(
    await run(checkout, ['git', 'for-each-ref', '--format=%(objectname)', 'refs/heads'])
  );
  const others: string[] = [];
  for (const ref of ['HEAD', 'refs/stash']) {
    const result = await $`git rev-parse --verify --quiet ${ref}`.cwd(checkout).quiet().nothrow();
    if (result.exitCode === 0) others.push(result.stdout.toString().trim());
  }
  return [...new Set([...branches, ...others])];
}

async function existingGitCommits(checkout: string, commits: readonly string[]): Promise<string[]> {
  const existing: string[] = [];
  for (const commit of commits) {
    if (!COMMIT_ID_PATTERN.test(commit)) continue;
    const result = await $`git cat-file -e ${`${commit}^{commit}`}`.cwd(checkout).quiet().nothrow();
    if (result.exitCode === 0) existing.push(commit);
  }
  return existing;
}

async function isEmptyGitCommit(checkout: string, commit: string): Promise<boolean> {
  const result = await $`git diff-tree --quiet --root -r -m ${commit}`
    .cwd(checkout)
    .quiet()
    .nothrow();
  return result.exitCode === 0;
}

interface CommitQuery {
  /** Commits that do not count, with all their ancestors. Unknown IDs are ignored. */
  excluded: readonly string[];
  /** Also leave out the commits that are on origin. */
  withoutOrigin: boolean;
}

async function listGitCommits(
  checkout: string,
  tips: string[],
  { excluded, withoutOrigin }: CommitQuery
): Promise<string[]> {
  if (tips.length === 0) return [];
  const commits = lines(
    await run(checkout, [
      'git',
      'rev-list',
      ...tips,
      '--not',
      ...(withoutOrigin ? ['--remotes=origin'] : []),
      ...(await existingGitCommits(checkout, excluded)),
    ])
  );
  const result: string[] = [];
  for (const commit of commits) {
    if (!(await isEmptyGitCommit(checkout, commit))) result.push(commit);
  }
  return result;
}

async function jjCommitIds(checkout: string, revset: string): Promise<string[]> {
  return lines(
    await run(checkout, ['jj', 'log', '-r', revset, '--no-graph', '-T', 'commit_id ++ "\n"'])
  );
}

const JJ_ORIGIN_BOOKMARKS = 'remote_bookmarks(remote=exact:"origin")';

async function listJjCommits(
  checkout: string,
  { excluded, withoutOrigin }: CommitQuery
): Promise<string[]> {
  const known = [
    ...(withoutOrigin ? [JJ_ORIGIN_BOOKMARKS] : []),
    'root()',
    ...excluded.filter((id) => COMMIT_ID_PATTERN.test(id)).map((id) => `present(${id})`),
  ];
  return jjCommitIds(checkout, `all() ~ ::(${known.join(' | ')}) ~ empty()`);
}

/**
 * The non-empty local commits of a checkout. A jj checkout also counts its Git stash, which jj does
 * not show.
 */
async function listLocalCommits(checkout: string, query: CommitQuery): Promise<string[]> {
  if (!isJj(checkout)) {
    return listGitCommits(checkout, await gitLocalTips(checkout), query);
  }
  const commits = await listJjCommits(checkout, query);
  if (!hasGitDirectory(checkout)) return commits;
  const stash = await $`git rev-parse --verify --quiet refs/stash`.cwd(checkout).quiet().nothrow();
  return stash.exitCode === 0
    ? [...commits, ...(await listGitCommits(checkout, [stash.stdout.toString().trim()], query))]
    : commits;
}

/** The heads of all local work, so that later checks can leave them out. */
export async function listLocalHeads(checkout: string): Promise<string[]> {
  return isJj(checkout) ? jjCommitIds(checkout, 'heads(all())') : gitLocalTips(checkout);
}

export async function captureCheckoutBaseline(checkout: string): Promise<CheckoutBaseline> {
  const originCommits = isJj(checkout)
    ? await jjCommitIds(checkout, `heads(::${JJ_ORIGIN_BOOKMARKS})`)
    : lines(
        await run(checkout, [
          'git',
          'for-each-ref',
          '--format=%(objectname)',
          'refs/remotes/origin',
        ])
      );
  return {
    path: checkout,
    state: await captureRepositoryState(checkout),
    knownCommits: [...new Set([...(await listLocalHeads(checkout)), ...originCommits])],
    unpublished: await listLocalCommits(checkout, { excluded: [], withoutOrigin: true }),
  };
}

async function describeCommits(checkout: string, commits: string[]): Promise<string> {
  const described: string[] = [];
  for (const commit of commits.slice(0, MAX_LISTED_COMMITS)) {
    const text = hasGitDirectory(checkout)
      ? await $`git log -1 --format=%h%x20%s%d ${commit}`.cwd(checkout).quiet().nothrow()
      : null;
    described.push(
      text?.exitCode === 0 && text.stdout.toString().trim()
        ? text.stdout.toString().trim()
        : commit.slice(0, 12)
    );
  }
  const more = commits.length - described.length;
  return described.join('; ') + (more > 0 ? `; and ${more} more` : '');
}

async function describeChanges(checkout: string): Promise<string> {
  const changed = lines(await run(checkout, ['git', 'status', '--porcelain']));
  const more = changed.length - MAX_LISTED_COMMITS;
  return changed.slice(0, MAX_LISTED_COMMITS).join('; ') + (more > 0 ? `; and ${more} more` : '');
}

/**
 * Checks that origin has all work of a checkout. Call {@link fetchOrigin} first. It throws when it
 * cannot read the checkout, so that a failed check never counts as clean.
 */
export async function checkCheckoutPublished(
  checkout: string,
  {
    baseline,
    knownHeads = [],
    knownCommits,
  }: {
    baseline?: CheckoutBaseline;
    knownHeads?: readonly string[];
    /** For a checkout without a baseline: the commits that other checkouts had at their baselines. */
    knownCommits?: readonly string[];
  } = {}
): Promise<PublicationCheckResult> {
  const state = await captureRepositoryState(checkout);
  if (state.statusCheckFailed) {
    throw new Error(`Could not read the status of ${checkout}`);
  }
  // In jj, changes of the working copy are a commit, so the commit lists have them.
  const dirtyChanged =
    !isJj(checkout) &&
    state.hasChanges &&
    (!baseline || compareRepositoryStates(baseline.state, state).workingTreeChanged);

  const unpublished = await listLocalCommits(checkout, {
    excluded: [...knownHeads, ...(baseline?.unpublished ?? [])],
    withoutOrigin: true,
  });
  const problems: string[] = [];
  if (dirtyChanged) {
    problems.push(
      `${checkout} has changes that are not committed: ${await describeChanges(checkout)}.`
    );
  }
  if (unpublished.length > 0) {
    problems.push(
      `${checkout} has commits that are not on origin: ${await describeCommits(checkout, unpublished)}.`
    );
  }

  const atStart = baseline?.knownCommits ?? knownCommits;
  const newCommits = await listLocalCommits(checkout, {
    excluded: [...knownHeads, ...(atStart ?? [])],
    withoutOrigin: !atStart,
  });
  return {
    problem: problems.join(' ') || null,
    hasNewWork: dirtyChanged || newCommits.length > 0,
  };
}

/** Whether a branch (or jj bookmark) has a non-empty commit that origin does not have. */
export async function hasUnpublishedCommits(checkout: string, refName: string): Promise<boolean> {
  if (isJj(checkout)) {
    const bookmark = `bookmarks(exact:${JSON.stringify(refName)})`;
    return (
      (await jjCommitIds(checkout, `::${bookmark} ~ ::${JJ_ORIGIN_BOOKMARKS} ~ empty()`)).length > 0
    );
  }
  const commits = await listGitCommits(checkout, [`refs/heads/${refName}`], {
    excluded: [],
    withoutOrigin: true,
  });
  return commits.length > 0;
}
