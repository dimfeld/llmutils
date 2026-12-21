# Generating Plan Details

After creating a plan stub, run `tim generate <id>` to write the plan details. The tools here can be used to read and
change plans.

## Contents

- [What Generation Writes](#what-generation-writes)
- [Re-planning](#re-planning)
- [Creating a Plan Stub](#creating-a-plan-stub)
- [Tool Schema Discovery](#tool-schema-discovery)
- [Plan Management Tools](#plan-management-tools)
- [File-Based Plan Editing](#file-based-plan-editing)

## What Generation Writes

Generation writes these sections in the plan details:

- Research about the code that the work touches.
- An `## Implementation Guide` with an ordered list of steps and an acceptance criteria checklist. Each step says what to do, where, and why, and which tests to add or change.
- An `## Acceptance Scenarios` section.

Generation does not write structured tasks. Do not write a `tasks:` list and do not use `update-plan-tasks`. The last
step of generation is `tim set <id> --planned`, which marks the plan planned (ready to run). If the planner does not
mark the plan, but the details now have an implementation guide or acceptance scenarios, `tim generate` marks the plan
planned. Otherwise it shows a warning.

## Re-planning

Run `tim generate <id>` on a plan that is already planned to check the plan against the current code. The prompt says
when the plan was planned and tells the planner to find planned work that is done, obsolete, or in conflict with the
code, and to update the plan. Keep the parts that are still correct. Record intentional requirement changes in
`## Changes Made During Implementation`. Do not change the `tasks` list of the plan. At the end, run
`tim set <id> --planned` again.

## Creating a Plan Stub

```bash
tim add "Plan title"
tim add "Plan title" --priority high --parent 100
tim add "Plan title" --issue https://github.com/org/repo/issues/123
```

See `adding-plans.md` for full options.

## Followup Work Plans

When generating a plan reveals that additional follow-on work is needed (e.g. a second phase, a cleanup task, or a related feature), create a separate plan that depends on the current one:

```bash
echo '{"title": "Followup work title", "dependsOn": [<original-plan-id>]}' | tim tools create-plan
```

**Important guidelines for followup plans:**

- Do **not** mark the original plan as an epic
- Do **not** set the original plan as the parent of the new plan
- **Do** use `dependsOn` (or `--depends-on` with `tim add`) so the new plan is sequenced after the original
- A child plan may depend on at most one other child plan. If a plan would otherwise need to depend on two or more siblings, chain those siblings into a single linear sequence instead, so each plan has exactly one predecessor branch that already contains everything it needs
- If the followup is intended to ship as a stacked PR on top of the original, also pass `--base-plan <original-plan-id>` (or `basePlan` in `tim tools create-plan`) so the new plan's branch is based on the predecessor's branch instead of trunk. This is independent of `--depends-on`: one orders the work, the other stacks the branch.

## Tool Schema Discovery

View the JSON schema for any tool:

```bash
tim tools get-plan --print-schema
tim tools create-plan --print-schema
```

## Plan Management Tools

Use `tim tools <tool-name>` with JSON on stdin to manage plans programmatically.

### get-plan

Retrieve full plan details.

```bash
echo '{"plan": 123}' | tim tools get-plan
```

### create-plan

Create a new plan. This is similar to `tim add` but takes JSON.

```bash
echo '{"title": "New plan", "priority": "high", "parent": 100}' | tim tools create-plan
```

Parameters: `title` (if omitted, tim generates it from `goal` and `details`), `goal`, `details`, `priority`, `parent`, `dependsOn`, `discoveredFrom`, `tags`, `issue`, `docs`

### update-plan-tasks

Replace the structured tasks of a plan. Generation does not use this tool.

```bash
echo '{"plan": 123, "tasks": [{"title": "Task 1", "description": "Details"}]}' | tim tools update-plan-tasks
```

Parameters: `plan` (required), `tasks` (required), `title`, `goal`, `details`, `priority`

### update-plan-details

Update the generated section content (between `<!-- tim-generated-start -->` and `<!-- tim-generated-end -->`).

```bash
echo '{"plan": 123, "details": "New implementation notes", "append": true}' | tim tools update-plan-details
```

Parameters: `plan` (required), `details` (required), `append` (default: false)

### manage-plan-task

Add, update, or remove individual tasks. Generation does not use this tool. Tasks can be identified by `taskTitle` (partial match) or `taskIndex` (1-based).

```bash
# Add a task
echo '{"plan": 123, "action": "add", "title": "New task", "description": "Details"}' | tim tools manage-plan-task

# Mark task complete by title
echo '{"plan": 123, "action": "update", "taskTitle": "New task", "done": true}' | tim tools manage-plan-task

# Mark task complete by index (1-based)
echo '{"plan": 123, "action": "update", "taskIndex": 2, "done": true}' | tim tools manage-plan-task

# Remove a task
echo '{"plan": 123, "action": "remove", "taskTitle": "New task"}' | tim tools manage-plan-task
```

## File-Based Plan Editing

For agents that prefer to edit plans using normal file-based tools (read/write/edit) instead of the JSON tool interface, use `tim materialize` and `tim sync`:

```bash
# Materialize a plan from the database to .tim/plans/<planId>.plan.md
tim materialize 123

# Edit the file with normal tools...
# Then sync changes back to the database
tim sync 123
```

`tim materialize` writes the plan to `.tim/plans/<planId>.plan.md` where it can be read and edited with standard file editing tools. After making changes, `tim sync` reads the file and writes the changes back to the database.

`tim sync` merges your edits with changes that were made in the database after the file was written. If both changed the same text, it stops with an error that names the field, and it applies none of your edits. Put the original text back at that place in the file and sync again. Do not use `tim sync --force` to get past this error unless you want the file to replace the plan in the database, because it discards the database changes.

If no plan ID is given, `tim sync` scans all `.plan.md` files in `.tim/plans/` and syncs any that have been modified.

### list-ready-plans

Find plans ready to execute (dependencies satisfied). You can also use `tim ready` for a plain text output.

```bash
echo '{}' | tim tools list-ready-plans
echo '{"priority": "high", "limit": 5}' | tim tools list-ready-plans
```
