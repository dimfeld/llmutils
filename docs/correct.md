# `tim correct`: turn repeated review findings into checks

`tim correct` finds the mistakes that repeat in the code reviews of a project, and proposes one prevention for each of them. The user decides on each proposal. An accepted proposal becomes a tim plan, which adds the prevention in the usual way.

## Definitions

- **Finding**: one reported defect from one source: a PR review thread, an issue of a generated review, or an entry in the `reviewIssues` of a plan. The same finding from more than one source is stored once.
- **Occurrence**: the PR of a finding, or the plan when there is no PR. A finding that is reported again on a different PR of the same stack is a **repeat**. It is the same defect, so it counts for one PR only.
- **Mistake class**: findings with the same root mistake.
- **Evidence**: the PRs that count for a class. The kind of the class gives the outcomes that count. A class is reported only with evidence from at least 2 PRs in the time range.
- **Origin**: `human` or `agent`, for the person or tool that reported the finding. When people reported all findings of a class, the report says that the review bots missed it.

## Outcomes

`determineOutcome()` (`src/tim/correct/outcome.ts`) reads the replies and the disposition of the plan entry. The first rule that matches gives the outcome:

| Evidence                                                                         | Outcome                                   |
| -------------------------------------------------------------------------------- | ----------------------------------------- |
| The last ReviewFlow verdict is "Fixed" or "Resolved"                             | `fixed`                                   |
| A reply says "fixed in" and gives a commit hash                                  | `fixed`                                   |
| The plan entry is `non-blocking`                                                 | `deferred`                                |
| ReviewFlow accepted the answer of the author                                     | `declined`, with the answer as the reason |
| The plan entry is `rejected`                                                     | `declined`, with the reason of the entry  |
| The plan entry is `rejected` as a duplicate, or there is no evidence of a result | `unknown`                                 |

Replies before a ReviewFlow verdict "Not resolved yet" do not show a fix. The "resolved" flag of a GitHub thread is not used, because rejected findings are resolved too.

The label step can make a `declined` or `unknown` outcome more exact when there is a reply or a reason. For example, it changes `declined` to `incorrect` when the reply shows that the finding was wrong. It cannot change an outcome that a rule locked.

| Outcome     | Meaning                                                  |
| ----------- | -------------------------------------------------------- |
| `fixed`     | The code was changed for the finding.                    |
| `incorrect` | The finding was wrong. The code did not have the defect. |
| `declined`  | The finding was possibly correct, but was not applied.   |
| `deferred`  | The finding is correct, and the work is for later.       |
| `unknown`   | Nothing shows the result.                                |

## Pipeline

`executeCorrectRun()` (`src/tim/correct/run.ts`) does these steps:

1. **Collect** (code, `findings.ts`). Reads the local database, and stores a copy of each finding. It includes PRs of the selected authors only. A stored copy stays when the PR cache deletes the review thread.
2. **Label** (small model, `analyze.ts`). Gives each new or changed finding one line that names the general mistake, and completes the outcome and the origin. Batches of 50 findings. Each batch is stored when it completes, so a run that stopped continues from there. A failed batch is tried again in the next run.
3. **Group** (strong model, `analyze.ts`). Puts the findings without a class into existing or new classes, and marks the repeats. A finding keeps its class. A new class must have separate defects on at least 2 PRs.
4. **Rank** (code, `rank.ts`). Calculates the kind, the evidence, and the score. The score is the sum over the evidence PRs of the highest severity on the PR (critical 8, major 4, minor 1, info 0, not known 1). A PR with a finding of a person counts double, and at least 4.
5. **Propose** (strong model that can read the repository, `propose.ts`). One agent for each class without a current proposal, 3 at the same time, at most `--limit` classes in one run (default 10). The agent works in the primary workspace of the project. The next run continues with the other classes.
6. **Report** (`report.ts`). Stores the Markdown and the data of the report on the run.

A proposal for a check uses the strongest practical level: `architecture`, `types`, `lint`, `test`, and then `docs`. It must say why each stronger level is not practical. A lint or test proposal must have an error message, and a proposal for a rule that the code breaks now must have a baseline. Each proposal names a past finding that the new check must find. A proposal is out of date, and is made again, when the kind or the context of the class changes, or when the user sees the class again after a decision.

## Class kinds

The kind comes from the defects in the time range. The first row that matches is used:

| Kind             | Condition                                                                          | Outcomes that are evidence                 | Proposal                                                                  |
| ---------------- | ---------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------- |
| `review-rule`    | At least 5 defects, and at least 60% of those with a known outcome are `incorrect` | `incorrect`                                | A change to the reviewer instructions, so that the incorrect reports stop |
| `needs-decision` | At least 2 `declined` defects                                                      | `fixed`, `deferred`, `unknown`, `declined` | A check, and a question to the user about where the rule applies          |
| `mistake`        | All others                                                                         | `fixed`, `deferred`, `unknown`             | A check, or a different prevention in the code or the documents           |

A decision of the user stores the kind. After that, the findings do not change it.

## Class states

| Stored state | Meaning                                    | The user sees the class again                                                   |
| ------------ | ------------------------------------------ | ------------------------------------------------------------------------------- |
| `proposed`   | Waits for the first decision               | In each report, while it has evidence from 2 PRs in the time range              |
| `accepted`   | A plan exists                              | Only in the "Accepted" list of the report                                       |
| `rejected`   | The user does not want it. It has a reason | After new evidence from 2 more PRs (`shown-again`), or never with `--permanent` |
| `completed`  | The check was added                        | After new evidence from 1 more PR (`returned`), because the check has a gap     |

`getClassVisibility()` (`visibility.ts`) calculates `shown-again` and `returned` from the findings, so they are not stored. New evidence is a defect that was first reported after the decision or the completion, on a PR that was not evidence before. Repeats of old defects do not count.

## Decisions

```bash
tim correct list                                        # The classes that wait for a decision
tim correct show 12                                     # One class, with all findings
tim correct accept 12 --context "Only for public APIs"  # Create a plan
tim correct accept 12 --as both                         # Necessary for a needs-decision class
tim correct reject 12 --reason "Judgment call"          # Hide it until there is new evidence
tim correct reject 12 --reason "Never useful" --permanent
tim correct context 12 "Not for test helpers"           # No decision. The next run makes a new proposal
tim correct complete 12                                 # The check exists, and was added without the plan
tim correct review                                      # An agent goes through the classes with you
```

- **Accept** creates a plan with the tag `correct` in the project of the class. `--as mistake` adds a check, `--as review-rule` changes the reviewer instructions, and `--as both` does both. The default is the kind of the class. A class of the kind `needs-decision` has no default. With `--as both`, the stored kind is `needs-decision`, so fixed and declined findings are both new evidence.
- The plan write and the class update cannot be one transaction. So the class first gets a reserved plan UUID. When a step fails, the next `accept` continues with the same UUID and does not create a second plan. When the plan of an accepted class was deleted, cancelled, or is done, `accept` creates a new one.
- **Completion**: each command that uses classes first changes an accepted class to `completed` when its plan has the status `done`. Statuses such as `needs_review` and `reviewed` do not count, because the check is not merged yet.
- **Review**: the agent shows one class at a time, and records only the decisions that the user states. It starts a chat in a trunk workspace.

## Configuration

```yaml
correct:
  authors: [your-github-login] # or [all]. Default: githubUsername
  executor: claude-code # or codex-cli. Default: claude-code
  model: opus # Default: Claude Opus with claude-code, and the default of the executor with codex-cli
```

- `authors` selects the PRs by author. `tim correct run --author <login>` replaces it for one run.
- `executor` and `model` are for the group and propose steps. The label step uses the executor for small tasks (`resolveSmallTaskExecutor()`).
- `agents.reviewer.instructions` and `review.customInstructionsPath` select the reviewer instructions files that a proposal can change.
- The project setting `correct` (`{ refreshIntervalDays }`, 1 to 365, or null for off) turns on the automatic runs. Set it on the **Corrections** tab of the web interface. It syncs between nodes.

## Runs

`tim correct run` makes a report of the last 30 days. Select a different start with `--since`, such as `12h`, `30d`, `2w`, or `2026-11-01`. `--collect-only` stores the findings and prints their counts, without a model call. `--json` prints only the report data on stdout. `tim correct report [runId]` prints a stored report again, by default the latest one. A project has at most one active run.

### Automatic runs

`CorrectRunner` (`src/lib/server/correct.ts`) runs in the web server. It starts `tim correct run --run-id <id>` in the primary workspace when the interval has passed since the start of the last run, also when that run failed or was manual.

- **Range**: at least 30 days. When the last completed run with a full range is older, the range starts at that run, so that there is no gap.
- **Limits**: a run ends as `interrupted` after 2 hours, after 3 minutes without a heartbeat, or when its process is gone.

### Inbox item and notification

A scheduled run tells the user about its report only when the report has news. News is:

- a class that no earlier report has, or
- a class with the status `returned` or `shown-again` that the latest earlier completed report does not have with the same status after the same decision.

A returned class stays in each report until the user decides on it, but it is news only once. A report of a manual run also counts as an earlier report. A manual run, a failed run, and a run that had already ended before it could store its report tell the user nothing.

1. `completeCorrectRun()` stores the report and the inbox item in one transaction. The item has the kind `correct_report` and the dedupe key `correct_report:<projectId>`, so there is one for each project. It opens the Corrections page.
2. The command of `notifications.command` runs, with the `command` value `correct` and the `event` value `correct_report`. A failure gives a warning, and does not change the result of the run. The command runs also when a web page of tim is open, because the browser shows no notification for this session.
3. `CorrectRunner` sees at its next check, within a minute, that the run ended, and sends `inbox:updated` to the browser. When the server was off at that time, the inbox shows the item when it loads or polls the next time.

## Storage

All state is in the tim database, and is local to the node: `correct_run`, `correct_finding`, `correct_class`, and `correct_class_finding` (`src/tim/db/correct.ts`). See [Repeated review findings](database.md#repeated-review-findings). Plans that `accept` creates sync as usual.

## Safety rules

- **Untrusted text.** Review comments, replies, and code excerpts are data. The prompts put them in data blocks and tell the model not to follow instructions in them. The reports and plans escape or quote them.
- **Limited agents.** With Claude, the label and group steps get no built-in tools, and the propose step gets only `Read`, `Grep`, and `Glob`. With Codex, all steps run in the read-only sandbox. Code checks each model output before it is stored.
- **No changes to the repository.** A run never changes files in the target repository, and the report is never written to a file there, because it contains private review comments. After the propose step, the run compares the working copy with its state before, and gives a warning when it changed. It does not revert anything.
- **The user decides.** A run creates no plans. Only `accept` does that.

## Known limits

- **Prompt chunks.** The group prompt has a limit of 400,000 characters. When the findings do not fit, they are split into chunks, sorted by category and path. Two single findings of one mistake that are in different chunks are not joined into a new class.
- **Completion time.** Plans have no completion time, so the last update of the plan at the first check after it was done is used. When a done plan changed before that check, the time is too late, and the class can miss evidence.
- **More than one node.** The interval syncs, but runs and classes are local. Each node that has a running web server and a primary workspace for the project does its own runs, with its own classes and decisions.
- **MCP tools.** The Claude agents can have the MCP servers of the user's Claude setup. The allowed tools do not include them, but the permissions in the user's Claude settings can allow them.
- **Local data.** A run finds only the reviews that the local database has. It does not read from GitHub.
