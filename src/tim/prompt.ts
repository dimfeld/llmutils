type BlockingSubissueInstructionOptions = {
  withBlockingSubissues?: boolean;
  parentPlanId?: number;
};

function getBlockingSubissueInstructions(options: BlockingSubissueInstructionOptions): string {
  if (!options.withBlockingSubissues) {
    return '';
  }

  const planIdLabel =
    options.parentPlanId !== undefined ? String(options.parentPlanId) : '<parent-plan-id>';
  const commandExample = `tim add "Blocking Title" --parent ${planIdLabel} --discovered-from ${planIdLabel} --priority <high|medium|low|urgent> --details "Why this is needed first"`;

  return `
### Blocking Subissues

Before producing the main implementation plan, determine whether any prerequisite work must be completed first. For every prerequisite that truly blocks the main plan:
1. Create a new plan immediately with \
   \`${commandExample}\` (see the using-tim skill). Include \`--depends-on\` if a blocking plan should wait on another blocker. The parent plan's dependencies will be updated automatically.
2. Capture clear details in the blocking plan so future agents know why it is required and how to execute it.
3. Document the blockers you created in the plan's Details section under a "## Blocking Subissues" heading using this exact format:
   ## Blocking Subissue: [Title]
   - Priority: [high|medium|low|urgent]
   - Reason: [Why this must be done first]
   - Steps: [High-level list of steps]

Only create blocking plans for work that must land before the main implementation can begin.
`;
}

type DiscoveredIssueInstructionOptions = {
  parentPlanId?: number;
};

function getDiscoveredIssueInstructions(options: DiscoveredIssueInstructionOptions): string {
  const planIdLabel =
    options.parentPlanId !== undefined ? String(options.parentPlanId) : '<current-plan-id>';
  const commandExample = `tim add "Discovered Issue Title" --discovered-from ${planIdLabel} --priority <high|medium|low|urgent> --details "Why this issue exists and what needs to be done"`;
  const parentHint =
    options.parentPlanId !== undefined
      ? `If the issue should live under the same parent/epic, add \`--parent ${planIdLabel}\`.`
      : 'If the issue should live under a parent/epic, add `--parent <parent-plan-id>`.';

  return `
### Discovered Issues

If you uncover new, actionable work that is OUTSIDE the current plan scope, create a new plan immediately so it can be tracked:
1. Use \`${commandExample}\` (see the using-tim skill).
2. ${parentHint}
3. If the new issue blocks the current work, treat it as a blocking subissue and add \`--depends-on\` accordingly.
4. Summarize any newly created plans in the plan's Details section under a "## Discovered Issues" heading using this format:
   ## Discovered Issue: [Title]
   - Priority: [high|medium|low|urgent]
   - Reason: [Why it was discovered / why it matters]
   - Suggested Next Steps: [Short actionable list]

Only create discovered-issue plans for concrete work that should be tracked separately.
`;
}

const commonGenerateDetails = `
Expected Behavior/Outcome
- A clear, concise description of the new user-facing behavior.
- Definition of all relevant states

Key Findings
- **Product & User Story**
- **Design & UX Approach**
- **Technical Plan & Risks**
- **Pragmatic Effort Estimate**

Acceptance Criteria
- [ ] Functional Criterion: e.g. User can click X and see Y.
- [ ] UX Criterion: e.g. The page is responsive and includes a loading state.
- [ ] Technical Criterion: e.g. The API endpoint returns a \`201\` on success.
- [ ] All new code paths are covered by tests.

Dependencies & Constraints
- **Dependencies**: e.g. Relies on the existing Pagination component.
- **Technical Constraints**: e.g. Must handle >10K records efficiently.

Implementation Notes
- **Recommended Approach**
- **Potential Gotchas**
- **Conflicting, Unclear, or Impossible Requirements, if any** -- you can omit this section if there are none
`;

/** Instructions for the research phase of the generate workflow. */
export function generateResearchPhaseInstructions(
  options: {
    withBlockingSubissues?: boolean;
    parentPlanId?: number;
  } = {}
): string {
  const { withBlockingSubissues = false, parentPlanId } = options;

  const blockingSection = getBlockingSubissueInstructions({
    withBlockingSubissues,
    parentPlanId,
  });
  const discoveredIssueSection = getDiscoveredIssueInstructions({
    parentPlanId,
  });

  return `Analyze the project description and the codebase:

1. Use your tools to explore the relevant parts of the codebase and understand the existing code structure, patterns, and conventions
2. Identify which files and components would need to be created or modified to implement this feature
3. Think about how to break the work down into logical, ordered steps
4. Consider dependencies between different parts of the implementation
5. Identify any potential challenges or considerations

If you are unsure whether something is already implemented in the codebase, look it up using your tools instead of asking the user.

When the requirements touch several independent, sizeable parts of the codebase, use parallel subagents to analyze those parts.
${blockingSection}${discoveredIssueSection}`;
}

/** One scenario in the exact format that `parsePlanScenarios()` in `proof/acceptance_scenarios.ts` reads. */
const acceptanceScenarioExample = `## Acceptance Scenarios

### AS-1: A viewer cannot archive a project

Starting state: An organization has one active project and a member with the viewer role.
Action: The viewer tries to archive the project, in the web interface and through the API.
Expected result: tim refuses both attempts and says that the viewer does not have permission.
The project stays active, and no archive event is recorded.
Services: None`;

const acceptanceScenarioFormat = `Use this exact format, because tim reads the section automatically. The code fence is only for this example; do not put one in the plan:

\`\`\`markdown
${acceptanceScenarioExample}
\`\`\`

Give each scenario its own \`### AS-<number>: <title>\` heading, with numbers that start at 1 in each plan. Do not change or reuse an ID after you assign it. Keep the four labels as they are. A value can continue on the lines below its label.`;

const acceptanceScenarioCoreRules = `- Describe the starting state, the action by its intent, the expected observable result, and the external services that the scenario needs (or "None").
- Do not include click paths, selectors, commands, or exact page text, unless that text is a requirement. You cannot know these before the code exists.
- Include the important negative cases: permissions, isolation between organizations, "writes nothing" rules, and refusals.
- For a bug fix, include a scenario that reproduces the bug.`;

/** The complete rules for the acceptance scenarios section of a researched plan. */
const acceptanceScenarioInstructions = `This section says what must be true when the work is complete. After the implementation, a proof agent adds concrete steps to each scenario, runs it, and reports a result for it.

Write the scenarios from the requirements, not from the code that you expect to write. Include as many scenarios as needed to cover the user-facing behavior, backend behavior, integrations, error states, and regressions that the change affects. Each scenario tests one coherent behavior.

${acceptanceScenarioCoreRules}

${acceptanceScenarioFormat}`;

/** The short form for simple plans. */
const acceptanceScenarioShortInstructions = `Also add a "## Acceptance Scenarios" section to the plan details. It says what must be true when the work is complete, and a proof agent tests each scenario after the implementation. A small change needs only a few scenarios.

${acceptanceScenarioCoreRules}

${acceptanceScenarioFormat}`;

/** Instructions for writing the research and implementation guide sections to the plan file. */
export function generateResearchOutputInstructions(): string {
  return `Write your research findings and a detailed implementation guide to the plan file. Add three sections: "## Research", "## Implementation Guide", and "## Acceptance Scenarios". Across these sections, make sure the plan includes these details:

${commonGenerateDetails}

### The "## Research" section

This section preserves all the knowledge you gathered during exploration. The goal is to document your findings
so that anyone reading this later can understand what you learned without needing to re-explore the codebase.

Include:
- A concise overview of the opportunity or problem you investigated.
- The most critical discoveries that should guide implementation.
- Notable files, modules, or patterns you inspected and what you learned about them.
- Existing utilities, abstractions, or APIs that are relevant, with details on how to use them or references to existing documentation.
- Architectural hazards, edge cases, or constraints uncovered during research.
- Dependencies or prerequisites the implementation must respect.
- Any surprising findings or important context about the surrounding system.

Be verbose here. The insights you gathered are valuable, so include as much detail as possible from your exploration.
This section should serve as a standalone reference document for the research phase.

### The "## Implementation Guide" section

This section provides actionable guidance for implementing the change.

Include:
- A detailed step-by-step guide on how to implement the change. This does not need to be actual code--the agent that
implements the code will be smart too--but each step should be very clear on what to do and why.
- Reference specific patterns, abstractions, APIs, and documentation files that are relevant to each step.
- Rationale behind why certain approaches are recommended over alternatives.

### The "## Acceptance Scenarios" section

${acceptanceScenarioInstructions}

### Formatting

Do not wrap the plan content in code fences.
File paths must be relative to the root of the repository, not absolute.`;
}

/** Instructions for writing plan details in the simple generate workflow. */
export function generatePlanDetailsInstructions(
  options: {
    withBlockingSubissues?: boolean;
  } = {}
): string {
  const { withBlockingSubissues = false } = options;

  const formatInstructions = `
Include all of the sections below in the plan details, along with any other details an engineer needs to implement the plan:
${commonGenerateDetails}`;

  const blockingReminder = withBlockingSubissues
    ? `
In the plan's Details section, summarize any blocking plans you created under a "## Blocking Subissues" heading using this structure:
## Blocking Subissue: [Title]
- Priority: [high|medium|low|urgent]
- Reason: [Why this must be done first]
- Steps: [High-level list of steps]
`
    : '';

  return `Based on your analysis of the codebase and the project description, generate a detailed implementation plan.

The plan should be formatted as follows:
- Break the project into phases (or a single phase for smaller features)
- Each phase should have a clear goal, details, and an ordered list of steps
- Focus on logical progression and incremental functionality
- Include acceptance criteria for each phase
${formatInstructions}

${acceptanceScenarioShortInstructions}
${blockingReminder}`;
}
