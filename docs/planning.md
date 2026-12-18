- When writing SvelteKit code, never use API +server.ts endpoints unless you need SSE event streaming. SvelteKit
  remote functions using `form`, `command`, and `query` are ALWAYS preferred otherwise.

## Acceptance Scenarios

Generated plans contain a `## Acceptance Scenarios` section, also for simple plans and child plans. The scenarios say what must be true when the work is complete. The planner writes them before the code exists, so that they come from the requirements and not from the implementation.

`parsePlanScenarios()` in `src/tim/proof/acceptance_scenarios.ts` reads this format:

```markdown
## Acceptance Scenarios

### AS-1: A viewer cannot archive a project

Starting state: An organization has one active project and a member with the viewer role.
Action: The viewer tries to archive the project, in the web interface and through the API.
Expected result: tim refuses both attempts and says that the viewer does not have permission.
The project stays active, and no archive event is recorded.
Services: None
```

- Each scenario has a `###` heading with a stable ID. A heading without an `AS-<number>` ID is not a scenario.
- The IDs start at `AS-1` in each plan. Child plans have their own scenarios and IDs.
- A value can continue on the lines below its label.
- Scenarios describe the intent of an action. They do not contain click paths, selectors, commands, or exact page text, unless that text is a requirement.
- Scenarios include the important negative cases: permissions, isolation between organizations, "writes nothing" rules, and refusals. A bug fix has a scenario that reproduces the bug.
- Agents must not edit the scenarios to match the code. When a requirement changes on purpose, they record the decision in `## Changes Made During Implementation`.

The instructions for the planner are in `src/tim/prompt.ts`. If you change the format, change the parser and the example in the prompt together. `src/tim/prompt.test.ts` checks that the parser accepts the example.

Older plans have a `## Manual Testing Runbooks` section instead. When a plan has no acceptance scenarios, the parser returns one scenario for each `###` heading in that section, with the IDs `RB-1`, `RB-2`, and so on.
