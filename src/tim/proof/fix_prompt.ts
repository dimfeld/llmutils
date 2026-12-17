import * as z from 'zod/v4';

import { buildJjBookmarkConflictInstructions } from '../commands/pr_fix_rebase.js';
import { buildStackChangeSteps } from '../commands/stack_change_steps.js';
import type { StackedBranch } from '../shepherd_bot/stack.js';
import type { ProofFailure } from './outcome.js';
import { scenarioLabel, toInlineMarkdown } from './report.js';
import type { StoredProofResult } from './results_schema.js';
import { checkTitleKey, scenarioIdKey } from './stored_result.js';

/** The PRs of a plan after a split, from the lowest branch to the tip. */
export interface ProofFixStack {
  branches: StackedBranch[];
  /** The branch with the complete feature. Proof runs on it. */
  tipBranch: string;
}

export interface BuildProofFixPromptOptions {
  planTitle: string;
  planGoal: string;
  planFilePath: string | null;
  failures: ProofFailure[];
  /** Map of evidence file name to its absolute path. */
  evidencePaths: ReadonlyMap<string, string>;
  /** Absolute path of the file for failures that are not defects. */
  notDefectsPath: string;
  usingJj: boolean;
  /** Set when the plan has a split stack of PRs. */
  stack?: ProofFixStack;
}

const notDefectsFileSchema = z.object({ notDefects: z.array(z.unknown()) });
const notDefectSchema = z.object({
  scenarioId: z.string(),
  check: z.string(),
  reason: z.string().trim().min(1),
});

const notDefectsExample: { notDefects: z.input<typeof notDefectSchema>[] } = {
  notDefects: [
    {
      scenarioId: 'AS-2',
      check: 'The list shows ten rows',
      reason: 'The plan says that the list shows 20 rows, and the list shows 20 rows.',
    },
  ],
};

function failureKey(scenarioId: string, checkTitle: string): string {
  return JSON.stringify([scenarioIdKey(scenarioId), checkTitleKey(checkTitle)]);
}

/**
 * Adds the reasons from the file of the fix agent to the failures of `result`. Ignores an entry
 * without a reason or without a matching failure. `error` says why the file was not usable.
 */
export function applyNotDefectReasons(
  result: StoredProofResult,
  fileText: string
): { result: StoredProofResult; error?: string } {
  let json: unknown;
  try {
    json = JSON.parse(fileText);
  } catch (error) {
    return { result, error: `it is not valid JSON: ${(error as Error).message}` };
  }
  const file = notDefectsFileSchema.safeParse(json);
  if (!file.success) {
    return { result, error: z.prettifyError(file.error) };
  }

  const reasons = new Map<string, string>();
  for (const entry of file.data.notDefects) {
    const parsed = notDefectSchema.safeParse(entry);
    if (parsed.success) {
      reasons.set(failureKey(parsed.data.scenarioId, parsed.data.check), parsed.data.reason);
    }
  }
  return {
    result: {
      ...result,
      scenarios: result.scenarios.map((scenario) => ({
        ...scenario,
        checks: scenario.checks.map((check) => {
          const reason =
            check.state === 'fail' ? reasons.get(failureKey(scenario.id, check.title)) : undefined;
          return reason ? { ...check, notDefectReason: reason } : check;
        }),
      })),
    },
  };
}

function formatFailure(
  { scenario, check }: ProofFailure,
  evidencePaths: ReadonlyMap<string, string>
): string {
  const parts = [
    `### ${scenarioLabel(scenario)}`,
    `- Scenario ID: \`${scenario.id}\`\n- Failed check: "${toInlineMarkdown(check.title)}"`,
  ];
  const addText = (label: string, text: string | undefined): void => {
    if (text?.trim()) {
      parts.push(`**${label}:**\n\n${text.trim()}`);
    }
  };
  addText('Expected', scenario.expected);
  addText('Steps', scenario.steps?.map((step, index) => `${index + 1}. ${step}`).join('\n'));
  addText('Observed', check.observed);
  addText('Steps to reproduce', check.reproduction ?? 'The proof agent gave no steps.');
  addText('Simulated services', check.simulated?.join(', '));
  addText(
    'Note',
    [check.carriedOver?.explanation, check.stateChange?.explanation].filter(Boolean).join(' ')
  );
  addText(
    'Evidence',
    check.evidence
      ?.flatMap((filename) => evidencePaths.get(filename) ?? [])
      .map((filePath) => `- ${filePath}`)
      .join('\n')
  );
  return parts.join('\n\n');
}

function buildCommitSection(options: BuildProofFixPromptOptions): string {
  const { stack, usingJj } = options;
  if (!stack) {
    return `## Commit

Do not commit and do not push. tim runs the required commands and commits your changes after this session.`;
  }
  const checkout = usingJj ? `jj new "${stack.tipBranch}"` : `git checkout ${stack.tipBranch}`;
  return `## Branches

The work of this plan is in a stack of pull requests. The checked-out branch \`${stack.tipBranch}\` is the top of the stack and has the complete feature. Put each fix on the branch that has the defect:

1. Find the branch that added the defect, and make the fix there. If the defect existed before the stack, or if the branch is not clear, use the branch that is the most appropriate for the change.
2. Make a separate commit for each fix. Do not put a fix for a lower branch into a commit on a higher branch.
3. After each commit, restack all branches of the stack above that branch. Resolve the conflicts and keep the intent of both sides.
4. Run the formatter, type checking, linting, and the applicable tests of the repository on the changed branch before you commit. After the last restack, also run the checks on the tip.
5. Push the changed branches.
6. At the end, check out the tip: \`${checkout}\`. This is necessary, because the next proof run tests the checked-out code.

Change and push only the branches in the list below. Other branches do not belong to this plan, also when they are based on these branches.

${[
  ...buildStackChangeSteps(stack.branches, usingJj, 'a fix for a failure in this session'),
  ...(usingJj ? buildJjBookmarkConflictInstructions('unattended') : []),
]
  .join('\n')
  .trim()}`;
}

export function buildProofFixPrompt(options: BuildProofFixPromptOptions): string {
  return `# Fix Proof Failures

A plan in this repository was implemented. A proof agent then ran the product in named scenarios, and the checks below failed. Find the cause of each failure and correct the code. After this session, tim runs proof again for these scenarios.

## Plan

${options.planTitle}

${options.planGoal}
${options.planFilePath ? `\nRead the full plan in ${options.planFilePath}.\n` : ''}
## Failures

${options.failures.map((failure) => formatFailure(failure, options.evidencePaths)).join('\n\n')}

## Work

- Reproduce each failure first. Find its cause, and correct the cause and not only the symptom. Examine if the same defect is in other places.
- Add an automated test that fails without the fix, when this is practical.
- Keep the change small. Do not do other work.
- Do not edit the plan. Do not change the acceptance scenarios or their expected results to match the code.
- Do not change files in \`.tim/proofs\`.
- Run the applicable tests and checks of the repository.

## A failure that is not a defect

The proof agent can be wrong. For example, its setup was wrong, or the plan requires the behavior that it saw. If you are sure that a failure is not a defect, do not change the code for it. Instead, write this file: \`${options.notDefectsPath}\`. Give the scenario ID, the exact title of the failed check, and the reason. The user reads the reason.

\`\`\`json
${JSON.stringify(notDefectsExample, null, 2)}
\`\`\`

Do not use this file for a failure that you cannot fix. Do not write the file when each failure is a defect.

${buildCommitSection(options)}
`;
}
