import { parsePlanScenarios, type PlanScenario } from './acceptance_scenarios.js';
import { PROOF_REPORT_FILENAME } from './report.js';
import { PROOF_RESULTS_FILENAME, type AgentProofResultsInput } from './results_schema.js';

/** A failed check in the earlier result of the plan. */
export interface EarlierProofFailure {
  scenarioId: string;
  scenarioTitle: string;
  checkTitle: string;
}

/** A run that has to check only some scenarios. */
export interface ProofScenarioSelection {
  /** IDs of the scenarios that the run must check. */
  scenarioIds: string[];
  /** Why the scenarios run again, for example the diff of a fix. */
  context?: string;
}

interface EpicPlanReference {
  id: number;
  title: string;
}

/** The additional information for a run that covers the child plans of an epic. */
export interface ProofEpicPromptOptions {
  /** The implemented plans, in dependency order. */
  plans: (EpicPlanReference & { goal: string; details: string })[];
  /** The plans with the finished product. The first one is checked out. */
  tips: (EpicPlanReference & {
    branch: string;
    commit: string;
    merged: boolean;
    changedFiles: string[];
  })[];
  leftOut: (EpicPlanReference & { reason: string })[];
  usingJj: boolean;
}

export interface BuildProofPromptOptions {
  absoluteArtifactsDir: string;
  artifactsDir: string;
  goal: string;
  details: string;
  openFollowUpItems: Array<{ title: string; description?: string }>;
  scenarios: PlanScenario[];
  /** Scenarios that an earlier proof agent added. */
  earlierAddedScenarios: Array<{ id: string; title: string; expected?: string }>;
  earlierFailures: EarlierProofFailure[];
  selection?: ProofScenarioSelection;
  baseBranch: string;
  baseCommit: string | null;
  changedFiles: string[];
  instructions: string;
  sandboxedShell: boolean;
  /** Set only for an epic. Each tip has its own changed files, and `changedFiles` is not used. */
  epic?: ProofEpicPromptOptions;
}

/** An example of `results.json`. The fields that each check shows are the ones that its state needs. */
export const proofResultsExample: AgentProofResultsInput = {
  scenarios: [
    {
      id: 'AS-1',
      source: 'acceptance',
      title: 'A submitted order sends a notification',
      expected: 'The order channel in Slack shows a message with the order number.',
      steps: ['Start the Slack stand-in on port 4010.', 'Submit an order as a member.'],
      checks: [
        {
          title: 'The message contains the order number',
          state: 'pass',
          observed: 'The stand-in received one message with the text `Order 1042 submitted`.',
          simulated: ['Slack API'],
          evidence: ['AS-1/slack-request.json'],
        },
        {
          title: 'The message shows in a real Slack channel',
          state: 'not_verified',
          reason: 'external_service',
          service: 'Slack',
          observed: 'This machine has no connected Slack workspace.',
          unblock: 'Connect a test Slack workspace, and then run proof again.',
        },
      ],
    },
    {
      id: 'ADD-1',
      source: 'added',
      title: 'A viewer cannot submit an order through the API',
      expected: 'The API refuses the request and stores no order.',
      steps: ['Send POST /api/orders with the token of a viewer.'],
      checks: [
        {
          title: 'The API refuses the request',
          state: 'fail',
          observed: 'The API returned 201 and stored the order.',
          reproduction:
            '1. Run `bun run dev`.\n2. Run `ADD-1/submit-as-viewer.sh`.\n3. The response is 201, and not 403.',
          evidence: ['ADD-1/response.txt', 'ADD-1/submit-as-viewer.sh'],
        },
      ],
    },
  ],
};

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function formatEpicPlan(plan: ProofEpicPromptOptions['plans'][number]): string {
  const scenarios = parsePlanScenarios(plan.details).map(
    (scenario) =>
      `- ${scenario.id}: ${scenario.title} — Expected: ${oneLine(scenario.expected ?? scenario.text)}`
  );
  return [
    `#### Plan ${plan.id}: ${plan.title}`,
    ...(plan.goal.trim() ? [`Goal: ${plan.goal.trim()}`] : []),
    `Full plan: \`tim show ${plan.id} --full\``,
    ...(scenarios.length > 0 ? [`Scenarios of this plan:\n\n${scenarios.join('\n')}`] : []),
  ].join('\n\n');
}

function buildEpicTipSteps({ tips, usingJj }: ProofEpicPromptOptions): string {
  const checkOut = (commit: string): string =>
    usingJj ? `jj new ${commit}` : `git checkout --detach ${commit}`;
  const [first, ...others] = tips;
  const returnCommand =
    usingJj || first.merged ? checkOut(first.commit) : `git checkout ${first.branch}`;
  return `There is more than one tip, and no tip has the complete epic. Check each tip:

1. The code of plan ${first.id} is checked out now. Check it first.
2. Then check out each other tip in this workspace, and check it:
${others.map((tip) => `   - Plan ${tip.id}: \`${checkOut(tip.commit)}\``).join('\n')}
3. After each checkout, do the setup steps again that the code needs. For example, install the dependencies, apply the database migrations, and restart the server.
4. At the end, go back to the first tip: \`${returnCommand}\`.

Start the title of each check with the plan of its tip, for example "Plan ${first.id}: ". If a scenario applies to more than one tip, add one check for each tip.`;
}

function buildEpicSection(epic: ProofEpicPromptOptions): string {
  const parts = [
    `## Epic

This plan is an epic. Its work is in the child plans below. Check only the finished product, which is the code of the tips, because only that code will be merged.

- Do not check and do not report intermediate states. A later plan can replace what an earlier plan describes. Then the later plan is correct.
- The scenarios of the child plans tell you what the finished product must do. Make your own scenarios from them, with the source \`added\` and IDs such as \`ADD-1\`. Do not use the IDs of the child plans, because different plans use the same IDs. Name the child plan in the scenario title.
- For the state \`outdated\`, the quote can also come from the "Changes Made During Implementation" section of a child plan.`,
    `### Tips

${epic.tips
  .map(
    (tip) =>
      `- Plan ${tip.id} (${tip.title}): ${
        tip.merged
          ? `the work is merged into \`${tip.branch}\`, commit \`${tip.commit}\``
          : `branch \`${tip.branch}\`, commit \`${tip.commit}\`, not merged`
      }`
  )
  .join('\n')}`,
  ];
  if (epic.tips.length > 1) {
    parts.push(buildEpicTipSteps(epic));
  }
  parts.push(
    `### Child plans

In dependency order:

${epic.plans.map(formatEpicPlan).join('\n\n')}`
  );
  if (epic.leftOut.length > 0) {
    parts.push(
      `### Plans that are not in the product

The absence of this work is not a failure:

${epic.leftOut.map((plan) => `- Plan ${plan.id} (${plan.title}): ${plan.reason}`).join('\n')}`
    );
  }
  return parts.join('\n\n');
}

function formatChangedFiles(files: string[]): string {
  return files.length > 0 ? files.join('\n') : '(none)';
}

function buildChangedFilesSection({ epic, changedFiles }: BuildProofPromptOptions): string {
  if (!epic || epic.tips.length === 1) {
    return `## Changed files on this branch
${formatChangedFiles(epic ? epic.tips[0].changedFiles : changedFiles)}`;
  }
  return `## Changed files of each tip
${epic.tips
  .map((tip) => `### Plan ${tip.id} (${tip.title})\n${formatChangedFiles(tip.changedFiles)}`)
  .join('\n')}`;
}

function buildScenarioSection(options: BuildProofPromptOptions): string {
  const selected = options.selection
    ? new Set(options.selection.scenarioIds.map((id) => id.toUpperCase()))
    : undefined;
  const marker = (id: string): string =>
    selected ? (selected.has(id.toUpperCase()) ? ' [necessary]' : ' [optional]') : '';
  const isRunbookPlan = options.scenarios.some((scenario) => scenario.id.startsWith('RB-'));

  const parts: string[] = [];
  if (options.scenarios.length === 0) {
    parts.push(
      'The plan defines no scenarios. Make your own scenarios from the goal, the plan details, and the changed files, and mark each one as `added`.'
    );
  } else {
    parts.push(
      `The plan defines these scenarios. Use these IDs with the source \`acceptance\`. The full text is in the plan details below.

${options.scenarios.map((scenario) => `- ${scenario.id}: ${scenario.title}${marker(scenario.id)}`).join('\n')}`
    );
  }
  if (isRunbookPlan) {
    parts.push(
      'These scenarios come from the "Manual Testing Runbooks" section of an older plan. The expected outcomes in a runbook are requirements. Write them in the `expected` field. The steps and commands in a runbook are only hints, because the plan was written before the code. If a step does not match the finished product, find the correct way to test the same outcome. An incorrect step is not a failure of the feature.'
    );
  }
  if (options.earlierAddedScenarios.length > 0) {
    parts.push(
      `An earlier proof run added these scenarios. Use the same ID when you test the same behavior:

${options.earlierAddedScenarios.map((scenario) => `- ${scenario.id}: ${scenario.title}${marker(scenario.id)}${scenario.expected ? ` — Expected: ${scenario.expected.replace(/\s+/g, ' ')}` : ''}`).join('\n')}`
    );
  }
  if (options.earlierFailures.length > 0) {
    parts.push(
      `These checks failed in an earlier run. When you check this behavior again, use the same scenario ID and exactly the same check title, so that tim can see if the failure is fixed:

${options.earlierFailures.map((failure) => `- ${failure.scenarioId} (${failure.scenarioTitle}): "${failure.checkTitle}"`).join('\n')}`
    );
  }
  if (options.selection) {
    parts.push(
      `### This run is for selected scenarios

You must check each scenario marked [necessary]. Also check each other scenario that the change below can affect. If it is not clear which scenarios it can affect, check all scenarios of the plan. Write only the scenarios that you run to ${PROOF_RESULTS_FILENAME}. tim keeps the earlier results of the others.${options.selection.context?.trim() ? `\n\n${options.selection.context.trim()}` : ''}`
    );
  }
  return parts.join('\n\n');
}

export function buildProofPrompt(options: BuildProofPromptOptions): string {
  const dir = options.absoluteArtifactsDir;
  const sandboxNote = options.sandboxedShell
    ? `

Your shell commands run inside a sandbox. Browsers such as Chrome cannot start their own sandbox inside it. Commands that are allowed by approval rules (for example \`agent-browser\`) run outside the sandbox only when the complete command matches the rule. Thus, run each browser automation command (\`agent-browser\`, Playwright, etc.) as its own command. Do not combine it with other commands, pipes, redirects, or environment variable prefixes. To run several \`agent-browser\` steps in one command, use \`agent-browser batch "open <url>" "screenshot <path>" ...\`. If the browser still fails with a sandbox error, report the blocker. Do not disable the browser sandbox.`
    : '';
  const baseCommit = options.baseCommit ?? 'the merge base with the base branch';

  const openFollowUpItemsSection =
    options.openFollowUpItems.length > 0
      ? `### Open follow-up items
The following items are not done yet. Use them as context; they are not scenarios and do not need their own checks.
${options.openFollowUpItems
  .map(
    ({ title, description }) =>
      `- ${title}${
        description
          ? `\n${description
              .split(/\r?\n/)
              .map((line) => `  ${line}`)
              .join('\n')}`
          : ''
      }`
  )
  .join('\n')}`
      : '';

  return `# Proof Generation Task

A plan in this repository was implemented. Find out if the result works. Run the product in named scenarios, and record what occurs in each one. Try to find failures. Do not only collect evidence that the plan is complete. The progress notes in the plan are claims from the agents that did the work, and not facts.

tim reads your results, calculates the overall result, and writes the report. Other developers use the evidence to understand how the new features work.

## Order of work

1. Read the plan, the scenarios, the project instructions, and the diff of this branch. The base branch is \`${options.baseBranch}\`, and the base commit is ${options.baseCommit ? `\`${baseCommit}\`` : baseCommit}.
2. Before you run anything, write ${dir}/${PROOF_RESULTS_FILENAME} with every scenario that you will check. Add concrete steps to each plan scenario. Add your own scenarios, with IDs such as \`ADD-1\`, for the risks that you see in the diff: changed callers, error paths, data that already exists, permissions, and behavior that the plan does not mention. Give each scenario its checks, all with the state \`not_verified\` and the reason \`not_attempted\`. This records the expected results before you see the behavior.
3. Run the scenarios one at a time. Put the evidence for each one in \`${dir}/<scenario-id>/\`. Update ${PROOF_RESULTS_FILENAME} after each scenario, so that an interrupted run keeps its results.
4. Read ${PROOF_RESULTS_FILENAME} again at the end. Make sure that it is valid JSON and that each state agrees with the evidence.

Do not write ${PROOF_REPORT_FILENAME}, a verdict, or an overall result. tim makes these from ${PROOF_RESULTS_FILENAME}.

## Check states

- \`pass\`: the check ran, and the expected result occurred.
- \`fail\`: the check ran, and the observed result contradicts the expected result. \`reproduction\` is necessary: the exact steps that show the failure. When a check fails, first examine your own setup, data, and commands. If the setup was wrong, correct it and run the check again. If the failure is real, report it as \`fail\`, and never as \`not_verified\`.
- \`not_verified\`: the check did not run, or its result does not decide the question. \`reason\` and \`unblock\` (the action that would make the check possible) are necessary. The reasons are:
  - \`external_service\`: a third-party service or client is not available. \`service\` is necessary: the name of the service.
  - \`missing_access\`: the account, role, or record was not available, and you could not create it.
  - \`environment\`: the server, browser, or database did not work.
  - \`not_attempted\`: the check did not run, for example because there was no time.
  - \`inconclusive\`: the check ran, but its result does not decide the question.
- \`outdated\`: the expected result was changed on purpose during the implementation. \`decision\` is necessary: an exact quote from the "Changes Made During Implementation" section of the plan. Without a recorded decision, the state is \`fail\`.

## Rules

- Do not remove a scenario of the plan, and do not change its title or expected result to match the code.
- A check that uses a local stand-in for a real service proves only a part of the behavior. Split it. Report the part that the stand-in tests as its own check, with the name of the simulated service in \`simulated\`. Report the part that needs the real service as a different check, with the state \`not_verified\` and the reason \`external_service\`.
- If the plan corrects a bug, run the scenario that reproduces the bug on the base commit first, when this is practical, and then on the current code. Use a temporary worktree outside this repository, for example \`git worktree add --detach "$(mktemp -d)/base" ${options.baseCommit ?? '<base commit>'}\`. Remove it with \`git worktree remove --force <path>\` after use. If the scenario also passes on the base commit, it does not show the bug. Then use the state \`not_verified\` with the reason \`inconclusive\`.
- Tests, type checking, linting, formatting, and other automated quality gates do not count as proof. Do not run them only to show that they pass; automation already does that. Use user-visible behavior, API or CLI behavior, changes in the backend state, and integration behavior.
- Always try a real runtime demonstration, also when the plan is short or has no user interface. For a backend change, exercise the changed code directly: run the CLI or the API that reaches it, write a small script that calls it with real data or a temporary database, or show the state, logs, or output before and after. If no demonstration is possible, use \`not_verified\` and list each approach that you tried in \`observed\`.
- Use the tools that are appropriate (Playwright, scripts, curl, the dev server, the database) to capture screenshots, videos, command transcripts, logs, or generated files.
- Do not modify source files. Write only in ${options.artifactsDir}. If you find a defect, report it and do not correct it.
- Copy each script that you use, also scripts that make seed data, into \`${dir}\`.
- Do not commit or stage files in ${options.artifactsDir}. tim attaches them to the plan, and they do not belong in Git.
- When you capture an important screenshot or other image, also call the ShowImage tool with its absolute path and a short caption. This shows the image to the user in the tim web interface while you work. It does not replace the file in \`${dir}\`.${sandboxNote}

## Format of ${PROOF_RESULTS_FILENAME}

Write one JSON object in this format. \`steps\`, \`simulated\`, and \`evidence\` are arrays of strings. \`observed\` and \`reproduction\` can contain Markdown. Leave out the fields that do not apply to a check. The \`evidence\` paths are files, relative to \`${dir}\`.

\`\`\`json
${JSON.stringify(proofResultsExample, null, 2)}
\`\`\`

${options.epic ? `${buildEpicSection(options.epic)}\n\n` : ''}## Scenarios

${buildScenarioSection(options)}

## Plan
### Goal
${options.goal}
### Details
${options.details}
${openFollowUpItemsSection}

${buildChangedFilesSection(options)}

## Project instructions
${options.instructions}`;
}
