import { $ } from 'bun';
import { hasUncommittedChanges } from '../../common/git.js';
import { commitAll } from '../../common/process.js';
import { verifyWorkspaceStillOnRef } from '../workspace/workspace_roundtrip.js';
import { setWorkspaceBookmarkToCurrent } from './workspace.js';

export interface PrComparison {
  branch: string;
  base: string;
  head: string;
  changedFiles: string;
}

/** Commit work on the plan branch before taking the comparison snapshot. */
export async function commitPrWorkspaceChanges(
  baseDir: string,
  usingJj: boolean,
  branch: string,
  title: string
): Promise<void> {
  if (!(await hasUncommittedChanges(baseDir))) {
    return;
  }

  await verifyWorkspaceStillOnRef({ executionWorkspacePath: baseDir, refName: branch });
  const exitCode = await commitAll(title, baseDir);
  if (exitCode !== 0) {
    throw new Error(
      `Failed to commit changes on "${branch}" before PR creation (exit code ${exitCode}).`
    );
  }
  if (usingJj) {
    await setWorkspaceBookmarkToCurrent(baseDir, branch);
  }
}

export async function readPrComparison(
  baseDir: string,
  usingJj: boolean,
  branch: string,
  headRef: string,
  base: string
): Promise<PrComparison> {
  const resolveHead = usingJj
    ? ['jj', 'log', '-r', headRef, '--no-graph', '-T', 'commit_id ++ "\\n"']
    : ['git', 'rev-parse', '--verify', headRef];
  const head = (await $`${resolveHead}`.cwd(baseDir).quiet().text()).trim();
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head)) {
    throw new Error(`Could not resolve a single commit for PR branch "${branch}".`);
  }
  const diffArgs = usingJj
    ? ['jj', 'diff', '--from', base, '--to', head, '--summary', '--color=never']
    : ['git', 'diff', '--name-status', base, head];
  const changedFiles = (await $`${diffArgs}`.cwd(baseDir).quiet().text()).trimEnd();
  return { branch, base, head, changedFiles };
}
