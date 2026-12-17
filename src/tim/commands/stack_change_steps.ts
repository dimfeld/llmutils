import type { StackedBranch } from '../shepherd_bot/stack.js';

export function formatStackedBranch({ headBranch, baseBranch }: StackedBranch): string {
  return `- \`${headBranch}\` (based on \`${baseBranch}\`)`;
}

/**
 * The commands to change branches of a stack, to restack the branches above them, and to push.
 * `branches` is in stack order. `changeReason` says which changes can be on a branch.
 */
export function buildStackChangeSteps(
  branches: readonly StackedBranch[],
  usingJj: boolean,
  changeReason: string
): string[] {
  return usingJj ? buildJjSteps(branches, changeReason) : buildGitSteps(branches, changeReason);
}

const compareRule = (reason: string): string =>
  `Before the push, examine the changed files of each branch. Each file that you changed must belong to ${reason}, or to a conflict or a follow-up change of the restack. If a file is on the wrong branch, move the change to the correct branch first.`;

const PUSH_RULE =
  'Push all changed branches in one step. A branch that you only restacked is also a changed branch. Do not ask the user for confirmation before the push.';

function buildJjSteps(branches: readonly StackedBranch[], changeReason: string): string[] {
  const names = branches.map(({ headBranch }) => headBranch);
  return [
    '### Commands (jj)',
    '',
    'For each change:',
    '',
    '1. Start on the fix branch: `jj new "<fix branch>"`. Then make the change and run the checks.',
    '2. Commit and move the bookmark: `jj commit -m "<message>"`, then `jj bookmark set "<fix branch>" -r @-`.',
    '3. Restack each branch that is based directly on the fix branch: `jj rebase -s \'roots("<fix branch>".."<upper branch>")\' -d "<fix branch>"`. jj also moves the commits and the bookmarks above it.',
    '4. Find conflicts: `jj log -r \'conflicts() & "<fix branch>"::\'`. Resolve them in the lowest commit first.',
    '',
    'The branches of this stack, each after the branch that it is based on:',
    '',
    ...branches.map(formatStackedBranch),
    '',
    compareRule(changeReason),
    '',
    '- The files of one of your commits: `jj diff -r <commit> --name-only`.',
    '- The files of a branch now: `jj diff --from \'fork_point("<base>" | "<branch>")\' --to "<branch>" --name-only`. For the lowest branch, use `<base>@origin` as the base.',
    '- The files of that branch before your changes: `jj diff --from \'fork_point("<base>"@origin | "<branch>"@origin)\' --to \'"<branch>"@origin\' --name-only`.',
    '',
    `${PUSH_RULE} To push all branches of this stack: \`jj git push ${names.map((name) => `--bookmark "${name}"`).join(' ')}\`. This command does nothing for a branch that did not change.`,
    '',
  ];
}

function buildGitSteps(branches: readonly StackedBranch[], changeReason: string): string[] {
  const names = branches.map(({ headBranch }) => headBranch);
  return [
    '### Commands (git)',
    '',
    'For each change:',
    '',
    '1. Before you change a branch, save the current commit of the fix branch and of each branch that is based on it, directly or through other branches: `git rev-parse <branch>`.',
    '2. Check out the fix branch: `git checkout <fix branch>`. Then make the change, run the checks, and commit.',
    '3. Restack each of those branches, in the order below: `git rebase --onto <base branch> <saved commit of the base branch> <branch>`. For each one, `<base branch>` is the branch that it is based on in the list below. Use the new version of that base branch, and its commit that you saved in step 1.',
    '4. For a conflict, edit the files, run `git add <file>`, and then run `git rebase --continue`.',
    '',
    'The branches of this stack, each after the branch that it is based on:',
    '',
    ...branches.map(formatStackedBranch),
    '',
    compareRule(changeReason),
    '',
    '- The files of one of your commits: `git show --name-only <commit>`.',
    '- The files of a branch now: `git diff --name-only <base>...<branch>`. For the lowest branch, use `origin/<base>` as the base.',
    '- The files of that branch before your changes: `git diff --name-only origin/<base>...origin/<branch>`.',
    '',
    `${PUSH_RULE} To push all branches of this stack: \`git push --force-with-lease origin ${names.join(' ')}\`. This command does nothing for a branch that did not change. The force option is necessary because a restack rewrites the history of a branch.`,
    '',
  ];
}
