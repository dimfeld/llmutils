# tim MCP Server

The tim MCP server gives agents tools and resources to manage project plans. With it, an agent can find work, create plans, read plans, and update plan details without the CLI.

## Overview

The MCP server has three interfaces:

- **Prompts**: Planning prompts (`generate-plan`, `plan-questions`, `load-plan`).
- **Tools**: Actions that read or change plans (`get-plan`, `create-plan`, `update-plan-details`, `list-ready-plans`, `attach_plan_artifact`).
- **Resources**: Read-only access to plan data (`tim://plans/list`, `tim://plans/{planId}`, `tim://plans/ready`).

All interfaces use the plan data in the SQLite database (the source of truth). They use the same data model as the tim CLI commands. On a remote host, the plan data comes from the tim server, and each request first gets the current data. Register each new tool, prompt, or resource in `registerGenerateMode()`, which adds this refresh.

The server does not register the tools when the tim Claude Code plugin is present, because the plugin supplies them.

### The plan model

- The plan details (the implementation guide and the `## Acceptance Scenarios` section) are the unit of work. An agent implements the whole plan in one run.
- A plan is **planned** when `planGeneratedAt` is set (`tim set <id> --planned`, or a successful `tim generate`). A plan is **runnable** when it is planned or `simple`.
- The `tasks` array of a plan holds **follow-up items**: discrete items from review or from a user. The planner does not write them. Change them with the CLI: `tim follow-up add|done|remove`.
- The orchestrator runs `tim mark-complete <planId>` when the work is complete. The command refuses while follow-up items are open.

There is no MCP tool to change follow-up items. Use the CLI commands.

## Available Tools

### create-plan

Create a new pending plan in the DB. When `parent` is set, the new plan is also added to the dependencies of the parent.

**Parameters:**

- `title` (optional): Plan title. If you omit it, tim makes a title from the goal and details.
- `goal` (optional): High-level goal of the plan
- `details` (optional): Plan details in Markdown
- `priority` (optional): Priority level (low|medium|high|urgent|maybe)
- `parent` (optional): Parent plan ID
- `basePlan` (optional): Plan ID whose branch this plan's branch stacks on
- `dependsOn` (optional): Array of plan IDs that block this plan
- `discoveredFrom` (optional): Plan ID this plan was discovered from
- `assignedTo` (optional): Username to assign the plan to
- `issue` (optional): Array of issue URLs
- `docs` (optional): Array of documentation file paths
- `tags` (optional): Array of tags
- `epic` (optional): Mark the plan as an epic (boolean)
- `container` (optional): Deprecated. Use `epic`.
- `temp` (optional): Mark the plan as temporary (boolean)

**Example:**

```javascript
const result = await mcp.call('create-plan', {
  title: 'Fix authentication edge case',
  discoveredFrom: 42,
  priority: 'high',
  details: '## Problem\nFound during implementation of plan 42...',
});
```

A new plan is a stub. Run `tim generate <id>` to plan it, or set it planned with `tim set <id> --planned` when you created it with full details.

### update-plan-details

Update the plan details in the generated section between the tim delimiters. The tool can append to the generated content or replace it. Content outside the delimiters, such as a Research section, does not change. The follow-up items and the planned flag of the plan do not change.

**Parameters:**

- `plan` (required): Numeric plan ID
- `details` (required): New details text to add or replace in the generated section
- `append` (optional): If true, append to the existing generated content. If false, replace it (default: false).

**Example:**

```javascript
await mcp.call('update-plan-details', {
  plan: 42,
  details:
    '## Implementation Notes\n\nUse the passport.js library for the authentication middleware.',
  append: true,
});
```

### get-plan

Get the full plan text by numeric ID.

**Parameters:**

- `plan` (required): Numeric plan ID

**Returns:** The plan metadata, goal, details, follow-up items, and related information.

### list-ready-plans

List the plans that are ready for work. A plan is ready when its status is `pending`, `queued`, or `in_progress`, and all its dependencies are work-complete. A ready plan can still need generation; see `needsGenerate` in the output.

**Parameters:**

- `priority` (optional): Filter by priority level (low|medium|high|urgent|maybe)
- `limit` (optional): Maximum number of plans to return (default: all)
- `pendingOnly` (optional): Show only pending plans, not in_progress (default: false)
- `sortBy` (optional): Sort field: priority|id|title|created|updated (default: priority)
- `tags` (optional): Show only plans that have one of these tags
- `epic` (optional): Show only plans in this epic

**Returns:** JSON with the ready plans. Each plan has `planned` and `needsGenerate` fields.

### attach_plan_artifact

Attach a local file to a plan as an artifact. Set `reference: true` for reference material (specs, schemas, designs) that planning and implementation agents must read.

**Parameters:**

- `planId` (required): Numeric plan ID
- `filePath` (required): Path to the file
- `message` (optional): Message for the artifact. For a reference artifact, this is its description.
- `reference` (optional): Attach as a reference artifact (boolean)

## Available Resources

Resources give read-only access to plan data through URIs. They do not change data.

### tim://plans/list

All plans in the repository, with summary information.

**Returns:** A JSON array. Each plan has these fields:

- `id`: Plan ID
- `title`: Plan title
- `goal`: High-level goal
- `status`: Current status
- `priority`: Priority level
- `parent`: Parent plan ID (if any)
- `dependencies`: Array of plan IDs this plan depends on
- `assignedTo`: Assigned username (if any)
- `openFollowUpCount`: Number of follow-up items that are not done
- `createdAt`: ISO timestamp when the plan was created
- `updatedAt`: ISO timestamp when the plan was last updated

**Example:**

```javascript
const allPlans = await mcp.readResource('tim://plans/list');
const plans = JSON.parse(allPlans.contents[0].text);

const withOpenItems = plans.filter((plan) => plan.openFollowUpCount > 0);
console.log(`Plans with open follow-up items: ${withOpenItems.length}`);
```

### tim://plans/{planId}

Full data of one plan, including its details and follow-up items.

**URI Template:** `tim://plans/{planId}`, where `{planId}` is a numeric plan ID.

**Returns:** A JSON object with the complete plan.

### tim://plans/ready

The plans that are ready to execute (all dependencies are complete), sorted by priority. This includes stub plans that need generation and planned plans that are ready to run.

**Example:**

```javascript
const readyPlans = await mcp.readResource('tim://plans/ready');
const plans = JSON.parse(readyPlans.contents[0].text);

const nextPlan = plans.plans[0];
console.log(`Next: [${nextPlan.id}] ${nextPlan.title}`);
```

## When to Use Resources or Tools

Use resources to browse plans, find work, and report on status. They do not change data.

Use tools to create plans, update plan details, and attach artifacts.

Use the CLI to change follow-up items (`tim follow-up add|done|remove`) and to complete a plan (`tim mark-complete`).

## Example Workflows

### Find and start work

```javascript
// 1. Find ready plans
const readyPlans = await mcp.readResource('tim://plans/ready');
const { plans } = JSON.parse(readyPlans.contents[0].text);

// 2. Pick the highest priority plan
const nextPlan = plans[0];

// 3. Get the full plan
const planText = await mcp.call('get-plan', { plan: nextPlan.id });

// 4. Implement the plan from its details and acceptance scenarios.
//    Address each open follow-up item, and mark it done with
//    `tim follow-up done <planId> --title "<title>"`.
//    When all the work is done, run `tim mark-complete <planId>`.
```

### Record work that you find during implementation

```javascript
// While working on plan 42, the agent finds a bug
await mcp.call('create-plan', {
  title: 'Fix authentication edge case',
  discoveredFrom: 42,
  priority: 'high',
  details: `## Problem
Found during implementation of plan 42.

A login with an expired password reset token throws an unhandled exception.`,
});
```

## Best Practices

### Parent-child relationships

When you create a child plan with the `parent` parameter, the create-plan tool:

1. Sets the `parent` field of the child to the parent ID.
2. Adds the child ID to the `dependencies` array of the parent.
3. Updates the parent in the database (and writes the plan file again if one exists).

### Plan discovery

- Use the `discoveredFrom` field when you create a plan during implementation. It records where the work was found.
- Read `tim://plans/ready` to find the next work with the highest priority.

### Details and research

- Use `update-plan-details` with `append: true` to add implementation notes without overwriting the generated content.
- Generated content is between delimiters and can be replaced. Content outside the delimiters stays.

## Error Handling

The MCP tools throw `UserError` exceptions for user-facing errors, for example:

- Plan not found
- Invalid plan ID
- Empty or invalid parameters

## Related Documentation

- [tim CLI Commands](../../README.md) - Command-line interface documentation
- [MCP Protocol](https://modelcontextprotocol.io/) - Model Context Protocol specification
