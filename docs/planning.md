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

## Generation Output

`tim generate` does not write structured tasks. The planner writes research, an `## Implementation Guide` with an ordered list of steps and an acceptance criteria checklist, and an `## Acceptance Scenarios` section. The prompts are in `src/tim/mcp/generate_mode.ts` (research flow and simple flow). The last planning step ("Finalize the Plan") checks the implementation guide and runs `tim set <id> --planned`. When the planner splits the plan, the planner writes each child plan and runs `tim set <child-id> --planned` for it. The planning prompts do not ask for subagents, because each new subagent must load its context again and this uses much quota.

When sanitization of logs, telemetry, or similar records may be part of the work, the planner discusses the data and its destination with the user before adding a requirement. The plan records the decision, including a decision to keep the original data. If the requirements do not resolve the decision and the user cannot be reached, it stays an open question.

When the work changes state or resources that more than one actor can use at the same time, the planner discusses race and concurrency handling with the user: which operations can overlap, the correct outcome, and the protection that is justified. The plan records the decision, including a decision that no special handling is needed. Unresolved decisions stay open questions, as for sanitization.

After the executor run, `tim generate` merges the edits of the plan file into the database, and decides the result from the merged plan:

- The plan is planned (`isPlanPlanned`): success.
- The plan is not planned, but the details gained an `## Implementation Guide` or `## Acceptance Scenarios` heading: tim sets `planGeneratedAt` and reports that it marked the plan planned.
- The plan became an epic: tim reports this.
- Other cases: tim warns that the plan is not planned and tells the user to check the plan and run `tim set <id> --planned`.

When the executor fails, tim still saves the edits of the plan file, but it does not mark the plan as planned. If the save fails, see [Conflicts At The End Of A Run](plan-operations-guide.md#conflicts-at-the-end-of-a-run).

`tim generate --queue` (or `generate.queueWhenDone`) queues the plan only when it is runnable (planned or simple). For an epic, it queues the runnable child plans that are not epics and have the status `pending` or `in_progress`.

## Re-planning

`tim generate` also runs on a plan that is already planned, or that has tasks. Then the prompt has a `# Re-planning` section. It gives the time of the first planning (`planGeneratedAt`, or "earlier" for a legacy plan with tasks). It tells the planner to compare the plan with the current code, to find planned work that is done, obsolete, or in conflict with the code, and to update the plan. The planner keeps the parts that are still correct. Intentional requirement changes go in `## Changes Made During Implementation`, the same as for implementing agents. The planner does not change the `tasks` list.

The web plan detail page has a **Re-plan** item in the Actions menu for planned plans. The Boardflow `plan` delegation action starts `tim generate` also for a plan that is planned or has tasks.
