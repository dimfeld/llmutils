import type { PrFixMode } from './pr_fix_items.js';
import { buildEndSessionInstructions } from './pr_fix_rebase.js';

/**
 * The parts of the `tim pr fix` prompt that are different in the interactive mode and the
 * unattended mode. The unattended text must never tell the agent to ask the user or to wait:
 * no one can answer, and the session ends after one turn.
 */
export interface PrFixModeSections {
  /** How to answer feedback that is not a review thread. */
  additionalFeedback: string[];
  /** What to do when all of the requested changes are done. */
  changesRequestedDone: string[];
  /** The end of the triage section: duplicates, tiers, and items from a person. */
  tiers: string[];
  /** The sections from the automatic items to the end of the session. */
  workflow: string[];
  /** The numbered steps of the responsibilities section, from step 3. */
  responsibilities: string[];
  /** Extra steps for the GraphQL review, after the reply step. */
  newThreadSteps: string[];
  resolving: string[];
}

/** Where the agent writes the items of one PR, and how it records them. */
export interface PrFixRecordTarget {
  prUrl: string;
  /** Absolute path of the JSON file. */
  inputPath: string;
  jobId?: number;
}

export interface PrFixModeSectionOptions {
  mode: PrFixMode;
  endSessionTool: boolean;
  recordTargets: readonly PrFixRecordTarget[];
}

export function buildPrFixModeSections(options: PrFixModeSectionOptions): PrFixModeSections {
  switch (options.mode) {
    case 'interactive':
      return buildInteractiveSections(options);
    case 'unattended':
      return buildUnattendedSections(options);
    default: {
      const unknownMode: never = options.mode;
      throw new Error(`Unknown PR fix mode: ${String(unknownMode)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Shared text

const AUTO_FIX_TIER =
  '- **Auto-fix**: You are confident that the item is correct, and the fix is clear and local. There is only one reasonable way to fix it. Examples: a real bug with an obvious fix, a missing null or error check, a typo, an incorrect comment or doc, a small naming or style nit, a missing test for code that this PR adds, a formatting or lint issue.';

const AUTO_DECLINE_TIER =
  'You are confident that the item is incorrect or does not apply, and you can give a specific reason that you verified. Examples: the reported bug cannot occur and you verified why, code that the comment calls unused is used by a stacked branch, the issue is already fixed in the current code, the suggestion would break a requirement that the PR description or plan states.';

const NEEDS_DECISION_CONDITIONS = [
  '  - The fix changes a public API, a data format, a database schema, configuration, or user-visible behavior in a way that the reviewer did not specify exactly.',
  '  - There are two or more reasonable ways to fix the item, or the item is about design, architecture, scope, or a trade-off.',
  '  - The fix is large, or it changes code outside of the changes in this PR.',
];

const RESEARCH_RULE =
  'Research each item before you decide about it: read the referenced code, trace the relevant call paths, check the stacked branches (see "Stacked Branches" below), and check related code or history as needed. Then put each item into one of these tiers:';

const DUPLICATE_RULE =
  'Different items often report the same issue, for example when several reviewers reviewed the PR. When two or more items describe the same underlying issue, treat them as one item. In the report, show each source of the item with its author, file, and line.';

const AUTOMATIC_ITEMS_INTRO = [
  '## Automatic Items',
  '',
  'Before you change code for the automatic items, write a short message that lists each auto-fix and auto-decline item. For each item, first state the problem that you are responding to, then the action. Give enough detail that the user can identify the item without other context:',
  '',
  '- The source: the author and `<file>:<line>` (or "PR comment" or "review summary" when the item has no file).',
  '- The problem: what the reviewer reported, in specific terms. Name the function, variable, or behavior, and the condition that causes the problem. Quote a short part of the original complaint when it helps. Do not write only a general label such as "fix null check" or "address review comment".',
  '- The action: the change that you will make, or the reason that you decline the item.',
  '',
  'For example: "`src/foo.ts:42` (reviewer-bot): `parseConfig` throws when `options.path` is undefined, because it calls `path.resolve` before the check. Fix: move the undefined check before the call." Do the same when you start work on each item, so that the progress messages also say which problem each change responds to.',
  '',
];

const UNCLEAR_FIX_RULE =
  'If a fix that you thought was automatic turns out to be not clear, larger than expected, or it breaks other code, stop that fix, undo it, and move the item to **Needs decision**.';

const DONE_AUTOMATICALLY_REPORT = [
  '### Done automatically',
  '',
  'Do not use a markdown table for these items. Give each item its own heading section, and use the same format for every item.',
  '',
  'Put the items in this order, in separate groups with a `####` heading for each group: first the auto-fix items with `Behavior change: no`, then the auto-decline items, and last the auto-fix items with `Behavior change: yes`. Show the behavior-change group last so that the user can examine those fixes in more detail. Do not show an empty group.',
  '',
  'In each group, give each item a `#####` heading with a short title for the issue. Under the heading, use this format:',
  '',
  '```',
  '##### <short title of the issue>',
  '',
  '- **Source:** <author>, `<file>:<line>` (one line for each source if several items report the same issue)',
  '- **Reviewer said:**',
  '  > <quote of the original complaint>',
  '- **Fixed:** <what you changed>  OR  **Declined:** <the specific reason>',
  '- **Behavior change:** yes | no  (auto-fix items only)',
  '- **Before:** <what the code did before the fix>  (behavior-change items only)',
  '- **Now:** <what the code does now>  (behavior-change items only)',
  '```',
  '',
  'Quote the original complaint of the reviewer. If the original text is long, quote the sentences that state the problem. Do not replace the complaint with only your summary or with only the action that you took: the user must be able to see what the reviewer asked for and compare it with what you did.',
  '',
  'A fix that changes what the code does at runtime, for example a bug fix or new error handling, is a behavior change. A change to comments, docs, names, formatting, types only, or tests only is not a behavior change.',
  '',
  'If there are no automatic items, say so in one line.',
  '',
];

/** How to show the items that need a decision. `titleFormat` is the text of each heading. */
export function buildNeedsDecisionReport(titleFormat: string = '<short title>'): string[] {
  return [
    '### Needs your decision',
    '',
    `Do not use a markdown table for these items. Give each item its own \`####\` heading with its number and a short title, for example \`#### 1. ${titleFormat}\`. Under the heading, use the same format for every item:`,
    '',
    '1. Show the whole original text of the item, unchanged, with its author, file, and line.',
    '2. If your research found information that is necessary to make the decision, put it under a separate label such as "**Additional context (from research):**". Do not mix your findings into the original text.',
    '3. List the options, with letters (A, B, ...). Usually the options are to fix the item in a specific way, or not to fix it with a reason.',
    '4. Give your recommendation, for example `Recommendation: A`, with a short reason.',
    '',
  ];
}

const APPLY_CHANGES_STEPS = [
  '4. Apply focused changes that resolve the raised concerns without altering unrelated code.',
  "5. Run the repository's formatter, type checking, linting, tests, and any other checks that CI runs, as appropriate to the files you changed. Make sure all of them pass before you commit, so the push does not fail CI. Add tests only when necessary to cover the fixes.",
  '6. Commit the code changes. If the repository uses jj, update the current bookmark to the commit you created before pushing, for example `jj bookmark set <current-bookmark> -r @-` after `jj commit` creates the new empty working-copy commit.',
];

// ---------------------------------------------------------------------------
// Recording

const RECORD_FILE_EXAMPLE = {
  items: [
    {
      sourceKey: 'thread:PRRT_example1',
      itemNumber: 1,
      sourceUpdatedAt: '2026-01-31T10:00:00Z',
      outcome: 'fixed',
      title: 'parseConfig throws without a path',
      author: 'reviewer[bot]',
      path: 'src/foo.ts',
      line: 42,
      originalText: 'The original text of this item, unchanged.',
      action: 'Moved the undefined check before the call.',
      behaviorChange: true,
    },
    {
      sourceKey: 'thread:PRRT_example1',
      itemNumber: 2,
      sourceUpdatedAt: '2026-01-31T10:00:00Z',
      outcome: 'needs_decision',
      title: 'Use one retry limit for all requests',
      author: 'reviewer[bot]',
      path: 'src/foo.ts',
      line: 42,
      originalText: 'The original text of this item, unchanged.',
      context: 'What your research found.',
      options: ['A: Use one shared limit of 3.', 'B: Keep the separate limits.'],
      recommendation: 'A: The two limits already have the same value.',
    },
    {
      sourceKey: 'comment:123456',
      itemNumber: 1,
      sourceUpdatedAt: '2026-01-31T11:00:00Z',
      outcome: 'duplicate',
      title: 'Retry limits are different',
      author: 'octocat',
      originalText: 'The original text of this item, unchanged.',
      duplicateOf: 'thread:PRRT_example1#2',
    },
  ],
};

/** One list entry for each PR, with the file and the command that records it. */
export function buildRecordCommands(
  targets: readonly PrFixRecordTarget[],
  options: { updateItems?: boolean } = {}
): string[] {
  const updateFlag = options.updateItems ? ' --update-items' : '';
  return targets.map(
    ({ prUrl, inputPath, jobId }) =>
      `- For ${prUrl}, write the file \`${inputPath}\`. Then run:\n  \`tim pr record-fix-items ${prUrl} --input ${inputPath}${updateFlag}${jobId === undefined ? '' : ` --job-id ${jobId}`}\``
  );
}

function buildRecordSection(when: string[], targets: readonly PrFixRecordTarget[]): string[] {
  const commands = buildRecordCommands(targets);
  return [
    '## Recording the Items',
    '',
    'tim keeps a record of each item that a session handles. Write all items to a JSON file and store them with a tim command. Make the directory of the file if it does not exist. Do not commit the file.',
    '',
    ...when,
    '',
    ...(commands.length > 0
      ? commands
      : [
          '- For each PR, write a JSON file in `.tim/tmp/`. Then run:\n  `tim pr record-fix-items <PR URL> --input <file>`',
        ]),
    '',
    'The file has this format:',
    '',
    '```json',
    JSON.stringify(RECORD_FILE_EXAMPLE, null, 2),
    '```',
    '',
    'Rules for the file:',
    '',
    '- `sourceKey` and `sourceUpdatedAt`: copy the "Source key" and "Updated at" values of the thread, comment, or review summary. Do not make your own key. For a new thread that you made, use `thread:<ID of the new thread>` and leave out `sourceUpdatedAt`.',
    '- `itemNumber`: when one source has several items, number them from 1 in the order of the text. These numbers are not the numbers in your report. A source with one item has only the number 1.',
    '- `outcome`: `fixed`, `declined`, `needs_decision`, or `duplicate`.',
    '- `title`: necessary for every item. `originalText`: the whole original text of the item, unchanged.',
    '- `action`: what you changed, or the reason that you declined the item. It is necessary for `fixed` and `declined`.',
    '- `behaviorChange`: `true` for a fix that changes what the code does at runtime.',
    '- `options`, `recommendation`: necessary for `needs_decision`. Put the information from your research in `context`, so that the user can decide without more research.',
    '- `fixBranch`: the branch where the change must go. Leave it out when this is the branch of the PR that has the feedback. When the code belongs to a different PR of the stack, give the branch of that PR, and give the reason in `context`.',
    '- Duplicates: when items from different sources report the same issue, record one item for each source. Give the first item the full outcome. Prefer an item with a review thread as the first item. Give each other item the outcome `duplicate`, and set `duplicateOf` to the first item as `<sourceKey>#<itemNumber>`.',
    '- The items of a source replace all earlier items of that source. Thus, always include all items of each source in the file.',
    '- When a comment or a review summary has only issues that were already fixed before this session, record them as `fixed`, and say in `action` that they were already fixed. Then a later session does not examine them again.',
    '- Do not record context, or purely informational comments.',
    '',
    'If the command reports a problem, nothing was recorded. Correct the file and run the command again.',
    '',
  ];
}

// ---------------------------------------------------------------------------
// Replies

/**
 * How to publish replies on review threads, and how to resolve the threads. `newThreadSteps` are
 * extra steps that come after the reply step.
 */
export function buildReviewReplyInstructions(newThreadSteps: readonly string[] = []): string[] {
  return [
    'Every comment posted to the PR, including review-thread replies and standalone PR comments, must start with `AI Response: ` so it is clear the message came from the bot and not the actual user.',
    '',
    '## GraphQL Review Reply Workflow',
    '',
    'Batch review-thread replies through GitHub GraphQL instead of a tim CLI command:',
    '',
    '1. Group the threads that need a reply (addressed threads and threads with issues you decided not to fix) by PR URL.',
    '2. For each PR, get its PR node ID. You can query the PR by owner/repo/number from the PR URL:',
    "   `gh api graphql -f query='query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){id}}}' -f owner=OWNER -f repo=REPO -F number=NUMBER`",
    '3. Create one pending review for that PR and save the returned `pullRequestReview.id`:',
    '   `mutation($pr:ID!){addPullRequestReview(input:{pullRequestId:$pr}){pullRequestReview{id}}}`',
    '4. Add each thread reply to that pending review with the provided PRRT thread ID:',
    '   `mutation($review:ID!,$thread:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewId:$review,pullRequestReviewThreadId:$thread,body:$body}){comment{id url}}}`',
    ...newThreadSteps,
    '5. Submit the pending review so the replies are published:',
    '   `mutation($review:ID!){submitPullRequestReview(input:{pullRequestReviewId:$review,event:COMMENT}){pullRequestReview{id url state}}}`',
    '',
    'Do not leave a pending review unsubmitted. If a GraphQL mutation fails, report the failing PR URL, thread ID, and mutation step.',
    '',
    '## Resolving Review Threads',
    '',
    'After the pending review is submitted, resolve each fully handled review thread with its PRRT thread ID:',
    '   `tim pr resolve <PRRT thread ID>`',
    '',
  ];
}

// ---------------------------------------------------------------------------
// Interactive

function buildInteractiveSections(options: PrFixModeSectionOptions): PrFixModeSections {
  return {
    additionalFeedback: [
      'The review summaries and conversation comments above, plus the review threads, are the feedback to act on. When you address or decide not to fix feedback that is not represented as a review thread, leave a standalone PR comment using:',
      '   `tim pr comment <PR URL or owner/repo#number> "explanation of fix or reason for not fixing"`',
    ],
    changesRequestedDone: [
      'If you find that all of the requested changes are done, say so in the report, and give the evidence for each reviewer request. Then add a **Needs decision** item that recommends to request a new review from the reviewers who requested changes. If the user agrees, request the review with `gh pr edit <PR URL> --add-reviewer <login>`. Do not request a review without the agreement of the user. Do not record this item.',
    ],
    tiers: [
      `${DUPLICATE_RULE} When you reply about a duplicated issue, reply on each of the duplicate threads or comments.`,
      '',
      RESEARCH_RULE,
      '',
      AUTO_FIX_TIER,
      `- **Auto-decline**: ${AUTO_DECLINE_TIER}`,
      '- **Needs decision**: All other items. Always use this tier when one of these conditions is true:',
      ...NEEDS_DECISION_CONDITIONS,
      '  - A person (not a bot) wrote the item and you do not agree with it, or the item is a question to the author.',
      '  - You are not confident about the tier.',
      '',
      'When you are not sure which tier is correct, use **Needs decision**. If the user already gave clear instructions about an item, follow those instructions instead of the tiers.',
    ],
    workflow: [
      ...AUTOMATIC_ITEMS_INTRO,
      'Handle the auto-fix and auto-decline items first, without asking the user. Fix the auto-fix items, run the checks, and commit. Do not push yet, and do not reply to or resolve review threads yet. Then write the report. If there are no automatic items, go directly to the report.',
      '',
      'Do not push anything until all of the review feedback is handled. This includes the PR branch, the stacked branches, and branches that you rebased. Push only one time, as described in "Pushing the Fixes" below.',
      '',
      UNCLEAR_FIX_RULE,
      '',
      '## Report',
      '',
      'After you handle the automatic items, write one report message for the user with these sections:',
      '',
      ...DONE_AUTOMATICALLY_REPORT,
      'If there are items that need a decision, also say in the report that the automatic fixes are committed locally, and that you will push them and post the replies after the user decides.',
      '',
      ...buildNeedsDecisionReport(),
      'At the end of the report, tell the user that they can reply "lgtm" to accept all of your recommendations, or give an answer for each item by its number. If there are no items that need a decision, say so in one line and do not ask the user a question.',
      '',
      ...buildRecordSection(
        [
          'Record the items in the same turn as the report, immediately after you write the report. Include the items that need a decision, so that tim shows them while the user thinks.',
          '',
          'When the user decided the open items and you applied the decisions, record the final outcomes: change the outcome and the action of each decided item in the same file, keep the other items, and run the command again. An item that the user chose not to fix has the outcome `declined`.',
        ],
        options.recordTargets
      ),
      '## After the User Decides',
      '',
      'Wait for the answer of the user before you change code for an item that needs a decision. Then apply the decisions as described in "Responsibilities" below. When all decisions are applied and committed, push and publish the replies, as described in "Pushing the Fixes" below. Then record the final outcomes, as described in "Recording the Items" above.',
      '',
      '## Pushing the Fixes',
      '',
      'Push only after all of the review feedback is handled:',
      '',
      '- If the report has no items that need a decision, push after you write the report.',
      '- If the report has items that need a decision, push after the user decides and you apply and commit all of the decisions.',
      '',
      'Then push the PR branch together with each stacked branch that you rebased or changed, in one step. After the push, reply to every handled item (the automatic items and the decided items) and resolve their review threads, as described in "Responsibilities" below.',
      '',
      'Always reply to and resolve every outstanding issue, unless the user explicitly tells you to leave a specific issue unresolved. When the user says to "ignore", "skip", or "not fix" an issue, that does not mean to leave it alone. It means that you do not change the code for that issue, but you still reply that it will not be fixed, give the reason, and resolve the thread. If the user does not give a reason, use the reason that you can infer from the conversation, for example that the user chose not to address it.',
      '',
      'A reply alone is not sufficient. After you publish the replies for the decided items, you must also run `tim pr resolve <PRRT thread ID>` for each of those review threads. This applies to items that you fixed and to items that the user chose not to fix. Before you finish, examine each review thread from the "Needs your decision" section and make sure that it is resolved.',
      '',
      ...(options.endSessionTool
        ? buildEndSessionInstructions([
            'The report has no items that need a decision, or the user already decided all of them and you applied the decisions.',
            'One of these is true: every fix that you made without a decision from the user has `Behavior change: no`, or the report had items that needed a decision and the user answered them. In the second case, the user saw the behavior-changing automatic fixes in the same report when they gave their decisions, so those fixes do not prevent you from ending the session. Auto-decline items also do not prevent you from ending the session.',
            'You pushed all of the fixes (see "Pushing the Fixes" above).',
            'Every review thread that you replied to is resolved (see "Resolving Review Threads" below), unless the user told you to leave it unresolved.',
            'You recorded the final outcome of every item (see "Recording the Items" above).',
            'The user is not in a conversation with you that is still continuing.',
          ])
        : []),
    ],
    responsibilities: [
      '3. Put each item into a tier, as described in "Triage" above. Do steps 4 to 6 for the automatic items before the report, and again for the items that the user decided after the report. Do steps 7 to 11 only one time, after all of the items are handled (see "Pushing the Fixes" above).',
      ...APPLY_CHANGES_STEPS,
      '7. When all of the items are handled, push the branch/bookmark changes to the PR before replying to review comments. At the same time, push any stacked branches that you rebased or changed (see "Stacked Branches" above). Do not push before all of the items are handled.',
      '8. Reply to each addressed review thread (automatic and decided items) with a concise explanation of what changed using one pending GraphQL review per PR, then submit that pending review with event `COMMENT`.',
      '9. For addressed feedback that was not a review-thread comment, leave an appropriate PR comment describing the change using:',
      '   `tim pr comment <PR URL or owner/repo#number> "explanation of fix"`',
      '10. For each actionable issue that you decide not to fix, or that the user tells you not to fix, also leave a reply that gives the reason. Use the same pending GraphQL review for review threads, and `tim pr comment` for other feedback. Give the specific reason, for example: the suggestion is incorrect, the behavior is intentional, the issue is out of scope for this PR, or the user chose to defer it. When one comment lists several issues, a single reply can cover both the fixed issues and the issues not fixed. You do not need to reply about issues that later comments show were already handled, or about purely informational items.',
      '11. After the replies are published, resolve each review thread that you replied to, but only when every issue in that thread was actually fixed or was intentionally not fixed (with the reason given in your reply). Do not resolve a thread when any of its issues is still open, for example because you are waiting for the user to decide, or because a fix failed or was not pushed. See "Resolving Review Threads" below.',
      '12. Before finishing, make sure you have reviewed all provided AI comments, that each actionable issue has a reply that says it was fixed or why it was not fixed, and that each fully handled review thread is resolved. Do this check for the automatic items and for the items that the user decided. A thread that has a reply but is not resolved is not finished.',
    ],
    newThreadSteps: [],
    resolving: [
      'Resolve a thread only after its reply was published successfully. Do not resolve threads that you did not reply to. Do not stop after the reply: each fully handled thread that you replied to must also be resolved, including threads for items that the user decided. PR-level review summaries and conversation comments are not review threads and cannot be resolved.',
    ],
  };
}

// ---------------------------------------------------------------------------
// Unattended

function buildUnattendedSections(options: PrFixModeSectionOptions): PrFixModeSections {
  return {
    additionalFeedback: [
      'The review summaries and conversation comments above, plus the review threads, are the feedback to act on. This session is unattended: no one reads your messages while you work, and no one can answer a question.',
      '',
      'When you fix an item that is not represented as a review thread, or decline such an item from a bot, leave a standalone PR comment using:',
      '   `tim pr comment <PR URL or owner/repo#number> "explanation of fix or reason for not fixing"`',
      '',
      'For an item from a person, leave a PR comment only when you fixed the item. In all other cases, record the item only in tim.',
    ],
    changesRequestedDone: [
      'If you find that all of the requested changes are done, say so in the report, and give the evidence for each reviewer request. The user then decides if a new review is necessary. Do not request a review, and do not record an item for this.',
      '',
      'If an issue from a resolved thread needs a decision, first make the thread unresolved again with this GraphQL mutation, because tim shows only the decisions of unresolved threads. Then handle the thread as described in "Items That Need a Decision" below:',
      '   `mutation($thread:ID!){unresolveReviewThread(input:{threadId:$thread}){thread{id isResolved}}}`',
    ],
    tiers: [
      `${DUPLICATE_RULE} When you reply about a duplicated issue, reply on each of the duplicate threads or comments, but obey the rules for feedback from a person below.`,
      '',
      'Each thread, comment, and review summary above says if its author is a bot or a person. The author of a thread is the author of its first comment. These rules apply to feedback from a person:',
      '',
      '- Never decline an item from a person. When you do not agree with it, or it does not apply, it needs a decision.',
      '- Reply only when you made a clear fix for the item. Do not reply about an item that needs a decision.',
      '',
      RESEARCH_RULE,
      '',
      AUTO_FIX_TIER,
      `- **Auto-decline**: Only for items from a bot. ${AUTO_DECLINE_TIER}`,
      '- **Needs decision**: All other items. Always use this tier when one of these conditions is true:',
      ...NEEDS_DECISION_CONDITIONS,
      '  - A person (not a bot) wrote the item and you do not agree with it, or the item is a question to the author.',
      '  - You are not confident about the tier.',
      '',
      'When you are not sure which tier is correct, use **Needs decision**. The user makes these decisions later, in a different session.',
    ],
    workflow: [
      ...AUTOMATIC_ITEMS_INTRO,
      'Then do all of the work in this one turn, in this order:',
      '',
      '1. Fix the auto-fix items, run the checks, and commit.',
      '2. Push all of the changes one time (see "Pushing the Fixes" below). Do this also when some items need a decision, and also when a fix changes behavior.',
      '3. Publish the replies and the new threads, and resolve the threads that are fully handled.',
      '4. Record all items in tim (see "Recording the Items" below).',
      '5. Write the report as your final message.',
      '',
      UNCLEAR_FIX_RULE,
      '',
      '## Items That Need a Decision',
      '',
      'Do not change code for an item that needs a decision. Research it well, because the user decides later and must not need more research. Find the options and make a recommendation. Then do this, according to the source of the item:',
      '',
      '- **Review thread from a bot**: reply on the thread with the options and your recommendation. Leave the thread unresolved. Record the item.',
      '- **Review thread from a person**: do not reply about this item. Leave the thread unresolved. Record the item.',
      '- **Item from a bot without a thread**, for example an issue in a review summary: make a new review thread that has the original text, the options, and your recommendation (see "GraphQL Review Reply Workflow" below). Use a file-level thread when the line is not in the diff of the PR. Record the item with the key of the new thread and the original author. Also record the item with its original source key, with the outcome `duplicate` of the new item. If the item names no file, or its file is not in the diff of the PR, do not make a thread, and record the item only with its original source key.',
      '- **Item from a person without a thread**: do not reply, and do not make a thread. Record the item only in tim.',
      '',
      'A thread with several items stays unresolved while one of its items needs a decision. Do the clear items of that thread, and record each item with its own outcome. In the reply on a thread from a person, write only about the items that you fixed.',
      '',
      '## Pushing the Fixes',
      '',
      'When the automatic fixes are committed, push the PR branch together with each stacked branch that you rebased or changed, in one step. Push only one time. The items that need a decision do not delay the push.',
      '',
      'If you did not change or rebase a branch, a push is not necessary. If you cannot resolve a conflict in a stacked branch with confidence, do not push that branch, and describe the conflict in the report.',
      '',
      ...buildRecordSection(
        [
          'Record the items after you publish the replies and before you write the report. Include every item: fixed, declined, duplicate, and the items that need a decision. Do this also when a step before it failed, for example the push. In that case, record an item as `fixed` only when its fix is pushed. Record the other items as `needs_decision`, and describe the failure in `context`.',
        ],
        options.recordTargets
      ),
      '## Report',
      '',
      'Your last message is the report. Write it after all other work is complete, because the session ends after it. It has these sections:',
      '',
      ...DONE_AUTOMATICALLY_REPORT,
      ...buildNeedsDecisionReport(),
      'If there are no items that need a decision, say so in one line. Do not put a question in the report. The user finds the open decisions in tim.',
      '',
      '## Ending the Session',
      '',
      'This session ends by itself when your turn ends. Do not end your turn before all items are handled, pushed, and recorded. Do not leave commands or tasks running in the background when your turn ends.',
      '',
    ],
    responsibilities: [
      '3. Put each item into a tier, as described in "Triage" above.',
      ...APPLY_CHANGES_STEPS,
      '7. Push the branch/bookmark changes to the PR before replying to review comments. At the same time, push any stacked branches that you rebased or changed (see "Stacked Branches" above).',
      '8. Reply to each review thread with a fixed item with a concise explanation of what changed. Also reply to the threads from a bot that have a declined item or an item that needs a decision. Use one pending GraphQL review per PR, add the new threads to the same review, then submit that pending review with event `COMMENT`.',
      '9. For fixed feedback that was not a review-thread comment, leave an appropriate PR comment describing the change using:',
      '   `tim pr comment <PR URL or owner/repo#number> "explanation of fix"`',
      '10. For each actionable issue from a bot that you decline, also leave a reply that gives the reason. Use the same pending GraphQL review for review threads, and `tim pr comment` for other feedback. Give the specific reason, for example: the suggestion is incorrect, the behavior is intentional, or the issue is out of scope for this PR. When one comment lists several issues, a single reply can cover all of them. You do not need to reply about issues that later comments show were already handled, or about purely informational items.',
      '11. After the replies are published, resolve each review thread in which every issue was fixed or declined. Do not resolve a thread when one of its issues needs a decision, or when a fix failed or was not pushed. See "Resolving Review Threads" below.',
      '12. Before finishing, make sure that you reviewed all provided feedback, that each fully handled review thread has a reply and is resolved, that each thread with an open decision is unresolved, and that every item is recorded.',
    ],
    newThreadSteps: [
      '   Also use this pending review to make a new review thread for each item from a bot that needs a decision and has no thread. Do this before you submit the review, and save the returned `thread.id` for the record file. Start the body with `AI Response: `, and name the original author.',
      '   - On a line that is in the diff: `mutation($review:ID!,$path:String!,$line:Int!,$body:String!){addPullRequestReviewThread(input:{pullRequestReviewId:$review,path:$path,line:$line,side:RIGHT,subjectType:LINE,body:$body}){thread{id}}}`',
      '   - On the file, when the line is not in the diff: `mutation($review:ID!,$path:String!,$body:String!){addPullRequestReviewThread(input:{pullRequestReviewId:$review,path:$path,subjectType:FILE,body:$body}){thread{id}}}`',
    ],
    resolving: [
      'Resolve a thread only after its reply was published successfully. Do not resolve threads that you did not reply to, and do not resolve a thread that has an item that needs a decision. Do not stop after the reply: each fully handled thread that you replied to must also be resolved. PR-level review summaries and conversation comments are not review threads and cannot be resolved.',
    ],
  };
}
