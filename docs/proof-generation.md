# Proof Generation

Proof generation is an optional phase that finds out if a completed plan works. One executor session runs the product in named scenarios. tim validates the results, calculates the overall result, stores it, and attaches a report and the evidence to the plan. The phase applies to all plans, also to backend-only plans. If you do not configure it, tim skips it.

## How it works

`runProofGeneration()` in `src/tim/proof/runner.ts` does these steps:

1. Reads the plan, its scenarios, and the newest stored result of the plan.
2. Clears `.tim/proofs` in the workspace.
3. Finds the effective base of the plan (also for stacked plans) and lists the changed files.
4. Starts the executor with the prompt from `src/tim/proof/prompt.ts`. The executor writes `results.json` and the evidence files. It does not write a report or a verdict.
5. Reads and validates `results.json`, and makes the stored result.
6. Joins the stored result with the earlier result (see [Earlier failures](#earlier-failures)).
7. Saves a row in the `proof_run` table. See [Database](database.md#proof-runs).
8. Writes the stored result to `results.json`, makes `report.md` from it, and attaches all files to the plan with a `tim-proof:{runId}` message. Files above the 100 MB limit are skipped with a warning.
9. Deletes the earlier proof artifacts.

The executor can show important screenshots in the session transcript with the `ShowImage` tool. This does not replace the evidence files.

### On a remote host

On a [remote host](runner.md#results-of-a-remote-host), tim saves each change of the result locally and then sends it to the server. This includes the reasons and the fix history that the fix loop adds. The server keeps one row for each run and the time of the run, so a repeated or late send does not change which run is the newest.

- **Server not available.** The proof run still succeeds, and tim shows a warning. The result stays pending, and tim sends it later. The evidence files have no such queue: they stay in `.tim/proofs` of the workspace until the next proof run clears it, and the earlier artifacts stay on the server. To get the evidence on the server, run proof again. A [managed machine](runner.md#delivery) is different: it keeps the files that it could not send, and sends them later. The earlier artifacts then stay.
- **Cleanup not complete.** When the server stops after tim attached the new files, some earlier proof artifacts can remain. When two files have the same name, the proof page uses the file of the newest run.
- **Proof state from the server.** Before a proof command reads a stored run or manual checks, it sends pending local runs and gets the newest run and all manual checks from the server. This lets the fix loop, `--only-failed`, the automatic proof decision, the review prompt, the plan note, and the PR description use changes made on another machine or in the web interface. A new run then joins its result with the server's newest run.
- **Server not available for a read.** tim warns and uses the local rows. It does not repeat the warning until a request succeeds and a later one fails. The run continues, and any pending result stays on the host for a later send. Without a plan server, tim makes no proof-state request and keeps its existing local behavior.
- **Pending local run.** A run that the server does not have yet keeps its local content and its time from the clock of the host. All sent runs use the times of the server. Thus the newest run is correct when the clock of the host is wrong, but only after the run is sent.
- **Parallel runs.** Two machines that run proof for the same plan at the same time each join their result with the newest run at their start. The later result can miss a result of the other machine.

## Scenarios

The scenarios come from the plan:

- `## Acceptance Scenarios`: one scenario for each `### AS-<number>: <title>` heading. See [Planning](planning.md#acceptance-scenarios) for the format. tim always takes the title and the expected result from the plan, and not from the executor.
- `## Manual Testing Runbooks`, only when the plan has no acceptance scenarios: one scenario for each `###` heading, with the IDs `RB-1`, `RB-2`, and so on. The expected outcomes in a runbook are requirements. The steps are hints.

The executor also adds its own scenarios for risks that it sees in the diff. It must write all scenarios to `results.json` before it runs anything, with each check as `not_attempted`. Thus, the expected results are recorded first, and an interrupted run leaves correct gaps.

The proof prompt uses the acceptance scenarios as its checklist. It lists open
follow-up items as context only. The executor does not need to make a separate
check for each follow-up item.

## Check states

| State          | Meaning                                                | Necessary information                                     |
| -------------- | ------------------------------------------------------ | --------------------------------------------------------- |
| `pass`         | The check ran, and the expected result occurred.       | `simulated`, if a stand-in was used                       |
| `fail`         | The observed result contradicts the expected result.   | `reproduction`                                            |
| `not_verified` | The check did not run, or did not decide the question. | `reason`, `unblock`, and `service` for `external_service` |
| `outdated`     | The expectation was changed on purpose.                | `decision`                                                |

The reasons are `external_service`, `missing_access`, `environment`, `not_attempted`, and `inconclusive`.

tim changes some states:

- A scenario of the plan that is absent from the file is `not_verified` with the reason `not_attempted`.
- An `outdated` check is `fail` when its `decision` is not a quote from `## Changes Made During Implementation` in the plan. For an epic, the quote can also come from a child plan.
- A `not_verified` check without a reason gets the reason `inconclusive`. A `fail` check without a reproduction stays `fail`, and the report says that the reproduction is absent.
- When the file is absent or invalid, all scenarios of the plan are `not_verified` with the reason `environment`. The report shows the error, and tim keeps the text of the file as `results.invalid.txt`.

## Overall result

tim applies these rules in this order. The executor does not choose the result.

1. **Failed**: one or more checks are `fail`.
2. **Not verified**: no check is `pass`, or the executor stopped with an error, or the results file was not valid.
3. **Passed with gaps**: one or more checks are `not_verified`.
4. **Passed**: all other cases.

The stored `overall` is always one of these four results. A manual check of the user can change the result that tim shows to **Accepted by hand**. See [Manual checks](#manual-checks).

## Earlier failures

An earlier failure stays `fail` until a run without an executor error decides it. `mergeProofResults()` in `src/tim/proof/merge_results.ts` applies these rules:

- A check with the same title in the same scenario is now `pass` or `outdated`: the failure is decided.
- No check has that title, but all checks of the scenario are `pass` or `outdated`: the failure is decided.
- In all other cases, the failure stays, with a text that a later run did not confirm a fix.

A failure leaves the result when its acceptance scenario is no longer in the plan. A failure that a later run decided with a `pass` stays in the history of fixed failures.

## Runs of selected scenarios

`runProofGeneration()` accepts a `selection` with the scenario IDs that the run must check and an optional context text, for example the diff of a fix. The executor can add scenarios that the change affects. Other scenarios keep their earlier result, their evidence, and the ID of the run that checked them. Without an earlier result, the run is complete.

## Fix loop

`runProofWithFixes()` in `src/tim/proof/fix_loop.ts` runs proof and then fixes failures. `tim agent` and `tim proof` both use it. The steps are:

1. Commit pending work, so that `checked_commit` contains the code that proof tests.
2. Run proof, or use the newest stored result for `--fix --only-failed`.
3. Start one `bare` session with the failures that have no "not a defect" reason. `src/tim/proof/fix_prompt.ts` makes the prompt. The executor is the CLI option, then `defaultExecutor`.
4. Run the post-apply commands and commit.
5. Run proof again with the scenarios of these failures as the selection, and the command that shows the change as the context. Continue with step 3.

The returned `stopReason` tells why the loop stopped:

| Stop reason         | Meaning                                                             |
| ------------------- | ------------------------------------------------------------------- |
| `passed_or_gaps`    | No check failed.                                                    |
| `report_only`       | A check failed, and the caller did not ask for fixes.               |
| `limit`             | The limit of fix sessions is reached.                               |
| `not_a_defect`      | Each remaining failure has a reason from a fix agent.               |
| `no_change`         | The session changed nothing, and a failure has no reason.           |
| `fix_error`         | The fix session ended with an error. tim still commits its changes. |
| `post_apply_failed` | A required command failed. tim does not commit.                     |
| `proof_error`       | The proof executor failed, or its results file was not valid.       |
| `shutdown`          | The process received a signal.                                      |

`codeChanged` is correct for all of these reasons. `tim agent` uses it to run the final review also for a single-iteration run.

After at least one fix session, the stored result has `fixLoop` with the number of sessions and the stop reason. `updateStoredProofResult()` then also replaces the attached `report.md` and `results.json`. `getProofFailureSentence()` in `src/tim/proof/outcome.ts` makes the sentence for the report and the plan note. It says that tim was not able to fix the failures only when a fix session ran.

### A failure that is not a defect

The fix agent writes `.tim/tmp/proof-not-defects.json` with the scenario ID, the check title, and the reason. tim ignores an entry without a reason or without a matching failure. The reason goes in `notDefectReason` of the check, and the check stays `fail`. A later run that carries the failure over or reports the same check as failed keeps the reason. Such a failure does not start a fix session again.

### Pull requests

`findProofPushTarget()` in `src/tim/proof/push_target.ts` finds the open PR from the stored PRs that are linked to the plan. The branch of that PR must be checked out. `tim proof --fix` pushes it at the end when the code changed.

When more than one linked PR is in the path from the trunk to that branch, the plan has a split stack. The fix agent then gets the list of the branches and the shared instructions from `src/tim/commands/stack_change_steps.ts`. It commits on the branch that has the defect, restacks, pushes, and checks out the tip again. If the tip is not checked out after the session, the loop stops with `fix_error` and tim does not push. Branches of other work are not in the list.

### Plan note

`updatePlanProofNote()` in `src/tim/proof/plan_note.ts` runs at the end of each `runProofWithFixes()` call. It puts the sentence and the titles of the failed scenarios between `<!-- tim:proof-failures:start -->` and `<!-- tim:proof-failures:end -->` at the start of the plan note. It replaces the block after each run, and removes it when no failure remains. It does not change other text, and it does not write the plan when the note is the same. A marker without its partner is text of the user.

### Plan reviews

The final review and other plan reviews get the newest result in their prompt. See [Review Iteration Policy](review-iteration-policy.md#proof-result-in-plan-reviews).

### PR description

`updateProofResultInPr()` in `src/tim/proof/pr_body_update.ts` writes the newest result in the description of the open PR of the plan. It needs no media host and no LLM. `src/tim/proof/pr_body.ts` makes two marked blocks:

- When failures remain, a block between `<!-- tim:proof-failures:start -->` and `<!-- tim:proof-failures:end -->` at the start of the body. It has the failure sentence and the failed scenarios.
- A block between `<!-- tim:proof-results:start -->` and `<!-- tim:proof-results:end -->` with the overall result, the counts, and a table with one row for each scenario. The details column shows what failed, the reason and the service of a gap, and the stand-ins. Failures are first. tim adds the block at the end of the body, or replaces it where it is.

The other text of the body does not change. tim reads the body from GitHub and writes it only when the text changed. Then it stores the new body in the PR data. When the body would be longer than the GitHub limit of 65,536 characters, the table shows fewer rows and a sentence about the rows that it does not show.

tim adds a zero-width space in agent and plan text in the blocks. Thus, `@name` does not notify a person, `#123` and `GH-123` do not make a link to an issue, and HTML does not hide other text.

In a split stack, only the top PR gets the blocks. tim removes the blocks from the lower PRs if the split agent copied them. `findPlanPrStack()` in `src/tim/proof/push_target.ts` finds the PRs from the stored PR data of the plan.

tim calls the function at these points:

- In `tim agent`, after PR creation, also when the PR existed before, and again after a split.
- In `tim pr create` and `tim pr split`.
- In `tim proof`, after each run.

A plan without a structured result gets no blocks, and tim makes no GitHub request for it. An error is a warning and does not stop the command. The prompts of PR creation and of the split tell the agent not to write a section for acceptance scenarios, runbooks, or proof results, and to keep the marked blocks unchanged.

## Currency

A stored result is **current**, **stale**, or **unknown** for a version of the code. Commit IDs are not sufficient, because Jujutsu and a rebase change them. tim uses a patch identity instead.

- **Patch identity.** When `runProofGeneration()` saves a result, it stores `patch_files_json`: a map of file path to patch hash, from the base commit (the merge base with the effective base of the plan) to the checked commit. `hashPatch()` in `src/common/patch_identity.ts` hashes the change type, the old path, and the hunk lines without line numbers. A rebase that only moves lines does not change the hash. A change in the three context lines does. Renamed files use the new path, and deleted files use the old path.
- **Ignored files.** Markdown files (`.md`, `.mdx`) and test files do not make a result stale, so the documentation step after proof and added tests keep the result current. Test files are `*.test.*`, `*.spec.*`, `*_test.go`, `*_test.py`, `test_*.py`, `*_spec.rb`, and files in a `__tests__`, `__snapshots__`, `__mocks__`, `test`, `tests`, or `spec` directory. The list is built in (`isPatchIdentityIgnored()`). Lockfiles and configuration files stay in the map.
- **Kept commits.** After it saves the result, tim writes `refs/tim/proof/<plan-uuid>` (the checked commit) and `refs/tim/proof/<plan-uuid>-base` (the base commit) in the workspace. When the primary workspace of the project is a different clone, tim fetches the two refs into it. Then Git does not remove the commits, and the web server can compare with them. An error here is a warning, and the result is still saved. A run without a checked commit or a base commit stores no map, and its state is **unknown**.
- **Comparison.** `getProofCurrency()` in `src/tim/proof/currency.ts` gets the stored run, a clone, the head commit of the current code, and the effective base branch of the plan. For the web and other comparisons outside a workspace, tim uses trunk when the base plan has a merged PR and no open PR. This also applies when the old base-plan branch is still in the clone. It never uses the base branch of a PR, because after a split the base of the tip PR is a lower PR. The rules:
  1. The same map (for the merge base of the head with the base branch) gives **current**.
  2. When the maps are different and the checked commit and the base commit are available, tim makes a merged tree with `git merge-tree --write-tree --merge-base=<old base> <new base> <checked commit>`. This is the checked code after a rebase onto the new base. When this tree and the head have the same relevant files, the result is **current**. This keeps a result current when a lower PR of a split stack merged, or when the base changed lines near the patch.
  3. When the merge has conflicts (exit code 1), or when a commit is not available, the files from the map comparison decide, and the result is **stale**.
  4. The result is **unknown** when tim cannot compare: no stored map, no head commit, or no base branch.

  The result also has `baseMoved`, the number of commits that the base moved after proof, and a `reason` sentence. `git merge-tree --merge-base` needs Git 2.40 or later. With an older Git, tim uses rule 3.

- **`tim agent`.** `decideAutomaticProof()` in `src/tim/proof/runner.ts` skips the automatic proof phase only when the result is current and not **Failed**. A Failed result whose failures the user accepted by hand, with valid manual checks, counts as not Failed. It compares with the committed HEAD of the workspace after the commit before proof. In jj, this is the parent of the working-copy commit. The log line gives the reason: no result, Failed, stale with the file names, or unknown. An unknown state runs proof.
- **Reviews.** The proof text in a plan review says if the result is current or stale for the committed HEAD of the workspace, and names the stale files.
- **Shepherd tab and bot.** The Shepherd tab shows the display result, its age, the currency, and the open gaps for each linked plan. See [Web Interface](web-interface.md#pr-shepherd). The shepherd bot prompt has one line for each linked plan (`formatProofLine()`): the display result, its time, the currency for the PR head when tim can compute it, and the open gaps. `loadShepherdBotContext()` stays synchronous and reads only the cache (`loadCachedProofSummary()`). The bot runs in its own process without the cache of the web server, so `tim shepherd-bot run` calls `withCurrentProof()`, which compares each result with `loadProofSummary()`. An error keeps the line without a currency. A change of the proof result does not wake the bot.
- **Web UI.** The plan page and the PR page show the state in the result label, the changed files, and a **Run proof again** button. The PR page also shows **Changes since proof**. See [Web Interface](web-interface.md#proof-currency).

## Epics

`tim proof <epicId>` and **Generate Proof** on the page of an epic check the finished product of all child plans in one run. The run does not check the state after each child plan, because a later plan can replace what an earlier plan describes. tim stores the result, the files, and the manual checks on the epic. The proof page, `--only-failed`, and the currency work as for other plans.

Only these two entry points start an epic run. The automatic proof phase of `tim agent` never does.

The Active Work page lists the epics that are ready for this run. See [Epics Ready for Proof](web-interface.md#epics-ready-for-proof).

### Plans and tips

`buildEpicProofScope()` in `src/tim/proof/epic_scope.ts` finds the plans:

- It reads all plans below the epic, through all levels. A nested epic with children is only a container: its plans count, and not the nested epic itself.
- A plan is in the product only when its status is `needs_review`, `review_deferred`, `reviewed`, or `done`. A completed follow-up item does not count. Cancelled and deferred plans are never in the product. The prompt lists the plans that tim left out, and says that their absence is not a failure.
- The order comes from `dependencies` and `basePlan`. A dependency also applies through a plan that tim left out. A dependency on a nested epic is a dependency on its plans.
- A **tip** is a plan in the product that no other plan in the product depends on. One chain of plans has one tip. A cycle is an error.

An epic without an implemented child plan gets the ordinary proof.

`resolveEpicTips()` in `src/tim/proof/epic_tips.ts` finds the code of each tip:

- The tip has a branch: tim uses the branch.
- The tip is `done` and its branch is not on `origin`: the work is **merged**, and tim uses trunk. This also applies to a `done` plan with a branch that you did not push: tim then checks trunk, and not your local branch.
- All other cases are an error that names the plan. tim does no other work.

With one tip, tim uses the local branch first. With several tips, it uses the commits on `origin`, because a workspace can have old local copies. Thus, push the tip branches before you run proof, or tim does not check the newest commits.

tim reads the tips again in each run. The clone must have an `origin` remote when a tip is `done`.

### The run

- tim always uses a workspace, and checks out the branch of the first tip. A tip that is not merged comes first. tim does not create a branch for the epic, and does not write a branch or a base to it.
- The base is the effective base of the epic, usually trunk. Thus the changed files contain the work of all plans in the stack.
- Only the scenarios of the epic are necessary. The prompt gives the scenarios of the child plans as information, and the agent makes `added` scenarios from them. Different child plans can use the same scenario IDs.
- With several tips, no branch has the complete epic. The prompt tells the agent to check out each tip, to do the setup steps again, and to go back to the first tip at the end. The agent gets permission for `git` and `jj` commands.
- The stored result has a `scope` with the plans and the tips. `report.md` and the proof page show it. The result of an ordinary plan has no `scope`.

### Fixes

`--fix` works for an epic with one tip that is not merged. The fix session gets the branches of the child plans as a stack, from the lowest branch to the tip. It puts each fix on the applicable branch. tim pushes the branches after the fixes, also without a PR.

With several tips or a merged tip, tim refuses `--fix` before it does any work, and the web pages do not show **Fix failures**. Fix the failures in the child plans, and then run proof for the epic again.

### Currency of an epic

- One tip: tim compares the result with the current tip, with the same rules as for other plans.
- Several tips: tim compares only the patch maps. The map has the files of all tips, and each key has the plan of its tip, for example `#12:src/a.ts`. A change on one of the tips makes the result stale. A new tip also makes it stale. The proof page shows the list of files, and not a diff.
- A merged tip: the currency is unknown, because the patch of merged work is empty.

Manual checks of an epic use the same comparison.

## Draft preparation

After the review and the fix sessions of a [draft preparation](database.md), `DraftPreparationRunner` in `src/lib/server/draft_preparation.ts` can run proof again. This is the exception of Decision 3: a new failure gets one more automatic fix session.

- **Tip PR only.** Only the tip PR of the batch has the complete feature. `findPlanPrStack()` finds it: the PR whose branch is the plan branch, or the only open PR. Where the tip row would become `prepared`, it becomes `proving` when the plan has a stored proof result and `proofGeneration.instructions` is set in the project config of the host that runs the step. The other PRs of the batch keep their own state.
- **Wait.** The proof step waits until all other rows of the batch are `prepared`, `failed`, or `ended`, and until no fix session runs or starts in the stack. A waiting proof step does not stop the fix session of a lower PR. A running one does. A `proof` job of the plan that runs already (for example from the web UI or on a remote host) also makes it wait.
- **Decision.** The runner refreshes the tip PR, and then calls `loadProofStatus()` for the PR head (the display result with the manual checks, and the currency). A **current** result makes the PR `prepared` without a run. A **stale** or **unknown** result starts `tim proof <id> --fix --max-fix-rounds 1 --auto-workspace --no-terminal-input` on the [host of the preparation](runner.md#background-work) with a launch reservation for the PR, and sets `proof_started_at`. The server makes the comparison in its own clone. For a project without a clone on the server, the state is always **unknown**, so the step always runs proof. The run checks all scenarios. The stored result has the carry-over rules for earlier failures.
- **Result.** The runner finds the `proof` job by the launch ID and the host of the step, so other proof jobs of the plan have no effect. While that host is offline, the step waits. When the job ends, the runner refreshes all PRs of the stack, because the fix can change a lower branch. A completed job makes the PR `prepared`, also when failures remain. The inbox item then starts with "Proof failed: N failures remain." from the display result. A job that crashed, did not start in 5 minutes, or could not launch makes the row `failed`. **Retry** then starts the proof step again.

After the PR is ready, code changes do not start proof (Decision 4). The result then shows as stale.

## Manual checks

The user can check a gap by hand (**Checked by hand**) or accept a failure (**Accepted by hand**) on the proof page. Each action needs a note. tim does not change the stored result or the `overall` column. The proof agent and the fix agent get no command and no prompt text for this action, and there is no CLI command.

- **Storage.** The local `proof_manual_check` table has one row for each plan, scenario, and check title. A new manual check replaces the earlier one. Removal deletes the row. The row has the run that the user saw, the `checkedByRunId` of the scenario at that time, and the checked patch: the head commit, the merge base, and the patch map of the code that the web page compares with. See [Database](database.md#proof-manual-checks).
- **Validity.** `resolveManualCheckViews()` in `src/tim/proof/manual_checks.ts` is a pure function for the CLI and the web. A manual check applies only when all of these are true:
  1. The newest result has the check with the same state (`not_verified` for a gap, `fail` for a failure).
  2. No later run checked the scenario: its `checkedByRunId` is the recorded one.
  3. The checked patch is current for the code that tim compares with. tim uses `getProofCurrency()` with the stored patch as the run.

  A check that does not apply is `replaced` (rule 1 or 2), `stale` (rule 3, with the changed files), or `unknown` (tim cannot compare). The proof page shows these in **Manual checks that no longer apply**. tim does not apply them.

- **Display result.** `applyManualChecks()` puts `manualCheck` (kind, note, and time) on each check with a valid manual check. This copy is for display only. `getProofDisplayResult()` in `src/tim/proof/outcome.ts` gives **Accepted by hand** when the user accepted each failure. It never gives **Passed**. A gap that the user checked by hand does not count as an open gap, but the result stays **Passed with gaps**, and the summary has the number of manual checks (`manualChecks`). Without manual checks, nothing changes.
- **Where tim uses it.** `loadProofDisplay()` in `src/tim/proof/display.ts` compares with the same code as the web pages (the PR head, the newest open linked PR, or the plan branch). `loadWorkspaceProofDisplay()` compares with the committed HEAD of a workspace. With the display result:
  - The label, the proof page, and the PR page show **Accepted by hand** and "N by hand".
  - The plan note block and the PR failure block do not list accepted failures. tim removes them when the user accepted each failure. The PR table shows "Accepted by hand" or "Checked by hand" with the note.
  - The plan review prompt has a **Manual checks** section with the notes.
  - `tim agent` skips proof for a current result when the user accepted each failure.
  - An accepted failure does not start a fix session, and it does not show the **Fix failures** button.
- **Web commands.** The `addProofManualCheck` and `removeProofManualCheck` commands update the plan note and the PR description after each change. See [Web Interface](web-interface.md#proof-manual-checks).

## Artifacts

- `report.md` starts with the overall result and the counts. Then it shows failures, gaps, passes, outdated expectations, fixed failures, and files.
- `results.json` contains the stored result.
- The evidence of each scenario is in a directory with the scenario ID.

tim deletes the earlier proof artifacts only after it attached the new ones. These earlier artifacts stay:

- All of them, when no check finished in the new run. tim then attaches no files of that run. It saves the result and writes a warning.
- The files of a scenario that kept an earlier result or an earlier failure. A new file with the same path replaces the old one.

tim only links evidence files that are in the proof directory. The report lists other evidence paths as not available.

## Configuration

Add a `proofGeneration` block to `.tim/config/tim.yml` (or `.tim/config/tim.local.yml`):

```yaml
proofGeneration:
  mode: after-completion # or 'never' to disable the automatic agent phase
  executor: claude-code # optional override; falls back to defaultExecutor
  model: opus # optional model override
  maxFixRounds: 2 # optional limit for fix sessions; 0 starts none
  instructions: |
    To demo this SvelteKit app:
    1. Start the dev server with `bun run dev` (it will be on localhost:5173).
    2. Use Playwright (already installed) to drive the browser. A helper lives at tests/proof_helpers.ts.
    3. For each user-facing feature added in the plan, capture at least one screenshot and one short video.
    4. Save screenshots as PNG and videos as WebM. Keep file sizes small.
    5. Copy any seed-data scripts used for the proof run into the artifacts directory.
    6. Do not modify source files outside the artifacts directory.
```

Field notes:

- `mode` controls the automatic agent batch-mode trigger only. `after-completion` runs the phase and the fix loop between simplify and the final review, but not when the plan already has a current result that is not **Failed**. `never` (or omitting `mode`) disables the automatic trigger; the manual CLI and web UI entry points still work as long as `instructions` is present.
- `maxFixRounds` is the maximum number of fix sessions in one call. The default is 2, and 0 starts no session.
- `instructions` is **prompt material, not a command**. Write it as if you were briefing a new contributor on how proofs work in this repo: what to start, what tooling is available, what conventions to follow, what to demonstrate.
- If proof setup uses generated seed data, copy any scripts used to create that data into the proof artifacts directory so reviewers can reproduce the setup.
- `.tim/proofs` is added to the tim-managed `.tim/.gitignore` so generated media do not sneak into commits.

To publish artifacts to GitHub PR comments, also configure a media host:

```yaml
mediaHost:
  baseUrl: https://media.example.com
```

`mediaHost.baseUrl` must be an origin-only `http` or `https` URL: no path prefix, query string, fragment, or credentials. Config loading rejects other forms, so `https://media.example.com/assets`, `https://user@example.com`, and `https://media.example.com?bucket=x` are invalid.

The upload bearer token is read from `MEDIA_HOST_API_KEY` in the environment that runs `tim`; it is not stored in YAML config:

```bash
export MEDIA_HOST_API_KEY=...
```

Artifact upload commands require both `mediaHost.baseUrl` and `MEDIA_HOST_API_KEY`. The media host returns signed download URLs after upload, so `tim` does not need the media-host signing secret.

## Entry points

There are three ways to trigger the phase:

- **Agent run.** When `proofGeneration.mode` is `after-completion`, `tim agent` syncs the plan, commits, and then runs proof and the fix loop, between simplify and the final review. `decideAutomaticProof()` skips the phase only when the newest stored result is current and not **Failed**. See [Currency](#currency). A proof error is a warning and does not stop the agent. A required command that fails after a fix stops the run with an error. When failures remain, the plan status is `needs_review`, also after a clean review, and the parent is not completed. PR creation, the upload, the split, and the draft preparation continue as configured.
- **CLI.** `tim proof <planId>` runs the phase manually. Useful flags:
  - `--auto-workspace` — lock a free managed workspace and check out the plan branch there. Without this flag, an ordinary plan runs in the current checkout. An epic always uses a workspace (see [Epics](#epics)).
  - `--executor <name>` and `--model <model>` — override the configured executor/model.
  - `--fix` — start the fix loop for failures. Without it, the command only reports and does not commit.
  - `--only-failed` — with `--fix`, start with a fix session for the stored failures. Without `--fix`, run proof for the failed scenarios. If no failure is stored, the command prints this and exits with 0.
  - `--max-fix-rounds <n>` — override `maxFixRounds`. Requires `--fix`.
  - `--no-terminal-input` — non-interactive mode used by detached web-UI launches.

  The command prints the overall result and the counts. It exits with an error when an executor failed, or when a required command failed after a fix. A **Failed** result is a completed run, so the exit code is 0.

- **PR artifact upload.** `tim pr upload-artifacts <planId>` uploads the plan's current non-deleted artifacts to the configured media host, uploads a rendered `index.html` full report, and posts or updates a PR comment with the report markdown and full-report links. It does not run proof generation; run `tim proof` first when you want fresh generated proof artifacts.
- **Web UI.** Plans whose project has `proofGeneration.instructions` configured on the [selected host](web-interface.md#host-choice-for-actions) show a **Generate Proof** action on the plan detail page when the plan status is `needs_review`, `review_deferred`, `reviewed`, or `done`. Clicking it detaches a `tim proof` process whose output streams back through the normal session-discovery infrastructure. A separate **Upload artifacts to PR** action on the same page detaches a `tim pr upload-artifacts` process; it is shown only when the project has a configured media host, the plan has at least one non-deleted artifact, and the plan has a linked PR. See [Web Interface](web-interface.md#upload-artifacts-to-pr-action) for the gating details.
- **Results in the web UI.** The plan page and the PR page show a result label with the counts and the run time. The label links to the proof page, which shows the scenarios (failures first), the fix history, and the errors. When the stored result has failures without a not-a-defect reason, the proof page shows a **Fix failures** button that starts `tim proof <planId> --fix --only-failed`. See [Web Interface](web-interface.md#proof-results).

If you run `tim proof` against a project that does not have `proofGeneration` configured, the command exits non-zero with a message pointing at this README. `tim agent` treats the missing config as a clean skip rather than an error.

## Trust model and cost

The proof executor has the same tool access as other post-completion phases (`simplify`, `update-docs`). The prompt tells it not to modify source files, but you should not configure proof generation for projects whose executor session you would not otherwise trust with Bash.

Proof generation can be more expensive than the implementation phase itself when Playwright iteration takes many tool calls. Setting `executor` / `model` to a cheaper combination is the usual escape hatch.

## Uploading artifacts to a PR comment

`tim pr upload-artifacts <planId>` is a mechanical publishing command for evidence that is already attached to a plan. It reads artifact metadata and files from tim storage, uploads every non-deleted artifact whose file still exists (a remote host [downloads it first](runner.md#artifact-files)), uploads a rendered `index.html` full report, and posts or updates a single GitHub PR comment that links to that report. If the plan is also linked to one or more Linear issues, the command also posts or updates a best-effort Linear issue comment after the PR comment succeeds. It does not start an LLM executor, regenerate proofs, or check out the PR branch.

By default, the command targets every open PR linked to the plan. Use `--pr <urlOrNumber>` to publish to one PR instead. It requires a GitHub token through the normal personal-token resolver (`gh auth token` or `GITHUB_TOKEN`). Unlike `tim pr review-guide-comment`, it does not use the GitHub App installation token, except on a [managed machine](runner.md#github-access).

```bash
tim pr upload-artifacts 123
tim pr upload-artifacts 123 --pr 456
tim pr upload-artifacts 123 --pr https://github.com/owner/repo/pull/456
```

The PR comment carries a hidden per-plan marker (`<!-- tim:plan-artifacts:<planUuid> -->`). Rerunning the command finds that marker and updates the same comment instead of creating another one. Media-host paths are deterministic by plan UUID, artifact UUID, and filename, so reuploads overwrite the same hosted object and the signed URLs stay stable.

tim does not publish the `results.json` and `results.invalid.txt` files of proof, because they are data for tim. The report shows the same result as text.

If a proof artifact named `report.md` exists, its markdown becomes the main comment body and the rendered `index.html` content. When the comment would be longer than the GitHub limit, the comment shows the first part of the report and a link to the complete report. tim cuts the report between two top-level blocks, so that no fence, quote, or table stays open. The report puts the important parts first. `report.md` itself is not uploaded and is not listed as a downloadable artifact. Relative markdown image and link references in the report, such as `![screenshot](screenshot.png)` or `[log](run.log)`, are rewritten to the signed URLs for matching uploaded artifacts. In the rendered full report, image tags are wrapped in links that open the full object in a new tab. Plain backtick mentions are left as text, so an artifact mentioned only as `` `screenshot.png` `` is still listed after the report as a link with its file size. The PR comment includes **View on Web** links above and below the markdown body.

Artifacts not already shown by rewritten report links are rendered after the report body: images use markdown image embeds, and other files use download links with sizes.

For linked Linear issues, `LINEAR_API_KEY` must be configured in the plan project's workspace environment or process environment. The Linear comment uses the same `report.md` markdown when present, but uploads image artifacts directly to Linear with Linear's file-upload API and rewrites image references to those Linear asset URLs. Non-image artifacts are not uploaded to Linear; use the PR comment's full report for those files. Linear comments carry the same hidden per-plan marker as PR comments, so reruns update the existing proof comment instead of creating duplicates. Linear posting is best-effort: failures are logged as warnings and do not roll back the PR comment.

Guard rails:

- Missing `mediaHost.baseUrl` or `MEDIA_HOST_API_KEY` logs a clear "media host not configured" message and does not post.
- Plans with no uploadable artifacts log "nothing to upload" and do not post.
- Plans with no resolvable open PR fail non-zero.
- Linked Linear issues without a resolvable project or process `LINEAR_API_KEY` are skipped with a warning after the PR upload succeeds.

## Lifecycle services

Proof runs start configured `lifecycle.commands` using the `proof` command context after workspace setup and before the proof executor runs. Use `runIn: [proof]` for proof-only setup, omit `runIn` for shared setup, or describe any extra `bun run dev` / `docker compose up` invocations directly in your `instructions` so the executor can start them itself.
