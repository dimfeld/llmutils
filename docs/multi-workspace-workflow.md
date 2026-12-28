# Multi-Workspace Workflows with tim

Large features often need more than one active workspace. Each workspace is its own checkout of the repository. tim selects a workspace, locks it, and checks out the plan branch there. This guide explains how tim connects plans and workspaces, and how to see which plan is active in each workspace.

## Plans and Workspaces

tim does not assign a plan to a workspace permanently. The link exists only while the workspace is locked:

- `tim agent`, `tim generate`, `tim chat`, and `tim workspace add` record the plan in the `plan_id` column of the workspace and lock the workspace.
- A plan is **active** in a workspace when the workspace has a valid lock and its `plan_id` names the plan. tim ignores stale locks (for example, a PID lock whose process stopped).
- When the lock ends, the plan has no link to the workspace. `plan_id` stays as a record of the last use, but tim does not use it to select a workspace.
- A plan does not go back to the workspace that it used before. Workspace auto-selection uses any free workspace and checks out the plan branch there.

The `assignedTo` plan field (a user name, set with `tim set --assign <user>`) is a different concept. It tells who owns the plan. It does not connect the plan to a workspace.

## Viewing Active Plans

- `tim ready` shows all ready plans. It marks each plan that is active in a locked workspace (`Active in:` in the list format, the **Active In** column in the table format, and `activeWorkspaces`/`isActive` in JSON).
- `tim ready --user <name>` and `tim list --user <name>` / `tim list --mine` filter on the `assignedTo` field only.
- `tim list` shows the active workspace in the **Workspace** column. When the plan is not active, the column shows `assignedTo`.
- `tim show 42` shows `Active In:` when the plan is active in a locked workspace.
- `tim workspace list` shows `<planId> (active)` in the **Plan** column of a locked workspace. The JSON output has `activePlanId`.
- The plan detail page of the web interface shows **Active Workspace** while a workspace is locked for the plan.

## Working with Multiple Clones

- Each workspace must be its own git or jj checkout, so that tim can find the correct workspace path.
- A `directory` project has no Git repository, so it cannot have workspaces. `createWorkspace` and `--workspace` / `--auto-workspace` refuse in a directory project (`assertProjectSupportsGit` in `src/tim/projects/git_support.ts`).
- Set `TIM_USER` so that `--mine` and `--assign` use the same user name on all shells and machines. tim falls back to `USER`, `USERNAME`, or `LOGNAME`.

### Example Workflow

```bash
# See what is ready, and which plans are active in other workspaces
tim ready

# Run a plan in any free workspace (auto-selection)
tim agent 10 --auto-workspace

# See which workspace is active for the plan while the agent runs
tim show 10
tim workspace list
```

## Troubleshooting

| Symptom                                      | Explanation                                                                         | Resolution                                                      |
| -------------------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| A plan shows as active, but no process runs  | The workspace has a persistent lock.                                                | Run `tim workspace unlock` in that workspace.                   |
| A plan does not go back to its old workspace | tim selects any free workspace. The old `plan_id` is only a record of the last use. | Run the command from that workspace without `--auto-workspace`. |

## Workspace Types

Each workspace has a type that controls how it participates in auto-selection:

| Type       | DB Value | Description                                                                                                                      |
| ---------- | -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `standard` | 0        | Default type. Eligible for auto-selection only if `workspaceCreation.requireAutoType` is `false` and no `auto` workspaces exist. |
| `primary`  | 1        | The main checkout. Branches are pulled here from origin after execution. Never auto-selected.                                    |
| `auto`     | 2        | Dedicated pool for `--auto-workspace`. The default type for automatic selection and creation.                                    |

### Auto-Selection Behavior

When `--auto-workspace` needs to pick a workspace:

1. By default, only workspaces of type `auto` are eligible.
2. Set `workspaceCreation.requireAutoType` to `false` to allow standard workspaces when the repository has no auto workspaces.
3. If no eligible workspace is available, tim creates one. The new workspace has type `auto` when selection is limited to auto workspaces.

This lets you carve out a dedicated set of workspaces for automated use while keeping other workspaces available for manual work.

### Automatic Cleanup of Auto Workspaces

`src/tim/workspace/workspace_cleanup.ts` disables and then deletes old `auto` workspaces. Settings come from `workspaceCleanup` in the config (`enabled`, `disableAfterDays`, `deleteAfterDays`). Defaults are 7 and 3 days and are applied in `resolveWorkspaceCleanupSettings()`, not in the zod schema.

- **Disable:** an `auto` workspace whose `created_at` is older than `disableAfterDays` gets `workspace.disabled_at` set (migration v61). Disabled workspaces are excluded from auto-selection, also when the plan is assigned to that workspace.
- **Delete:** a workspace whose `disabled_at` is older than `deleteAfterDays` is deleted. The delay starts at the disable time, so a workspace always stays disabled for the full delay before deletion. Cleanup takes a PID lock on the workspace, removes the directory, and deletes the DB row (the lock row goes with it through `ON DELETE CASCADE`).
- **Kept:** a due workspace is kept when it is locked, has uncommitted changes, the change check fails (for example, not a repository), its path is a symbolic link, or it contains a protected path (the current directory, or the repository root of the running command).
- **Triggers:** `WorkspaceAutoSelector.selectWorkspace()` runs cleanup for the current repository before it filters candidates. It computes the implicit "auto only" rule from the list before cleanup, so deleting the last `auto` workspace still creates the next one as `auto`. `tim workspace cleanup [--dry-run] [--all] [--repo <id>]` runs it manually. With `--all`, it uses the config of the current directory for all repositories.
- Standard and primary workspaces are never affected.

## Workspace Switching

When working with multiple workspaces, quickly switching between them can be tedious. tim provides an interactive workspace switcher using `fzf`.

When tim selects or creates a managed workspace for a command, it applies configured
`lifecycle.env` entries to that workspace's `.env` file. It updates matching keys, adds missing
keys, and removes keys whose configured value is `null`. It preserves all other `.env` values, so
each workspace can keep its own settings. Tim does not copy `.env` from the primary workspace.

### Setup

Generate a shell function for your shell:

```bash
# For zsh (add to ~/.zshrc)
tim shell-integration --shell zsh >> ~/.zshrc

# For bash (add to ~/.bashrc)
tim shell-integration --shell bash >> ~/.bashrc

# Then reload your shell or source the file
source ~/.zshrc
```

### Usage

After setup, use the `tim_ws` function:

```bash
tim_ws          # Interactive fuzzy selection
tim_ws auth     # Pre-filter to workspaces matching "auth"
tim_ws 123      # Pre-filter to workspaces with "123" in name/description
```

The switcher displays workspace name, description, and branch. It also prints the full
`tim workspace list` output before launching the selector so you can always keep the list
in view.

Use Esc or Ctrl+C to cancel without changing directories.

### Workspace Metadata

Keep your workspace list informative with names and descriptions:

```bash
# Set name and description for current workspace
tim workspace update --name "Auth Feature" --description "Working on OAuth2"

# Seed description from a plan (uses issue number + plan title)
tim workspace update --from-plan 123
# Results in: "#123 Implement OAuth2 Authentication"
```

The `tim agent` command automatically updates workspace descriptions when running in a tracked workspace, so your workspace list stays current with what you're working on.

### List Formats

The workspace list command supports multiple output formats:

```bash
# Default table format (human-readable)
tim workspace list

# All workspaces across repositories
tim workspace list --all

# Machine-readable formats
tim workspace list --format tsv --no-header  # For scripts
tim workspace list --format json              # For programmatic use
```

## Workspace Creation Design Notes

When creating a new workspace (`tim workspace add`), a branch is created by default when a plan ID is provided. Standalone workspaces created without a plan ID stay on the cloned branch by default; pass `--create-branch` to create a branch for one. When branch creation is enabled, setup uses a deferred approach — branches are created locally in the execution workspace and only pushed to origin after the command produces actual filesystem changes:

1. **Fetch and check**: The execution workspace fetches from origin to see if the branch already exists remotely.
2. **Existing branch**: If the branch exists on the remote, it is checked out in the execution workspace.
3. **New branch**: If the branch does not exist, a new local branch is created off the base branch directly in the execution workspace. No branch is created or pushed in the primary workspace during setup.
4. **Post-execution sync**: After the command finishes, the workspace round-trip sync compares repository state before and after execution. If there are actual changes, the branch is pushed to origin and pulled into the primary workspace. If no changes were made (e.g. `tim generate` which only updates the DB), the push is skipped entirely. If the branch was newly created during setup and no changes were made, the local branch is deleted to avoid accumulating unused branches.

`tim chat` runs the post-execution sync only when the workspace is still on the chat's own branch, because the agent can move to other branches during a chat. In Git, the current branch must be the chat branch. In Jujutsu, the chat bookmark must be an ancestor of the working copy, and the commits after it must not carry other bookmarks, except commits that are already on trunk. If the check fails, tim does not commit or push, and the changes stay in the workspace. Trunk chats (`tim chat --trunk`) never run the round trip. They only link the primary workspace's local config files and create the materialized plans directory. A trunk chat also works in a repository without an origin remote: tim clones the local repository and uses its local trunk branch. It also works when the config has no `workspaceCreation` section.

When tim reuses an existing Git workspace that has uncommitted changes, it stashes them with `git stash push --include-untracked` and a `tim: leftover changes before workspace reuse` message, and continues. If a rebase, merge, cherry-pick, or revert is in progress and blocks the stash, tim aborts it first. Use `git stash list` in the workspace to find the stashed changes. Jujutsu workspaces of type `standard` keep their changes in the working-copy commit.

When tim reuses a Jujutsu workspace of type `auto`, it resets the workspace to the remote state after a successful fetch (`resetJjWorkspaceToRemote` in `workspace_manager.ts`). This removes leftover work and local bookmarks from an earlier task, including old copies of branches that were rebased on the remote since then. The reset does these steps:

1. Forget all local bookmarks (`jj bookmark forget 'glob:*'`). The remote bookmarks stay.
2. For each remote, read `remotes.<name>.auto-track-bookmarks` and run `jj bookmark track '<pattern>' --remote <name>`. `jj git fetch` applies this rule only to remote bookmarks it has not seen before, so tim must apply it again here.
3. Track the trunk bookmark on `origin`, then run `jj new <trunk>@origin`.
4. Abandon `mutable() ~ ::remote_bookmarks() ~ ::working_copies()`. Before this step, tim logs the commits and the operation ID to use with `jj op restore`.

When tim reuses a Git workspace of type `auto`, it does a similar reset after a successful fetch (`resetGitWorkspaceToRemote`). It first stashes uncommitted changes as described above. Then it detaches HEAD at `origin/<trunk>` and stashes any files that the previous branch ignored but trunk does not ignore. It moves each local branch that has a matching `origin/<branch>` to that commit, and deletes each local branch that is not on the remote. tim logs the earlier commit of each changed branch, so that you can recover the work. Without this reset, a base branch that was rebased on the remote can make `git pull --ff-only` fail.

Then the usual branch preparation runs. tim does not reset when the fetch fails, when the remote trunk is missing, for new workspaces, or for workspaces of other types. Unpushed commits are not kept, because tim pushes at the end of each run.

In a Jujutsu workspace, setup checks `jj diff` after each `jj new` and removes files that Jujutsu reports as added. It includes files that the usual snapshot size limit would skip. These files can remain from the previous branch when that branch ignored them but the new branch does not.

All workspace sync uses origin as the intermediary — branches are always pushed to and pulled from origin rather than directly between workspaces.

Before a session starts in a jj workspace, tim fetches origin and tracks the remote bookmarks on the current bookmark's ancestor and descendant commits. This includes plan agents, chats, and other commands that prepare a workspace. A chat in the current directory does the same. Tim skips this step when there is no origin or the current bookmark is trunk; tracking all descendants of trunk would include unrelated branches. If tracking fails, tim reports a warning and starts the session.

Automatic workspace sync is skipped on trunk or when neither the current branch/bookmark nor
the stored workspace branch is available. Commands such as `tim chat` can still run in that
workspace. Changes stay local unless you commit or push them separately.

### Stale Local-Only Branch Handling

When preparing an existing workspace, if the target branch exists locally but **not** on the remote, it is treated as stale — typically from a prior run that failed before pushing. Instead of reusing such a branch (which may contain broken work on an outdated base):

1. The stale local branch is deleted in the **execution workspace only** (never in the primary workspace).
2. A new branch is created from the current base branch, ensuring a clean starting point.
3. `reusedExistingBranch` is set to `false`, so `branchCreatedDuringSetup` is `true` — the workspace behaves identically to a fresh branch creation.

**Safety guards:**

- Stale-branch deletion is only performed when the fetch from origin succeeded (`fetchSucceeded`), ensuring offline mode or transient network failures don't cause valid branches to be mistakenly deleted.
- Only the execution workspace's branch is cleaned up — the primary workspace is not touched during branch setup.

Plans are not copied as files during workspace creation. Instead, when commands like `tim agent`, `tim generate`, or `tim chat` run in a workspace, they materialize the plan from the DB into the workspace at `.tim/plans/{planId}.plan.md` via `setupWorkspace()`. This approach keeps the DB as the source of truth and avoids stale file copies. After the executor finishes, tim merges the edits of the materialized file into the DB, and keeps changes that were made elsewhere during the run. If this save fails, for example because of a conflict, tim first copies the plan file to `unsaved-plans/` in the tim data directory, so the deletion below does not remove the edits. See [Conflicts At The End Of A Run](plan-operations-guide.md#conflicts-at-the-end-of-a-run). The workspace roundtrip automatically wipes all materialized plan files from `.tim/plans/` (except `.gitignore`/`.gitkeep`) both at the start of pre-execution sync (to clean up leftovers from prior crashed runs) and at the end of post-execution sync (to prevent stale files from confusing subsequent runs on different plans).

When `tim workspace add <planId> --reuse` finds an old plan file in the workspace, it first calls `syncMaterializedPlan()`. This compares the file with its shadow file and merges only the edits of the file into the DB, so an old file does not revert newer changes in the DB. After tim prepares the branch, `materializePlan()` writes the plan file and the shadow file from the DB. If the merge fails, for example because of a conflict, tim shows a warning and does not change the plan file. It then does not give the plan file to the workspace update commands, and does not set the plan status to `in_progress`.

For new and reused workspaces, `tim workspace add` calls `materializePlan()` again after it sets the status to `in_progress`. The plan file and the shadow file must agree. If they do not, the next sync uses the status in the file as an edit and can revert a newer status in the DB.

## Workspace Push Design Notes

The `workspace push` command transfers branches between workspaces using different strategies for git and jj. You can set source, destination, and branch explicitly:

```bash
tim workspace push --from task-123 --to task-456 --branch feature/work
```

Defaults are source=current workspace, destination=primary workspace, and branch=current source branch/bookmark.

Implementation strategy:

- **Git mode** uses `git fetch` from the primary workspace side (rather than `git push` from the secondary). This avoids `receive.denyCurrentBranch` errors that occur when pushing to a non-bare repo where the target branch is checked out.
- **jj mode** adds a git remote pointing to the destination workspace and uses `jj git push --bookmark`.
- When an origin-backed round trip refreshes the primary workspace in **jj mode**, tim fetches and tracks the bookmark there without running `jj new`, so the primary workspace's working copy does not move to a fresh change.

## Publication on Managed Machines

On all machines, `tim agent` and `tim generate` show an error, and do not commit or push, when the workspace is no longer on their branch at the end of the run.

On a [managed machine](runner.md#managed-machines), tim confirms after each launch that `origin` has all repository work of all checkouts. See [Delivery](runner.md#delivery). When the launch used a workspace round trip on a branch, tim can commit and push that branch again. It does not use force, it makes no empty commit, and it does not create an empty branch on `origin`.

Before tim deletes materialized plan files on a managed machine, it keeps files with unsaved edits in `unsaved-plans/`.

## Work on More Than One Host

A project can run on the server and on [runner hosts](runner.md#plan-and-pr-actions). Each host has its own primary checkout and its own workspaces. Workspaces and their locks are local data of a host.

- Code moves between hosts only through `origin`. A run pushes its branch at the end, and a later run on a different host fetches that branch.
- Work that is not published stays on its host. This includes uncommitted changes, and commits of a run whose push failed. The command shows the push error. To continue on a different host, first push the branch from the host that has it.
- A locked workspace on one host blocks a launch of the same plan on each other host.

## Related Commands

- `tim workspace add` - create a new workspace (or reuse an existing one with `--reuse`)
- `tim workspace list` - list workspaces with status, name, and description
- `tim workspace update` - update workspace name and description
- `tim workspace push` - push a branch/bookmark between workspaces
- `tim shell-integration` - generate shell function for workspace switching

Refer to the main README for detailed CLI usage and configuration examples.
