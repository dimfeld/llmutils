import {
  getNewPrFixThreadComments,
  parsePrFixSourceKey,
  type PrFixDecision,
  type PrFixItem,
} from '../db/pr_fix_item.js';
import type { PrReviewThreadDetail, PrStatusRow } from '../db/pr_status.js';
import { countDecisions, type PrDecisionsEntry } from '../shepherd_bot/decisions.js';
import type { StackedBranch } from '../shepherd_bot/stack.js';
import { formatNullableLine, indentBlock } from './pr.js';
import { getPrFixAuthorType } from './pr_fix_items.js';
import {
  buildNeedsDecisionReport,
  buildRecordCommands,
  buildReviewReplyInstructions,
  type PrFixRecordTarget,
} from './pr_fix_mode_prompt.js';
import {
  buildEndSessionInstructions,
  buildJjBookmarkConflictInstructions,
} from './pr_fix_rebase.js';

export interface PrDecidePromptInput {
  /** The PRs from the root of the stack up to the selected PR, with their open decisions. */
  path: readonly PrDecisionsEntry[];
  /**
   * The branches of the stack that are not on the path, each after the branch that it is based
   * on: those above the selected PR, and the sibling branches with everything above them.
   */
  otherBranches: readonly StackedBranch[];
  /** The review threads of the PRs that have the feedback, by thread ID. */
  threads: ReadonlyMap<string, PrReviewThreadDetail>;
  /** One target for each PR that has feedback with an open decision. */
  recordTargets: readonly PrFixRecordTarget[];
  usingJj: boolean;
}

/** The PRs from the root to the selected PR as branches, each after its base branch. */
export function getPathBranches(path: readonly PrDecisionsEntry[]): StackedBranch[] {
  return path.flatMap(({ pr }) =>
    pr.status.head_branch && pr.status.base_branch
      ? [{ headBranch: pr.status.head_branch, baseBranch: pr.status.base_branch }]
      : []
  );
}

export function buildPrDecidePrompt(input: PrDecidePromptInput): string {
  const { path, otherBranches, usingJj } = input;
  const count = countDecisions(path);
  const selected = path[path.length - 1].pr.status;
  const pathBranches = getPathBranches(path);
  const allBranches = [...pathBranches, ...otherBranches];

  return [
    '# Decide the Open Review Items of a Pull Request Stack',
    '',
    `Earlier sessions handled the review feedback of these pull requests and left ${count} ${count === 1 ? 'item that needs' : 'items that need'} a decision of the user. Show these items to the user in one report, wait for the decisions, and then apply them.`,
    '',
    '## Stack',
    '',
    `The selected PR is #${selected.pr_number}. The repository is ${selected.owner}/${selected.repo}. The checked-out branch is \`${selected.head_branch}\`.`,
    '',
    'The PRs from the bottom of the stack to the selected PR:',
    '',
    ...path.map(
      ({ pr, decisions }) =>
        `- ${formatPr(pr.status)}, branch \`${pr.status.head_branch}\` (based on \`${pr.status.base_branch}\`): ${decisions.length} open`
    ),
    '',
    ...(otherBranches.length > 0
      ? [
          'These other branches are stacked on the PRs above. Their own open items are not a part of this session, but you must restack such a branch when you change a branch below it:',
          '',
          ...otherBranches.map(formatBranch),
          '',
        ]
      : ['No other open PRs are stacked on these PRs.', '']),
    'All of these branches are fetched, and their local versions match origin. No tim plan is associated with this session. Do not change plan files, plan tasks, or plan status.',
    '',
    '## Open Items',
    '',
    'The items are grouped by the PR where the change must go, from the bottom of the stack to the top. The options and the recommendation are from the earlier session.',
    '',
    ...path
      .filter(({ decisions }) => decisions.length > 0)
      .flatMap(({ pr, decisions }) => [
        `### ${formatPr(pr.status)}, branch \`${pr.status.head_branch}\``,
        '',
        ...decisions.flatMap((decision) => formatDecision(decision, pr.status, input.threads)),
      ]),
    '## Examine the Items',
    '',
    'Do not change code before the user decides. First examine each item again, because the code can be different now:',
    '',
    '1. Read the code of the item on its fix branch, and make sure that the problem still exists there.',
    '2. Look at the same code in all branches above the fix branch, also in the other branches that are not in the list of PRs. When a later PR already handles the item, recommend no change, and name that PR.',
    '3. When an item has new comments from after the record, read them. The user or a reviewer can have answered there. When the comments contain an answer, use it as the recommendation and say so in the report.',
    '4. Correct the options, the recommendation, and the context when they are not correct now.',
    '',
    '## Report',
    '',
    'Write one report for all items, in the same order as above. Do not ask about the items one at a time.',
    '',
    ...buildNeedsDecisionReport('[`<fix branch>`] <short title>'),
    'Number the items from 1 for the whole report, not for each PR. When the feedback is on a different PR than the fix branch, name that PR too.',
    '',
    'At the end of the report, tell the user that they can reply "lgtm" to accept all of your recommendations, or give an answer for each item by its number. Then stop and wait for the answer.',
    '',
    '## Apply the Decisions',
    '',
    'After the user decides, make the changes on the correct branches, from the bottom of the stack to the top. A decision can also be to change nothing. Then no commit is necessary for the item.',
    '',
    '- Make a separate commit for each change, on the fix branch of its item. Do not put a change for a lower PR into a commit on a higher branch.',
    '- After each commit, restack all branches above that branch, also the other branches of the stack. A branch is above the fix branch only when it is based on it, directly or through other branches. Do not restack a branch when no branch below it changed. Resolve the conflicts and keep the intent of both sides. If the correct resolution is not clear, ask the user.',
    "- Run the repository's formatter, type checking, linting, and the applicable tests on the changed branch before you commit. After the last restack, run the checks also on the branches above that the change can affect, and correct the code there if it is necessary.",
    '',
    ...(usingJj ? buildJjSteps(allBranches) : buildGitSteps(allBranches)),
    ...(usingJj ? buildJjBookmarkConflictInstructions() : []),
    '## Publish the Result',
    '',
    'Publish only after you applied all of the decisions. Do these steps in this order:',
    '',
    '1. Push all changed branches one time, as described above. If no branch changed, a push is not necessary.',
    '2. Reply to the feedback of each decided item and of its duplicate sources. Reply also on the threads from a person, because the user decided. Say what you changed, or give the reason for no change. For a source with a thread ID, use the review reply workflow below. For a source without a thread ID, use `tim pr comment <feedback PR URL> "AI Response: <reply>"`.',
    '3. Resolve the threads of the decided items and of their duplicate sources.',
    '4. Record the final outcomes.',
    '',
    'When the user says "ignore", "skip", or "not fix", that is a decision to change nothing. Reply, resolve, and record that item as `declined`. Only when the user tells you to leave an item open, do not reply to it, do not resolve its threads, and do not record it. Do the same with its duplicate sources.',
    '',
    'A thread can have more than one item. Resolve a thread only when none of its items is still open.',
    '',
    ...buildReviewReplyInstructions(),
    'Resolve a thread only after its reply was published successfully.',
    '',
    ...buildRecordInstructions(input.recordTargets),
    'Do not request or re-request reviews, and do not change the status of a PR.',
    '',
    ...buildEndSessionInstructions([
      'The user gave a decision for every item, or told you to leave the item open.',
      'You applied all of the decisions, and you pushed every changed branch.',
      'Every source of a decided item has a reply, and its thread is resolved.',
      'You recorded the final outcome of every decided item.',
      'The user is not in a conversation with you that is still continuing.',
    ]),
    'When done, print a short list of the final outcomes, and the GitHub URL of each changed PR.',
  ].join('\n');
}

function formatPr(status: PrStatusRow): string {
  return `PR #${status.pr_number} (${status.title ?? 'Untitled'}, ${status.pr_url})`;
}

function formatBranch({ headBranch, baseBranch }: StackedBranch): string {
  return `- \`${headBranch}\` (based on \`${baseBranch}\`)`;
}

function formatThreadId(item: PrFixItem): string {
  return formatNullableLine('Thread ID', item.thread_id ?? 'none (reply with `tim pr comment`)');
}

function formatAuthor(item: PrFixItem): string {
  return formatNullableLine(
    'Author',
    item.author && `${item.author} (${getPrFixAuthorType(item.author)})`
  );
}

function formatDecision(
  { item, duplicates }: PrFixDecision,
  fixPr: PrStatusRow,
  threads: ReadonlyMap<string, PrReviewThreadDetail>
): string[] {
  const location = item.path && (item.line ? `${item.path}:${item.line}` : item.path);
  const lines = [
    `#### ${item.title}`,
    '',
    formatNullableLine('Fix PR', fixPr.pr_url),
    formatNullableLine('Fix branch', `\`${fixPr.head_branch}\``),
  ];
  if (item.fix_branch !== fixPr.head_branch) {
    lines.push(
      `- Note: the recorded fix branch was \`${item.fix_branch}\`, but that branch has no open PR now. Thus, the change goes on the branch of the PR that has the feedback. First examine if the merged code already handles the item.`
    );
  }
  lines.push(
    formatNullableLine(
      'Feedback PR',
      item.pr_url === fixPr.pr_url
        ? item.pr_url
        : `${item.pr_url} (different from the fix PR; reply, resolve, and record there)`
    ),
    formatNullableLine('Source key', item.source_key),
    formatNullableLine('Item number', item.item_number),
    formatThreadId(item),
    formatAuthor(item),
    formatNullableLine('Location', location),
    ''
  );

  const addText = (label: string, text: string | null): void => {
    if (text) {
      lines.push(`${label}:`, '', indentBlock(text, 2), '');
    }
  };
  addText('Original text', item.original_text);
  addText('Context', item.context);
  addText('Options', item.options.map((option) => `- ${option}`).join('\n'));
  addText('Recommendation', item.recommendation);
  addText('New comments after the record', formatNewComments([item, ...duplicates], threads));

  if (duplicates.length > 0) {
    lines.push(
      'Duplicate sources (the same issue, on the same feedback PR):',
      '',
      ...duplicates.flatMap((duplicate) => [
        `- \`${duplicate.source_key}\`, item ${duplicate.item_number}`,
        ...[formatThreadId(duplicate), formatAuthor(duplicate)].map((line) => `  ${line}`),
      ]),
      ''
    );
  }
  return lines;
}

/** What people wrote in the threads of an item after the items of the thread were recorded. */
function formatNewComments(
  items: readonly PrFixItem[],
  threads: ReadonlyMap<string, PrReviewThreadDetail>
): string {
  return items
    .flatMap((item) => {
      const source = parsePrFixSourceKey(item.source_key);
      const thread = source?.kind === 'thread' ? threads.get(source.threadId) : undefined;
      return thread ? getNewPrFixThreadComments(thread, item.source_updated_at) : [];
    })
    .map(
      (comment) =>
        `- ${comment.author ?? 'unknown'} (${getPrFixAuthorType(comment.author)}), ${comment.created_at}:\n${indentBlock(comment.body ?? '(empty)', 4)}`
    )
    .join('\n');
}

const COMPARE_RULE =
  'Before the push, examine the changed files of each branch. Each file that you changed must belong to a decision for that branch, or to a conflict or a follow-up change of the restack. If a file is on the wrong branch, move the change to the correct branch first.';

const PUSH_RULE =
  'Push all changed branches in one step. A branch that you only restacked is also a changed branch. Do not ask the user for confirmation before the push.';

function buildJjSteps(branches: readonly StackedBranch[]): string[] {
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
    ...branches.map(formatBranch),
    '',
    COMPARE_RULE,
    '',
    '- The files of one of your commits: `jj diff -r <commit> --name-only`.',
    '- The files of a branch now: `jj diff --from \'fork_point("<base>" | "<branch>")\' --to "<branch>" --name-only`. For the lowest branch, use `<base>@origin` as the base.',
    '- The files of that branch before your changes: `jj diff --from \'fork_point("<base>"@origin | "<branch>"@origin)\' --to \'"<branch>"@origin\' --name-only`.',
    '',
    `${PUSH_RULE} To push all branches of this stack: \`jj git push ${names.map((name) => `--bookmark "${name}"`).join(' ')}\`. This command does nothing for a branch that did not change.`,
    '',
  ];
}

function buildGitSteps(branches: readonly StackedBranch[]): string[] {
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
    ...branches.map(formatBranch),
    '',
    COMPARE_RULE,
    '',
    '- The files of one of your commits: `git show --name-only <commit>`.',
    '- The files of a branch now: `git diff --name-only <base>...<branch>`. For the lowest branch, use `origin/<base>` as the base.',
    '- The files of that branch before your changes: `git diff --name-only origin/<base>...origin/<branch>`.',
    '',
    `${PUSH_RULE} To push all branches of this stack: \`git push --force-with-lease origin ${names.join(' ')}\`. This command does nothing for a branch that did not change. The force option is necessary because a restack rewrites the history of a branch.`,
    '',
  ];
}

const RECORD_FILE_EXAMPLE = {
  items: [
    {
      sourceKey: 'thread:PRRT_example1',
      itemNumber: 1,
      outcome: 'fixed',
      action: 'Used one shared retry limit of 3.',
      behaviorChange: true,
    },
    {
      sourceKey: 'comment:123456',
      itemNumber: 2,
      outcome: 'declined',
      action: 'No change. PR #12 already removes this code.',
    },
  ],
};

function buildRecordInstructions(targets: readonly PrFixRecordTarget[]): string[] {
  return [
    '## Record the Outcomes',
    '',
    'Record the items of each feedback PR in a separate JSON file. Make the directory of the file if it does not exist. Do not commit the file.',
    '',
    ...buildRecordCommands(targets, { updateItems: true }),
    '',
    'The file has this format:',
    '',
    '```json',
    JSON.stringify(RECORD_FILE_EXAMPLE, null, 2),
    '```',
    '',
    '- `sourceKey` and `itemNumber`: copy them from the item above. They are not the numbers in your report.',
    '- `outcome`: `fixed` when you changed the code, or `declined` when you changed nothing. Do not use other values.',
    '- `action`: what you changed, or the reason for no change. It is always necessary.',
    '- `behaviorChange`: `true` for a fix that changes what the code does at runtime.',
    '- `fixBranch`: only when the change went on a different branch than the recorded fix branch.',
    '- Do not add the duplicate sources. They keep the outcome `duplicate`.',
    '- Do not add an item that the user left open.',
    '',
    'If the command reports a problem, nothing was recorded. Correct the file and run the command again.',
    '',
  ];
}
