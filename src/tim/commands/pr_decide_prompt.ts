import {
  getNewPrFixThreadComments,
  parsePrFixSourceKey,
  type PrFixDecision,
  type PrFixItem,
} from '../db/pr_fix_item.js';
import type { PrReviewThreadDetail, PrStatusRow } from '../db/pr_status.js';
import { numberDecisions } from '../shepherd_bot/decision_numbers.js';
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
import { buildStackChangeSteps, formatStackedBranch } from './stack_change_steps.js';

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
  /** Full GitHub message bodies, by feedback PR URL and source key. */
  feedbackBodies: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** One target for each PR that has feedback with an open decision. */
  recordTargets: readonly PrFixRecordTarget[];
  usingJj: boolean;
  /** The text that the user gave at the start of the session. */
  userMessage?: string;
  /**
   * The database IDs of the items in the order that the user saw. The numbers in the message of the
   * user refer to this order.
   */
  itemIds?: readonly number[];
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
  const { path, otherBranches, usingJj, userMessage } = input;
  const count = countDecisions(path);
  const selected = path[path.length - 1].pr.status;
  const pathBranches = getPathBranches(path);
  const allBranches = [...pathBranches, ...otherBranches];
  const numbers = numberDecisions(
    input.itemIds ?? [],
    path.flatMap(({ decisions }) => decisions.map(({ item }) => item.id))
  );

  return [
    '# Decide the Open Review Items of a Pull Request Stack',
    '',
    `Earlier sessions handled the review feedback of these pull requests and left ${count} ${count === 1 ? 'item that needs' : 'items that need'} a decision of the user. Show these items to the user, wait for the decisions, and then apply them.`,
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
          ...otherBranches.map(formatStackedBranch),
          '',
        ]
      : ['No other open PRs are stacked on these PRs.', '']),
    'All of these branches are fetched, and their local versions match origin. No tim plan is associated with this session. Do not change plan files, plan tasks, or plan status.',
    '',
    '## Open Items',
    '',
    'The items are grouped by the PR where the change must go, from the bottom of the stack to the top. The options and the recommendation are from the earlier session. The number in the heading of an item identifies that item for the whole session. The user can use these numbers. A number that is missing belongs to an item that is closed now.',
    '',
    ...path
      .filter(({ decisions }) => decisions.length > 0)
      .flatMap(({ pr, decisions }) => [
        `### ${formatPr(pr.status)}, branch \`${pr.status.head_branch}\``,
        '',
        ...decisions.flatMap((decision) =>
          formatDecision(
            decision,
            numbers.get(decision.item.id),
            pr.status,
            input.threads,
            input.feedbackBodies.get(decision.item.pr_url)?.get(decision.item.source_key)
          )
        ),
      ]),
    ...(userMessage ? buildUserMessageSection(userMessage) : []),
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
    'Show the items directly in your response in the current session, in the same order as above. If more than about 15 items need a decision, present them in batches of about 15. Wait for the user to answer each batch before you present the next one. Otherwise, show them in one report. Do not provide a report file for the user to download and review. Do not ask about the items one at a time.',
    '',
    ...buildNeedsDecisionReport('[`<fix branch>`] <short title>'),
    'For each item, reproduce all of the text under "Original text" in a Markdown block quote. Keep its paragraphs, lists, and code blocks. When the same message covers several items, you can quote it once and refer to the item number that contains the full quote.',
    'Use the item numbers from "Open Items". Do not number the items again, also when the report does not include all of them. When the feedback is on a different PR than the fix branch, name that PR too.',
    '',
    'At the end of each report or batch, tell the user that they can reply "lgtm" to accept all recommendations in that report or batch, or give an answer for each item by its number. Then stop and wait for the answer. After all batches have been presented and answered, apply the decisions together.',
    '',
    '## Apply the Decisions',
    '',
    'After the user decides, make the changes on the correct branches, from the bottom of the stack to the top. A decision can also be to change nothing. Then no commit is necessary for the item.',
    '',
    '- Make a separate commit for each change, on the fix branch of its item. Do not put a change for a lower PR into a commit on a higher branch.',
    '- After each commit, restack all branches above that branch, also the other branches of the stack. A branch is above the fix branch only when it is based on it, directly or through other branches. Do not restack a branch when no branch below it changed. Resolve the conflicts and keep the intent of both sides. If the correct resolution is not clear, ask the user.',
    "- Run the repository's formatter, type checking, linting, and the applicable tests on the changed branch before you commit. After the last restack, run the checks also on the branches above that the change can affect, and correct the code there if it is necessary.",
    '',
    ...buildStackChangeSteps(allBranches, usingJj, 'a decision for that branch'),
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

function buildUserMessageSection(userMessage: string): string[] {
  return [
    '## Message From the User',
    '',
    'The user gave this message when they started the session:',
    '',
    indentBlock(userMessage, 2),
    '',
    'An answer in this message is a decision of the user. This changes the steps below:',
    '',
    '- The numbers in this message are the item numbers from "Open Items". For example, "2. do option A" selects option A for item 2. When the message gives an answer for a number that is not in the list, that item is closed now. Do not use the answer for a different item. Tell the user about it.',
    '- When the message decides all items, do not write the report and do not wait. Examine the items, and then apply the decisions. A message such as "lgtm" accepts the recommendations above.',
    '- When the message decides only some of the items, write the report for the other items only, and wait for those decisions. List the items that the message decides, with the decision that you understood.',
    '- When it is not clear which item an answer is for, or when the code shows that a decision is not correct or not possible now, include that item in the report and say why.',
    '- When the message asks a question, answer it in the report. A question is not a decision.',
    '',
  ];
}

function formatPr(status: PrStatusRow): string {
  return `PR #${status.pr_number} (${status.title ?? 'Untitled'}, ${status.pr_url})`;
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
  number: number | undefined,
  fixPr: PrStatusRow,
  threads: ReadonlyMap<string, PrReviewThreadDetail>,
  feedbackBody: string | undefined
): string[] {
  const location = item.path && (item.line ? `${item.path}:${item.line}` : item.path);
  const lines = [
    `#### ${number}. ${item.title}`,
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
    formatNullableLine('Record item number', item.item_number),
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
  addText('Original text', feedbackBody ?? item.original_text);
  if (feedbackBody && item.original_text && !feedbackBody.includes(item.original_text)) {
    addText('Recorded item text', item.original_text);
  }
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
    '- `sourceKey` and `itemNumber`: copy the source key and the record item number from the item above. The record item number is not the number in the heading of the item.',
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
