# Git and JJ Utility Patterns

Patterns and gotchas for working with Git and JJ in `src/common/git.ts` and related code.

## Remote Branch Existence Checking

- `git fetch origin <branch>` leaves stale `refs/remotes/origin/<branch>` refs when a branch is deleted upstream. **Never use local refs** to determine if a remote branch exists. Always use `git ls-remote` for remote-truth branch existence checking.
- `git ls-remote --exit-code --heads origin <branch>` returns exit code 2 for "no matching refs" vs other non-zero for transport errors. This distinction is useful for telling "branch deleted" from "remote unreachable" — callers should throw on transport errors rather than treating all failures as "branch missing."
- `jj git fetch --branch <nonexistent>` returns exit 0 (fetches nothing silently), so `fetchRemoteBranch` can't distinguish existing from missing for JJ. Use `remoteBranchExistsJj` (which checks `@origin` bookmarks) for existence checks instead.

## Merge Base Computation

- `getMergeBase` uses HEAD by default, which is wrong in non-workspace mode where the plan branch isn't checked out. Always pass the plan branch as an explicit source ref when the working copy may not match the target branch.
- The `useRemoteRef` option on `getMergeBase` controls whether `origin/` is prepended for Git refs. Some callers (e.g., `review_diff.ts`) need local refs while others (e.g., `create_pr.ts`) need remote refs. Default is `true` (remote).

## JJ Bookmark Handling

- `jj bookmark set <name>` without `-r` moves the bookmark to `@` (the working copy), which creates synthetic empty revisions and can advance the bookmark past the intended target. Always use `-r <rev>` to specify the exact revision — e.g., `jj bookmark set <name> -r <name>@origin` to align a local bookmark with its remote version.
- When checking out a remote branch in JJ, the correct sequence is: (1) `jj bookmark track <name>@origin`, (2) `jj bookmark set <name> -r <name>@origin`, (3) `jj new <name>`. This avoids the bookmark advancing to the working copy.

## JJ Shell Command Gotchas

- JJ revsets with parentheses (e.g., `heads(::@ & ::<branch>)`) must be pre-built as a complete string before passing to Bun's shell template literals (`$\`...\``). Shell metacharacter parsing on `(` causes errors if the revset is interpolated piecemeal.
- PR creation compares the named plan branch with the resolved remote base. It rebases a branch that is behind before squashing and passes the merge-base commit ID, head commit ID, and changed-file summary to the PR agent.

## Squashing a Plan Branch Before Publish

`squashPlanBranch` (`src/tim/workspace/squash_plan_branch.ts`) squashes a plan branch into one commit. PR creation calls it only when no PR exists for the branch. The range uses `..`, not `::`: in jj it is `(<base>)..@-`, and in Git it is `<merge-base>..HEAD`. `base::head` would include the base commit itself, and it is empty when the base is not an ancestor of the head (for example, when trunk moved after the branch was made).

- The jj path records the operation ID first and runs `jj op restore` if any step fails or the squashed tree differs from the original head. The Git path does `git reset --soft <original head>` in the same cases.
- A squash rewrites commits that may already be on `origin`, so the push after it must allow a non-fast-forward update (`pushWorkspaceRefToRemote({ forceWithLease: true })` in Git; `jj git push` allows it when the remote bookmark has not changed).
- Do not squash when `resolveEffectivePlanBaseWithSource` falls back to trunk because the base plan branch is gone from the remote. The branch can still contain the merged base plan's commits, and a squash makes them impossible to separate.

`squashPlanBranch` returns a `code` when it does not squash. Use the code, not the reason text, to decide what to do.

## Merging a Plan Branch to Trunk

`tim merge` (`src/tim/commands/merge.ts`) squashes a plan branch, rebases it onto origin's trunk, and pushes it as the new trunk. It shares the conflict helpers in `src/tim/commands/rebase_shared.ts` with `tim rebase`.

- The workflow, status, and branch checks run inside the headless session, and each failure is written to it. Keep new checks there: an agent that started the merge reads only the session to find the reason.
- The rebase target is origin's trunk (`main@origin` or `origin/main`), not the local pointer.
- Only commits after the base revision move. The base revision is the recorded `baseCommit` when the base plan was squash-merged, and the merge base with origin's trunk in all other cases.
- The jj steps use `--ignore-immutable`. jj makes a commit immutable when an untracked remote bookmark contains it, which occurs when a stacked plan's branch is on `origin`.
- After a failed trunk push, tim fetches trunk and compares it with the expected commit to find out if trunk moved. It does not read the error text.
- A failure restores the plan branch (`jj op restore`, or a forced checkout of the original commit in Git). Without this, a second run in Git fails because the rewritten branch is different from `origin`.
- `jj git push --bookmark <name>` also pushes the deletion of a bookmark that was deleted locally, and only for that bookmark. `--deleted` pushes all deleted bookmarks.

## Git Checkouts in Colocated JJ Workspaces

PR review commands check out the PR head with `git checkout --detach` (`checkoutPrBranch` in `src/tim/utils/pr_context_gathering.ts`) because jj cannot fetch `refs/pull/*`. In a colocated repository, the next jj command imports the fetched Git refs. If a fetched remote bookmark was rewritten (for example, a stacked PR's base was rebased and pushed without its children), that import rebases the checked-out commits onto the new base. This makes local-only commits and moves Git HEAD to them, so SHAs sent to GitHub (compare API, review `commit_id`) do not exist there. `checkoutPrBranch` runs `jj git import` at once, and if HEAD moved, runs `jj new <original head>` to restore it. It returns the original head SHA. Use that return value instead of reading HEAD later.

## Base Branch Resolution Across Surfaces

Multiple surfaces independently derive a plan's effective base branch: workspace setup (`resolveWorkspaceBranchContext` in `workspace_setup.ts`), `tim rebase`, and `tim pr create` / `autoCreatePrForPlan` (the `gh pr create --base` argument). Adding a new plan-level reference that affects base branch (e.g. `basePlan`) requires resolving the reference at **every** call site. Persisting the resolved value into a sibling field (like copying a resolved branch into `baseBranch`) can paper over the missed surfaces but turns a soft reference into a stale hard-coded value — subsequent edits to the reference silently have no effect. Prefer a shared resolver helper called fresh at each surface.

When the new resolution branch sits next to an existing one (e.g. `getBasePlanBranch` next to `getParentPlanBranch`), keep error semantics identical. Wrapping the new branch in try/catch while the sibling lets errors propagate creates inconsistent debugging behavior — transient lookup failures silently disappear for one source but surface for the other. Mirror the sibling exactly unless there is a documented reason to diverge.

## Null vs Undefined for Tracking Fields

- `setPlanBaseTracking` treats `null` as "clear this field" and `undefined` as "don't touch." Use `undefined` (not `null`) for fields that aren't applicable (e.g., `baseChangeId` in non-JJ repos) to avoid accidentally clearing stored values.
- Never persist null tracking values from transient failures — guard writes with null checks to preserve existing valid data.

## DB-Managed Fields and File Sync

- DB-only updates to plan fields (like base tracking via `setPlanBaseTracking`) leave materialized plan files stale. Always rematerialize after DB updates when the file needs to reflect the change.
- For machine-managed fields (like `baseCommit`, `baseChangeId`), prefer DB state over file state. The file→DB sync pipeline skips these fields to prevent stale file data from overwriting DB values.
