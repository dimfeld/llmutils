# Linear Integration Documentation

This document provides comprehensive information about tim's Linear integration, including setup, usage, and advanced features.

## Overview

tim includes native support for Linear issues, allowing you to use Linear as your issue tracking system instead of or alongside GitHub. The Linear integration provides the same core functionality as GitHub integration, including issue importing, plan generation, and comment support.

## Setup and Configuration

### Prerequisites

1. **Linear Account**: You need access to a Linear workspace
2. **API Key**: Generate a Personal API key from Linear
3. **tim Configuration**: Configure tim to use Linear as your issue tracker

### Step 1: Generate a Linear API Key

1. Go to [Linear Settings > API](https://linear.app/settings/api)
2. Create a new Personal API key
3. Copy the generated key (it starts with `lin_api_`)

### Step 2: Set Environment Variable

Set the `LINEAR_API_KEY` environment variable in your shell:

```bash
# Add to your shell profile (.bashrc, .zshrc, etc.)
export LINEAR_API_KEY="lin_api_1234567890abcdef"

# Or set it for a single session
LINEAR_API_KEY="lin_api_1234567890abcdef" tim import TEAM-123
```

### Step 3: Configure tim

Create or update your tim configuration file at `.tim/config/tim.yml`:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/dimfeld/llmutils/main/schema/tim-config-schema.json

# Set Linear as your issue tracker
issueTracker: 'linear'

# Optional: also use Boardflow (see docs/boardflow-integration.md)
# additionalIssueTrackers: ['boardflow']

# Optional: Configure other tim settings
paths:
  docs:
    - './docs'
    - './project-docs'
```

## Linear Issue ID Formats

Linear uses a specific format for issue identifiers:

### Issue ID Format

- **Pattern**: `TEAM-123`
- **Team Identifier**: 2-10 uppercase letters and numbers (e.g., `TEAM`, `PROJ`, `ABC123`)
- **Issue Number**: Sequential number assigned by Linear

### Supported Input Formats

tim accepts Linear issues in multiple formats:

1. **Direct Issue ID**: `TEAM-123`
2. **Linear URL**: `https://linear.app/workspace/issue/TEAM-123`
3. **Linear URL with slug**: `https://linear.app/workspace/issue/TEAM-123/feature-title-slug`

### Examples

```bash
# All of these refer to the same Linear issue:
tim import TEAM-123
tim import https://linear.app/mycompany/issue/TEAM-123
tim import https://linear.app/mycompany/issue/TEAM-123/implement-user-authentication
```

## Core Features

### Issue Import

Import Linear issues as tim plans via the CLI or the web interface:

```bash
# Import a specific Linear issue
tim import TEAM-123

# Interactive mode - select multiple issues to import
tim import
```

**CLI Interactive Mode Features:**

- Browse all open Linear issues in your workspace
- Multi-select issues using space bar
- Filter by team, status, or assignee
- Bulk import with automatic duplicate detection

**Blocking issues:** When a Linear issue is blocked by other issues ("blocked by" relations), and some of those blocking issues already have tim plans, the new plan depends on those plans. If exactly one of those plans is not `done` or `cancelled`, it also becomes the new plan's `basePlan`, so the branch stacks on that plan's branch. A base plan that you select in the web UI or set another way is not replaced. A blocking issue without a plan is ignored. A blocking plan that is also the new plan's parent is skipped, because the parent already depends on its children. Plans are matched by the Linear issue key, so a changed title slug in the URL does not prevent a match. This applies only to new plans, not to updates of plans that already exist. This works in the CLI and the web UI.

**Web UI Import:**

The web interface also supports importing Linear issues at `/projects/[projectId]/import/`. An "Import Issue" button appears on the Plans tab when Linear is configured. The web import supports all three modes (single, separate subissues, merged subissues) with visual content selection via checkboxes. Linear's hierarchical issue support (sub-issues) is fully available in the web UI.

### Plan Generation

Import Linear issues and generate detailed implementation plans:

```bash
# Import a Linear issue to create a plan stub
tim import TEAM-456

# Then generate detailed tasks interactively
tim generate 456
tim generate 456 --commit
```

When `tim generate` runs for a plan linked to Linear issues, tim also checks for native Linear Documents attached to each issue and to each issue's project. If documents are found, interactive runs show a checkbox list labeled by source, such as `[Issue] API Spec` or `[Project] Architecture Overview`, with all documents selected by default. Non-interactive and headless runs skip the prompt and include all discovered documents automatically.

To apply a label to Linear issues created for child plans during generation, set `generate.linearChildIssueLabel` in the tim configuration:

```yaml
generate:
  linearChildIssueLabel: subplan
```

When set, the generate prompt tells the agent to pass this label when it creates each child issue. The setting does not affect imported issues or existing issues.

When the agent proposes to split a Linear-linked plan into child plans and the parent issue is in a Linear project, the generate prompt tells the agent to ask about project milestones before it applies the split. The user can give milestones that are already decided, ask the agent to suggest milestones, or say that no milestones are needed. Milestones must show the progression of the project through to completion. If milestones are used, the agent creates the missing milestones with `linear milestone create` and assigns each child issue to one milestone. If no milestones are used, child issues get the parent issue's milestone, if it has one.

Selected documents are downloaded as markdown files into `.tim/issue-docs/<planId>/` in the execution workspace. This cache is git-excluded and transient; the generated prompt tells the planning agent to read the files immediately and copy any implementation-relevant details into the plan details and task descriptions so the plan remains self-contained. Only native Linear Documents with markdown content are included. External-link attachments and other attachment resources are out of scope.

Document fetching degrades gracefully: GitHub-tracked plans and plans without a Linear issue URL skip the step entirely with no behavior change, and if `LINEAR_API_KEY` is missing or the Linear fetch fails, tim emits a warning and continues generation without documents.

### Comment Integration

Linear issue comments are automatically included in imported plans:

- Comments appear in the plan's `details` section
- Author information is preserved
- Comments are formatted with attribution
- Nested comment threads are flattened in chronological order

## Example Workflows

### Basic Import Workflow

```bash
# 1. Set up your environment
export LINEAR_API_KEY="lin_api_your_key_here"

# 2. Configure tim for Linear
cat > .tim/config/tim.yml << EOF
issueTracker: 'linear'
EOF

# 3. Import a Linear issue
tim import TEAM-123

# 4. The plan is created in the SQLite database
```

### Advanced Planning Workflow

```bash
# 1. Import a Linear issue
tim import TEAM-456

# 2. Generate a detailed plan interactively
tim generate 456

# 3. Execute the plan automatically
tim agent 456

# 4. Or mark steps as completed manually and commit changes
tim done 456 --commit
```

When `tim agent` starts on a plan linked to Linear issue URLs, it checks each linked
Linear issue. Issues currently in a backlog or todo type of state are moved to
`In Progress` before execution begins. Other states are left unchanged. When tim moves
an issue that has a parent issue, it also moves the parent issue to `In Progress` if the
parent is in a backlog or todo type of state.

### Multi-Issue Project Planning

```bash
# 1. Import multiple related Linear issues interactively
tim import

# 2. Create dependencies between imported plans
tim set 457 --depends-on 456

# 3. Execute plans in dependency order
tim agent --next-ready 456
```

## Sample Output

### Import Command Output

```
$ tim import TEAM-123
Created stub plan: plan 7
Plan ID: 7
```

### Interactive Import Session

```
$ tim import
✓ Connected to Linear workspace: MyCompany
✓ Found 15 open Linear issues

Select issues to import (use Space to select, Enter to confirm):
❯ ◯ TEAM-123 - Implement user authentication
  ◯ TEAM-124 - Add password reset functionality
  ◯ TEAM-125 - Create user profile page
  ◯ TEAM-126 - Implement two-factor authentication
  ◯ PROJ-001 - Database migration for user roles

Navigation: ↑/↓ to move, Space to select, Enter to confirm, q to quit
```

### Plan Schema Example

```yaml
id: 7
title: 'Implement user authentication'
goal: 'Implement: Implement user authentication'
details: |
  ## Problem

  Users need to authenticate to access protected resources in our application.

  ## Solution

  Implement JWT-based authentication with the following components:
  - Login/registration endpoints
  - JWT token generation and validation
  - Protected route middleware
  - User session management

  ---

  **Comments:**

  > We should also consider implementing OAuth for social login integration.
  > — Alice Johnson (2024-01-15)

  > Good point! Let's also add support for refresh tokens.
  > — Bob Smith (2024-01-16)

status: pending
issue: ['https://linear.app/mycompany/issue/TEAM-123']
tasks: []
createdAt: '2024-01-16T10:30:00.000Z'
updatedAt: '2024-01-16T10:30:00.000Z'
```

## Supported Linear Features

### ✅ Fully Supported

- Issue importing and plan generation
- Issue comments with full attribution
- Interactive multi-issue selection
- Linear issue URL parsing
- Team-based issue identification
- Issue status and metadata
- User information (name, email, avatar)
- Automatic duplicate detection during import
- DB-backed plan storage

### ⚠️ Partially Supported

- **Rich Text Formatting**: Linear's rich text is converted to Markdown, some formatting may be lost
- **Attachments and external resources**: External-link attachments are not downloaded, only referenced by URL. Native Linear Documents with markdown content can be included at `tim generate` time through the transient `.tim/issue-docs/<planId>/` cache.
- **Issue Labels**: Linear labels are not currently imported (can be added in future versions)

### ❌ Not Supported

- **Pull Requests**: Linear doesn't have pull requests; PR-related tim features remain GitHub-only
- **Issue Creation**: tim can only read Linear issues, not create them
- **Webhooks**: No webhook integration for automatic plan updates

## Differences from GitHub Integration

### Issue Numbers

- **GitHub**: Numeric IDs (e.g., `123`, `#456`)
- **Linear**: Team-prefixed IDs (e.g., `TEAM-123`, `PROJ-456`)

### Issue States

- **GitHub**: `open`, `closed`
- **Linear**: `Backlog`, `Todo`, `In Progress`, `Done`, `Canceled`

### URLs

- **GitHub**: `https://github.com/owner/repo/issues/123`
- **Linear**: `https://linear.app/workspace/issue/TEAM-123`

### Comments

- **GitHub**: Rich Markdown support, reactions, editing history
- **Linear**: Rich text converted to Markdown, simpler comment structure

## Troubleshooting

### Common Issues

#### "LINEAR_API_KEY environment variable is not set"

```bash
# Solution: Set the environment variable
export LINEAR_API_KEY="lin_api_your_key_here"

# Verify it's set
echo $LINEAR_API_KEY
```

#### "Invalid Linear API key"

- Check that your API key starts with `lin_api_`
- Verify the key hasn't expired in Linear settings
- Ensure you have access to the workspace

#### "Issue not found: TEAM-123"

- Verify the issue exists and you have access to it
- Check that the team identifier matches your Linear workspace
- Ensure the issue hasn't been deleted or moved

#### "No Linear issues found"

- Check that your workspace has open issues
- Verify your API key has read access to issues
- Try specifying a specific team if you have multiple teams

### Debug Mode

Enable debug logging to troubleshoot issues:

```bash
# Enable debug output
DEBUG=tim:* tim import TEAM-123

# Or use the --debug flag
tim import TEAM-123 --debug
```

## Performance Considerations

### API Rate Limits

- Linear's API has rate limits (typically 1000 requests per hour)
- Bulk imports are batched to respect rate limits
- Interactive mode caches issue lists to minimize API calls

### Large Workspaces

- Interactive import mode shows up to 100 issues at once
- Use filtering options to narrow down large issue lists
- Consider importing issues by team or project for better organization

## Migration from GitHub

If you're migrating from GitHub to Linear integration:

1. **Update Configuration**: Change `issueTracker` from `'github'` to `'linear'`
2. **Set API Key**: Replace `GITHUB_TOKEN` with `LINEAR_API_KEY`
3. **Update Issue References**: Convert GitHub issue numbers to Linear issue IDs in existing plans
4. **Test Import**: Try importing a few Linear issues to verify the setup

### Example Migration

```bash
# Before (GitHub)
export GITHUB_TOKEN="ghp_your_github_token"
tim import 123

# After (Linear)
export LINEAR_API_KEY="lin_api_your_linear_key"
tim import TEAM-123
```

## Advanced Configuration

### Using Both GitHub and Linear

You can maintain separate configurations for different projects:

```bash
# Project A uses GitHub
tim --config .rmfilter/config/github-tim.yml import 123

# Project B uses Linear
tim --config .rmfilter/config/linear-tim.yml import TEAM-456
```

### Custom Issue Processing

You can customize how Linear issues are processed by modifying the tim configuration:

```yaml
# Custom paths for Linear projects
paths:
  docs:
    - './docs/linear'
    - './specs'

# Auto-examples that work well with Linear issues
autoexamples:
  - 'authentication'
  - 'user management'
  - find: 'JWT'
    example: 'JWT token'
```

## API Reference

The Linear integration uses the `@linear/sdk` package. Key components:

- **LinearIssueTrackerClient**: Main client for Linear API interactions
- **Issue Parsing**: Handles Linear-specific issue ID formats
- **Comment Processing**: Converts Linear comments to tim format
- **Error Handling**: Provides specific error messages for Linear API issues

For detailed API information, see the Linear SDK documentation at: https://linear.app/developers/sdk
