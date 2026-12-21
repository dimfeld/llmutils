import { appendQualityGuidance } from '../quality.js';
import { FastMCP, UserError } from 'fastmcp';
import type { SerializableValue } from 'fastmcp';
import * as fs from 'node:fs';
import path from 'node:path';
import {
  generatePlanDetailsInstructions,
  generateResearchOutputInstructions,
  generateResearchPhaseInstructions,
} from '../prompt.js';
import type { TimConfig } from '../configSchema.js';
import { parseBoardflowUrl } from '../../common/boardflow/identifiers.js';
import { detectIssueTrackerFromUrl } from '../../common/issue_tracker/routing.js';
import { buildPlanContext, resolvePlan } from '../plan_display.js';
import { mcpGetPlan } from '../commands/show.js';
import { mcpListReadyPlans } from '../commands/ready.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { materializePlan } from '../plan_materialize.js';
import { buildReferenceArtifactsSection } from '../prompt_builder.js';
import { getLegacyAwareSearchDir } from '../path_resolver.js';
import { loadPlansFromDb } from '../plans_db.js';
import { findPlanFileOnDisk } from '../plans/find_plan_file.js';
import { filterAndSortReadyPlans, formatReadyPlansAsJson } from '../ready_plans.js';
import {
  addPlanTaskTool,
  attachPlanArtifactParameters,
  attachPlanArtifactTool,
  createPlanTool,
  generateTasksParameters,
  listReadyPlansParameters,
  managePlanTaskTool,
  managePlanTaskParameters,
  updatePlanDetailsParameters,
  updatePlanDetailsTool,
  updatePlanTaskTool,
  updatePlanTasksTool,
  createPlanParameters,
  getPlanParameters,
  removePlanTaskTool,
} from '../tools/index.js';
import type {
  AddPlanTaskArguments,
  AttachPlanArtifactArguments,
  CreatePlanArguments,
  GenerateTasksArguments,
  ManagePlanTaskArguments,
  RemovePlanTaskArguments,
  UpdatePlanDetailsArguments,
  ToolResult,
} from '../tools/index.js';
import { normalizeContainerToEpic, type PlanSchema } from '../planSchema.js';
import { isPlanPlanned } from '../plans/plan_state_utils.js';

export {
  addPlanTaskParameters,
  attachPlanArtifactParameters,
  createPlanParameters,
  generateTasksParameters,
  getPlanParameters,
  listReadyPlansParameters,
  managePlanTaskParameters,
  removePlanTaskParameters,
  updatePlanDetailsParameters,
} from '../tools/schemas.js';
export type {
  AddPlanTaskArguments,
  AttachPlanArtifactArguments,
  CreatePlanArguments,
  GenerateTasksArguments,
  GetPlanArguments,
  ListReadyPlansArguments,
  ManagePlanTaskArguments,
  RemovePlanTaskArguments,
  UpdatePlanDetailsArguments,
} from '../tools/schemas.js';

export interface GenerateModeRegistrationContext {
  config: TimConfig;
  configPath?: string;
  gitRoot: string;
  configBaseDir?: string;
  issueDocPaths?: string[];
  referenceArtifactPaths?: string[];
}

// Much of this interview guidance is adapted from Matt Pocock's grill-me and grill-with-docs skills.
const questionText = `Ask concise, high-impact questions that will help you improve the plan's implementation details. When several questions are useful and can be answered independently, ask a batch of about four or five questions at a time and number each question clearly. Use one continuous, monotonically increasing sequence for the entire interview: for example, number the first batch 1–5 and the next batch 6–10, never restarting at 1. Interview your human partner directly and conversationally, waiting for their reply after each batch, until you reach a shared understanding of every important aspect of the plan. Do not use AskUserQuestion, approval-question flows, or similar questionnaire-style tools for this phase; ask the user in natural language and wait for their reply. As you figure things out, update the details in the plan file if necessary. Ask as many questions as you need to figure things out, since it improves the implementation quality.

- **Challenge against the glossary.** When the user uses a term that conflicts with the existing language in CONTEXT.md or elsewhere, call it out immediately. "Your glossary defines 'cancellation' as X, but you seem to mean Y — which is it?"
- **Sharpen fuzzy language.** When the user uses vague or overloaded terms, propose a precise canonical term. "You're saying 'account' — do you mean the Customer or the User? Those are different things."
- **Discuss concrete scenarios.** When domain relationships are being discussed, stress-test them with specific scenarios. Invent scenarios that probe edge cases and force the user to be precise about the boundaries between concepts.
- **Cross-reference with code.** When the user states how something works, check whether the code agrees. If you find a contradiction, surface it: "Your code cancels entire Orders, but you just said partial cancellation is possible — which is right?"
- **Update the plan inline.** When a term is resolved, update the plan right there and any corresponding documentation, if applicable. Don't batch these up — capture them as they happen.

Walk each branch of the design tree and resolve decision dependencies one-by-one before you finalize the plan. Every time you think you are done asking questions, review the plan file again to see if there are any more questions you might need to ask. If anything is underspecified, make sure you ask about it instead of assuming the answer.`;

function parseBooleanOption(value: unknown, defaultValue = false): boolean {
  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    return value !== 0;
  }

  if (!value) {
    return defaultValue;
  }

  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (
      normalized === '' ||
      normalized === 'false' ||
      normalized === '0' ||
      normalized === 'no' ||
      normalized === 'n'
    ) {
      return false;
    }
    if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'y') {
      return true;
    }
  }

  return Boolean(value);
}

async function loadPlanningInstructions(context: GenerateModeRegistrationContext): Promise<string> {
  const instructionsPath = context.config.planning?.instructions;
  if (!instructionsPath) {
    return '';
  }

  const resolvedPath = path.isAbsolute(instructionsPath)
    ? instructionsPath
    : path.join(context.gitRoot, instructionsPath);

  try {
    const instructions = (await Bun.file(resolvedPath).text()).trim();
    if (!instructions) {
      return '';
    }

    return `\n# Planning Instructions\n\nFollow these project-specific planning instructions in every step.\n\n${instructions}\n`;
  } catch (e) {
    console.error(`While reading planning instructions file ${instructionsPath}:`, e);
    return '';
  }
}

async function buildGeneratePromptContext(
  planArg: string | number,
  context: GenerateModeRegistrationContext
): Promise<{
  plan: Awaited<ReturnType<typeof resolvePlan>>['plan'];
  planPath: string | null;
  contextBlock: string;
}> {
  const { plan, planPath } = await resolvePlan(planArg, context);

  let contextBlock = buildPlanContext(plan, planPath, context);

  if (plan.parent !== undefined) {
    try {
      const repository = await getRepositoryIdentity({ cwd: context.gitRoot });
      const { plans } = loadPlansFromDb(
        getLegacyAwareSearchDir(context.gitRoot, context.configBaseDir),
        repository.repositoryId
      );
      const parentPlan = plans.get(plan.parent);

      if (!parentPlan) {
        throw new Error(`Parent plan ${plan.parent} not found`);
      }

      const parentPlanPath =
        typeof parentPlan.id === 'number'
          ? findPlanFileOnDisk(parentPlan.id, context.gitRoot)
          : null;
      const parentContext = buildPlanContext(parentPlan, parentPlanPath, context);
      const siblingPlans = Array.from(plans.values())
        .filter((candidate) => candidate.id !== plan.id && candidate.parent === plan.parent)
        .toSorted((a, b) => (a.id ?? 0) - (b.id ?? 0));

      const siblingContext =
        siblingPlans.length > 0
          ? `# Sibling Plans

${siblingPlans
  .map((sibling) => {
    const siblingStatus = sibling.status || 'pending';
    const siblingPath =
      typeof sibling.id === 'number' ? findPlanFileOnDisk(sibling.id, context.gitRoot) : null;
    const relativePath = siblingPath
      ? path.relative(context.gitRoot, siblingPath) || siblingPath
      : null;
    const pathSuffix = relativePath ? `, path: ${relativePath}` : '';
    return `- ${sibling.title || `Plan ${sibling.id}`} (status: ${siblingStatus}${pathSuffix})`;
  })
  .join('\n')}

`
          : '';
      contextBlock = `# Parent Plan Context

${parentContext}

# Current Plan Context

${contextBlock}

${siblingContext}`.trim();
    } catch {
      // Ignore missing or unreadable parent plans so prompt generation still works.
    }
  }

  contextBlock = appendLinkedIssueDocumentsContext(contextBlock, context.issueDocPaths);
  contextBlock = appendReferenceArtifactsContext(contextBlock, context.referenceArtifactPaths);

  return {
    plan,
    planPath,
    contextBlock,
  };
}

function appendReferenceArtifactsContext(
  contextBlock: string,
  referenceArtifactPaths: string[] | undefined
): string {
  const referenceArtifactsContext = buildReferenceArtifactsSection(referenceArtifactPaths, {
    phase: 'planning',
  });
  if (!referenceArtifactsContext) {
    return contextBlock;
  }

  return `${contextBlock}\n\n${referenceArtifactsContext.trimEnd()}`;
}

function appendLinkedIssueDocumentsContext(
  contextBlock: string,
  issueDocPaths: string[] | undefined
): string {
  if (!issueDocPaths || issueDocPaths.length === 0) {
    return contextBlock;
  }

  const linkedIssueDocumentsContext = `## Linked Issue Documents

Documentation references:
${issueDocPaths.join('\n')}

These document files are temporary and live in a git-excluded cache under .tim/issue-docs. They will be deleted before this plan is implemented by tim agent. Read each document now and copy any information needed for implementation into the plan details so the plan is self-contained. Do not rely on these files being available later.`;

  return `${contextBlock}\n\n${linkedIssueDocumentsContext}`;
}

function extractLinearIssueKey(issueUrl: string): string | null {
  const match = issueUrl.match(
    /^https:\/\/linear\.app\/[^/]+\/issue\/([A-Z][A-Z0-9]*-\d+)(?:\/[^/]*)?$/i
  );

  return match ? match[1].toUpperCase() : null;
}

interface LinearSplitGuidance {
  milestones: string;
  childIssues: string;
}

function buildLinearSplitGuidance(
  plan: { issue?: string[] },
  linearChildIssueLabel?: string
): LinearSplitGuidance | null {
  const parentIssueKey = plan.issue?.map(extractLinearIssueKey).find((key) => key !== null);

  if (!parentIssueKey) {
    return null;
  }

  const labelOption = linearChildIssueLabel ? ` --label "${linearChildIssueLabel}"` : '';

  const milestones = `

### Linear milestones

The parent plan is linked to Linear issue ${parentIssueKey}. If you propose more than one child plan, run \`linear issue view ${parentIssueKey}\` to find out whether that issue is in a Linear project; the view output shows \`**Project:** <name>\`. If it is in a project, ask the user about Linear milestones for the child issues before you apply the split:
- Ask whether they already have milestones in mind. These may already be decided; list the project's existing milestones with \`linear milestone list --project "<project name>"\`.
- If they have not decided, suggest a set of milestones together with your split proposal.
- The user may say that no milestones are needed. In that case, do not use milestones for this split.

Milestones do not all have to be user-visible functionality, but they must represent a progression of the project through to completion. If milestones are used, assign every proposed child plan to exactly one milestone and show those assignments in the split proposal so the user can approve them together.`;

  const childIssues = `
- Because the parent plan is linked to Linear issue ${parentIssueKey}, create and link a Linear child issue for each child tim plan after that child plan has been created and populated:
  1. Find the parent's Linear project and milestone once with \`linear issue view ${parentIssueKey}\`; the view output shows \`**Project:** <name>\` and, if the parent issue is linked to a milestone, \`**Milestone:** <name>\`.
  2. If the user approved milestones in the Linear milestones discussion, create each approved milestone that does not already exist in the project, in progression order: \`linear milestone create --project "<project name>" --name "<milestone name>" --description "<short description>"\`.
  3. Create each child issue with project + parent in one command: \`linear issue create --no-interactive --assignee self --state Todo --parent ${parentIssueKey} --project "<project name>"${labelOption} --title "<title>" --description "<short description>"\`. If milestones were approved, pass \`--milestone "<assigned milestone name>"\`; every child issue must be assigned to its milestone. Otherwise, if the parent issue is linked to a milestone, pass \`--milestone "<parent milestone name>"\` so each child issue is linked to that same milestone. The last line of output is the new issue URL.
  4. Link the child tim plan to that new issue URL with \`tim set <child-plan-id> --issue "<new-issue-url>"\`.`;

  return { milestones, childIssues };
}

interface WorkflowStep {
  title: string;
  summary: string;
  body: string;
}

function renderWorkflow(steps: WorkflowStep[]): string {
  const checklist = steps
    .map((step, index) => `- [ ] Step ${index + 1}: ${step.title} - ${step.summary}`)
    .join('\n');
  const sections = steps
    .map((step, index) => `## Step ${index + 1}: ${step.title}\n\n${step.body.trim()}`)
    .join('\n\n');

  return `# Workflow

Work through these steps in order. Do not start a step until the previous step is complete. Use your Todo tools to track progress through the steps:

${checklist}

${sections}`;
}

function buildPlanSplitStep(
  parentPlanLabel: string,
  linearGuidance: LinearSplitGuidance | null
): WorkflowStep {
  return {
    title: 'Plan Split',
    summary:
      'propose a decomposition into sibling child plans and confirm it with the user before you finalize the plan',
    body: `Before you finalize this plan, evaluate whether the work should be split into multiple sibling child plans and check in with your human partner. Propose a concrete split (proposed plan titles, the scope each child owns, and the order they should ship in, using \`--base-plan\` to stack them as PRs where appropriate) and ask the user whether to apply that split or keep everything in a single plan.

Skip this step only for exceptionally small, self-contained changes (e.g. a one-file tweak, a localized bug fix, or a tiny refactor where splitting would clearly add overhead without improving clarity). For anything else, present the split proposal even if your recommendation is to keep it as a single plan, so the user can make the call.

Consider splitting when:

1. The work can be naturally divided into separate phases or parts that can be merged independently
2. Different aspects of the work could be worked on in parallel by different agents
3. The plan has distinct areas of functionality that have minimal interdependencies
4. Breaking it down would reduce cognitive load and make each plan more focused
5. The changes would otherwise add up to a large PR. Reviewability is important.

Aim small. Each child plan should ideally land as a PR of a few hundred lines of code where that is feasible — smaller, tightly-scoped PRs are far easier to review and merge than large ones. Prefer splitting work into more, smaller plans rather than fewer, larger ones, as long as each plan still delivers a complete, independently testable slice. If a proposed child plan looks like it would grow well past a few hundred lines, look for a further split before settling on it.

Once you have an initial split, take a second pass over it and try to come up with an even more granular plan that makes truly small PRs, if feasible. For each proposed child plan, ask whether it could reasonably be broken into two or more even smaller plans that each still deliver a complete, independently testable slice — and if so, prefer that finer-grained split. Only stop subdividing when a further split would leave plans that are no longer independently meaningful or would add more coordination overhead than the smaller size is worth.

The user may prefer to split vertically by functional areas, or horizontally (e.g. backend foundation followed by UI), or both. Surface the tradeoffs in your proposal. Do not split plans purely by architectural layers (frontend/backend, UI/API, client/server) when those layers must ship together to be useful. Each child plan should deliver a complete, working slice that produces real, testable value. (A backend foundation plan followed by stacked UI plans is fine when the foundation is independently useful or the stacking is explicit.)

Only keep a single plan when the work is genuinely tiny or tightly coupled enough that splitting would add coordination overhead without improving clarity.${linearGuidance?.milestones ?? ''}

### Applying an approved split

If the user approves the split, the main agent should create each child plan using 'tim add' (see the using-tim skill) with appropriate title, goal, initial details, and priority. Then:
- Each new child plan will get its own plan number, returned by \`tim add\`
- Set \`--parent ${parentPlanLabel}\` on every child plan
- Set the parent plan as an epic using \`tim set ${parentPlanLabel} --epic\`
- Use \`--depends-on\` to enforce ordering when one plan must be done before another
- A child plan may depend on at most one other child plan. Never give a child plan two or more sibling dependencies: if a later plan would otherwise need both of two independent siblings, chain those siblings into a single linear sequence instead (e.g. make the second depend on the first, and the later plan depend only on the second) so every plan has exactly one predecessor branch to base on that already contains everything it needs.
- For child plans intended to ship as **stacked PRs** on top of an earlier sibling, also pass \`--base-plan <previous-sibling-plan-id>\` so the new plan's branch is based on its predecessor's branch instead of trunk. The first plan in the stack does not need \`--base-plan\` (it branches from trunk). \`--base-plan\` and \`--depends-on\` are independent: the former stacks the branch, the latter orders the work; for stacked PRs you typically want both pointing at the same predecessor.
- After creating the child plans and wiring relationships, invoke a subagent for each child plan. Each subagent must edit its assigned child plan file to insert the relevant details, research, implementation guide (with ordered steps and acceptance criteria), and acceptance scenarios from plan ${parentPlanLabel}, then run \`tim set <child-id> --planned\` for that child plan. The subagent must not add structured tasks to the child plan. The subagent should make those changes directly; it should not merely return plan content for the main agent to apply. Give each subagent the implementation guide rules from the Finalize the Plan step.
- Each child plan must have its own "## Acceptance Scenarios" section in its details that covers only the changes delivered by that child plan, with its own scenario IDs that start at AS-1. Give each subagent the acceptance scenario rules and the format example from the earlier step.
- Document the stacking/dependency relationship in each child plan's details section
- Each child plan should be independently implementable and testable, and should deliver real, demonstrable functionality that works end-to-end${linearGuidance?.childIssues ?? ''}`,
  };
}

/** Rules for the ordered steps in the implementation guide. */
const implementationStepRules = `Do not include steps for manual verification. This plan will be executed by an AI coding agent and verified separately after implementation. Focus on implementation and automated testing.

Integrate testing into the implementation steps: each step that introduces new functionality includes writing the tests for it, and states those testing requirements. Do not write standalone "Write tests" or "Add test coverage" steps.`;

function buildFinalizePlanStep(planLabel: string, allowMultiplePlans: boolean): WorkflowStep {
  const splitNote = allowMultiplePlans
    ? `

If you split the plan in the Plan Split step, the child plan subagents already marked each child plan planned. Still mark this plan planned after the split is applied.`
    : '';

  return {
    title: 'Finalize the Plan',
    summary: 'check the implementation guide and mark the plan planned',
    body: `Make sure the "## Implementation Guide" section of the plan has a clear, ordered list of steps. Each step says what to do, where, and why, and which tests to add or change. The guide must also have an acceptance criteria checklist.

${implementationStepRules}

Do not add structured tasks to the plan: do not run 'tim tools update-plan-tasks' and do not write a \`tasks:\` list. The implementation guide and the acceptance scenarios are the plan.

Then mark the plan planned with \`tim set ${planLabel} --planned\`.${splitNote}`,
  };
}

const consistencyCheckStep: WorkflowStep = {
  title: 'Consistency Check',
  summary: 're-read the plan and reconcile conflicting requirements',
  body: `Re-read the entire plan file and look for any conflicting requirements between different sections. Earlier steps may have updated some parts of the document but not others, which can lead to inconsistencies between the goal, details, implementation guide, acceptance criteria, and acceptance scenarios. If you find any conflicts, either reconcile them by updating the relevant sections to ensure consistency, or ask the user for clarification if the conflict represents a fundamental ambiguity in the requirements.`,
};

/** How the agent posts a comment, from a Markdown file, on one linked issue. */
function buildIssueCommentInstruction(issueUrl: string): string {
  const tracker = detectIssueTrackerFromUrl(issueUrl);
  switch (tracker) {
    case 'github':
      return `\`gh issue comment "${issueUrl}" --body-file <file>\``;
    case 'linear':
      return `\`linear issue comment add ${extractLinearIssueKey(issueUrl) ?? `"${issueUrl}"`} --yes --body-file <file>\``;
    case 'boardflow':
      return `\`board thread reply ${parseBoardflowUrl(issueUrl)?.identifier ?? `"${issueUrl}"`} --body-file <file>\``;
    default:
      return 'use the CLI or MCP tools available for this issue tracker';
  }
}

/** The final step, which is present only when the plan is linked to at least one issue. */
function buildPostPlanSteps(
  plan: { issue?: string[] } | undefined,
  allowMultiplePlans: boolean
): WorkflowStep[] {
  const issueUrls = [...new Set((plan?.issue ?? []).map((url) => url.trim()).filter(Boolean))];
  if (issueUrls.length === 0) {
    return [];
  }

  const splitNote = allowMultiplePlans
    ? `

If you split the plan, post one comment for the whole split on the issues listed above: the overall approach, then each child plan in order with its title, scope, dependencies, and child issue link if it has one. Do not also post comments on the child issues.`
    : '';

  return [
    {
      title: 'Post Plan to Issue',
      summary: 'post the finalized implementation plan as a comment on each linked issue',
      body: `Once the plan is final and marked planned, with no open questions, post the implementation plan as a comment on each linked issue:

${issueUrls.map((url) => `- ${url}: ${buildIssueCommentInstruction(url)}`).join('\n')}

Re-read the plan file and write the comment from its final content, as Markdown in a temporary file outside the repository. The readers are people who follow the issue and cannot see the plan file, so the comment must make sense on its own. Include the goal and expected behavior, the implementation approach with its important decisions and scope boundaries, and the ordered implementation steps. Leave out the raw research notes, local file system paths outside the repository, and any secrets.${splitNote}

This step is part of the workflow, so you do not need to ask for separate approval to post. Post one comment per issue, and do not change the issue's description, status, or other fields. If a comment fails to post, tell the user which issue failed and why; the plan itself is still complete.`,
    },
  ];
}

/**
 * Builds the "# Re-planning" prompt section for a plan that is already planned.
 * Returns an empty string for a plan that still needs its initial planning.
 */
export function buildReplanningSection(
  plan: Pick<PlanSchema, 'id' | 'planGeneratedAt' | 'tasks'>
): string {
  if (!isPlanPlanned(plan)) {
    return '';
  }

  const plannedAt = plan.planGeneratedAt ? `at ${plan.planGeneratedAt}` : 'earlier';
  const planLabel = plan.id !== undefined ? String(plan.id) : 'the current plan ID';

  return `# Re-planning

Initial planning for this plan was already done ${plannedAt}. The code base may have changed since then. Use the existing plan as your starting point; do not rewrite it from nothing.

- Compare the existing plan (details, research, implementation guide, acceptance criteria, and acceptance scenarios) with the current code. Find planned work that is already done, that is obsolete, or that conflicts with the current code.
- Update the details, research, implementation guide, and acceptance scenarios to match the current code. Keep the parts that are still correct.
- When a requirement changes on purpose, record the decision in a "## Changes Made During Implementation" section of the plan details. Do not silently edit acceptance scenarios to match the code.
- Do not change the structured \`tasks\` list of the plan. If it has undone tasks that are now obsolete, tell the user about them in your summary.
- At the end, mark the plan planned again with \`tim set ${planLabel} --planned\`.
`;
}

const planOnlyRule =
  'Do not implement the feature or change source files during planning; writing to the plan file is expected.';

export async function loadResearchPrompt(
  args: { plan?: string | number; allowMultiplePlans?: unknown },
  context: GenerateModeRegistrationContext
) {
  const { plan, planPath, contextBlock } = await buildGeneratePromptContext(
    args.plan ?? '',
    context
  );
  // Materialize DB-only plans so research prompt can reference the file path
  const writablePlanPath = planPath ?? (await materializePlan(plan.id, context.gitRoot));

  const allowMultiplePlans = parseBooleanOption(args.allowMultiplePlans, true);
  const parentPlanId = plan.id;

  // If plan has simple: true, skip research and use simple generation flow
  if (plan.simple) {
    return loadGeneratePrompt({ plan: args.plan, allowMultiplePlans }, context);
  }

  const parentPlanLabel = parentPlanId !== undefined ? String(parentPlanId) : 'the current plan ID';
  const linearGuidance = buildLinearSplitGuidance(
    plan,
    context.config.generate?.linearChildIssueLabel
  );
  const planningInstructions = await loadPlanningInstructions(context);
  const replanningSection = buildReplanningSection(plan);
  const replanningBlock = replanningSection ? `${replanningSection}\n` : '';

  const steps: WorkflowStep[] = [
    {
      title: 'Research',
      summary: 'explore the codebase and understand patterns',
      body: generateResearchPhaseInstructions({
        withBlockingSubissues: false,
        parentPlanId,
      }),
    },
    {
      title: 'Implementation Guide',
      summary:
        'write the Research, Implementation Guide, and Acceptance Scenarios sections to the plan file',
      body: generateResearchOutputInstructions(),
    },
    {
      title: 'Questions',
      summary: 'collaborate with your human partner to refine the plan',
      body: `Collaborate with your human partner to refine this plan. ${questionText}`,
    },
    {
      title: 'Implementation Summary Approval',
      summary:
        'describe in your own words what will be implemented and iterate until the user approves',
      body: `Write a few paragraphs that describe in your own words what is going to be implemented. Do not copy text from the plan file. Explain the intended behavior, the main changes, and any important decisions or boundaries of scope that came out of the research and the questions. Then ask the user to approve this summary or to request changes.

If the user requests changes, ask more clarifying questions if the requested changes are unclear or raise new decisions. Then update the plan file so that its details, research, implementation guide, and acceptance scenarios all agree with the revised understanding, write a revised summary, and ask for approval again. Continue this cycle until the user approves. Do not continue to the next step until the user explicitly approves the summary.`,
    },
    ...(allowMultiplePlans ? [buildPlanSplitStep(parentPlanLabel, linearGuidance)] : []),
    buildFinalizePlanStep(parentPlanLabel, allowMultiplePlans),
    consistencyCheckStep,
    ...buildPostPlanSteps(plan, allowMultiplePlans),
  ];

  const text = `You are generating a tim implementation plan. tim is a tool for managing step-by-step project plans. Below is a description of an upcoming feature that you will analyze and prepare a plan for.

# Project Description

${contextBlock}
${planningInstructions}
${replanningBlock}# Plan File

The plan file is at ${writablePlanPath}. Edit this file directly to add plan content; don't use the tim MCP tools for adding this content. ${planOnlyRule}

${renderWorkflow(steps)}`;

  return {
    messages: [
      {
        role: 'user' as const,
        content: {
          type: 'text' as const,
          text: appendQualityGuidance(text, context.config.quality),
        },
      },
    ],
  };
}

export async function loadQuestionsPrompt(
  args: { plan?: string | number },
  context: GenerateModeRegistrationContext
) {
  let contextBlock = '';
  if (args.plan) {
    const { plan, planPath } = await resolvePlan(args.plan ?? '', context);
    contextBlock = buildPlanContext(plan, planPath, context) + '\n\n';
  }

  const text = `You are working with a tim implementation plan. tim is a tool for managing step-by-step project plans.

${contextBlock}You are collaborating with a human partner to refine this plan. ${questionText}`;

  return {
    messages: [
      {
        role: 'user' as const,
        content: {
          type: 'text' as const,
          text: appendQualityGuidance(text, context.config.quality),
        },
      },
    ],
  };
}

export async function loadPlanPrompt(
  args: { plan: string | number },
  context: GenerateModeRegistrationContext
) {
  const { plan, planPath } = await resolvePlan(args.plan, context);
  const contextBlock = buildPlanContext(plan, planPath, context);

  const text = `You are working with a tim implementation plan. tim is a tool for managing step-by-step project plans.

${contextBlock}

Wait for your human collaborator to review the plan and provide further instructions before taking any additional action.`;

  return {
    messages: [
      {
        role: 'user' as const,
        content: {
          type: 'text' as const,
          text: appendQualityGuidance(text, context.config.quality),
        },
      },
    ],
  };
}

export async function loadImplementPrompt(
  args: { plan: string | number },
  context: GenerateModeRegistrationContext
) {
  const { plan, planPath } = await resolvePlan(args.plan, context);
  const contextBlock = buildPlanContext(plan, planPath, context);
  const hasTasks = Array.isArray(plan.tasks) && plan.tasks.length > 0;
  const plannedWithoutTasks = !hasTasks && isPlanPlanned(plan);
  const hasDetails = typeof plan.details === 'string' && plan.details.trim().length > 0;

  const executionInstructions = hasTasks
    ? "Follow the plan's tasks and details, but reconcile any conflicts you find in the plan before making code changes."
    : plannedWithoutTasks
      ? 'This plan was planned without structured tasks. Use the implementation guide, acceptance criteria, and acceptance scenarios in the plan details as the source of truth for the implementation, and reconcile any conflicts you find before making code changes.'
      : hasDetails
        ? 'This plan does not have structured tasks. Use the markdown details in the plan file as the source of truth for the implementation, and reconcile any conflicts you find before making code changes.'
        : 'This plan does not have structured tasks or details. Use the plan title as the primary direction for what to implement, inspect the surrounding codebase to infer the smallest reasonable change that satisfies that title, and reconcile any conflicting signals you find before making code changes.';
  const completionInstructions = hasTasks
    ? 'When implementation is complete, summarize what you changed, what you tested, and which plan tasks you completed.'
    : plannedWithoutTasks
      ? 'When implementation is complete, summarize what you changed, what you tested, and how the completed work maps back to the implementation guide, acceptance criteria, and acceptance scenarios.'
      : hasDetails
        ? 'When implementation is complete, summarize what you changed, what you tested, and how the completed work maps back to the plan markdown.'
        : 'When implementation is complete, summarize what you changed, what you tested, and how the completed work satisfies the plan title.';

  const text = `You are implementing a tim plan. tim is a tool for managing step-by-step project plans.

${contextBlock}

Load the plan, implement it, and keep the plan file up to date as you work. ${executionInstructions} ${completionInstructions}`;

  return {
    messages: [
      {
        role: 'user' as const,
        content: {
          type: 'text' as const,
          text: appendQualityGuidance(text, context.config.quality),
        },
      },
    ],
  };
}

export async function loadGeneratePrompt(
  args: { plan?: string | number; allowMultiplePlans?: unknown },
  context: GenerateModeRegistrationContext
) {
  let contextBlock = '';
  let parentPlanId: number | undefined;
  let currentPlan: Awaited<ReturnType<typeof resolvePlan>>['plan'] | undefined;
  if (args.plan) {
    const { plan, contextBlock: builtContextBlock } = await buildGeneratePromptContext(
      args.plan ?? '',
      context
    );
    currentPlan = plan;
    contextBlock = builtContextBlock;
    parentPlanId = plan.id;
  }

  const allowMultiplePlans = parseBooleanOption(args.allowMultiplePlans, true);

  const parentPlanLabel = parentPlanId !== undefined ? String(parentPlanId) : 'the current plan ID';
  const linearGuidance = currentPlan
    ? buildLinearSplitGuidance(currentPlan, context.config.generate?.linearChildIssueLabel)
    : null;
  const planningInstructions = await loadPlanningInstructions(context);

  const steps: WorkflowStep[] = [
    {
      title: 'Analyze the Codebase',
      summary: 'understand existing patterns and identify files to modify',
      body: 'Explore the codebase to understand the existing patterns and conventions, and identify the files that need to be created or modified.',
    },
    {
      title: 'Plan Details',
      summary: 'write the implementation plan details to the plan file',
      body: generatePlanDetailsInstructions({
        withBlockingSubissues: false,
      }),
    },
    ...(allowMultiplePlans ? [buildPlanSplitStep(parentPlanLabel, linearGuidance)] : []),
    buildFinalizePlanStep(parentPlanLabel, allowMultiplePlans),
    consistencyCheckStep,
    ...buildPostPlanSteps(currentPlan, allowMultiplePlans),
  ];

  const projectDescription = contextBlock ? `# Project Description\n\n${contextBlock}\n` : '';
  const replanningSection = currentPlan ? buildReplanningSection(currentPlan) : '';
  const replanningBlock = replanningSection ? `\n${replanningSection}` : '';

  const text = `You are generating a tim implementation plan. tim is a tool for managing step-by-step project plans.

${projectDescription}${planningInstructions}${replanningBlock}
# Version Control

Plan files are temporary materialized files under .tim/plans and are not tracked by version control. Your plan updates sync to the tim database. Do not create a VCS commit for plan-only work because there is nothing to commit. ${planOnlyRule}

${renderWorkflow(steps)}`;

  return {
    messages: [
      {
        role: 'user' as const,
        content: {
          type: 'text' as const,
          text: appendQualityGuidance(text, context.config.quality),
        },
      },
    ],
  };
}

export type GenerateModeExecutionLogger = {
  debug: (message: string, data?: SerializableValue) => void;
  error: (message: string, data?: SerializableValue) => void;
  info: (message: string, data?: SerializableValue) => void;
  warn: (message: string, data?: SerializableValue) => void;
};

function wrapLogger(log: GenerateModeExecutionLogger, prefix: string): GenerateModeExecutionLogger {
  return {
    debug: (message, data) => log.debug(`${prefix}${message}`, data),
    error: (message, data) => log.error(`${prefix}${message}`, data),
    info: (message, data) => log.info(`${prefix}${message}`, data),
    warn: (message, data) => log.warn(`${prefix}${message}`, data),
  };
}

type UpdatePlanTaskArguments = {
  plan: number;
  taskTitle?: string;
  taskIndex?: number;
  newTitle?: string;
  newDescription?: string;
  done?: boolean;
};

function toMcpResult(result: ToolResult): string {
  return result.text;
}

export async function mcpManagePlanTask(
  args: ManagePlanTaskArguments,
  context: GenerateModeRegistrationContext,
  execContext?: { log: GenerateModeExecutionLogger }
): Promise<string> {
  const result = await managePlanTaskTool(args, { ...context, log: execContext?.log });
  return toMcpResult(result);
}

export async function mcpAddPlanTask(
  args: AddPlanTaskArguments,
  context: GenerateModeRegistrationContext,
  execContext?: { log: GenerateModeExecutionLogger }
): Promise<string> {
  const result = await addPlanTaskTool(args, { ...context, log: execContext?.log });
  return toMcpResult(result);
}

export async function mcpRemovePlanTask(
  args: RemovePlanTaskArguments,
  context: GenerateModeRegistrationContext,
  execContext?: { log: GenerateModeExecutionLogger }
): Promise<string> {
  const result = await removePlanTaskTool(args, { ...context, log: execContext?.log });
  return toMcpResult(result);
}

export async function mcpUpdatePlanTask(
  args: UpdatePlanTaskArguments,
  context: GenerateModeRegistrationContext,
  execContext?: { log: GenerateModeExecutionLogger }
): Promise<string> {
  const result = await updatePlanTaskTool(args, { ...context, log: execContext?.log });
  return toMcpResult(result);
}

export async function mcpUpdatePlanDetails(
  args: UpdatePlanDetailsArguments,
  context: GenerateModeRegistrationContext
): Promise<string> {
  const result = await updatePlanDetailsTool(args, context);
  return toMcpResult(result);
}

export async function mcpUpdatePlanTasks(
  args: GenerateTasksArguments,
  context: GenerateModeRegistrationContext,
  execContext: { log: GenerateModeExecutionLogger }
): Promise<string> {
  const result = await updatePlanTasksTool(args, { ...context, log: execContext.log });
  return toMcpResult(result);
}

export async function mcpCreatePlan(
  args: CreatePlanArguments,
  context: GenerateModeRegistrationContext,
  execContext?: { log: GenerateModeExecutionLogger }
): Promise<string> {
  args = normalizeContainerToEpic(args);

  try {
    const result = await createPlanTool(args, { ...context, log: execContext?.log });
    return toMcpResult(result);
  } catch (error) {
    if (error instanceof UserError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new UserError(message);
  }
}

export async function mcpAttachPlanArtifact(
  args: AttachPlanArtifactArguments,
  context: GenerateModeRegistrationContext
): Promise<string> {
  try {
    const result = await attachPlanArtifactTool(args, context);
    return toMcpResult(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new UserError(message);
  }
}

interface RegisterOptions {
  registerTools?: boolean;
  hasClaudePlugin?: boolean;
}

export function registerGenerateMode(
  server: FastMCP,
  context: GenerateModeRegistrationContext,
  options: RegisterOptions = {}
): void {
  const { registerTools = true, hasClaudePlugin = false } = options;

  // Skip generate-plan prompt when Claude Code plugin is present
  if (!hasClaudePlugin) {
    server.addPrompt({
      name: 'generate-plan',
      description:
        'Generate a detailed tim implementation plan with research. Performs research, collects findings, and writes the implementation guide and acceptance scenarios after collaborating with the user.',
      arguments: [
        {
          name: 'plan',
          description: 'Numeric plan ID to generate',
          required: true,
        },
        {
          name: 'allowMultiplePlans',
          description:
            'Whether the agent may propose splitting the work into multiple sibling child plans when that makes the work smaller, clearer, or more independently testable. Defaults to true; set to false to keep the work in a single plan.',
          required: false,
        },
      ],
      load: async (args) =>
        loadResearchPrompt(
          { plan: args.plan, allowMultiplePlans: args.allowMultiplePlans },
          context
        ),
    });
  }

  server.addPrompt({
    name: 'plan-questions',
    description:
      'Ask focused questions conversationally to collaborate with the user on refining a plan without using AskUserQuestion-style tools.',
    arguments: [
      {
        name: 'plan',
        description: 'Numeric plan ID to discuss with the user',
        required: false,
      },
    ],
    load: async (args) => loadQuestionsPrompt({ plan: args.plan }, context),
  });

  server.addPrompt({
    name: 'load-plan',
    description:
      'Load a plan and share its current details, then wait for the human collaborator before taking additional action.',
    arguments: [
      {
        name: 'plan',
        description: 'Numeric plan ID to load',
        required: true,
      },
    ],
    load: async (args) => {
      if (!args.plan) {
        return `Plan ID is required for this prompt`;
      }
      return loadPlanPrompt({ plan: args.plan }, context);
    },
  });

  // Skip tools when Claude Code plugin is present (it provides them)
  if (registerTools && !hasClaudePlugin) {
    server.addTool({
      name: 'update-plan-tasks',
      description:
        'Replace the task list of a tim plan, and optionally update its title, goal, priority, and generated details. The `tasks` array becomes the new task list: pending tasks that are not in the array are removed. Completed tasks are always kept; an incoming task whose title matches a completed task (or that names it as [TASK-N], 1-based) keeps the completed version. `details` replaces only the content between the tim-generated delimiters (adding them if missing) and leaves other sections such as Research unchanged. Plan metadata (ID, parent, dependencies, issue links, status) is not changed, except that a completed plan is reopened to in_progress when the new task list has work left. Returns the plan path and the resulting task count. To add, edit, or remove a single task, use manage-plan-task instead.',
      parameters: generateTasksParameters,
      annotations: {
        destructiveHint: true,
        readOnlyHint: false,
      },
      execute: async (args, execContext) => {
        try {
          return await mcpUpdatePlanTasks(args, context, {
            log: wrapLogger(execContext.log, '[update-plan-tasks] '),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new UserError(message);
        }
      },
    });

    server.addTool({
      name: 'manage-plan-task',
      description:
        'Add, update, or remove one task in a tim plan. action="add" appends a new pending task to the end of the list and requires title and description. action="update" finds a task by taskTitle (case-insensitive partial match, preferred) or taskIndex (1-based) and changes only the fields you pass (title, description, done); it needs at least one of them, and it reopens a completed plan to in_progress if the plan has work left. action="remove" deletes the matched task, and the indexes of later tasks shift down by one. Returns a one-line confirmation with the task index. To replace the whole task list, use update-plan-tasks.',
      parameters: managePlanTaskParameters,
      annotations: {
        destructiveHint: true,
        readOnlyHint: false,
      },
      execute: async (args, execContext) => {
        try {
          return await mcpManagePlanTask(args, context, {
            log: wrapLogger(execContext.log, '[manage-plan-task] '),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new UserError(message);
        }
      },
    });

    server.addTool({
      name: 'get-plan',
      description:
        'Retrieve the full plan details by numeric ID. Returns the plan metadata, goal, details, tasks, and related information.',
      parameters: getPlanParameters,
      annotations: {
        destructiveHint: false,
        readOnlyHint: true,
      },
      execute: async (args) => mcpGetPlan(args, context),
    });

    server.addTool({
      name: 'update-plan-details',
      description:
        'Update plan details within the delimiter-bounded generated section. Can either append to or replace existing generated content while preserving manually-added sections like Research.',
      parameters: updatePlanDetailsParameters,
      annotations: {
        destructiveHint: true,
        readOnlyHint: false,
      },
      execute: async (args) => {
        try {
          return await mcpUpdatePlanDetails(args, context);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new UserError(message);
        }
      },
    });

    server.addTool({
      name: 'list-ready-plans',
      description:
        'List all plans that are ready to be worked on. A plan is ready when it has status ' +
        '"pending" or "in_progress" and all its dependencies are marked as "done". ' +
        'This includes stub plans that are not planned yet (awaiting generation) and ' +
        'plans with existing tasks ready for implementation. ' +
        'Returns JSON with plan details including ID, title, priority, task counts, and dependencies.',
      parameters: listReadyPlansParameters,
      annotations: {
        destructiveHint: false,
        readOnlyHint: true,
      },
      execute: async (args) => {
        try {
          return await mcpListReadyPlans(args, context);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new UserError(message);
        }
      },
    });

    server.addTool({
      name: 'create-plan',
      description:
        'Create a new pending tim plan with no tasks and return its new numeric ID and path. The IDs in parent, dependsOn, discoveredFrom, and basePlan must refer to existing plans, or the call fails. When parent is set, the new plan is also added to the parent\'s dependencies, and a completed parent is reopened to in_progress. Add tasks afterwards with update-plan-tasks or manage-plan-task. Do not use this tool as part of your internal "plan mode".',
      parameters: createPlanParameters,
      annotations: {
        destructiveHint: true,
        readOnlyHint: false,
      },
      execute: async (args, execContext) =>
        mcpCreatePlan(args, context, {
          log: wrapLogger(execContext.log, '[create-plan] '),
        }),
    });

    server.addTool({
      name: 'attach_plan_artifact',
      description:
        'Attach a local file to a tim plan as an artifact. filePath must be a readable regular file; tim copies it into artifact storage, so later changes to the source file are not included. Set reference=true for reference material (specs, schemas, designs) that planning and implementation agents should read; tim then gives the file to those agents under .tim/reference-artifacts, and message becomes its description. Returns JSON with the artifact uuid, filename, mimeType, and size.',
      parameters: attachPlanArtifactParameters,
      annotations: {
        destructiveHint: false,
        readOnlyHint: false,
      },
      execute: async (args) => mcpAttachPlanArtifact(args, context),
    });
  }

  // Add MCP resources for browsing plan data
  server.addResource({
    uri: 'tim://plans/list',
    name: 'All Plans',
    description: 'List of all plans in the repository',
    mimeType: 'application/json',
    async load() {
      const repository = await getRepositoryIdentity({ cwd: context.gitRoot });
      const { plans } = loadPlansFromDb(
        getLegacyAwareSearchDir(context.gitRoot, context.configBaseDir),
        repository.repositoryId
      );

      const planList = Array.from(plans.values()).map((plan) => ({
        id: plan.id,
        title: plan.title,
        goal: plan.goal,
        status: plan.status,
        priority: plan.priority,
        parent: plan.parent,
        dependencies: plan.dependencies,
        assignedTo: plan.assignedTo,
        taskCount: plan.tasks?.length || 0,
        completedTasks: plan.tasks?.filter((t) => t.done).length || 0,
        createdAt: plan.createdAt,
        updatedAt: plan.updatedAt,
      }));

      return {
        text: JSON.stringify(planList, null, 2),
      };
    },
  });

  server.addResourceTemplate({
    uriTemplate: 'tim://plans/{planId}',
    name: 'Plan Details',
    description: 'Full details of a specific plan including tasks and details',
    mimeType: 'application/json',
    arguments: [
      {
        name: 'planId',
        description: 'Numeric plan ID',
        required: true,
      },
    ],
    async load(args) {
      const { plan } = await resolvePlan(args.planId, context);
      return {
        text: JSON.stringify(plan, null, 2),
      };
    },
  });

  server.addResource({
    uri: 'tim://plans/ready',
    name: 'Ready Plans',
    description: 'Plans ready to execute (all dependencies satisfied)',
    mimeType: 'application/json',
    async load() {
      const repository = await getRepositoryIdentity({ cwd: context.gitRoot });
      const { plans } = loadPlansFromDb(
        getLegacyAwareSearchDir(context.gitRoot, context.configBaseDir),
        repository.repositoryId
      );

      const readyPlans = filterAndSortReadyPlans(plans, {
        pendingOnly: false,
        sortBy: 'priority',
      });

      const enrichedPlans = readyPlans.map((plan) => {
        const filename =
          typeof plan.id === 'number' ? findPlanFileOnDisk(plan.id, context.gitRoot) : '';
        return {
          ...plan,
          filename: filename && fs.existsSync(filename) ? filename : '',
        };
      });

      const jsonOutput = formatReadyPlansAsJson(enrichedPlans, {
        gitRoot: context.gitRoot,
      });

      return {
        text: jsonOutput,
      };
    },
  });
}
