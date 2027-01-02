# Agent Execution Loop

`tim agent <planId>` runs an orchestrator on the whole plan. There is no task selection: the orchestrator gets the full plan and decides how to split the work among its subagents. The loop lives in `executeBatchMode()` in `src/tim/commands/agent/batch_mode.ts`. The executor flag `batchMode: true` means "whole-plan orchestrator run".

## Iterations

Each iteration is one orchestrator run. At the start of an iteration, the loop syncs and re-reads the plan, and then:

- A `cancelled` or `deferred` plan stops the run with a log message.
- A work-complete plan (`needs_review`, `review_deferred`, `reviewed`, `done`) with no open follow-up items stops the run. Nothing runs and the status does not change.
- A work-complete plan with open follow-up items is set to `in_progress` before the iteration. The same happens for `pending`, `queued`, and `needs_attention`. This way, the status after the iteration shows whether the orchestrator completed the plan again.

The prompt (`buildPlanIterationInstructions()`) contains:

- The plan file and its details. The Claude executor also puts `@<planFile>` at the start of the prompt.
- On the first iteration, an instruction to implement the whole plan. On later iterations, an instruction to read `## Current Progress` and continue the remaining work.
- The open follow-up items, by title and description, with the instruction to mark each one done with `tim follow-up done <planId> --title "<title>"`. Done items are not listed.
- The instruction to keep `## Current Progress` up to date, and to run `tim mark-complete <planId>` only when all work is done, verified, and reviewed and no open follow-up items remain.
- The instruction to save important details from the final message in the plan file, because the user may not see the message.

The orchestrator prompt text (normal, simple, TDD, hobby, and collaborative wrappers) is in `src/tim/executors/shared/orchestrator_prompt.ts`. See [Review Iteration Policy](review-iteration-policy.md) for the review sequence inside a run.

## Completion

The harness never sets the completion status itself. The plan is complete when the orchestrator runs `tim mark-complete <planId>`, or marks the last open follow-up item done. Both set the configured completion status (`needs_review` by default) and run the parent cascade. `tim mark-complete` refuses while open follow-up items exist.

After `tim mark-complete` succeeds, it asks the orchestrator to check for active subagents and stop any that remain.

After each iteration, the loop reads the plan status:

- A work-complete status ends the loop and runs the post-completion steps.
- Any other status starts another iteration, up to `--steps`. When the step limit ends the loop, tim logs that the plan is not complete, and no post-completion steps run.

## Help before a failure

When the orchestrator has a problem that it cannot resolve, it first runs `tim request-help` and waits for an answer of the project agent or the user. With an answer, the same iteration continues. It reports `FAILED` only when no answer arrives or the answer does not help. See [help requests](agent-conversations.md#help-requests).

## Refresh on a remote host

On a [remote host](runner.md#plan-data-on-a-remote-host), the plan data comes from the server. The loop calls `refreshBeforeRead()` at these points:

- At the start of each iteration, before the sync of the plan file.
- After the executor, before the loop reads the plan status. The loop then also syncs the plan file, because a refresh changes only the database. Thus a completion in the web interface ends the loop. If an edit of the agent conflicts with a change on the server, the run stops with the conflict error, and the plan file keeps its text.
- At the end of the run, before tim saves the plan file.

If the server is not available, the loop gives one warning and continues with the copy. A write tries for up to 5 minutes and then stops the run (see [Plan writes](runner.md#plan-writes)).

## Fast no-op retry

If an iteration finishes in less than five minutes and the working copy did not change, the loop retries at once. After three such iterations in a row, the run stops with an error. An iteration that completed the plan is never treated as a no-op, also when the working copy did not change.

## Post-completion steps

In order:

1. Documentation update, when `updateDocs.mode` is `after-completion`. With `after-iteration`, the documentation update runs after every iteration instead, before the iteration commit, and looks at the uncommitted changes of that iteration.
2. Simplify pass.
3. Proof, when `proofGeneration.mode` is `after-completion`.
4. Final review.
5. Documentation update, when `updateDocs.mode` is `after-review`.
6. Parent cascade check and the final commit.

Simplify and the final review are skipped when the run started with no done follow-up items and the plan was completed in the first iteration. In that case the orchestrator already ran the full-plan review sequence. The final review still runs when a proof fix session changed the code.

## Final review follow-up items

The final review appends only blocking findings to the plan as follow-up items. In an interactive run, tim asks whether to continue. When the user continues, the loop runs another iteration whose prompt lists the new items. When the user stops, the plan is set to `in_progress`, and no pull request is created automatically. A non-interactive run saves the findings as review issues and sets `needs_review` instead.

`tim mark-complete` runs the parent cascade before the final review. If the final review then adds follow-up items, the parent can already be marked complete.

## End of the run

After the loop, also when the run failed, tim merges the edits of the plan file into the database. Changes that were made elsewhere during the run stay. If this save fails, the command fails and no pull request steps run, but the workspace sync still runs. See [Conflicts At The End Of A Run](plan-operations-guide.md#conflicts-at-the-end-of-a-run).

After a failed run, tim sets the plan to `needs_attention`. It uses the status in the database, so it does not replace a completion status, or a `deferred` or `cancelled` that the user set during the run.

## Squash-rebase

With `developmentWorkflow: squash-rebase`, the branch is squashed and rebased only when the plan ends in `done` or `needs_review` and has no open follow-up items.
If the plan is stacked on a base branch that is not merged yet (the branch is still on `origin`), tim does not merge the plan. It does not rewrite, push, or delete a branch, the work stays on the plan branch, and the run succeeds. The execution summary and the notification say that the plan was not merged.

Tim does not merge a skipped plan automatically when its base branch merges later. `tim merge` is also not available, because it requires `developmentWorkflow: trunk-based`. Merge the plan branch manually after the base branch is merged.

If the plan has no unmerged base branch, tim fetches trunk, squashes the branch, rebases it, and pushes it to trunk. It starts the executor only if the rebase has conflicts. If trunk moves during the push, tim fetches it and retries. After the push, tim removes the plan branch. The plan status does not change.

In both cases, a Git error that tim cannot resolve makes the run fail.
