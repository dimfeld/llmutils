# tim

`tim` is an AI development assistant for turning issues into plans, running agents in isolated workspaces, tracking active sessions in a web UI, and preparing review/PR follow-up work.

## Requirements

`tim` depends on Bun features, including Bun's native SQLite client. It is not a plain Node.js application.

Install the expected local tools:

```bash
brew install oven-sh/bun/bun
bun --version
```

For global CLI installation from this repo, `bun run dev-install` currently uses `pnpm add -g file://...`, so make sure `pnpm` is also available.

For development, `bun run check` uses the type checker in Bun 1.5 or later. `bun run check-web` also needs Node.js on your PATH.

Long-running `tim` workflows call an executor such as Claude Code or Codex CLI. Install and authenticate whichever executor your project config uses.

### Recommended Codex configuration

If you use the Codex CLI executor, adding the following entries to your `~/.codex/config.toml` lets Codex run unattended with workspace write access and network enabled, while still routing risky operations through a reviewer subagent:

```toml
sandbox_mode = "workspace-write"
approvals_reviewer = "guardian_subagent"

[sandbox_workspace_write]
network_access = true
writable_roots = [
  # Various global package manager paths
]
```

Add the paths your global package managers write to (for example, the directories used by `pnpm`, `npm`, `bun`, or `cargo`) to `writable_roots` so installs and tooling work without per-command approvals.

Setting `sandbox_mode = "workspace-write"` also lets Codex automatically trust newly created auto-workspaces, so you won't be prompted to approve each fresh workspace before Codex starts working in it.

## Install the CLI

Clone this repository, install dependencies, then build and register the command:

```bash
git clone <this-repo-url> llmutils
cd llmutils
bun install
bun run dev-install
tim --help
```

On macOS, set `TIM_CODESIGN_IDENTITY` to a code signing identity before you build. The build then signs `dist/tim`, so that macOS can keep your file access approvals after a rebuild. To list your identities, run `security find-identity -v -p codesigning`.

During development you can also run the CLI without global installation:

```bash
bun run tim -- --help
bun run tim -- list
```

### Restore missing session files

If a live `tim agent` process is missing its session file, run this from the
repository root:

```bash
bun scripts/restore-session-files.ts
```

Use `--dry-run` to inspect the files before writing them.

### Automatic plan execution

In the web interface, open a project's Settings page, enter a **Concurrent Plans** limit, and enable **Automatic Plan Execution**. The web server starts queued plans when their dependencies are complete. To remove a queued plan, open its details and select **Remove from Queue**. This changes its status to pending. The setting applies only to that project. A plan with a configured development host runs there. Other plans use the first matching tag rule, or else the project host policy (see [Manage Projects](#manage-projects)). If the selected host cannot be used, the plan stays queued. The scheduler does not send it to another host.

When automatic plan execution is enabled, `tim agent-multi`, the session page Run Agent button, and Boardflow run delegations queue plans. For `agent-multi`, the project concurrency limit applies in place of `--max-parallel`. Queue a plan after generation with `tim generate <id> --queue`, or queue an existing plan with `tim set <id> --status queued`. The scheduler starts queued non-epic plans that are runnable (planned or simple). Follow-up item done counts do not matter. Queuing refuses epics, plans in a work-complete status, and plans that are not planned or simple. It uses separate workspaces and counts live agent sessions against the project limit. A run that exits without completing its plan moves the plan to `needs_attention`.

Set `generate.queueWhenDone: true` in the project config to queue generated plans by default. You can still use `--queue` to queue a plan when this setting is off.

### PRs that need a reviewer

tim treats a PR as approved only when GitHub reports the review decision as approved **and** at least one non-bot reviewer approved it. This applies to the PR badges and stack view in the web interface, PR sorting, `tim pr status`, and the Slack daily digest. For example, a stacked PR without branch protection can get an approved review decision from a bot approval alone; tim does not show that PR as approved.

The **My PRs** lists on the Active Work page and on the PRs page show a **No reviewer** badge on your open, non-draft PRs that have no human reviewer yet. A PR gets the badge when it has no active human review request, no submitted review from someone other than you, and no GitHub review decision of changes requested or approved (an approval counts only when a non-bot reviewer approved). Bot reviewers such as `*[bot]` and `Copilot` do not count. Use the badge to find PRs that got bot review but still need a human review request.

### PR shepherd

The **Shepherd** tab (`/projects/{projectId}/shepherd`, or All Projects) monitors your own open PRs until they merge. It shows the next action for each PR and a button for that action. The shepherd list itself never starts an action automatically. The optional [shepherd bot](#pr-shepherd-bot) does.

- **Adding PRs.** When one of your PRs becomes ready for review (it is opened as a non-draft PR, or it moves from draft to ready), tim adds it to the list and to the [shepherd bot](#pr-shepherd-bot). This uses webhook events, so it needs the webhook receiver. **Mark Ready for Review** in tim does the same thing directly, without webhooks. You can also add a PR with **Watch** on the Shepherd page, which also lists your other open PRs. If you remove a PR, tim does not add it again automatically.
- **Draft preparation.** Turn on **Draft Preparation** on the Settings page of a project to review and fix draft PRs before they are ready. When a `tim agent` run ends and its plan is done or needs review, tim posts one review on each open draft PR of the run, and then runs one unattended `tim pr fix` session for it. After a PR split, this covers all PRs of the split, and the fix sessions run one at a time from the bottom of the stack to the tip. Items that need your decision stay open. When the plan has a proof result and proof is configured, the tip PR then waits for the other PRs, and runs proof again when the result is not current for the PR head. This run can start one more fix session. A remaining failure shows as **Proof failed** in the inbox item. CI results have no effect. The PR is added to this list, but not to the shepherd bot. Remove the PR from the list to stop its preparation. The web server controls the work. The review, the fix session, and the proof run on the host of the agent run, or on the host of the project policy. For local use, the web server must run on the machine that ran the agent. An agent run or `tim pr prepare` on a [remote host](docs/runner.md#draft-preparation-from-a-remote-host) sends the request to the tim server, and needs a location of the project on the server or on a runner host. The review needs the GitHub App, whose key stays on the server. The setting is off by default.
  - **Manual request.** On your open draft PR, select **Prepare Draft** on the PR page or **Prepare** in Shepherd. You can also run `tim pr prepare [pr]` from the PR repository to queue an open draft. Give a PR URL or number, or omit it to use the current branch. This works with automatic preparation off. The web server processes the request in the project’s primary workspace. A PR with exactly one linked plan can also use that plan’s proof step. Run the command once for each draft you want to prepare.
  - **Limits.** tim prepares each PR only once, so a later agent run on the same PR does not start it again. When the review fails, tim tries it one more time before it shows **Preparation failed**. tim also posts the review guide comment, but only when [automatic guide comments](#automatic-pr-review-guide-comments) are on for the project. The review does not need that setting. Projects with `developmentWorkflow: squash-rebase` have no draft preparation.
  - **State.** During the preparation, the row of the PR shows **Reviewing**, **Fixing**, **Prepared**, or **Preparation failed** instead of **Draft**, and the number of open decisions. **Preparation queued** shows when a retry waits for its start. **Prepared** says nothing about CI. On a failed PR, the row shows the error and a **Retry** button. The result does not show in the [inbox](#pr-inbox).
  - **Statistics.** `tim pr draft-prep-stats` prints the count and the median time from agent end to prepared, from prepared to ready, from ready to merge, and from agent end to ready. It covers all projects in the local database, so run it on the server: a remote host has no preparations. The baseline without draft preparation is 17.5 hours from agent end to ready. An interval uses only the PRs that have both of its times. For a manual request, the request time replaces the agent end time.
  - **Other review bots.** ReviewFlow does not review drafts. The condition of its workflow excludes them, `src/events.ts` in the ReviewFlow repository ignores them, and it also refuses the `/reviewflow review` command on a draft. To get its reviews on drafts, change the ReviewFlow repository and the workflow of each target repository. The public Codex documentation does not say how its `Automatic review` toggle, its `Review trigger` setting, or the `@codex review` comment behave on drafts, so test them on a real draft. When these bots add threads after the PR is ready, the [shepherd bot](#pr-shepherd-bot) starts an unattended fix session for them.
- **Status.** Each PR shows one of: **Needs attention**, **Ready to merge**, **In merge queue**, **Waiting for checks**, **Waiting for review**, or **Draft** (or the state of its draft preparation, such as **Running proof**). A PR with a linked plan shows its proof result, the age, whether it is current or stale, and the number of open gaps. A PR in the GitHub merge queue shows **In merge queue** until it merges or GitHub removes it from the queue. Stacked PRs show together as a stack, from the PR nearest to the trunk to the tip. A stacked PR can show **Ready to merge** while its base PR is still open, because the whole stack can go into the merge queue together. GitHub does not merge a PR while a required check is cancelled, so a cancelled required check puts the PR in **Needs attention**. A cancelled check that is not required is only a hint. A PR with auto-merge turned on has an **Auto-merge** badge (also on the PR lists and the PR page). Hover over it to see when auto-merge was turned on and the merge method. tim reads this from GitHub on each refresh and from webhook events.
- **Actions.** **Fix Conflicts** starts a `tim pr rebase` session. **Fix CI** starts a `tim pr fix-ci` session. **Fix Review Comments** starts an unattended `tim pr fix` session for the unresolved review threads. It fixes or declines the clear items, and records the items that need your decision. The **Decisions** section shows them. When a reviewer still requests changes but no thread is unresolved, **Address Requested Changes** starts an unattended `tim pr fix` session that uses the resolved threads and the reviews to find what is left. If everything is done, the session says so in its report. When a PR is behind its base branch, **Rebase on Base** and **Merge Base In** update the branch through GitHub. When other open PRs are stacked on top of the PR, **Rebase on Base** starts a `tim pr rebase` session instead, so that the stacked branches move too. These two buttons start new CI runs, so tim only shows them as a hint and does not block "Ready to merge". When a PR has cancelled checks, **Rerun Cancelled** starts their GitHub Actions workflow runs again. GitHub can rerun a workflow run only after the run has finished, and checks from other apps must be rerun on GitHub. The token needs write access to Actions. When a PR is a draft, **Mark Ready for Review** changes it to ready on GitHub. When a PR is ready, **Merge on GitHub** opens the PR.
- **Stack review fixes.** Use **Fix stack** on the Shepherd page to start a review-fix session for the full open stack. Choose **Interactive** to make decisions in the session or **Unattended** to record them for later.
- **Stack merge.** Use **Merge…** on a stack to choose which PRs to merge. From the same dialog, use **Create GitHub stack** to link an open chain or **Add to GitHub stack** to append PRs above its tip. If the branches split, select the chain to use. The dialog reloads the merge options after GitHub updates the stack.
- **Decisions.** When a fix session recorded review items that need your decision, a **Decisions** section shows on the page. It groups the items by stack, under the PR that gets the change, with the options, the recommendation, and the original text. **Decide** opens a dialog for a PR and all PRs below it. The dialog shows the items with numbers and has an optional text field. If you already know the answer, write it there, with the item numbers when there is more than one item (for example, "1. update the dependency 2. do option A"): the session applies it and asks only about the items that your text does not decide. **Start session** starts a [`tim pr decide`](#pr-and-review-workflows) session, and opens the session page when the session is ready. The **Decide** button also shows on the PR page, and on the PR cards of a plan page, when the PR or a PR below it has open decisions. The number on the button is the number of decisions in that session. For example, **Decide 5 (from root)** covers five decisions, from the root of the stack up to that PR. While a fix session runs in the stack, the buttons are off, and a link to the session shows. On large screens, the section is in the right column of the page. You can collapse each stack. A stack with a running session starts collapsed. **Decide all** starts one decide session for each stack that has no running session, on the PR nearest the tip of the stack. It does not show the dialog or open the session pages.
- **Merging PRs.** Each single PR and the header of each stack has a **Merge…** button. It opens a dialog that loads the live state from GitHub: each PR, its branches, merge state, checks, review decision, merge queue state, and auto-merge state. For a stack, select the top PR to merge. The PRs below it are included. Then select **Merge N PRs** (or **Add N PRs to merge queue** when the base branch has a merge queue) or **Turn on auto-merge for N PRs**. When auto-merge is on, the dialog also has **Turn off auto-merge**. Drafts and merge conflicts block the merge. Pending checks, missing reviews, and other rule problems are only warnings, because GitHub checks the rules when the merge runs. The dialog closes at once, and a toast shows the result.
  - When the stack is a [GitHub native stack](https://docs.github.com/en/pull-requests/reference/stacked-pull-requests), the dialog uses that stack. tim merges with GitHub's asynchronous merge API on the top PR, so GitHub merges or queues the PRs below it as one unit: either all of them merge or none. Auto-merge uses `includeStack`, so the group merges when every PR in it meets the merge requirements. If tim shows a PR in the stack that is not in the GitHub stack, the dialog tells you.
  - When the stack is not a GitHub stack (tim found it from the branches), only the bottom PR can merge or get auto-merge. The PRs above it target the branch of the PR below them, so a merge there would not reach the base branch. tim refuses that on the server too.
  - The merge and auto-merge requests use the head commit that the dialog showed, so GitHub refuses them if someone pushed in the meantime. The token needs permission to merge PRs in the repository.
- **Notifications.** The Shepherd page shows merge conflicts, CI failures, and PRs that are ready to merge. These do not show in the [inbox](#pr-inbox). The inbox shows comments from people on your PRs. Review items that need your decision show only in **Decisions** on the Shepherd page.
- **Stack decisions.** Each PR row shows the number of items that need a decision. Select **Decide N** in the stack heading to review the items for that session. If the items span separate paths in the stack, use **Decide N** again after the first session to review the remaining items.
- **Updates.** Webhook events update the watched PRs. A push to the base branch of a watched PR also refreshes its mergeable state and its "behind base" count, so new conflicts show without any PR activity. Add the **Push** event to your GitHub App or repository webhook for this. As a fallback, the web server checks watched PRs every 10 minutes with a small GitHub query, and does a full refresh only when something changed. Without webhooks, it does a full refresh of the watched PRs every 2 minutes.
- **Recently merged.** A collapsed **Recently merged** section at the bottom lists your PRs that merged in the last 7 days, grouped by the day they merged. tim keeps a merged PR in its database for about 7 days after it merges, even when no plan links to it, so you can still open its PR page. That page shows a **Merged** badge with the merge time.

### PR shepherd bot

The shepherd bot is an LLM agent that watches stacks of your PRs and starts fix sessions for them. It is off until you start it, and you can stop it at any time with **Start Bot** / **Stop Bot** on the Shepherd page of a project.

- **Choosing PRs.** tim adds your PRs to the bot when they become ready for review (see **Adding PRs** above). In a stack, the PRs below the ready PR are added too. PRs that you removed from the shepherd list are not added again. To add a PR yourself, select **Add to Bot** on it. In a stack, this adds that PR and all the PRs below it, down to the root of the stack. A PR above it is not added, so you can watch a partial stack. **Remove Stack from Bot** (or **Remove from Bot** for a single PR) removes the whole stack. A PR that the bot watches has a **Bot** badge and is also in the shepherd list.
- **When it runs.** The bot does not run all the time. tim wakes it when a watched PR changes in a way that matters (checks start failing or pass, new commits, conflicts, review threads, review decision, merge queue, merge), when a `pr fix`, `pr decide`, `pr fix-ci`, `pr rebase`, or `autoreview` session for a watched PR ends, and when the bot asked to check again later. Changes wait for about one minute without new changes, so a burst of webhook events becomes one run. While a fix session runs in a stack, events for that stack wait until the session ends. Only one bot run is active at a time for each project. The queue is in the tim database, so a web server restart loses nothing.
- **What it does.** Each run gets the state of all watched stacks, the events since the last run, its recent actions, and the recent sessions for these PRs. It can start a CI fix, a conflict fix, or a review-comment fix, write a message to you, or ask to check again later. It works from the bottom of each stack up, because a failure in a lower PR often also breaks the PRs above it. When GitHub removes a watched PR from the merge queue without merging it, tim records the removal and its reason, and the bot diagnoses it: it reads the failed merge queue run with `gh` (merge queue checks run on a `gh-readonly-queue/...` branch, not on the PR), usually rebases the stack onto the latest trunk branch, and then fixes CI if the rebased PRs fail. If it cannot fix the cause, it tells you its diagnosis in a message. It ignores removals that a person did on purpose. Review-comment fixes start one unattended `tim pr fix --stack` session for the entire open stack. The session fixes or declines the clear comments and records the others as open decisions. The **Decisions** section of the Shepherd page shows the items that need your decision. The bot does not start a session when all unresolved threads in the stack wait for your decision. A new comment on such a thread makes it available again, unless it is an "AI Response:" reply. The bot never merges PRs, adds them to the merge queue, or restacks branches. It tells you in a message when that is necessary. The bot’s messages appear in its activity list on the Shepherd page. Notices about new review decisions appear in the inbox and link to the **Decisions** section.
- **Required checks.** The bot fixes only failing required checks, and ignores failing optional checks. Branch protection rules or rulesets on the target branch make a check required. A stacked PR's base branch is usually another PR's branch, which has no rules, so the bot uses the required checks of the trunk branch (the base branch of the stack root) for it. When no branch has required checks, every check counts as required.
- **Guardrails.** The web server checks each fix before it starts it: the bot must still run, the PR must be open and watched, no other fix session may run in the same stack, the same fix starts at most twice for the same head commit, a review-comment fix starts only once for the same set of unresolved threads, and a conflict fix starts only when GitHub still reports conflicts. The cached conflict state can be old, for example while a session pushes a stack, so tim gets it from GitHub again first. When GitHub is still calculating it, tim rejects the fix and wakes the bot again a few minutes later.
- **Cancelled checks.** When GitHub cancels a required check of a watched PR, for example after you push many branches at once, the web server reruns its GitHub Actions workflow run without a bot run. It waits until the check was cancelled at least two minutes ago, because GitHub often starts a new run by itself. It reruns the cancelled checks at most twice for each head commit. A refused rerun also counts, so a missing token permission does not cause a retry loop. The reruns show in the recent actions on the Shepherd page.
- **Memory.** The bot keeps short notes between runs in `~/.local/share/tim/shepherd-bot/project-<id>/state.md` and `state.json`. The Shepherd page shows the notes, the recent runs, and the recent actions. A running bot run shows as a session.
- **Settings.** The bot uses the Codex executor with `gpt-6-luna` by default. Change this in the config:

  ```yaml
  shepherdBot:
    executor: codex-cli # or claude-code
    model: gpt-6-luna
    maxRunsPerHour: 60 # per project
  ```

The web server starts each bot run as `tim shepherd-bot run <runId>`. You do not usually run this command yourself.

### Triage bot

The triage bot helps you find the next piece of work. Open the **Triage** tab of a project (Ctrl+4) and select **Find Work**. The bot reads the open items from the sources that you turned on, and shows a ranked list of recommendations with a short reason for each.

- **Sources.** Select **Settings** on the Triage page to choose tim plans, GitHub issues, Linear issues, and Boardflow issues. The default is tim plans only. Tim plans must be `pending`, not an epic, and have all dependencies complete. For GitHub (the project's repository), Linear, and Boardflow, the bot fetches only the open issues that are assigned to you, and the open issues that you created and that nobody is assigned to. Issues of other people are not included. Linear issues come from all teams, or only from the team keys that you set. The GitHub user is `githubUsername` from the config, or else the owner of the GitHub token. Issues that are already linked to a plan are not shown again.
- **Ranking.** By default the bot prefers the newest items that are assigned to you, and items that are clear enough to start. Write project-specific guidance in the settings, such as "prefer bugs in the API" or "ignore the docs label". Your guidance has precedence over the default rules.
- **Ignore.** Select **Ignore** to hide an item from the bot. This does not change the issue or plan. You can add a note about why, and the bot uses the notes to learn what you do not want. The ignored items are listed at the bottom of the page, where you can select **Unignore**.
- **Defer.** Select **Defer** to keep an item for later. The bot does not recommend it again, but the item stays in the **Deferred** section at the bottom of the page across bot runs. There you can start it, ask the agent about it, open it, ignore it, or select **Undefer** to give it back to the bot. A deferred item goes away only when you start work on it, ignore it, or undefer it. Bot runs do not remove deferred items.
- **Starting work.** Select **Start...** on an item. The dialog shows the title and the content that becomes the plan details. You can change both, and add more context. Then choose **Regular** (run `generate` first) or **Simple** (start the agent directly). tim imports the issue as a plan (a tim plan is used as it is), applies your changes, and starts `generate` or `agent`. A plan that is already planned always starts the agent.
- **Ask agent.** Select **Ask agent...** on an item and type what you want changed, such as "close this as a duplicate of #9" or "set the priority to low". This starts a trunk chat session. Its first message tells the agent which plan or issue the request is about and which tools change it (`tim set` for plans, `gh issue` for GitHub, the Linear tools or API for Linear, the `board` CLI for Boardflow). The session page opens, so you can see what the agent does, approve its commands, and reply. The item stays in the list until the next bot run.
- **Refresh interval.** The bot runs only when you select **Find Work**, unless you set a refresh interval in hours in the settings.
- **Executor.** The bot uses Claude Code with `sonnet` by default. Change this in the config:

  ```yaml
  triageBot:
    executor: claude-code # or codex-cli
    model: sonnet
  ```

The web server starts each run as `tim triage-bot run <runId>`. You do not usually run this command yourself.

### Repeated review findings (`tim correct`)

`tim correct` reads the review findings of your PRs in the local database, finds the mistakes that repeat in different PRs, and proposes one prevention for each: a better design or type, a lint rule, a test, or a change to the reviewer instructions. You decide, and tim creates a plan for each proposal that you accept.

```bash
tim correct run                                   # Make a report of the last 30 days
tim correct list                                  # The classes that wait for a decision
tim correct show 12                               # One class, with all its findings
tim correct accept 12                             # Create a plan that adds the prevention
tim correct reject 12 --reason "Judgment call"    # Hide it until there is new evidence
tim correct review                                # Go through the classes with an agent
```

Run these commands on the server: on a [remote host](docs/runner.md#plan-data-on-a-remote-host), they stop with an error.

- **Corrections tab.** The **Corrections** tab of a project shows the latest report. Select **Run now** to make a new one, or **Review with agent** to decide on the classes in a chat.
- **Automatic runs.** Set an interval in days on the Corrections tab, for example 7. When a scheduled run finds new classes, or classes that occur again after your decision, you get one inbox item for the project, and the `notifications` command runs.
- **After a decision.** When a mistake occurs again after its check was added, its class returns to the report. A rejected class is shown again only after new evidence from 2 more PRs, or never with `--permanent`.
- **Safety.** A run does not change files in your repository, and creates no plans. The report is only in the tim database, because it contains review comments.
- **Configuration.** The run includes your PRs (`githubUsername`) and uses Claude Code with Opus by default. Change this in the config:

  ```yaml
  correct:
    authors: [your-github-login] # or [all]
    executor: claude-code # or codex-cli
    model: opus
  ```

See [`docs/correct.md`](docs/correct.md) for the rules, the class states, and the known limits.

### Scheduled tasks (`tim scheduled-task`)

A scheduled task runs an agent prompt of a project on a cron schedule. The agent writes a summary and, if you permit it, proposals: a chat, a plan, a Boardflow issue, or a Boardflow project update. You review each proposal in the inbox of the web UI. You can edit it, and then apply or dismiss it.

Leave the name blank in the web UI, or omit `--name` in the CLI, to generate a name from the prompt.

```bash
tim scheduled-task add --name "Flaky tests" --cron "0 9 * * 1-5" \
  --prompt "Find the tests that failed sometimes in the last week." --proposals chat,plan
tim scheduled-task list
tim scheduled-task run 3       # Run it now
tim scheduled-task disable 3
```

These commands work on the server and on a [remote host](docs/scheduled-tasks.md#use-from-a-remote-host), where the server keeps all the data. There, `run` asks the server to start the run and returns at once. You can also decide on proposals in the CLI:

```bash
tim scheduled-task proposals           # The undecided proposals
tim scheduled-task proposals show 12
tim scheduled-task proposals apply 12  # Only on a remote host; on the server, use the inbox
```

- **Scheduled tab.** The **Scheduled** tab of a project has the same settings as the CLI, the run history, and a **Run now** button.
- **Inbox.** A run makes an inbox item and runs the `notifications` command when there is something to report, or when the run fails.
- **Result command.** A shell command can receive the result as JSON, immediately or after you select a button.
- **Custom data.** Add a JSON Schema to get structured data in the result.
- **Hosts.** The agent runs on the host of the [project host policy](docs/runner.md#project-locations-and-host-policy): the server, or a connected runner host. The server keeps the results. When the runner host is offline, the scheduled task stays due and runs after the host connects. The result command runs on the same host as the agent.
- **Limits.** Scheduled runs start only while the web server is active. The agent gets the instruction not to push or change external systems, but tim does not prevent this.

See [`docs/scheduled-tasks.md`](docs/scheduled-tasks.md) for all the rules.

### Boardflow inbox

The web server can watch your Boardflow inbox (mentions, replies, assignments, status changes, and review requests) and show it on the **Inbox** tab. One tim project handles the whole inbox. Set it in the global config (`~/.config/tim/config.yml`):

```yaml
boardflowInbox:
  project: github.com__owner__repo # or the numeric project ID
```

- **Polling.** The server reads the open (not acknowledged) items every 2 minutes and groups them by thread. The Inbox tab shows a dot when there are items or agent results that you did not see. Open the Inbox tab of all projects or of the handling project to see them. Each item shows what changed, such as `GitHub changed the status: In progress → In review`, and the original text of the message.
- **Order.** Conversations that can need a reply and review requests come first, then issues. **Updates** are collapsed at the end. These are project updates, conversations that need no reply, and reviews that you did or whose PR is merged or closed.
- **Draft replies.** Select **Prepare a draft reply** to start a background agent. You can add instructions, such as "say no, but offer next week", also to change a draft with **Prepare again**. The agent reads the thread and the code on the trunk branch, and writes a summary, the question for you, and a draft reply. It does not post anything. When it is done, you get a notification that opens the thread, and the inbox lists the thread at the top. Set `prepare: true` to start the agent automatically for each new message in a conversation.
- **Replies.** You can type a reply while the agent works. Select **Load context** to show its results; text that you typed stays. Text that you did not send is kept in the browser. **Send reply** posts the text and acknowledges the items that the page shows. The reply answers the newest message in your inbox for the thread. When there is more than one, choose a different message in the **In reply to** list.
- **Ack, Undo, and Snooze.** **Ack** acknowledges a thread in Boardflow without a reply. **Ack All** does this for the whole inbox, and **Ack all updates** for the updates only. Each one offers **Undo** for a few seconds. Messages that arrive after the page loaded stay in the inbox. **Snooze** hides a thread until a time that you select, or until something new happens in it. When you handle a thread in Boardflow, it leaves the tim inbox at the next poll.
- **Other actions.** Select **Discuss...** to start an interactive chat that has the thread, its new messages, and the draft. You can type a first prompt; without one, the agent waits for your message. The chat runs on the trunk branch, or on the branch of an open pull request that is linked to the issue of the thread. Select **Open chat** to go back to it. On an issue that no plan links to, select **Start...** to import the issue and start work, with the same dialog as the Triage page. When a plan links to the issue, a **Plan N** link shows instead.
- **Review requests.** A review request shows the pull request, with links to its Boardflow review page, to GitHub, and to the PR page in tim. When tim tracks the PR, it also shows its state, its checks, who approved it, and if you are the only reviewer. Bots do not count as reviewers.
- **Settings.** `pollIntervalSeconds` (default 120), `prepare` (default `false`), `executor` and `model` for the preparation (default `codex-cli` with the shepherd bot model), `autoStartChatForMentions` (default `false`; starts a chat when the preparation of a direct mention is ready), and `chatExecutor` (default `claude-code`).

The web server starts each preparation as `tim boardflow-inbox prepare <id>` in the primary workspace of the project. The command locks an auto workspace on the trunk branch and runs the agent there. See [`docs/boardflow-integration.md`](docs/boardflow-integration.md#inbox).

To see the prompt that a run would use now, run `tim triage-bot prompt` in the repository, or `tim triage-bot prompt --project <id>`. This fetches the items from the enabled sources, but does not start an agent or change anything. The prompt goes to stdout, and the item counts and source errors go to stderr. Run this command on the server: on a [remote host](docs/runner.md#plan-data-on-a-remote-host), it stops with an error.

### Trunk chats

Session windows hide lifecycle command output and tool calls by default. Use the wrench button to open the message visibility pop-up and change either option. Tim agent tool calls and results always stay visible.

Select **New Chat** in the top bar of any project page, or press **Alt+T** (**Option+T** on macOS), and keep the **This project** mode to start a chat in an auto workspace on the remote trunk branch, with no new branch. In a directory project, this chat runs in the project directory instead (see [Limits of directory projects](#limits-of-directory-projects)). Use it to work without a plan, or for project tasks such as rebasing a plan without opening the plan first. Tim does not commit or push for a trunk chat when it ends. From the command line, use `tim chat --trunk`.

#### Chats on a host and in a directory

The **New Chat** dialog can start a chat on a different host: the server, or a machine that runs `tim runner` (see [docs/runner.md](docs/runner.md)). Choose the host in the **Host** field. Hosts that are offline are disabled, and the dialog shows why. For a project chat, the dialog selects the host from the host policy of the project (see [Manage Projects](#manage-projects)). For a directory chat, it selects the last host that you chose for a directory. A project chat on a host runs in the location of the project on that host. If the project is not on the host, select the host and choose **Set up on this host**. tim can clone the repository there or use a directory that is on the host. Choose **A directory** to start a chat without a project, in a directory on the host. The directory field suggests the subdirectories of that host as you type, and shows the recent directories of the host when it is empty. On the "all projects" view, only directory chats are available. The session of a remote chat shows in the web interface with the host name.

A plan chat (`tim chat --plan <id>`) checks out the plan's branch in an auto workspace. Tim finds the branch and its base in the same way as `tim agent`. A PR chat from the web interface checks out the head branch of the PR. From the command line, use `tim chat --branch <name>` to check out an existing branch in an auto workspace. You cannot use `--branch` with `--plan` or `--trunk`. Add `--pr-number <n>` to support fork PRs: if the branch is not on `origin`, tim checks out `refs/pull/<n>/head` as a detached HEAD, and it does not commit or push at the end of the chat. The web PR chat passes both options.

For a jj workspace on a non-trunk bookmark, session setup fetches origin and tracks the bookmarks above and below it. If tracking fails, tim shows a warning and starts the session.

The chat start dialog for plans, PRs, and trunk chats has an optional **Initial prompt** field. When you enter a prompt, the agent starts on it immediately and does not wait for your first message. The prompt also shows as your first message in the session. The prompt field has focus when the dialog opens. Press Alt+number to start a model from a text field, or press the number alone when no text field has focus. The dialog closes immediately when you start a model, and the page shows the progress of the launch.

The dialog that starts a chat from the web interface has an optional **Chat title** field. When you enter a title, the session shows it in place of the default name. You can change it later on the session page. From the command line, use `tim chat --title <title>`.

When a chat starts with a prompt but without a title, tim generates a short title from the prompt. This applies to chats from the web interface and from the command line. The generation runs in the background and does not delay the chat. If you set a title before it is complete, tim keeps your title. Tim sends the start of the prompt text (a maximum of 4,000 characters) to OpenAI and uses the `gpt-6-luna` model. This needs an API key in the `OPENAI_API_KEY` environment variable. To use a different variable, set `modelApiKeys` in the config:

```yaml
modelApiKeys:
  openai/gpt-6-luna: MY_OPENAI_KEY
```

If there is no key, or if the request fails, the session shows the default name. To prevent the request for one chat, give the chat a title.

## Configure a Project

Run these commands inside the repository you want `tim` to manage, not necessarily inside the `llmutils` repository:

```bash
tim init
tim show-config
```

Interactive `tim init` asks for the agent quality level, development workflow, and a
dependency install command. It suggests the install command from the project lockfile
or `package.json` package manager. The command is saved in `lifecycle.commands` when
provided. Init also registers the current checkout as the primary workspace, also when the
repository has no origin remote, and marks the project as user-created. A new project has an
enabled [project agent](#project-agents). Use `tim init --no-project-agent` to create it with the
agent off. The flag does not change an existing project. With a plan server, `tim init` creates no
project on the server, so the flag has no effect.

### Create a Project

`tim project create` makes a project explicitly. It shows the detected values first: the kind, the repository ID (or "assigned at create" for a `local__` ID), the remote URL, the Git root, the target directory, the suggested name, and the existing project for this identity. Then it asks for confirmation. Use `--yes` to skip the question.

```bash
tim project create                          # the repository of the current directory
tim project create ~/src/app --name "App"   # a local Git or jj checkout
tim project create --url git@github.com:acme/app.git              # clone a Git URL
tim project create ~/src/app --url git@github.com:acme/app.git    # clone into this directory
tim project create ~/notes --directory --create-dir --description "Meeting notes"
tim project create ~/src/app --host-policy default --host laptop  # set the host policy (see Manage Projects)
```

There are three sources:

- **Local repository** (default): an existing Git or jj checkout. The Git root becomes the primary workspace, also when the path is a subdirectory. A repository with an origin remote gets the remote-based ID. A repository without an origin remote gets `local__<project uuid>`.
- **Git URL** (`--url`): tim clones the URL and then continues as for a local repository. The default target is `<tim data dir>/projects/<repo-name>` (`~/.local/share/tim/projects/<repo-name>`, or under `XDG_DATA_HOME` when set). When that directory exists, tim suggests `<repo-name>-2`, `<repo-name>-3`, and so on. Give a path to use a different target. tim refuses a target that exists and is not empty.
- **Directory** (`--directory`): a plain directory for general work or a knowledge base. The ID is `local__<project uuid>`. `--create-dir` creates a missing directory. A directory inside a Git or jj repository does not make a second project: tim uses the repository project, with the repository root as primary workspace.

Rules for existing projects:

- If tim only discovered a project for this identity (a side effect of an earlier command), the create adopts it. The project keeps its plans and settings and becomes user-created.
- If a user-created project exists for this identity, the create is refused, and tim shows that project.
- If a repository without a remote had a `local__` project and then got an origin remote, the create converts that project to the remote-based ID. It keeps its UUID, plans, settings, and name. If a project with the remote-based ID exists too, tim refuses and names both projects. tim cannot merge projects.
- Project names are unique (case-insensitive). tim refuses a `--name` that another project uses. When you give no name, the suggested name does not collide with other names.

tim checks all of this before it clones, creates a directory, or writes to the database.

A new project has an enabled [project agent](#project-agents). To turn it off, use `tim project create --no-project-agent` (also with `--server`), or clear **Enable the project agent** on the New Project page. The same applies when the create adopts a discovered project. A stored `projectAgent` setting stays. Projects that existed before this default keep their settings, so an agent that was off stays off.

In the web interface, select **+** below the project list in the sidebar (or **New project** in the project switcher on a small screen, or on the **Settings → Projects** page). Choose the source and enter the path or the Git URL, then select **Check**. The page shows the detected values and any problems. Edit the name and the description, and select **Create project**. The same rules apply. A clone can take some time; the page shows that it is busy. After the create, the page opens the Sessions tab of the new project, and the project shows in the sidebar also when it has no plans.

To create a project that is on a different machine, select a connected runner host in the **Host** field. The page then checks the path on that host, and tim clones a Git URL on that host, not on the server. Leave the target directory empty to use the default directory on the host. Before the create, choose the host policy; **Required** is preselected, so that chats and scheduled tasks always use this host. Such a project has no location on the server. Chats, plan and PR actions, automatic execution, draft preparation, and scheduled tasks run on its host. Bots and Boardflow actions need a location on the server.

On a runner machine (see [docs/runner.md](docs/runner.md#runner-http-api-and-cli)), `--server` creates the project on the tim server, with its location on this machine. A Git URL is cloned on this machine. The server checks the create before the clone. The default host policy is `required` with this host. Without `--server`, the project is only in the local database of this machine. When `tim` uses the plan data of the server directly (not active yet), `--server` is mandatory and the command stops without it.

```bash
tim project create --server                                    # the repository of the current directory
tim project create ~/notes --server --directory --create-dir   # a plain directory
tim project create --server --url git@github.com:acme/app.git  # clone on this machine
```

The default project config lives at:

```text
.tim/config/tim.yml
```

Local, per-developer overrides can live next to it:

```text
.tim/config/tim.local.yml
```

Workspace setup adds `.tim` to the repository's local `.git/info/exclude` file.
This keeps temporary tim files out of normal Git status output. It does not hide
changes to files that Git already tracks. If you intentionally add a new shared
file under `.tim`, use `git add -f` for that file.

You can also place a global configuration in `~/.config/tim/config.yml`.

### Projects without a remote

A repository with an origin remote is identified by its remote (for example `github.com__owner__repo`). A repository without an origin remote, and a plain directory outside any Git or jj repository, get the stable ID `local__<project uuid>`. tim finds these projects by their workspace path: the Git root of the repository, or the directory (or a parent directory) of a directory project. Plan files of a directory project go to `~/.config/tim/repositories/local__<uuid>/.tim/plans`, not into the directory.

The ID does not depend on the path, so a project keeps its plans and settings when its folder moves. After a move, tell tim the new location:

```bash
cd /new/location/of/project
tim project relocate            # choose from the projects whose directory is missing
tim project relocate my-notes   # or name the project (ID, UUID, repository ID, or name)
tim project relocate my-notes --path /new/location
```

`tim project relocate` replaces the project's primary workspace path. It refuses a path that does not exist, a path that another project uses, a repository with a different remote for a project with a remote, and a Git repository for a directory project. It never creates a project. If a project without a remote moves to a repository that now has an origin remote, relocate also converts the project to the remote-based ID, as `tim project create` does. If a project with that ID exists too, relocate refuses and names both projects.

#### Limits of directory projects

A directory project has no Git repository. Thus it does not have these features:

- The Pull Requests, Shepherd, Triage, and Corrections tabs, the Import Issue page, and the PR cards on Active Work. The web interface does not show them, and their URLs go to the Sessions tab of the project.
- Isolated workspaces. `tim agent`, `tim generate`, `tim chat`, and other commands refuse `--workspace` and `--auto-workspace` in a directory project.
- Trunk chats. `tim chat --trunk` refuses in a directory project.

A chat that you start with **New Chat** in the **This project** mode runs in the project directory, with no branch or workspace setup. It shows in the Sessions tab of the project.

### Manage Projects

Commands that take a project accept its numeric ID, UUID, repository ID, or name. A name matches without regard to letter case.

```bash
tim project list                       # user-created projects that are not archived
tim project list --all                 # also discovered and archived projects
tim project show notes                 # details: name, kind, origin, archive time, IDs, host policy, locations, plan count
tim project show notes --format json
tim project edit notes --name "Notes" --description "Meeting notes"
tim project edit notes --description ""     # clear the description
tim project edit notes --path ~/new/notes   # the same as `tim project relocate notes --path ...`
tim project host-policy notes                   # print the host policy
tim project host-policy notes default laptop    # set it, with a host ID or a host name
tim project host-policy app default --provider sprites   # use managed machines
tim project host-policy notes any               # clear it
tim project archive notes              # hide the project in lists and launch choices
tim project unarchive notes
tim project adopt 42 --name "Scratch"  # make a discovered project user-created, with its agent on (--no-project-agent: off)
tim project delete notes               # shows what it removes, then asks
```

- `tim project list` shows the ID, name, kind, origin, archive time, repository ID, path, and highest plan ID, sorted by name. `--format tsv|json` and `--no-header` also work.
- Project names are unique (case-insensitive). `edit` and `adopt` refuse a name that another project uses, and change nothing.
- The host policy controls which host runs the chats of the project, the plan and PR actions of the web interface, automatic plan execution, draft preparation, and scheduled tasks. Some launches (for example the bots and Boardflow actions) can run only on the server. tim refuses or skips them when the policy names a runner host or a provider (see [docs/runner.md](docs/runner.md#server-only-launches)). Run the command on the server machine. You can also set the policy in the **Hosts** section of the project settings page. That section also sets up the project on a runner host and removes its location there. There are three modes:
  - `any` (the default): you choose the host. The server is preselected.
  - `default <host>`: this host is preselected. You can choose a different host.
  - `required <host>`: these launches always use this host. The server refuses other hosts.
- `default` and `required` can name a provider of [managed machines](#managed-machines) with `--provider <provider>`, instead of a host.
- A plan can have its own **development host**, for example a Mac for iOS work. Set it on the create or edit page of the plan. Plan actions and queued runs of this plan then use that host instead of the `default` host. A `required` policy still refuses a different host. Commands that you start in a terminal ignore this setting. See [docs/runner.md](docs/runner.md#project-locations-and-host-policy).
- To choose the host by plan tag, add **Tag Rules** in the **Hosts** section of the project settings page, for example `gpu` for a machine with a GPU. The first rule in the list that matches a tag of the plan wins. The development host of a plan takes precedence, and a `required` policy ignores the rules. See [tag rules](docs/runner.md#tag-rules).
- `tim project create --host-policy <mode>` with `--host <host>` or `--provider <provider>` sets the policy of the new project. tim checks the host before it creates or clones anything.
- When the policy host is offline, was removed, or does not have the project, the launch does not start. tim never uses a different host.
- `tim project show` lists the server location (the primary workspace) and each runner location with its path, state, and error. The CLI on the server cannot change runner locations.
- `tim project location add [project] [path]` runs on a runner machine. It records a directory of that machine (default: the current directory) as the location of a project on the tim server. Without a project, choose from the server projects.
- An archived project still works in all commands. Archive only hides it.
- A discovered project is a project that tim made as a side effect of a command. `adopt` makes it user-created. When you give no `--name` and the project has no name, tim gives it a name that no other project uses.
- `tim project delete` lists the database records that it removes (plans, tasks, workspace records, permissions, reviews, PR statuses, settings, scheduled tasks, jobs, inbox items, and other per-project records). It removes only database records. Files on disk (checkouts, plan files, and project directories) are not removed. Use `--yes` to skip the question.
- These commands do not add a project for the current directory.

Common project settings:

```yaml
issueTracker: linear
branchPrefix: di/
requireBranchPrefix: true
githubUsername: your-github-username
```

Older versions of tim had node sync, with a `sync:` section in the global config. Node sync was removed. An old `sync:` section does not stop tim, but tim shows a warning when it has settings other than `nodeId`. To remove the warning, move `sync.nodeId` to the top level and delete the `sync:` section:

```yaml
nodeId: my-server
```

Keep the same ID. If it changes, the automatic plan queue stops on this machine until you save the queue setting again. `nodeId` has no effect in a repository config.

Before you upgrade from a version that had node sync, stop the web server and all agent sessions, and make a copy of the database. The first command of the new version upgrades the database, and older versions cannot use it after that.

Use environment variables for secrets. For Linear imports, set `LINEAR_API_KEY` in the shell or in the project workspace environment. For user-authenticated GitHub operations (issue import, PR status refreshes, review thread replies/resolution), set `GITHUB_TOKEN` or have an authenticated `gh` GitHub CLI installed. In the web interface, PR review links open Boardflow when the project uses Boardflow; otherwise they open Linear Review. For Boardflow, set `issueTracker: boardflow` and run `board setup`, or set `BOARD_URL`, `BOARD_CLIENT_ID` and `BOARD_CLIENT_SECRET`. To give tim its own Boardflow credentials, put them in `~/.config/tim/boardflow.env`. When this file exists, tim uses it instead of the `board` CLI's file, and sets `BOARD_ENV_FILE` to it for all child processes, so the `board` CLI in agents uses the same credentials. To use Boardflow and Linear together, keep one as `issueTracker` and list the other in `additionalIssueTrackers`. Then URLs go to the tracker that owns them, and `BF-12` keys go to Boardflow. Child plans of a Boardflow-linked plan track progress on the parent's issue: the first child that starts moves it to `in_progress`, each child PR is related to it, and the PR of the final child closes it. See [`docs/boardflow-integration.md`](docs/boardflow-integration.md).

```bash
export LINEAR_API_KEY="lin_api_..."
export GITHUB_TOKEN="ghp_..."
```

### GitHub access for reading and writing

GitHub access in tim has two independent parts, and **receiving webhooks does not grant tim any ability to call the GitHub API**:

1. **Webhooks (inbound).** A GitHub App (or repo webhook) delivers PR/review/check events to the webhook receiver. This only pushes events to tim; it carries no API credentials.
2. **API token (outbound).** Most calls tim makes back to GitHub — refreshing PR status, importing issues, and replying to or resolving review threads — use the personal token from `resolveGitHubToken()`: `GITHUB_TOKEN` if set, otherwise `gh auth token`.
3. **GitHub App token (outbound app identity).** Commands that intentionally act as the App, currently `tim pr review-guide-comment` and `tim github-app ...`, and all GitHub access of [managed machines](docs/runner.md#github-access), use a GitHub App installation token. They do **not** use `GITHUB_TOKEN` or `gh auth token`.

So if you currently "only have it sending webhooks," you still need outbound auth before tim can call GitHub. For general user-authenticated features, any of the following work, as long as the token has access to the repo:

- **Fine-grained personal access token** scoped to the repo with **Pull requests: Read & write**.
- **Classic personal access token** with the `repo` scope.
- **`gh auth login`** on the machine running the web server (tim falls back to `gh auth token`).

```bash
# In the environment where the web app / tim CLI runs:
export GITHUB_TOKEN="<personal-access-token>"
```

For comments that should appear as the `tim` bot/App identity, configure the GitHub App instead.

### Act as your GitHub App

A GitHub App has **no long-lived refresh token**: an installation access token expires after ~1 hour and is re-minted from the App's **App ID + private key + installation ID**. The private key belongs to the App, while installation IDs and installation tokens are per account/org where the App is installed.

`tim github-app` stores the App config, installation list, project-to-installation mappings, and per-installation cached tokens in the SQLite database. Only the **path** to the private key is stored, never the key contents.

One-time setup (the App needs **Pull requests: Read & write**, and **Issues: Read & write**, and must be installed on the target account/org):

```bash
# From GitHub → Settings → Developer settings → GitHub Apps → your app:
#   - note the App ID
#   - generate a private key and download the .pem
tim github-app set --app-id 123456 --private-key ~/secrets/tim-app.pem
```

If the App has multiple installations, `set` stores the App config and discovered installations but does not choose a global installation. That is expected: tim maps each project to the relevant installation by the GitHub repository owner/org. Run status from inside a repository to verify the mapping:

```bash
tim github-app status
```

`status`, `token`, `refresh`, and `pr review-guide-comment` all auto-detect the current repository owner from `origin`, discover installations if needed, and use the matching installation token. You can still override this explicitly:

```bash
tim github-app token --owner my-org
tim github-app token --installation-id 12345678
tim github-app refresh --owner my-org
```

App tokens are never exported into `GITHUB_TOKEN` by tim and are not used by user-token flows such as issue import or PR status refreshes, except on [managed machines](docs/runner.md#github-access). Conversely, app-authenticated flows do not fall back to `GITHUB_TOKEN` or `gh auth token`.

Useful commands:

```bash
tim github-app status                  # Show app config, current-repo installation, and cached-token expiry
tim github-app token                   # Print a valid token for the current repo's installation
tim github-app refresh                 # Mint a fresh token for the current repo's installation
tim github-app refresh --watch         # Keep that installation token refreshed in the foreground
tim github-app installations           # List/store accounts/orgs where the app is installed
tim github-app logout                  # Remove stored app config, mappings, and cached tokens
```

For CI or ephemeral environments you can skip stored config and provide credentials via environment variables instead: `TIM_GITHUB_APP_ID`, optionally `TIM_GITHUB_APP_INSTALLATION_ID`, and either `TIM_GITHUB_APP_PRIVATE_KEY` (inline PEM; literal `\n` escapes are accepted) or `TIM_GITHUB_APP_PRIVATE_KEY_PATH`. If no installation ID is supplied, owner-based auto-discovery still works when the App can list its installations.

If you use the webhook receiver for PR updates, configure these in the environment where the web app runs:

```bash
export TIM_WEBHOOK_SERVER_URL="http://localhost:8080"
export WEBHOOK_INTERNAL_API_TOKEN="..."
export TIM_WEBHOOK_POLL_INTERVAL="30"
```

The receiver can also accept Boardflow agent webhooks at `/boardflow/webhook`, so you can delegate Boardflow issues to tim. Set `BOARDFLOW_WEBHOOK_SECRET` in the environment of the receiver. With the delegation actions `run`, `plan`, and `import`, tim imports the issue and starts `tim agent` (simple plan), starts `tim generate`, or only imports it. Set the handling project with `boardflowDelegation.project` in the global config (default: `boardflowInbox.project`). To send issues with a given label to a different project, add entries to `boardflowDelegation.labelProjects`. See [Delegation (agent webhooks)](docs/boardflow-integration.md#delegation-agent-webhooks).

When the agent's webhook has **KB queue events** on, tim also handles the Boardflow knowledge base integration queue. It runs the prompt from the event with Claude Opus in an auto workspace on the trunk branch of the handling project. One run at a time handles all pending items. See [Knowledge base integration queue](docs/boardflow-integration.md#knowledge-base-integration-queue).

Run `tim boardflow-kb run-pending` to check the queue and start the agent from the terminal. The command reads the stored prompt directly from Boardflow and needs no webhook event.

Webhook ingestion updates the local PR cache by default and may also update linked plan statuses:
linked plans move from `needs_review` to `reviewed` when a PR becomes ready or gets a review request,
but only when all linked PRs are ready and every open linked PR has a requested human reviewer (bot reviewers such as `*[bot]` and `Copilot` do not count). Draft conversions move
`reviewed` plans back to `needs_review`, and merged PRs mark linked `needs_review`, `review_deferred`, or `reviewed` plans `done` when they have no open follow-up items.
Set this in the global config (`~/.config/tim/config.yml`) to keep webhook PR cache updates but disable
those automatic plan status changes:

```yaml
githubWebhooks:
  planStatusUpdates: false
```

### PR inbox

The PR inbox shows the report of a scheduled [`tim correct`](#repeated-review-findings-tim-correct) run. Webhook events also feed the PR inbox. The inbox shows comments from people: each comment on a PR you authored, and replies in review threads where you wrote a comment on a PR of another person. It does not show other comments on PRs of other people, review requests, or the state of your own PRs (approvals, merges, CI failures, conflicts, merge queue, draft preparation). Use the [PR shepherd](#pr-shepherd) and the Pull Requests tab for those. Your own comments and comments from bot accounts are ignored, and events before `githubWebhooks.ignoreSideEffectsBefore` never create items. Repeated events on the same PR update one item instead of stacking up. Items need `githubUsername` (or a logged-in `gh`) to know which PRs are yours.

Read the inbox in the web UI: the toolbar bell shows unread items from every project, and the **Inbox** tab (`/projects/{projectId}/inbox`, or All Projects) shows the full list with read and dismissed state. A comment on your PR has a **Fix PR** button, which launches the same session the Pull Requests tab would. Items are marked read when you click a link or an action, never by just opening the page.

Unlike `githubWebhooks`, the `inbox` block is repo-settable, so it can live in `~/.config/tim/config.yml`, `.tim/config/tim.yml`, or `.tim/config/tim.local.yml`:

```yaml
inbox:
  prs:
    enabled: true
    ignoreUsers:
      - noisy-teammate
      - some-service-account
```

- `inbox.prs.enabled` — whether PR inbox notifications are created. Defaults to true when GitHub webhooks are configured. It is a scalar, so the innermost config layer that sets it wins.
- `inbox.prs.ignoreUsers` — GitHub usernames whose comments and reviews never create inbox items. The lists **concatenate** across global, repo, and local config instead of overriding, and duplicates are removed case-insensitively (`Some-User` and `some-user` are the same entry; the first spelling seen is kept). Logins with GitHub's `[bot]` suffix are always ignored and do not need to be listed.

## Workspaces

`tim` is designed to run AI work outside your main checkout. A project should have one primary workspace and any number of execution workspaces.

The primary workspace is a normal Git checkout that anchors the project in `tim`'s database. The web UI launches `generate`, `agent`, `chat`, `update-docs`, `rebase`, and `merge` commands from the primary workspace.

By default, tim creates execution workspaces in a directory specific to the primary checkout under `~/.local/share/tim/workspaces/` on Unix systems. It uses `XDG_DATA_HOME` when set, or `%APPDATA%\\tim\\workspaces` on Windows. Set `workspaceCreation.cloneLocation` to use another directory. Existing registered workspaces remain available at their recorded paths.

`tim init` registers the current checkout as primary, and `tim project create` registers its target (see
[Create a Project](#create-a-project)). To register a checkout without running init, use:

```bash
cd /path/to/your-project-primary
tim workspace register --primary
tim workspace list
```

Use `tim workspace update --primary` to change the primary workspace. The `add`, `register`, and `update` commands change any other primary workspace for the project on this host to a standard workspace and report its path.

Create or register execution workspaces as needed:

```bash
tim workspace add --auto
tim workspace add 123 --auto --create-branch
tim workspace register /path/to/existing-checkout --auto --name agent-a
```

Workspace types:

- `primary` - anchor checkout for the project; not selected for agent execution
- `auto` - preferred pool for `--auto-workspace` and web-launched agent runs. When tim reuses a Jujutsu `auto` workspace, it first resets it to the remote state: it removes local bookmarks and unpushed commits, then tracks the bookmarks that match `remotes.<name>.auto-track-bookmarks` and the trunk again. For a Git `auto` workspace, tim stashes uncommitted changes, moves each local branch to its remote version, and deletes local branches that are not on the remote.
- `standard` - eligible for auto-selection only when `workspaceCreation.requireAutoType` is `false` and no `auto` workspaces exist

`workspaceCreation.requireAutoType` defaults to `true`. Automatic selection uses and creates workspaces of type `auto` by default.

### Automatic workspace cleanup

`tim` removes old `auto` workspaces in two steps:

1. When an `auto` workspace is older than `disableAfterDays` (default: 7), tim disables it. Auto-selection does not use a disabled workspace.
2. When a workspace has been disabled for `deleteAfterDays` (default: 3), tim deletes its directory and its record.

Cleanup runs each time tim auto-selects a workspace for the current repository. You can also run it manually:

```bash
tim workspace cleanup --dry-run   # show what would change
tim workspace cleanup             # current repository
tim workspace cleanup --all       # all repositories, with the current config
```

Only `auto` workspaces are affected. Cleanup does not delete a workspace that is locked, has uncommitted changes, or contains the current directory. Cleanup does not check for unpushed commits, so push your branches before a workspace becomes due. Configure it in `tim.yml`:

```yaml
workspaceCleanup:
  enabled: true # default: true
  disableAfterDays: 7
  deleteAfterDays: 3
```

`tim workspace list` shows disabled workspaces as `Auto (Disabled)`.

When an agent runs, `tim` locks the selected workspace, materializes the plan into `.tim/plans/`, checks out or creates the plan branch, syncs edited plan data back into SQLite, and pushes actual code changes through the remote. Plan files are temporary working material; the SQLite database is the source of truth. If the plan changes elsewhere during the run, `tim` merges the two sets of changes; if they conflict, the command fails and the error gives the location of a copy of the plan file.

A plan file can omit `tasks` when it has no follow-up items. An omitted `tasks` field means an empty list.

For the full multi-workspace model, see [`docs/multi-workspace-workflow.md`](docs/multi-workspace-workflow.md).

## Run the Web UI

The web app is the preferred way to drive `tim` day to day.

Start it from this repository:

```bash
cd /path/to/llmutils
bun run dev
```

Open the Vite URL printed by the command. The app groups data by project and provides these main tabs:

- **Active** - dashboard for plans needing attention, running sessions, and ready work
- **Sessions** - live transcripts for `generate`, `agent`, `chat`, `update-docs`, and review sessions
  In agent replies, a link to a plan file (`.tim/plans/<number>.plan.md`) opens the page of that plan in the project of the session. The overseer and project agents link the plan numbers that they report.
- **Pull Requests** - PR status and review threads
- **Activity** - log of recently run jobs (agents, review guides, proofs, plan generation, PR creation, and more), each linking to its primary output (review guide, plan artifacts, PR, or plan). A job of a remote host shows the name of its host
- **Inbox** - a global toolbar bell for recent PR notifications across projects, with an unread count, popup links, and read controls; plus a full inbox page (per-project or all-project) with a button that starts a PR fix session for comments on your PRs
- **Plans** - searchable plan browser and plan detail pages
- **Settings** - sub-tabs: **Project** (name, description, archive, delete, and per-project settings such as branch prefix, project color, and sidebar visibility), **Global** (settings saved in this browser), **Projects** (active, discovered, and archived projects), and **Hosts** (remote runner hosts). The all-projects context has Settings too, without the Project sub-tab.
- **Corrections** - mistakes that repeat in code reviews, with a proposed prevention for each
- **Scheduled** - agent prompts that run on a schedule, with their run history and results

By default, the project sidebar shows the projects that you use: projects with plans, a primary workspace, or project settings, and projects that tim creates when you write a plan or run `tim init`. It does not show projects that tim only found as a side effect of a command in a directory ("discovered" projects), or archived projects. To change this, click the eye button at the bottom of the sidebar. It opens the **Projects** sub-tab of Settings (`/projects/all/settings/projects`). For each active project, select **Automatic** (show the project when it is not a discovered project), **Always show**, or **Always hide**. The same choice is also on each project's **Settings** tab. The choice is a project setting, so it syncs to other nodes like the other project settings.

To manage a project in the web interface, open its **Settings** tab. The **Project** section at the top lets you rename the project and change its description (names are unique, without regard to case), archive or unarchive it, adopt it if tim only discovered it, and delete it. An archived project is hidden from the sidebar, the project switcher, and the project shortcuts, but its pages still open by URL and CLI commands still work in it. Before a delete, tim shows the counts of the records that the delete removes and asks you to confirm. A delete removes only database records: checkouts, plan files, and project directories stay on disk. After the delete, the web interface shows the sessions of all projects. The **Projects** sub-tab lists the projects in **Active**, **Discovered** (with **Adopt** and **Delete**), and **Archived** (with **Unarchive** and **Delete**) sections.

A session that works on a pull request (for example `pr fix`, `pr fix-ci`, or `pr rebase`) has a **PR diff** button in its header. Press it, or `Alt+D`, to open or close the PR diff next to the transcript, with the review comments, also when the session is in a floating window. When the window is too narrow for both, a toggle changes between **Transcript** and **PR diff**. The diff shows the commits on GitHub, not local changes that the session did not push yet. When the PR is in a stack (for example in a `pr decide` session), the pane shows the diff of the whole stack first. Use the selector in the pane header to show the diff of one PR in the stack. The whole-stack diff is read-only: to add comments or mark files as viewed, select one PR.

On a phone, the web UI has a navigation bar at the bottom and a project switcher at the top, and a session uses the full screen. In a session, Enter adds a line, and Shift+Enter, Cmd+Enter, or Ctrl+Enter sends the message. Select a "tool calls hidden" line to show the calls of that group.

The web UI discovers running agent processes through session files in `~/.cache/tim/sessions/` and connects to each process over its embedded local WebSocket server. It also uses SSE to update the browser as sessions and PR status change.

To rename a session, click the pencil icon next to its name in Session Detail. Press Enter to save or Escape to cancel. Save an empty name to go back to the default name. The running `tim` process keeps the name, so the name stays when the web server restarts. The session list, floating windows, and command bar show the new name.

A chat that has permission can start other chats, on the server or on a different host (see [docs/session-tools.md](docs/session-tools.md)). A chat that started another one is its parent session. The session list shows a child session with an indent, directly below its parent, also when it is in a different project. The page of a child has a **Started by** link, and the page of a parent lists its children with their state. A message that came from a different session shows the name of that session. A child is a normal session: you can open it, write to it, and end it, and it continues when its parent ends. A chat that you start in the web interface does not have this permission.

When tool calls are hidden, Session Detail shows a count in place of each consecutive group.
Tool results do not add to the call count. Tim agent calls remain visible.

Session Detail also shows the live, ephemeral process tree for a headless session. It includes
nested `tim` commands and their Claude or Codex executors, with labels, state, elapsed time, and
PID when available. You can end or terminate one live executor after confirmation. A shared Codex
app-server appears as a logical Codex thread node without a PID, so End can interrupt that thread
without stopping other executors. **End Session** and **Force End** remain session-wide controls.
Process tracking is explicit and session-scoped; it does not add a PID-based control API or write
process state to the plan database.

Commands launched from the web UI are fully daemonized on macOS and Linux. They run in sessions and process groups separate from the web server and are reparented outside its process tree, so agent sessions continue through web server or PM2 restarts. Set `TIM_PATH` in the web server environment when the daemon stages should use a specific `tim` executable. A project's `timPath` config value takes precedence over `TIM_PATH` for launches from that project and is also passed to the child as `TIM_PATH`, so nested `tim` commands use the same executable.

Completed sessions are retained in memory with command-aware limits. Short-lived automation such
as review-guide comments expires quickly, while agent and chat sessions retain a longer, compacted
history. Active sessions are never automatically removed, and pruning preserves important lifecycle
messages plus the most recent output. The default global limits of 200 inactive sessions and 64 MiB
of inactive transcript data can be overridden in the global configuration:

```yaml
headless:
  sessionRetention:
    maxInactiveSessions: 200
    maxInactiveBytes: 67108864
```

For production-style local serving:

```bash
bun run web-prod
```

### WebSocket server access

The web server also has a WebSocket server on port 8123. It receives notifications (`POST /messages`) and connects browser terminals to `tim shell` sessions. By default, it listens only on `127.0.0.1`. Clients on the same machine need no configuration.

To use `tim shell` terminals in a browser on a different machine, set a listen address, then restart the web server:

```yaml
headless:
  listenAddress: 0.0.0.0
```

| Config value             | Environment variable    | Default     | Purpose                                             |
| ------------------------ | ----------------------- | ----------- | --------------------------------------------------- |
| `headless.listenAddress` | `TIM_WS_LISTEN_ADDRESS` | `127.0.0.1` | The address on which the WebSocket server listens.  |
| `headless.token`         | `TIM_WS_TOKEN`          | none        | The token that clients on other machines must send. |

An environment variable overrides the config value.

- `0.0.0.0` listens on all IPv4 interfaces. Local clients continue to work. You can also use one address, such as the Tailscale address of the machine. Then clients that connect to `localhost:8123`, such as notification scripts, cannot connect. Clients on the same machine that use the Tailscale address must send the token.
- A client that does not connect from a loopback address must send `Authorization: Bearer <token>`. If you do not set a token, the server rejects these clients.
- A request with a `Forwarded` or `X-Forwarded-For` header is not local, because a proxy on the same machine (for example, `tailscale serve`) adds it for remote clients.
- Browser terminals do not use the token. The web interface gets a ticket for each terminal connection. The ticket works one time and expires after 30 seconds.
- If you open the web interface over HTTPS, the browser terminal uses `wss` on the same host name and WebSocket port. This server has no TLS, so a TLS proxy must serve that port.
- Keep the token in `TIM_WS_TOKEN` or in a config file that you do not commit, such as the global config file.

**Warning:** The web interface has no login. Each person who can open it can get a ticket and use your terminals. Protect the port of the web interface separately, for example with a firewall or Tailscale access rules.

`TIM_WS_BEARER_TOKEN` is a different setting. It protects the embedded server of each agent, and the web interface does not show sessions that use it.

### Remote runners and hosts

Another machine, such as a laptop, can connect to the web server as a host. The machine runs `tim runner`, which opens one outbound WebSocket to the server. The machine needs no open port. The **Hosts** sub-tab of **Settings** shows each host as online, offline, revoked, or never connected, with the projects and workspaces that the host reports.

1. On the server, register the host: `tim host add laptop --host-id laptop`, or use **Settings → Hosts → Add host**. The token is shown one time.
2. On the laptop, run the printed `tim runner configure --server ... --host-id ... --token ...` command.
3. On the laptop, run `tim runner`. It reconnects automatically after sleep or a network loss.

If the runner starts as a service, set its `PATH` to include the tools that workspace setup uses. See [Run the runner as a service](docs/runner.md#run-the-runner-as-a-service).

On a Mac whose runner service uses `dist/tim` of a checkout, run `scripts/update-local-runner.sh` to rebuild tim and restart the runner.

**Runner builds of managed machines.** The server builds the tim CLI for them from its own sources. Build the web app from a clean git checkout, and keep that checkout on the server. See [Runner build and installation](docs/runner.md#runner-build-and-installation).

**Run work on a host.** The plan and PR pages of the web interface have a **Host** field. Generate, Run Agent, review, proof, and the other actions start on the selected host. The development host of the plan, or else a matching tag rule, or else the host policy, sets the default (see [Manage Projects](#manage-projects)). A choice in this field does not change the host of queued runs. Code moves between hosts only through `origin`. When a host does not answer a launch, the page shows it as unknown and blocks a second run. Check the host, then use **Clear launch**. See [`docs/runner.md`](docs/runner.md#plan-and-pr-actions).

A limit: an agent shell tool with a timeout shorter than five minutes can stop a `tim` command on a host while it still tries a plan write. The change is then not confirmed. Check the plan before a new try.

With the runner config, all plan commands on the laptop use the plans of the server, also when `tim runner` does not run. Each command first gets the current plans, and each change goes to the server.

- **The first connection replaces the local plan data of the laptop** with the data of the server. Local plans that are not on the server are deleted, without a backup or a question.
- When the server is not available, commands that only read use the local copy and show a warning with the time of the last refresh. A plan change tries for up to five minutes and then fails, without a local change. Before the first complete refresh, all plan commands stop with an error.
- The jobs of commands on the laptop also show on the **Activity** tab of the server, with the name of the host. When the laptop is offline, a running job stays "Running" with a note. When the server is not available at the end of a command, tim shows a warning, saves the result on the laptop, and sends it later. When a command is killed, `tim runner` reports its job as failed.
- Proof commands on the laptop get the newest proof run and manual checks from the server before they use them. This includes failures accepted in the web interface. If the server is not available, tim warns and uses the local proof data.
- `tim runner refresh --full` gets all plans again. Normally, this is not necessary.
- Commands that use data of the server only, such as `tim host` and `tim correct`, stop with an error on the laptop. Run them on the server.

See [`docs/runner.md`](docs/runner.md#plan-data-on-a-remote-host) for the details.

**GitHub access of managed machines.** Git, `gh`, and tim on a managed machine get short-lived GitHub App tokens for the repository of the project from the server. The App private key stays on the server, and no personal token is used. See [GitHub access](docs/runner.md#github-access).

**Managed machines.** tim can create a machine at a provider (Sprites 2) for one piece of work, and keep it for the next. See [Managed machines](#managed-machines) below and [`docs/runner.md`](docs/runner.md#managed-machines).

Sessions on a runner host show in the web interface of the server. A session that you start by hand on the laptop shows in the session list with a host badge. Prompt answers, user input, end, force end, and `tim shell` terminals work as for local sessions. When the runner disconnects, its sessions show as "host offline" and keep their transcripts. When the runner connects again, each session replays its full history without duplicates.

The runner path always needs the host token. A host token gives no access to the other paths. A revoked token or an incompatible version stops the runner with a clear error and exit code 78. See [`docs/runner.md`](docs/runner.md) for the Tailscale setup, the host commands, and launchd and systemd service examples.

### Managed machines

A managed machine is a machine that the tim server creates at a provider, uses as a [runner host](#remote-runners-and-hosts), puts to sleep, and deletes. The only provider is Sprites 2. **The provider bills these machines.**

**Setup.** Put this in the global config of the server (`~/.config/tim/config.yml`), and restart the web server. tim ignores `managedMachines` in a repository config and in `tim.local.yml`.

```yaml
managedMachines:
  provider: sprites
  runnerUrl: ws://server.example.ts.net:8123 # The URL that machines use to reach the server
  tailscale:
    clientId: my-oauth-client-id
    clientSecret: { file: /home/me/.config/tim/tailscale-secret }
    tag: tag:tim-runner
  providers:
    sprites:
      organization: my-org
      token: { env: SPRITES_TOKEN }
      # The defaults:
      # idleMinutes: 5
      # sleepRetentionHours: 24
      # maxActiveMachines: 3
  agents:
    claudeCode:
      oauthToken: { file: /home/me/.config/tim/claude-token } # or apiKey
    codex:
      apiKey: { env: OPENAI_API_KEY } # or authFile: /absolute/path/auth.json
  environment: # More variables for sessions and the setup script
    NPM_TOKEN: { env: NPM_TOKEN }
  files: # More files to copy to each machine
    - source: /home/me/.config/tim/managed-npmrc
      target: ~/.npmrc
```

The server also needs a [GitHub App](docs/runner.md#github-access) for the repositories, and [Tailscale](docs/runner.md#tailnet-and-runner-enrollment). A project config can set a setup script for new machines: `managedMachineSetupScript: scripts/machine-setup.sh`.

**Choose Sprites 2.** Select it in the host policy on the project settings page, or run `tim project host-policy <project> default --provider sprites` (`required` permits no other target). You can also choose it for one launch in the **Host** field.

**Supported work:** project chats and pull request chats, Generate, Run Agent, Review, and Generate Proof. Other work, including plan chats, directory chats, scheduled tasks, and automatic plan execution, runs only on the server or a runner host.

**Limits and cost.** A launch can create a machine. After its work is delivered, the machine stays awake for `idleMinutes`, then sleeps for up to `sleepRetentionHours`, then tim deletes it. At most `maxActiveMachines` are active, and more launches wait in a queue that you can cancel. tim never deletes a machine with work that is not delivered, so such a machine can stay until you act.

**Trust.** Sessions on a managed machine get all tool permissions. The machine gets the agent credentials, the `environment` variables, and the `files` that the global config names, and short-lived GitHub App tokens for the repository of the project. It gets no personal GitHub token and no provider token.

**Recovery.** **Settings → Hosts** shows the machines, the queue, and recent failures. It has **Retry delivery** and **Retry cleanup** where they are safe. See [delivery](docs/runner.md#delivery), [status, cancel, and retry](docs/runner.md#status-cancel-and-retry), and [a machine that needs attention](docs/runner.md#a-machine-that-needs-attention).

### Overseer agent

For a guide to both roles, their defaults, limits, recovery, and troubleshooting, see [`docs/overseer.md`](docs/overseer.md). Press Alt+Shift+O to open the Overseer from any page. The sessions list hides Overseer and project agent sessions by default; select **Show Agents** to see them. The **Agents** subtab of the Sessions tab lists the Overseer and all enabled project agents with their conversations. Alt+Shift+G opens it, and Alt+Shift+S opens the sessions list.

The web server can run a long-lived Codex or Claude conversation, the overseer, which works outside any project and manages sessions. It can read, message, and stop the chat sessions of all projects. It can send a request to a [project agent](docs/agent-conversations.md#delegation), which gives one reply to the conversation that asked, and it can read the notes of the project agents. The permission checks cover only the tim tools: the shell commands of an agent have the permissions of the server account (see [session tools](docs/session-tools.md#authorization)). Open **Overseer** in the header (`/overseer`) to talk to it. No project is necessary. The overseer starts when it gets a message, stops after 30 idle minutes, and resumes the same thread later, also after a server restart. The history stays in the database. Beside each agent conversation, a [related work list](docs/agent-conversations.md#related-work) shows the sessions and actions that it started, with their state, result, and link. If the overseer cannot resume, the page shows the error and you can start a new conversation. The earlier conversations stay readable.

The overseer and project agents can also search, read, create, and edit tim plans, and list the ready ones. A project agent uses only the plans of its project. An agent can propose to delete a plan, but tim deletes it only after you approve it on the card in the conversation. See [plan tools](docs/session-tools.md#plan-tools). An agent can also propose to merge a pull request or to turn on its auto-merge. The card shows every affected PR and head, and nothing happens without your approval. See [PR merges and auto-merge](docs/session-tools.md#pr-merges-and-auto-merge). In a trunk-based project, an agent can merge completed plans to `main` with `tim merge`, after you approve the card. See [plan merges](docs/session-tools.md#plan-merges). When you ask an agent to queue a plan, it queues the plan as simple at once, without a generate step.

The agents can also list the inbox work, including open Boardflow items, and read the results of scheduled tasks. After an agent handles an item, it marks it as read or acknowledges it in Boardflow. Items that need your decision stay open. See [inbox and scheduled tasks](docs/session-tools.md#inbox-and-scheduled-tasks).

Reports about sessions you start include the tim command and available plan and pull request details. Completion reports include the last completed turn's result when available. See [agent events](docs/agent-conversations.md#events).

The agents can also start **Generate**, **Run Agent**, **Generate Proof**, and **Review** for plans, with the same host policy and checks as the plan page, and follow each launch to its result. More than three starts in one turn need your approval on a card. See [plan actions](docs/session-tools.md#plan-actions).

The agents can also report the status of a pull request (checks, reviews, unresolved threads, and merge state), and start a review fix or CI fix that you ask for, with the same checks as the PR page. See [PR status and PR actions](docs/session-tools.md#pr-status-and-pr-actions).

The overseer can also list, create, change, and delete projects, and list, add, revoke, and remove runner hosts. A project deletion and a host revocation or removal need your approval on a card. The overseer never sees an enrollment token: after it adds a host, select **New token** on the Hosts page. See [project and host tools](docs/session-tools.md#project-and-host-tools).

When the agent of a `tim agent` run is stuck, it runs `tim request-help --input "<question>"` and waits, instead of an immediate failure. The project agent, or else the overseer, gets the question. It answers, or it asks you first. You can also answer on the page of the session. Without an answer in four hours (`--timeout <minutes>`), the run reports the failure. See [help requests](docs/agent-conversations.md#help-requests).

When an agent reports an event, a dot shows on **Overseer**, or on the **Agents** subtab and the project in the sidebar, until you read the conversation. With browser notification permission, you also get one alert for each report. You can turn these alerts off for each browser. See [unread reports](docs/agent-conversations.md#unread-reports).

The overseer keeps durable facts, such as your preferences and decisions, as Markdown notes on the server machine: one file for each fact and the index `MEMORY.md`. Each new process of a conversation gets the current index, and you can read or edit the files. By default they are in `~/.config/tim/agents/overseer/memory`. To use a different directory for the overseer, set it in the global config and restart the web server. The notes are then in its `memory` subdirectory, and tim does not move the earlier notes:

```yaml
overseer:
  directory: ~/notes/overseer
```

See [memory](docs/agent-conversations.md#memory).

The overseer and project agents can also start up to three read-only research subagents. Each one sends its result to the conversation that asked, without a new session. See [research](docs/agent-conversations.md#research).

You can give the overseer your own instructions, for example about how to report or what to delegate. Open the button next to **New conversation** on the Overseer page, edit **Instructions for the agent**, and save. tim stores them in `INSTRUCTIONS.md` in the agent directory, beside `memory`. A change applies when the next agent process starts, for example with a new conversation. The instructions give no tool permissions. See [instructions](docs/agent-conversations.md#instructions).

Select **New conversation** to start a task conversation beside the main one. Each conversation has its own history, provider thread, and process, and you can switch between them while the agent works.

New conversations use Codex unless you save a different default. The button next to **New conversation** selects the agent (Codex or Claude) and model of one conversation, or saves them as the default. A conversation keeps its agent and model. Claude has no OS sandbox like Codex, so its permission rules are the protection. Claude also deletes old transcripts (`cleanupPeriodDays`), after which such a conversation cannot resume. See [`docs/agent-conversations.md`](docs/agent-conversations.md).

### Approvals

An agent can start at most three sessions in one turn without your approval. For more, it must propose them, and the conversation shows a card with each session, its project, host, agent, and prompt. Nothing starts before you select **Approve**. After **Reject**, nothing starts. A message in the chat does not approve a card. The card stays after a reload or a server restart, and each decision works one time. See [approvals](docs/agent-conversations.md#approvals).

### Project agents

Each project can have its own agent. It is on by default for a new project (see [Create a Project](#create-a-project)). For other projects, enable it in **Settings** of the project. The agent gets an **Agent** tab with the same conversation view and instructions editor as the overseer. Its session tools show only its project. It runs on the web server: in the primary workspace of the project when the server has one, or else in its own directory. Its memory and instructions are in `~/.config/tim/agents/projects/<project UUID>`, never in the checkout.

The settings have the default agent and model, and the event categories of the agent. The agents get [reports about events](docs/agent-conversations.md#events): the results and prompts of sessions and actions, PR changes (ready to merge, reviews and requested changes, merge conflicts, CI failures and recoveries), Boardflow and other inbox items, scheduled task results, proposals, and `tim correct` reports. A sleeping agent wakes up for a report. An event of a project goes to its agent when the agent is enabled, and otherwise to the overseer. You select the categories of the overseer on its page. An event of a category that its agent does not select gives no report. A project agent can escalate an important event to the overseer. A report never answers a prompt. From a report about something that the agent did not start, an agent can start at most one PR fix or CI fix (or delegate one request) without a message from you. It does not do this when the shepherd bot, draft preparation, or other work already owns the PR. When you disable the agent, its processes stop, also during a turn. Its history, notes, and instructions stay, and other sessions that it started continue. See [project agents](docs/agent-conversations.md#project-agents).

## Session windows

Select **Chat** on a plan, **Chat with plan** on a plan review guide, or **Chat with PR** on a PR or its review guide, to open a chat in a floating window. The window title includes the plan number or PR number, so minimized chats are easy to identify. Select **Open in window** in any session to display it above the current page. When the focus is in a floating window, press `Ctrl+W` (`Cmd+W` on macOS) to close it or `Ctrl+M` (`Cmd+M`) to minimize it. Closing the window does not end the session. In a normal browser tab, the browser keeps `Ctrl+W` and closes the tab, so `Ctrl+W` works only in the installed app.

Drag the title bar to move the window. Drag the lower-right corner to resize it. You can also focus either control and use the arrow keys. Minimize a window to the bar at the bottom of the screen, then select it to restore it. Windows stay open when you navigate to another page, and drafts stay in place when you minimize them. Closing a window leaves its session running. Window positions are kept until you reload the page.

PR chat offers Claude Code and Codex CLI. It starts with the PR URL and tells the agent to wait for your first question before reading the PR, its stored review guide, or anything else. After that, the agent may consult the PR or review guide when the question needs that context, but it does not need to read them for every question. Plan chat uses the same wait-before-inspection behavior. If a session is already running for that target, the button opens that session.

## Core Web UI Workflow

The main workflow is:

1. **Create or Import an issue**

   Open the project, go to **Plans**, and either click **New Plan** to fill in a plan's title, goal, details, priority, status, tags, and parent/base/dependency relationships directly, or click **Import Issue** to pull one in from a tracker. For import, paste a Linear issue ID such as `TEAM-123`, a Linear URL, a GitHub issue URL, a Boardflow issue URL, or another identifier supported by the configured tracker. Both actions are available only for a concrete project, not the **All Projects** view. To edit an existing plan's metadata later, open it and click the **Edit** button in the plan detail header — this reuses the same form to update those fields.

   If the project config sets `tags.allowed`, type in **Tags** to filter the list and select a tag. Each selected tag has a badge with a remove button. With no allowlist, enter tags separated by commas.

   You can also create a plan using `tim add` in the CLI.

2. **Select issue content**

   The import wizard fetches the issue and lets you choose the issue body, comments, and, for Linear, subissues. Import creates a stub plan with the issue context but no implementation guide yet.

3. **Generate the plan**

   On the plan detail page, click **Generate**. This starts an interactive planning session. The agent asks clarifying questions, researches context, and updates the plan. After the questions, the agent writes a short summary of what it will implement and iterates on it until you approve it, before it proposes a plan split. Answer prompts in the **Sessions** tab.

   For Linear-linked plans, generation can include native Linear Documents attached to the issue or its project. tim lists the available documents with all selected by default, downloads the selected markdown into the transient, git-excluded `.tim/issue-docs/<planId>/` cache, and references those files in the generate prompt. Non-interactive generation includes all discovered documents automatically. Only Linear Documents with markdown content are included; external-link attachments are not downloaded.

   When the plan is linked to an issue (GitHub, Linear, or Boardflow), the agent posts the final implementation plan as a comment on that issue as its last step. If the plan was split, the comment describes all child plans.

   Click **End Session** when the plan has the right structure. The agent marks the plan planned at the end. To check a planned plan against the current code later, select **Re-plan** in the Actions menu.

4. **Run the agent**

   Click **Run Agent**. The agent implements the whole plan from its details in a locked workspace, runs verification and review steps, and may add follow-up items if review finds issues. It marks each follow-up item done when it addresses it, and runs `tim mark-complete` when the work is complete. The live transcript appears in **Sessions**. The plan pane shows the plan and its follow-up items, and plan and session rows show an "N open follow-ups" badge while items are open.

5. **Review the result**

   Completed implementation work usually lands in `needs_review`. Review the generated summary, review issues, linked PR status, and any unresolved PR review threads. Convert review issues or PR threads into follow-up items when more work is needed.

6. **Finish**

   Use **Finish** on a `needs_review` plan with no open follow-up items to run any configured documentation or lessons-learned finalization and then move the plan to `done`. A plan with open follow-up items cannot be finished; adding a follow-up item to a completed plan moves it back to `in_progress`. An epic with no open follow-up items can be finished directly in any status. `tim finish` uses the same rules; run `tim mark-complete <id>` first when the plan is still `in_progress`. Under the hood this launches `tim update-docs` when executor work is needed; if no executor work is needed, the web UI can mark it done immediately.

The **Active** tab is the fastest place to work once a project is set up. It surfaces plans waiting for input, completed agents that need review, actionable PRs, running sessions, and ready plans with inline **Run Agent** controls.

## PR and Review Workflows

`tim` can cache PR status, show CI/review state in the web UI, and help process review feedback.

On a [remote host](docs/runner.md#plan-data-on-a-remote-host), PR links and recorded fix decisions are shared with the server. Thus a fix session on a host does not handle feedback again that a session on the server handled, and `tim pr decide` also shows the decisions from the server. If the server is not available when tim creates or splits a PR, the PR stays on GitHub, and tim shows the `tim pr link` commands to run later. See [PR links and fix items](docs/runner.md#pr-links-and-fix-items).

When the plan branch is behind its PR base, PR creation rebases it onto the remote base. If the rebase has conflicts, tim starts an agent to resolve them and checks the result before it creates the PR.

Before `tim pr create` or the `tim agent` auto-create step makes a new PR, tim squashes the plan branch into one commit. Uncommitted changes go into that commit. The commit message is the plan title, followed by a list of the original commit subjects. If the branch is already on `origin`, tim pushes the squashed commit with a force-with-lease push. Tim does not squash when a PR already exists for the branch, because reviewers use the commit history after that. Tim also does not squash when the branch has fewer than two commits, when its history contains merges, when the workspace is not on the plan branch, or when the base plan branch is gone from `origin` (usually because its PR merged, so the branch can still contain its commits). If the squash fails, tim restores the branch and creates the PR with the original commits.

Useful web actions:

- Link or view PR status from a plan detail page.
- Use **Full Refresh from GitHub API** when webhook data is missing or stale.
- Expand unresolved PR review threads and reply, resolve, or convert them to follow-up items.
- Use **Fix Unresolved** to spawn an unattended `tim pr fix` session for review thread cleanup. The session does not ask you questions. It leaves the threads that need your decision unresolved, and the **Decisions** section of the Shepherd page shows them.
- Use **Address Requested Changes** to spawn an unattended `tim pr fix` session when a reviewer still requests changes on your own open PR but no review thread is unresolved. The session uses the resolved threads and the reviews to find what is left. The shepherd bot never starts this session by itself, because the PR can stay in this state until the reviewer reviews it again.
- Use **Fix CI** to spawn `tim pr fix-ci` when the required checks of your own PR fail. The button is in the Check Runs section of the PR detail page and in the plan detail page's PR section; it is hidden for PRs you did not author and for PRs whose required checks pass.
- Use **Fix Conflicts** to spawn `tim pr rebase` when an open PR has merge conflicts with its base branch. The button is in the action row of the PR detail page. PR lists and dashboard cards show a **Conflicts** badge for these PRs.
- Use the **Review** menu on the PR detail page to do several review actions in one step. It can mark a draft PR ready for review (checked by default for your own draft PRs), add the `tim-review` label, and request reviews from one or more people. tim marks the PR ready before it requests reviewers. The menu closes when you submit and the requests run in the background, so you can go to another PR and use the menu again at once. A toast shows the result of each request, and the PR data updates without a page reload. When the PR is part of a stack, the menu lists the other open PRs in the stack under **Also apply to stack PRs** (with an **All** button). Select them to do the same actions on each of those PRs. Each PR gets only the actions that apply to it: tim marks only draft PRs ready, does not add the `tim-review` label again, and does not request a person who is already a reviewer or the author of that PR. If a PR fails, the toast shows which PR and why. For your own ready PRs, the menu also has **Convert to draft**. The people list stays open while you select people. It shows recent reviewers in the repository first (from the local cache), then everyone who can be assigned in the repository (from the GitHub API, cached for 10 minutes). Each group is sorted alphabetically. You can also type a username that is not in the lists. The PR author, current requested reviewers, and bots are not shown. This menu needs `GITHUB_TOKEN`.
- The PR detail page shows the PR description and, when tim posted one, the review guide comment. tim stores both from the `pull_request` and `issue_comment` webhooks and when it refreshes the PR from GitHub.
- When a PR is in a stack, use the stack button next to its title to open another PR in the stack.
- Use the **Diff** tab on the PR detail page to read the full diff of any PR. A review guide is not necessary. Review comments show in the diff on the lines they are about. Use the arrow buttons or the `n` and `p` keys to go from comment to comment, and use **My comments** and **Hide resolved** to filter them. The comment list on the right starts closed; **Comments** opens and closes it, and **My comments** also opens it. Press `Alt+D` to change between **Overview** and **Diff**, and `Ctrl+\` to collapse or expand the PR list on the left. For a comment on code that changed later, tim finds the related place in the current code and also shows the original code. Mark files as **Viewed** to close them and go to the next file; the mark goes away when the file changes. tim reads the diff from your local clone and does not change the working copy. If there is no local clone, it uses the GitHub API.
- To review a PR on the **Diff** tab, click the `+` button next to a line number, or drag it across lines, and write a comment. Comments stay local, with the label **Not sent**, and you can edit or delete them. **Submit review** sends them to GitHub as one review: comment, approve, or request changes. Press Alt+1, Alt+2, or Alt+3 to choose one of these (the number alone also works outside the text field) and see a preview before you submit. If the PR gets new commits first, your unsent comments stay with the version where you wrote them, and the tab has a button to go back to it.
- Open stored PR review guides from project PR pages when standalone review has been run. On a PR detail page, select **Generate Full Guide** for a full review, or **Generate Guide Only** to skip issue extraction (`tim pr review-guide --guide-only`).
- **Generate Full Guide** from the plan detail page to run a plan-only review (no PR required), or **Generate Guide Only** to skip issue extraction and only generate the guide; past review guides for the plan are listed with status badges and link to a viewer route.
- Use **Project Settings → Virtualize Review Guide Diffs** to enable or disable lazy mounting of review-guide diff blocks. This preference is saved in the current browser only.

Useful CLI commands:

```bash
tim pr status 123
tim pr refresh                         # Fetch all open PR statuses for the current repo
tim pr refresh all                     # Fetch all open PR statuses for every registered repo
tim pr link 123 https://github.com/owner/repo/pull/456
tim pr review-guide https://github.com/owner/repo/pull/456
tim pr review-guide-comment https://github.com/owner/repo/pull/456   # Concise guide posted as a PR comment
tim pr review-guide-comment 456 --dry-run                            # Print the guide without posting it
tim pr upload-artifacts 123                                           # Post/update a PR comment with plan artifacts
tim pr upload-artifacts 123 --pr 456                                  # Target one PR instead of all open linked PRs
tim subagent reviewer 123 --print --output-file review.json          # Orchestrator-compatible review entry point
tim subagent advisor 123 --input "Should the queue be split?"        # Optional read-only consultation (see below)
tim review 123                                      # Review a plan's work
tim review 123 --since abc1234                      # Review changes since an exact commit
tim review 123 --base feature/parent                # Review a branch stacked on another branch
tim review 123 --structural-only                     # Run the post-convergence structural pass
tim review 123 --no-remediation-plan                 # Skip the advisor remediation plan for this review
tim review 123 --include-structural                  # Combine ordinary and structural review
tim review --current                                # Review the current worktree, no plan required
tim review --branch feature/my-branch --base main   # Review an explicit branch in a prepared workspace
tim review --pr 456                                 # Review an explicit PR (current repo only)
tim autoreview 123                                  # Interactive review/fix loop for a plan
tim autoreview --current                            # Interactive review/fix loop for the current worktree
tim autoreview --branch feature/my-branch --base main # Interactive review/fix loop in a managed workspace
tim autoreview --pr 456 --executor claude-code --model sonnet --effort high --dry-run # Print the generated prompt
tim review-guide generate 123                       # Plan-only review guide (no PR required)
tim review-guide generate 123 --auto-workspace
tim review-guide generate 123 --guide-only          # Generate the guide without issue extraction
tim review-guide list-issues 123                    # Latest guide for plan, plus linked PR guides
tim review-guide list-issues feature/my-branch      # Resolve by plan or PR branch
tim review-guide resolve-issue 42 123
tim review-guide diffview 123                        # Export the stored guide as diffview JSON
tim review-guide diffview                            # Resolve the current branch's guide
tim review-guide diffview 123 -o out/guide.json      # Write to a custom path
tim review-issues list 123                          # Saved plan review issues from prior reviews
tim review 123 --issues                             # Prompt to act on saved review issues
tim review-issues resolve 123 1 3                   # Mark saved plan review issues resolved
tim review-issues reject 123 --from-review review.json --issue 1 --reason "Intentional behavior"
tim review-issues reject 123 --content "Finding details" --file src/example.ts --line 42 --reason "Not applicable"
tim review-issues clear 123                           # Clear open saved review issues
tim review-issues clear 123 --all                     # Clear all saved review issues, including rejected entries
tim pr fix 123 --auto-workspace --executor codex-cli --model gpt-5-codex --effort high
tim pr fix --pr 456 --auto-workspace                 # Fix review threads on a PR with no linked plan
tim pr decide 456 --auto-workspace                   # Decide the open review items of a PR and the PRs below it
tim pr decide 456 --message "Use option A"            # Give the decision at the start, so that the agent does not ask for it
tim pr fix-ci --pr 456 --auto-workspace              # Diagnose and fix the failing CI checks of a PR
tim pr rebase --pr 456 --auto-workspace              # Rebase a PR onto its base branch and resolve conflicts
tim pr comment https://github.com/owner/repo/pull/456 "Fixed the related feedback"
tim rebase 123 --auto-workspace
tim merge 123 --auto-workspace                        # Trunk-based projects: merge a completed plan (and its stack, or all children of an epic) to main
```

`tim merge <planId>` merges a completed plan directly to the trunk branch. It is available only in projects with `developmentWorkflow: trunk-based`, for plans with the status `needs_review`, `reviewed`, or `done`. The command squashes the plan branch into one commit, rebases it onto the latest trunk on `origin`, and pushes it as the new trunk. It never uses a force push for trunk. If there are conflicts, an agent resolves them (`--executor` and `--model` select the agent). If trunk moves during the push, tim rebases and pushes again, up to 3 times. Then tim sets the plan to `done` and deletes the plan branch locally and on `origin`.

When the plan is stacked on other plans (`basePlan`), tim also merges the plans below it whose branches are still on `origin`. It merges them one at a time from the bottom of the stack, and each plan becomes one commit on trunk. All the plans in the stack must have the status `needs_review`, `reviewed`, or `done`.

`tim merge <epicId>` merges all child plans of an epic, through all levels, and their stacks. Each child plan must have the status `needs_review`, `reviewed`, or `done`. tim ignores cancelled and deferred plans, and done plans whose branch is no longer on `origin`. Plans merge after their base plans and after the plans that they depend on.

If the merge fails before the push, tim restores the plan branch and does not change the plan status. Then you can run the command again. When several plans merge and one of them fails, the plans before it stay merged, and the next run continues with the rest. tim refuses to merge if the checkout has uncommitted changes, if the local trunk has commits that are not on `origin`, or if the plan is stacked on a branch that is not merged yet and is not a plan. Merge that branch first in that case. In the web UI, use **Merge to Main** on the plan detail page or on a plan that needs review. On an epic whose child plans are all complete, use **Merge All to Main**.

When no review thread is unresolved but a reviewer's latest review still requests changes, `tim pr fix` does not stop. It gives the agent the resolved threads that those reviewers took part in (up to 40, most recent first), together with the review summaries and conversation comments. The agent verifies whether each request is really done, fixes what is left, and tells you when nothing is left. In an interactive session, it also recommends a new review request.

`tim review [planId]` reviews the plan against its goal, details, acceptance criteria, acceptance scenarios, and open follow-up items. It can also run **without a plan** against three planless targets: `--current` reviews the current worktree in place (no branch switch, no workspace), `--branch <branch>` prepares a managed workspace on the requested branch (your current checkout is left untouched), and `--pr <pr-url-or-number>` prepares the head branch of a PR that belongs to the current repository. With no arguments, `tim review` first tries the existing branch-name plan auto-selection (for branches named like `123-*`), and falls back to a current-worktree planless review when no plan can be inferred — it never auto-selects a linked PR. Planless reviews are ephemeral: they save no issues, write no plan metadata, and skip plan status/notification updates, so plan-owned options such as `--save-issues`, `--structural-only`, `--include-structural`, and `--create-cleanup-plan` are rejected up front. Use `--base <branch>` to review a branch stacked on another named branch, or `--since <commit>` to select an exact stateless diff start.

Ordinary plan-backed reviews are intentionally stateless, so the caller chooses the scope of each pass. The orchestrator prompts use a three-tier rule: the first review covers the complete plan scope, intermediate fix-verification reviews narrow to the diff with `--since <commit>`, and the review that ends the loop covers the complete plan scope again. The loop stops when a complete review produces no new blocking findings, where `critical` and `major` are blocking and `minor` and `info` are not. See `docs/review-iteration-policy.md` for the full policy, the severity rubric, and the four-review bound.

Plan reviews include the current plan and summarize parent and completed child plans. The reviewer can use `tim show <planId> --full` to read a related plan. When `--since` and nonempty `--input` or `--input-file` are both present, the reviewer uses that input as the fix-verification assignment and can read the current plan when needed. Without that input, the review keeps the full current plan context.

`tim subagent implementer|tester|tdd-tests|advisor <planId>` accepts `--difficulty low|high`. The default is `high`. Use `low` for easy, routine, or tightly scoped work that needs little reasoning. The orchestrator receives the same guidance. The reviewer command uses the separate review workflow and does not accept this option.

Set optional models for each difficulty under each role (`implementer`, `tester`, `tddTests`, or `advisor`):

```yaml
subagents:
  implementer:
    model:
      codex: your-usual-model
    modelByDifficulty:
      low:
        codex: your-fast-model
        claude: your-fast-claude-model
      high:
        codex: your-strong-model
```

Model selection uses `--model` first, then the selected difficulty and executor, then the role's existing `model` setting, then the legacy Claude setting or provider default. A missing difficulty override keeps the existing fallback behavior. Difficulty does not change the executor.

Recurrence judgment belongs to the orchestrator rather than `tim review`: it compares successive findings by underlying cause, distinguishes incomplete fixes from newly exposed issues and regressions, and writes a consolidation proposal when one review reports the same defect class at several locations. After the ordinary full-plan review loop is clear, run `--structural-only` exactly once to execute only the Codex structural prompt and address high-confidence code-layout, ownership, duplication, and structural smells. `--include-structural` remains available for callers that explicitly want both reviewers in one invocation.

When an [advisor subagent](#advisor-subagent) is configured, a plan-backed `tim review` that reports at least one blocking finding consults it to turn the findings into a remediation plan before anything is fixed, so a fix lands at the root cause instead of literally at the reported line. The plan is attached to the review result: an `Advisor Remediation Plan` section in markdown and terminal output, and a `remediationPlan` field in JSON output, so it reaches `--output-file` and the saved review history along with the findings. A failed consultation is a warning, not a failed review. Use `--remediation-plan` to force the consultation even when nothing blocking was found, and `--no-remediation-plan` (or `review.remediationPlan: false` in config) to turn it off. Planless reviews do not generate one; the orchestrator is told to consult the advisor itself for the reviews it performs.

A successful plan-backed `--structural-only` review records the time on the plan as `structuralReviewAt`, so the "run it once" rule survives across separate orchestrator processes and workspaces. When the marker is set, `tim agent` omits the structural pass and post-structural validation review from the orchestrator prompt and skips the simplify pass. The completion review still runs in either marker state, but only blocking (`critical`/`major`) findings become follow-up items; non-blocking (`minor`/`info`) findings are saved as review issues for human triage instead of re-entering the agent loop. That split applies to the interactive "append as plan tasks" action; a non-interactive completion review appends nothing and saves every finding. Adding a substantive follow-up item clears the marker; see `tim follow-up add --review` below and `docs/review-iteration-policy.md` for the full lifecycle.

`tim autoreview [planId]` launches an interactive, terminal-attached agent session like `tim chat`, seeded with an orchestrator prompt that drives a review -> ask -> fix -> commit -> full re-review loop. With a plan ID, it runs one structural-only review after all ordinary findings have been fixed or skipped. Without a plan, use `--current`, `--branch <branch>`, or `--pr <pr-url-or-number>` to review the current worktree, a branch, or a PR, with `--base <base>` available for planless diffs. Plan-backed, branch, and PR targets run in managed workspaces by default, while `--current` stays in place unless you pass `--workspace`, `--auto-workspace`, or `--new-workspace`. Use `-x/--executor`, `-m/--model`, and `--effort` to choose the agent settings, with `autoreview.executor`, `autoreview.model`, and `autoreview.effort` as config defaults. Use `--non-interactive` or `--no-terminal-input` to adjust terminal interaction, `--headless-adapter` to force the headless session wrapper when tunnel forwarding is active, and `--dry-run` to print the generated orchestrator prompt without launching the agent. During the session, the agent remembers issues you skip and does not re-raise them, commits each round of selected fixes with the repository VCS, and stops when you are done or no un-skipped issues remain.

In the web UI, select **Autoreview** beside a PR in a plan’s linked PR list, or on the PR detail page. This reviews that PR branch against its base, including when the plan has multiple stacked PRs.

When the target has a resolvable GitHub PR — a plan-backed target whose plan links a PR, an explicit `--pr` target, or a `--current`/`--branch` target whose head branch matches an open PR — the orchestrator prompt gains a **PR Review Trail** section so the in-terminal review-and-fix loop is mirrored onto the PR as a durable, auditable record. For each issue you act on, the agent opens a review thread anchored at the referenced diff location (un-anchorable issues go in the review body), immediately replies-and-resolves issues you choose to ignore (with your stated reasoning), and after the fixes are committed replies to and resolves the threads it addressed. The agent is encouraged to perform these GitHub mechanics (`gh api` reviews, replies, and `resolveReviewThread`) in a subagent and to degrade gracefully — continuing the local loop and reporting the trail step as skipped — when `gh`/`GITHUB_TOKEN` auth is unavailable. Targets with no resolvable PR keep the original prompt with no PR Review Trail section.

`tim review-guide generate <planId>` generates a review guide for a plan that does not yet have an associated PR. It reuses the same pipeline as `tim pr review-guide` and stores results in the `review` table, keyed by the plan's UUID instead of a PR URL. With `--auto-workspace`, it routes through the managed workspace and reviews the latest committed state; without it, it runs in the current working tree and includes uncommitted changes in the diff.

On a [remote host](docs/runner.md#results-of-a-remote-host), `tim pr review-guide` and `tim review-guide generate` also send the complete guide to the server, so it shows in the web interface there. If the server is not available, tim shows a warning, keeps the guide on the host, and sends it later.

Configure `reviewGuide.guideModel` and `reviewGuide.issuesModel` independently when the final guide and issue-extraction passes should use different models. Configure `reviewGuide.structuralModel.codex` separately when the Codex structural simplification pass should use a different model; it falls back to `issuesModel.codex`, then the older `reviewGuide.model.codex` setting. The older `reviewGuide.model` setting remains the fallback for the other passes.
For the regular `tim review` command, configure its structural pass with `review.structuralModel.codex`; it falls back to the normal review model.

```yaml
reviewGuide:
  guideModel:
    codex: gpt-6.2-sol:high
  issuesModel:
    codex: gpt-6-terra:medium
```

`tim review-guide list-issues <planId|branch|prUrl>` finds the latest stored review guide for the resolved plan or PR and includes linked guides from the other object when a plan is linked to a PR or a PR is linked to a plan. By default it shows unresolved actionable issues; use `--all` to include resolved issues. `tim review-guide resolve-issue <issueId> [planId|branch|prUrl]` marks an issue resolved, and the optional target validates that the issue belongs to the latest review guide. On a [remote host](docs/runner.md#results-of-a-remote-host), the review guide commands use the guides and the issue IDs of the server, which are also in the web interface.

`tim review-guide diffview [planId|branch|prUrl]` exports the latest stored review guide as diffview-compatible JSON — `{ title, groups: [{ name, description, files: [{ path }] }] }` — as a deterministic transformation of an already-generated guide (no executor runs). The target defaults to the current git/jj branch's plan/PR guide. The `groups` array is flat: every heading (`##`/`###`, plus any extra `#` beyond the title) becomes its own top-level group in document order, with the section's leading markdown prose as `description` and its diff-hunk files as `files`; a file appearing under multiple headings is listed only under the first. It writes `review-guide.json` to the current directory by default, or to `-o, --output <path>`, and errors (writing no file) when the target has no stored guide.

Review guides can include non-actionable `<annotation file="..." line="..." type="...">...</annotation>` callouts. The `type` is `why`, `behavior-change`, `verify`, `question`, or `note`. These render as Notes in the guide viewer sidebar and inline diff overlay, with a label for the type, but are not submitted to GitHub or converted into cleanup work. On a PR guide, **Ask in review** turns a `question` note into a review comment that you can submit.

The guide model shows code with `<diff file="..." start="..." end="..."/>` tags (the changed hunks of a file in a line range) and `<excerpt file="..." start="..." end="..."/>` tags (unchanged code, such as a caller of a changed function). The system replaces the tags with the exact code. The review also stores the full old and new contents of each changed file, and of unchanged files that the guide shows or mentions, so the viewer can:

- expand unchanged lines around each diff,
- open any mentioned file in a side panel by clicking its path,
- show a **Files** tab with every changed file, grouped into implementation, documentation, and tests in a sidebar file tree, and mark the changed lines that the guide does not show,
- track **Viewed** sections and files,
- collapse sections that the model marked as `skim` or `mechanical` reading priority.

Guides made before this change have no stored files and keep their old behavior.

`tim review <planId> --issues` acts on saved plan review issues from previous `tim review --save-issues` or non-interactive final review runs: choose whether to append, fix, create cleanup work, or exit, then select the specific issues. Completed actions remove only the selected saved issues. `tim review-issues list <planId>` shows the current saved issue queue, and `tim review-issues resolve <planId> <indexes...>` or `--all` marks issues resolved without running an agent.

`tim review-issues reject <planId>` records a rejected finding on the plan. Use `--from-review <output.json> --issue <n>` with the structured output from `tim subagent reviewer`, or provide `--content` and optional location and severity fields directly. Every rejection requires `--reason` and remains available to later reviews.

`tim review-issues clear <planId>` removes open saved findings while keeping rejected findings. Add `--all` to remove rejected findings too.

`tim pr fix <planId>` starts an agent to address PR review feedback. Before launching the agent, tim refreshes the linked PR status from GitHub and injects unresolved review threads into the prompt with each PRRT thread ID and its related comments grouped together. It also injects PR-level feedback that is not attached to a review thread — review summary bodies and conversation (issue) comments — so the agent can act on issues raised there too. Because a single comment may list several issues, the agent treats each listed issue as actionable unless a later comment indicates it was already addressed, resolved, or withdrawn. The agent batches addressed review-thread replies through GitHub GraphQL pending reviews, submits those reviews, and uses `tim pr comment` only for feedback that is not represented as a review thread. For each actionable issue that it does not fix, whether by its own decision or by your direction, it also posts a reply that gives the reason. After its replies are published, it resolves each review thread whose issues were all fixed or intentionally not fixed (with `tim pr resolve`). It leaves threads with open issues unresolved, and it does not request reviews. The agent pushes its own fixes before it replies. It does not push anything until all of the review feedback is handled, so it pushes only one time. When the agent finishes, tim commits any leftover changes in the workspace but does not push them. After it fetches the PR base branch, tim checks if the base branch has commits that the PR branch does not contain (for example, fixes that were merged into the base branch). If so, the agent rebases the branch onto the base branch and fixes conflicts before it applies the review fixes. It does not ask you first. It pushes the rebased branches together with the review fixes.

The agent sorts the feedback into three tiers. **Auto-fix** items are correct and have one clear, local fix. **Auto-decline** items are incorrect or do not apply, for a reason that the agent verified. All other items **need a decision**, for example design, API, or behavior changes, items with more than one reasonable fix, human comments that the agent does not agree with, and items where the agent is not sure. The agent handles the automatic items first: it fixes and commits them, but it does not push them yet. Then it writes a report. The report lists each automatic item with `Fixed:` or `Declined:`, and says if each fix changes behavior. Then it lists the items that need a decision, each with its full text, options, and a recommendation. You can reply "accept all" or answer each item by its number. After the agent applies your decisions, it pushes all of the fixes, replies to the automatic and the decided items, and resolves their threads. If no items need a decision, it does this directly after the report.

tim records each item that a `tim pr fix` session handled: fixed, declined, needs your decision, or duplicate. It also starts when no thread is unresolved but a conversation comment or a review summary is not handled yet. Comments that tim posts itself (the review guide, proof comments, reviews without issues, and "AI Response:" replies) do not count. An edited comment counts as new. In the terminal, the session asks you to decide the unclear items, and waits for your answer.

The sessions that start from the web UI or from the shepherd bot are unattended: no one has to answer. The agent fixes or declines the clear items, pushes, and ends. It does not post on GitHub about an unclear item. It keeps the options and its recommendation only in tim. It never declines an item from a person. The unclear items stay open, their threads stay unresolved, and the **Decisions** section of the Shepherd page shows them. Later unattended sessions do not handle these threads again, unless someone adds a comment that is not an "AI Response:" reply. To decide them, select **Decide** on the Shepherd page or the PR page, or run `tim pr decide` in a terminal. The PR page shows all recorded items in **Review items handled by tim**.

`tim pr fix --pr <pr-url-or-number> --stack` handles review feedback for every open PR in the selected stack, including sibling branches. It refreshes up to four PRs at a time, reuses conversation comments from those refreshes, and starts a managed workspace on the root branch. The agent applies fixes on the branches that own the code, restacks affected descendants, and posts replies and records decisions on the PRs that received the feedback. You can also use `--stack` with a plan whose open linked PRs belong to one stack.

`tim pr decide [pr]` starts one interactive session for the open decisions of a PR and of all PRs below it in its stack. Run it for the tip of a stack to decide everything. Without an argument, it uses the PR of the current branch. A number is always a PR number, not a plan ID. The command refreshes the selected PR first, then fetches related PR status and decision threads in batches. It shows the elapsed time for each stage. It fetches conversation comments only when a decision needs them. If there are no open decisions, it ends and does not prepare a workspace. It does not start while a different fix session runs in the same stack. The agent checks each item against the current code, also in the PRs above, writes a report with the full GitHub feedback when available, options, and recommendations, and waits for you. If more than about 15 items need a decision, it presents them in batches and waits for your answer to each batch. Answer each item by its number, or reply "lgtm" to accept the recommendations in the current report or batch. The agent then makes each change on the branch of the correct PR, restacks all branches above it, also sibling branches of the stack, and pushes all changed branches one time. It replies to the comments, resolves the threads, and records the results. An item that you leave open stays open. The command uses the `prFix` defaults. `--executor`, `--model`, and `--effort` override them.

In a Jujutsu workspace, `tim pr fix` and `tim pr fix-ci` fetch branches from `origin` before the agent starts. They track the remote bookmarks on the branch being fixed and on its ancestor and descendant commits.

`tim pr fix`, `tim pr decide`, `tim pr fix-ci`, and `tim pr rebase` give the agent an `EndTimSession` tool, on both the Claude and the Codex executors. The agent can use it to end its own session after its turn, with the same effect as **End session**, when the work is pushed and there is nothing for you to decide or review. For `pr fix`, this means that no items need a decision and no automatic fix changes behavior. For `pr decide`, it means that you answered every item and the agent applied and recorded the answers. The session closes only after the current turn, so the final report is not lost. On the Codex executor, the tool needs the app server; when the Codex CLI does not support dynamic tools, the session continues without the tool. Configure defaults with `prFix.executor`, `prFix.model`, and `prFix.effort`; CLI flags override config values.

`tim chat` and `tim proof` give the agent a `ShowImage` tool, on both the Claude and the Codex executors. The agent calls it with the absolute path to an image file (PNG, JPEG, GIF, WebP, AVIF, BMP, or SVG, up to 25 MiB) and an optional caption, and the image shows in the session transcript in the web UI. Tim copies the image into `~/.cache/tim/session-images/` when the agent calls the tool, so the image stays visible after the agent changes or deletes the original file. Copies older than two days are deleted the next time an agent shows an image. On the Codex executor, the tool needs the app server's dynamic tools; when the Codex CLI does not support them, the session continues without the tool.

`tim pr fix --pr <pr-url-or-number>` runs the same review-thread fixing flow **without a linked plan**, against any PR in the current repository. It builds a Pull Request Context prompt (no plan context) and instructs the agent not to touch plan files, follow-up items, status, or assignments. The numeric positional form (`tim pr fix 123`) still means plan ID 123 — PR numbers must be passed via `--pr` (URL-like positionals are also accepted). Unlike `tim review`, `pr fix` requires a PR because its source material is unresolved GitHub review threads, so `--current`/`--branch` are rejected with a pointer to `tim review`. No-plan PR fix always prepares a managed workspace on the PR head branch (it never switches your current checkout or runs detached) and fails clearly for fork PRs whose head branch is not present on `origin`. The PR detail page's **Fix Unresolved** action launches this no-plan flow for your own PRs with unresolved threads even when no plan is linked, and running sessions are labeled by PR identity.

```yaml
prFix:
  executor: codex-cli
  model: gpt-5-codex
  effort: high
```

In the web UI, **Fix Unresolved** (on the PR detail page and on a plan's PR section) is a dropdown. You choose the executor and model for the fix from the list in `prFix.options`. This list has the same format as `chat`. If `prFix.options` is not set, the dropdown shows Claude Code and Codex CLI with their default models. When you choose an executor that is different from `prFix.executor`, tim does not use `prFix.model` for that run. The inbox **Fix** action still starts the fix with the `prFix` defaults.

```yaml
prFix:
  options:
    - executor: claude-code
      model: opus
    - executor: codex-cli
      model: gpt-5-codex
```

`tim pr fix-ci --pr <pr-url-or-number>` diagnoses failing CI checks for a pull request. It downloads available GitHub Actions logs into the selected workspace, asks the agent to diagnose each failure and confirm the proposed actions, then applies the requested fixes and pushes them to the PR branch. The agent does the push. When the agent finishes, tim commits any leftover changes in the workspace but does not push them. Configure defaults with `ciFix.executor`, `ciFix.model`, and `ciFix.effort`; CLI flags override these values. Use `ciFix.ignoredChecks` to list failing checks that fix-ci must not handle, for example checks that `tim pr fix` handles. Each entry matches the full check name, and `*` matches any characters. Use `ciFix.instructions` to give repository-specific guidance to the agent, for example how to fix common failures that are not obvious from the logs. tim adds this text to the prompt.

`tim pr rebase --pr <pr-url-or-number>` checks out the PR branch in a managed workspace and fetches the base branch. First, tim tries to rebase the branch and the branches stacked on top of it without an agent. If that rebase has no conflicts, tim pushes all the branches and stops. Otherwise, tim restores the original state and asks the agent to rebase onto the latest base branch from origin, resolve the conflicts, run the relevant checks, and force-push the result. When other open PRs are stacked on top of the PR, tim also fetches their branches. The agent rebases those branches onto the rebased branches below them and pushes the whole stack, so that GitHub does not report conflicts for the stacked PRs. If the PR already contains the latest base branch, there is nothing to rebase, and the command stops before it starts the agent. When the PR is stacked on other open PRs, tim also fetches the trunk branch (the base branch of the root PR of the stack) and compares the PR branch with it. If the PR branch is behind the trunk branch, tim rebases the whole stack onto the trunk branch, starting at the root PR, and pushes all the branches of the stack. The agent asks the user when a conflict has no clear resolution. When the agent finishes, tim commits any leftover changes in the workspace but does not push them. It uses `defaultExecutor` and `models.execution`; CLI flags override these values.

Target resolution matches `tim pr fix`: `--pr` wins, then `--plan`, then the positional argument (a number means a plan ID, a URL means a PR), and with no argument the plan is inferred from the workspace. A plan target must have exactly one linked pull request. The command refreshes the check status from GitHub first; when no check is failing it prints `No failing checks for PR #n` and exits before it takes a workspace. Otherwise it always prepares a managed workspace on the PR head branch, and it refuses fork PRs whose head branch is not on `origin`. Logs go to `.tim/tmp/ci-fix/pr-<number>-<short-sha>/` in that workspace and are deleted when the command exits, including on Ctrl-C. The agent must present a numbered diagnosis of every failure and wait for your direction; by default it fixes only the required checks. When a fix for a required check is deterministic and obvious (for example, running the formatter or handling a new member of a type), the agent applies it without asking. This also applies to a fix for a flaky test that does not make the test weaker, for example sorting unordered database rows before an assertion. Like `tim pr fix`, it checks if the PR branch is behind its base branch. If so, the agent rebases and fixes conflicts before it applies the CI fixes, without asking you first. The web UI starts the same command from the **Fix CI** buttons on the PR detail page and on a plan's PR section. See `docs/ci-check-logs.md` for details.

```yaml
ciFix:
  executor: codex-cli
  model: gpt-5-codex
  effort: high
  ignoredChecks:
    - review-bot
    - 'Claude Review *'
  instructions: |
    When the `e2e` check fails on a snapshot diff, run `bun run update-snapshots` and commit the result.
```

### Automatic PR review-guide comments

`tim pr review-guide-comment <prUrlOrNumber>` generates a short, comment-sized review guide and posts it directly to the PR as a comment (distinct from the in-app review guide above, which embeds full diffs for the web viewer). The comment groups the changes into a few logical sections and flags the specific places a human reviewer should look closely. It checks out the PR branch in a managed workspace (`--auto-workspace`), runs an executor (codex-cli by default; override with `-x claude-code`), logs the generated guide, and posts via the configured GitHub App installation token. Use `--dry-run` to generate and log the guide without posting it. Run this command on the server: on a [remote host](docs/runner.md#plan-data-on-a-remote-host), only the `enable`, `disable`, and `status` subcommands work.

Automatic review guide comment generation is gated behind a global config switch that defaults to off. Manual `tim pr review-guide-comment <prUrlOrNumber>` runs do not require this switch.

```yaml
githubWebhooks:
  reviewGuideComments: true
```

Project-specific directions for the generated PR comment can live in the project config:

```yaml
reviewGuideComments:
  executor: codex-cli
  modelProvider: openai
  model:
    codex: gpt-6-terra
  instructions: |
    Call out database migrations before UI-only changes.
    Mention generated files only when reviewers need to inspect them.
```

When webhook polling is enabled and the global switch above is set, the web server can post this comment automatically as soon as a PR becomes ready for review — either opened directly as a non-draft PR or moved from draft to ready. This is also opt-in per project:

```bash
tim pr review-guide-comment enable
tim pr review-guide-comment status
tim pr review-guide-comment disable
```

Set `reviewGuideComments.modelProvider` to a provider name from your Codex configuration. The command sets `TIM_CODEX_MODEL_PROVIDER` in executor environments. All Codex executors started by the comment process, including automatic reviews and child agents, use `-c model_provider="<provider>"`. Child tim processes inherit the variable. You can also set this variable directly for other tim commands. If no provider is set, Codex uses its own configuration.

Like Slack digest settings, the per-project opt-in is stored as a per-project database setting, not in committed config. The automatic path additionally requires the global `githubWebhooks.reviewGuideComments` config above to be set. With both enabled, the webhook trigger spawns a `tim pr review-guide-comment` process in the project's primary workspace for each newly-ready PR. The comment is posted at most once per PR — before posting, tim looks for its hidden marker (`<!-- tim:pr-review-guide -->`) in the PR's existing comments and skips the comment if one is already present. Run the command manually with `--force` to refresh the existing marked comment instead; refreshed comments include an `Updated at <timestamp>` footer, and a new comment is created if none exists. Posting uses the configured GitHub App installation token for the PR owner; it does not use `GITHUB_TOKEN` or `gh auth token`.

#### Automatic reviews with the guide comment

The project setting can also make the command run a review and post its issues as a GitHub review from the App identity:

```bash
tim pr review-guide-comment enable --review     # Post a review together with the guide comment
tim pr review-guide-comment enable --no-review  # Post only the guide comment again
```

`disable` and `enable` without `--review` keep the stored review value. For one manual run, `--post-review` or `--no-post-review` overrides the setting.

With the review on, tim runs the same issue generation as `tim pr review-guide` (the configured review executors, the Codex simplification pass, and the issue merge step), but it does not generate the full guide. The review runs at the same time as the guide comment. tim stores the result as a normal review, so you can see it in the web interface, and posts all issues except notes as a `COMMENT` review. As in the interactive "Submit review" flow, an issue on a line in the PR diff becomes an inline comment, and all other issues go in the review body under "Comments not linked to a diff line". If the review finds no issues, the posted review says "No issues found." The guide comment starts with a status line for the review. If the comment is posted while the review still runs, the line says that the review is in progress, and tim edits it when the review is done. The final line gives the issue count and a link to the review, or says that the review failed. Edits do not send GitHub notifications. The submission is recorded with the review, and its issues are marked as submitted. `--dry-run` logs the issues and does not post them.

tim checks the guide comment and the review separately, and generates only the part that does not exist:

- When a PR becomes ready and both parts exist, tim starts no process. When only one part exists, for example from the draft phase, tim generates only the other one.
- A part that is queued or running counts as existing. A failed part, or a part whose process stopped, does not.
- The check does not compare the patch. New commits do not cause a second guide comment or review.
- `--force` updates the guide comment, and also posts a new review when reviews are on. `--post-review`, `--review-only`, `/tim review`, and the `tim-review` label always post a new review.

Issue finding uses a local queue shared by command processes across projects. The default limit is 2 active reviews. Guide comments can be generated and posted while issue finding waits. The status line at the top says that the review is queued, then changes when the review starts and finishes. The queue removes entries from stopped processes. The `/tim review` command uses the same queue.

Set the limit in the machine configuration. Use the same value for all projects on the machine:

```yaml
reviewGuideComments:
  reviewConcurrency: 3
```

The queue uses SQLite file locks in `review-queue.sqlite` under the tim configuration directory. The queue is local to the machine.

#### `/tim review` PR comments and the `tim-review` label

You can also request an automatic review with a PR comment. Put `/tim review` on a line of its own in a PR conversation comment. tim adds 👀 to the comment, runs the same issue generation as the automatic review above, and posts a new `COMMENT` review from the GitHub App. If the run fails, tim adds 😕 to the comment. This works on draft PRs too. It does not post, check for, or edit the guide comment.

Only comments from repository owners, organization members, and collaborators (`OWNER`, `MEMBER`, or `COLLABORATOR` author association) start a review. tim ignores comments from bots, edited comments, and quoted commands (`> /tim review`). The feature is off by default and needs two switches, as the guide comment does:

```yaml
githubWebhooks:
  reviewCommands: true # On the machine that should respond
```

```bash
tim pr review-command enable   # Per project; also disable and status
```

You can also add the `tim-review` label to an open PR. This starts the same review, with the same two switches. tim ignores the label when a bot adds it. GitHub lets only users with triage or write access add labels, so tim does not check the author association. tim removes the label after it posts the review, so you can add the label again to request another review. If the review fails, the label stays on the PR. To try again, remove the label and add it again. The **Review** menu on the PR detail page and the "Request tim review" button on the PR cards of a plan page add the label with your `GITHUB_TOKEN`.

Requests arrive through webhook ingestion, so a review starts on the next webhook poll or PR refresh. The App must subscribe to the "Issue comment" and "Pull request" webhook events, and it needs write access to issues or pull requests to remove the label. The command that runs is `tim pr review-guide-comment <pr> --review-only --trigger-comment-id <id>` for a comment, or `--trigger-label tim-review` for the label. You can also run `tim pr review-guide-comment <pr> --review-only` manually.

See the PR status and web interface notes in [`docs/web-interface.md`](docs/web-interface.md) for implementation details and edge cases.

### Uploading plan artifacts to PR comments

`tim pr upload-artifacts <planId>` uploads all non-deleted artifacts for a plan whose files still exist (a remote host first downloads them from the server), then posts or updates a single marked comment on each target PR. By default it targets every open PR linked to the plan; pass `--pr <urlOrNumber>` to target exactly one PR. Reruns find the comment by its hidden marker and update it in place rather than creating duplicates. When the plan is linked to Linear issues and `LINEAR_API_KEY` is configured in the plan project's workspace environment or process environment, the command also posts or updates a best-effort Linear issue comment after the PR upload succeeds, uploading image artifacts directly to Linear and rewriting report image references to Linear asset URLs.

The command requires `mediaHost.baseUrl` in the effective tim config and `MEDIA_HOST_API_KEY` in the environment running `tim`. The media host URL must be an origin-only `http` or `https` URL, with no path prefix, query string, fragment, or credentials:

```yaml
mediaHost:
  baseUrl: https://media.example.com
```

The upload bearer token is intentionally not stored in config:

```bash
export MEDIA_HOST_API_KEY=...
```

The uploaded comment uses a hidden per-plan marker, so multiple plans can publish artifacts to the same PR without overwriting each other. Media paths are deterministic by plan and artifact UUID, so reruns overwrite the same hosted files and reuse the same signed URLs. If a proof `report.md` artifact exists, its markdown becomes the main comment body; relative markdown image/link references are rewritten to signed URLs, `report.md` itself is not uploaded or listed, remaining image artifacts are embedded, and remaining non-image artifacts are referenced as links with file sizes. The command also uploads a rendered `index.html` report and adds **View on Web** links above and below the PR comment body. Posting uses the normal GitHub token resolution path (`gh auth token` / `GITHUB_TOKEN`), not the GitHub App token used by `tim pr review-guide-comment`.

Guard rails: when the media host is not configured, or when the plan has no uploadable artifacts, the command logs a clear message and exits without posting. If no open linked PR can be resolved, it exits non-zero.

## Slack Review Notifications

tim can post debounced Slack channel messages for GitHub review requests. Named Slack workspaces, per-repo opt-in settings, and GitHub-to-Slack user mappings control which repos notify and how reviewers are rendered.

Slack workspace tokens are machine-local and must be configured in your global tim config, not committed repo config or `tim.local.yml`:

```yaml
slack:
  workspaces:
    work:
      token: '${SLACK_WORK_TOKEN}'
      dailyDigest:
        enabled: true
    personal: { token: '${SLACK_PERSONAL_TOKEN}' }
```

The token value supports `${ENV_VAR}` expansion at read time. The Slack app bot token needs `chat:write` access for the target channel, and the bot must be invited to that channel. Daily digest pin/unpin behavior also needs `pins:write`; digest posts still send if pinning fails, but tim logs a warning. To reuse the previous digest message on a new day, the bot needs `channels:history` (public channels) or `groups:history` (private channels). A workspace must set `dailyDigest.enabled: true` before daily digests run, and may also carry optional `dailyDigest: { time, timezone, weekdays }` schedule fields (see below).

Per-repo opt-in is stored in the local database as a `project_setting` named `slack`, so most repos stay silent until explicitly enabled:

```bash
tim slack enable --workspace work --channel "#code-reviews"
tim slack test --workspace work --channel "#code-reviews"
tim slack map your-github-login U123456789 --workspace work --display "Your Name"
tim slack list
```

Command reference:

```bash
tim slack enable --workspace <name> --channel <#channel>
tim slack disable
tim slack test --workspace <name> --channel <#channel> [--message <text>]
tim slack mark-closed-notified [--dry-run]
tim slack map <github-login> <slack-user-id> --workspace <name> [--display <name>]
tim slack unmap <github-login> --workspace <name>
tim slack list [--workspace <name>]
tim slack digest enable | disable
tim slack digest [--dry-run]
tim slack digest update [--dry-run] [--pin] [--refresh] [--refresh-concurrency <count>]
```

Workspace names must exist in `slack.workspaces`. User mappings are keyed by `(workspace, github_login)` and shared across repos in that Slack workspace; mapped reviewers render as Slack mentions, while unmapped reviewers are named by GitHub login without a ping.
Use `tim slack mark-closed-notified` to suppress pending historical review-request notifications for cached closed or merged PRs.
Run `mark-closed-notified`, `map`, `unmap`, `list`, `digest`, and `digest update` on the server: on a [remote host](docs/runner.md#plan-data-on-a-remote-host), they stop with an error.

The notifier runs in the SvelteKit web server when at least one Slack workspace has `reviewNotifier.enabled: true`. It is kicked by GitHub webhook ingestion and also checks about every 15 seconds. Review requests on the same PR are batched with a fixed 30-second debounce, then marked notified in the DB after Slack confirms the post.

tim tracks the latest review-request message per PR (pruning entries older than two weeks) and, when a non-bot user submits a review on that PR, adds an emoji reaction to the message: ✅ approved, 💬 commented, 🔄 changes requested. This needs the bot token to have `reactions:write`; reactions are best-effort and failures are only logged. If a review payload doesn't say whether the author is a bot, only reviewers with a Slack user mapping trigger reactions.

### Daily PR Digest

Separately, workspaces can opt into a once-per-day digest with `dailyDigest.enabled: true`, and repos in those workspaces can opt in with `tim slack digest enable`. The digest summarizes approved-but-unmerged PRs, including how long ago the latest known approval was submitted, non-approved PRs awaiting review, PRs awaiting an author response to a non-bot review left more than 24 hours ago, and other ready-for-review PRs older than three days, posting one message per repo to its configured channel and skipping repos with nothing to report. New daily digest posts are pinned and the latest previous digest pin for that repo/channel is removed; same-day refreshes update the existing pinned message in place. On a new day, tim also updates the previous digest message in place if it is still the latest message in the channel. The schedule (`time`/`timezone`/`weekdays`) is per workspace, with `weekdays` defaulting to Monday through Friday; it requires webhook polling so the local PR data stays fresh, never uses `@`-mentions, and runs on a per-workspace timer in the web server. Run it on demand with `tim slack digest`, or preview without sending via `tim slack digest --dry-run`. `tim slack digest update` uses the same rule for the current repo only: it updates today's digest message, or the previous one if it is still the latest message in the channel, and otherwise posts and pins a new one.

See [`docs/slack-integration.md`](docs/slack-integration.md) for setup details and current scope.

## CLI Plan Management

The web UI covers the normal workflow, but the CLI is useful for quick creation, edits, dependency management, and scripting.

Create plans:

```bash
tim add "Implement user profile settings" --priority high
tim add "Database migration" --parent 120 --depends-on 119
tim add "Stacked followup" --base-plan 123          # New branch stacks on plan 123's branch (stacked PR)
tim add --details "Export reports as CSV"           # No title: tim generates one
tim import TEAM-123
tim import https://linear.app/acme/issue/TEAM-123/example-title
```

When you create a plan without a title, tim generates one from the goal and details. This applies to `tim add`, the **New Plan** page, and the `create-plan` tool. Tim sends a maximum of 4,000 characters of this text to OpenAI and uses the `gpt-6-luna` model, with the same API key settings as generated chat titles. If there is no key, or if the request fails, tim uses the first line of the text as the title. `tim add --edit` with no details still creates a plan with an empty title.

When you import a Linear issue, existing plans for the issues that block it become dependencies of the new plan.
If exactly one of those plans is not done or cancelled, it also becomes the new plan's base plan.

Generate and execute:

```bash
tim generate 123
tim generate 123 --auto-workspace
tim agent 123 --auto-workspace
tim agent --next
tim agent --next-ready 120 --auto-workspace
```

`tim agent` works on the whole plan. Each iteration is one orchestrator run that gets the plan, its details, and the open follow-up items. The orchestrator decides how to split the work among its subagents, marks each addressed follow-up item done with `tim follow-up done`, and runs `tim mark-complete <id>` when all work is done, verified, and reviewed. If an iteration ends and the plan is not complete, tim runs another iteration that continues the plan. `--steps <n>` sets the maximum number of iterations. After the plan is complete, tim runs the documentation update, simplify, proof, and final review steps that apply. See [Agent execution loop](docs/agent-execution-loop.md).

Generation writes research, an implementation guide with ordered steps and an acceptance criteria checklist, and acceptance scenarios. It does not write structured tasks. At the end, the planner marks the plan planned with `tim set <id> --planned`. `tim generate` does not mark the plan planned. If the planner did not do this, for example because you ended the session early, `tim generate` shows a warning at the end. The warning also says if no child plans were created. Run `tim generate` on a plan that is already planned to re-plan it: the planner compares the plan with the current code and updates it. See [Planning](docs/planning.md#generation-output).

A generated plan contains a `## Acceptance Scenarios` section. Each scenario has an ID and says what must be true when the work is complete: the starting state, the action, the expected result, and the external services that it needs. Review these scenarios before you run the plan, because they are the requirements for the work. The implementing agents must not change them to match the code. Older plans can have `Manual Testing Runbooks` instead. See [Planning](docs/planning.md#acceptance-scenarios).

Inspect and edit:

```bash
tim list
tim ready
tim ready --planned                       # Only plans that are planned (--has-tasks is an alias)
tim show 123
tim plan show 123                         # Alias for tim show 123
tim edit 123
tim materialize 123
tim sync 123                             # Save edits of one materialized plan file to the database
tim sync                                 # Save edits of all materialized plan files
```

`tim ready` shows all ready plans. It marks each plan that is active in a locked workspace. A plan is active in a workspace only while that workspace is locked for the plan; tim does not keep a plan assigned to a workspace after the lock ends. `tim ready --user <name>`, `tim list --user <name>`, and `tim list --mine` filter on the `assignedTo` field of the plan. See [Multi-Workspace Workflows](docs/multi-workspace-workflow.md).

A plan is **planned** when it is ready to run without generation. Generation marks a plan planned, and you can mark it with `tim set <id> --planned` or `tim add "..." --planned`. A legacy plan that has tasks (follow-up items) always counts as planned. A plan that is not planned needs `tim generate` first, unless it is simple. `tim show` and `tim ready` show the planned state.

If the same text also changed in the database, for example in the web UI, `tim sync` and the commands that save the file first (such as `tim set`) stop with an error. The error names the field that conflicts. No edit is applied, and your file stays as it is. Put the original text back at that place and run the command again, or use `tim sync <planId> --force` to replace the plan in the database with your file.

Open an interactive shell in a plan/branch/PR workspace:

```bash
tim shell 123                          # Login shell in plan 123's workspace
tim shell --branch feature/my-branch   # Or for a branch
tim shell --pr 456                     # Or for a PR head branch
```

`tim shell` sets up/switches to the correct workspace (same options as `tim agent`) and spawns a `zsh -l` login shell inside a PTY in that directory. The shell is exposed as a `pty` session over the embedded session server (started without a bearer token so the web server can discover it), and the web server relays it to browser clients over a `/pty` websocket.

**Web terminal view.** Opening a PTY session in the web UI renders a live `@wterm/dom` interactive terminal instead of the structured message list. The text input box is hidden — all input goes through the focused terminal. Output streams in real-time with full color and cursor-movement support. Resizing the browser window sends a resize event to the shell. When the shell exits, the session transitions to offline/ended. To use the terminal in a browser on a different machine, see [WebSocket server access](#websocket-server-access). See `docs/web-interface.md` ("PTY Sessions") for the relay protocol and `Terminal.svelte` details.

Update metadata and follow-up items:

```bash
tim set 123 --status in_progress
tim set 123 --priority urgent
tim set 123 --parent 120
tim set 123 --depends-on 119 121
tim set 123 --base-plan 122                          # Stack this plan's branch on plan 122's branch
tim set 123 --no-base-plan                           # Clear stacking pointer
tim set 123 --planned                                # Mark the plan planned (no generation necessary)
tim set 123 --no-planned                             # Clear the planned mark
tim add "Title" --details "..." --planned --status queued  # Create a planned plan and queue it
tim follow-up add 123 "Add tests" --description "Cover the new validation path"
tim follow-up add 123 "Address Review Feedback: null check" --review  # Keeps structuralReviewAt
tim follow-up done 123 --title "Add tests"     # Exact title, or a unique start of the title
tim follow-up remove 123 --title "Add tests"   # Case-insensitive part of the title
tim mark-complete 123                          # Mark the plan's work complete
```

Follow-up items are discrete items of work on a plan, for example review findings
or items that a user adds by hand. `--description` is optional. You select an item
by its title. Item indexes are not used.

`tim mark-complete` refuses while the plan has open follow-up items. Mark each open
item done or remove it first. When no item is open, the command sets the configured
completion status (`planAutocompleteStatus`, `needs_review` by default), updates the
plan's changed files, and runs the parent cascade. If the plan already has a complete
status, the command makes no change. When you mark the last open item done with
`tim follow-up done`, tim also completes the plan in the same way. Adding a follow-up
item to a plan in `needs_review`, `review_deferred`, `reviewed`, or `done` moves it
back to `in_progress`. Cancelled and deferred plans keep their status.

Adding a follow-up item clears the plan's `structuralReviewAt` marker. This marker
records that the standalone structural review pass already ran for the plan at its
completed state. Pass `--review` to keep the marker when the new item is review
cleanup and not new scope. tim also keeps the marker when the title starts with
`Address Review Feedback:` or `Address review:`.

The old commands `tim add-task`, `tim set-task-done`, and `tim remove-task` are
hidden aliases of the `tim follow-up` commands. They stay available for older
prompts and running sessions. They select items by `--title` only, and
`tim add-task` takes `--review-follow-up` in place of `--review`.

Complete and finalize:

```bash
tim set 123 --status needs_review
tim update-docs 123 --auto-workspace
tim set 123 --status reviewed
tim set 123 --status done
```

To set a completed plan aside for later review, use **Defer review** on its detail page.
This sets `review_deferred` and removes the plan from Active Work and the default CLI list.
Find these plans with the **Review deferred** filter in the Plans tab. Select **Resume review**
to return a plan to `needs_review`. The status is also available in the metadata edit form.
Follow-up items, review findings, and PR links are preserved. Implementation remains complete for dependency
checks, but review remains unfinished. PR status checks continue while review is deferred.

```bash
tim set 123 --status review_deferred
tim list --status review_deferred
tim set 123 --status needs_review
```

`needs_attention` means execution failed before the plan was complete. Examine the failure, clarify instructions or fix the problem, then run the plan again. It remains incomplete and blocks dependent plans. The web UI shows it in the attention list and includes it in status filters and edit forms.

`needs_review` means implementation work is complete enough to unblock dependent plans, but the workspace lock remains until final completion. `reviewed` sits between `needs_review` and `done`: it means the author has finished their own review and the linked PR has been marked ready for review, so the work is awaiting external review/merge. Like `needs_review`, `reviewed` counts as work-complete for dependency and stacked calculations (it stops blocking dependents), but it is not terminal. `done`, `cancelled`, and `deferred` are terminal lifecycle states.

When a plan is linked to a GitHub PR, these transitions happen automatically: marking the PR ready for review moves the plan `needs_review → reviewed`, converting the PR back to draft moves it `reviewed → needs_review`, and merging the PR auto-completes the plan to `done` (from `needs_review`, `review_deferred`, or `reviewed`).

## Plan Artifacts

Agents and humans can attach files (screenshots, logs, generated outputs) to a plan. Artifacts are tracked by UUID in the database, stored under `tim`'s durable user data directory (`$XDG_DATA_HOME/tim/artifacts/...`; defaults to `~/.local/share/tim/artifacts/` on Linux/macOS and `%APPDATA%/tim/artifacts/` on Windows), and survive cache cleaners. Each file is capped at 100 MB (the web uploader accepts at most 25 MB).

CLI commands:

```bash
tim artifact add 123 ./screenshot.png --evidence -m "Level 2 with the new lighting"
tim artifact add 123 ./spec.md --reference -m "API spec"
tim artifact list 123
tim artifact list 123 --include-deleted --json
tim artifact show <artifactUuid>
tim artifact delete <artifactUuid>
tim artifact restore <artifactUuid>
tim artifact purge --older-than 30 --dry-run
```

`tim artifact add` prints the new artifact UUID so agents can reference it in subsequent messages.

### Evidence artifacts

An **evidence artifact** shows the result of the work on a plan, for example a rendered screenshot of a game. Implementation prompts encourage agents to attach evidence with `tim artifact add <planId> <file> --evidence -m "..."` when their work produces such output. Evidence is not required, and the `-m` message is optional. Each upload adds an artifact, also when the filename is the same as an earlier one. tim stores it with a `tim-evidence:` message prefix. It is separate from proof, so `tim proof` does not delete it. The plan page lists it with an "Evidence" badge, and `tim pr upload-artifacts` includes it.

### Reference artifacts

An artifact can be marked as a **reference artifact** — a document (spec, design note, API contract) meant to be surfaced during planning and execution. Classification reuses the `message` column the same way proof artifacts do: reference artifacts store a `tim-reference:` prefix, with any user-provided description following the prefix (`tim-reference:<description>`, or exactly `tim-reference:` when no description is given). No schema/migration change is involved — the prefix is the only discriminator, and it is stripped for display.

- **CLI:** `tim artifact add` requires exactly one of `--reference`, `--evidence`, or `--proof` (supplying none, or more than one, is a usage error). `--reference` composes with `-m/--message`, which becomes the reference description; `--proof` writes the `tim-proof:` marker instead. Pass `--zip` to bundle the given files — or the contents of a given directory — into a single ZIP artifact (multiple positional paths require `--zip`).
- **MCP:** the `attach_plan_artifact` tool accepts `reference?: boolean`, applying the same wrapping. It also accepts `evidence?: boolean`.
- **Web:** the artifact uploader has a "Reference artifact" checkbox (checked by default) that wraps the message before posting.
- **Display:** `PlanArtifactsList` renders a "Reference" badge parallel to the proof badge and shows the description with the prefix stripped.

The shared marker helpers (`buildReferenceArtifactMessage`, `isReferenceArtifact`, `parseReferenceArtifactDescription`, `REFERENCE_ARTIFACT_PREFIX`) live in `src/tim/artifacts/reference.ts`.

#### Materialization during planning

When `tim generate` runs against a plan, its reference artifacts are materialized into the execution workspace so the planning agent — and later the implementing agent — can read the actual files. Materialization walks the plan's parent chain (current plan first, then each ancestor), collects every non-deleted reference artifact whose file is present, and copies them into a git-excluded per-plan cache at `.tim/reference-artifacts/<planId>/`. The cache is registered in `.git/info/exclude` alongside the issue-docs cache.

- **Parent inheritance:** a subplan inherits its parents' reference artifacts, all flattened into the child's directory.
- **Child-wins collisions:** when two plans in the chain contribute the same filename (case-insensitive), the nearest plan wins and the ancestor's copy is dropped with a warning.
- **Clear-and-rebuild:** the per-plan directory is emptied on each run, so files from removed or soft-deleted artifacts do not linger.
- **Skips:** soft-deleted artifacts and artifacts whose file is missing (or, on a remote host, cannot be downloaded) are skipped with a warning rather than failing the run.
- **ZIP archives:** a reference artifact whose filename ends in `.zip` is not written as a file; it is extracted into a subdirectory named after the archive (`<planId>/<archiveName>/…`), and that directory is what appears in the `## Reference Artifacts` listing. Entries that would escape the extraction directory (zip-slip) are skipped with a warning.

Unlike the transient Linear issue-docs cache, reference artifacts are **persistent context**: the `tim generate` prompt includes a `## Reference Artifacts` section listing the materialized paths and telling the planning agent that these files will be present at the same paths during execution, so the generated plan may reference the paths directly instead of inlining their content.

#### Materialization during execution and chat

The same materializer runs again at execution time so the paths the planning agent was promised actually hold. Because the deterministic path is `.tim/reference-artifacts/<planId>/<safeFilename>` (parent artifacts flattened into the current plan's directory) and materialization clears and rebuilds the per-plan directory each run, execution reproduces the identical paths used at generate time while dropping files for artifacts deleted since planning.

- **`tim agent` (iteration loop and subagent paths):** each entry point materializes against its execution workspace before building the execution prompt, then threads the repo-relative paths into `ExecutionPromptOptions.referenceArtifactPaths`. `buildExecutionPromptWithoutSteps` (`src/tim/prompt_builder.ts`) emits a `## Reference Artifacts` section listing those paths (omitted when there are none) that tells the implementing agent the files are present and may be referenced directly.
- **`tim chat`:** when a plan is attached, `chat.ts` materializes the reference artifacts alongside the plan files so they land on disk for the session and appends a short note listing the paths to the chat prompt.
- **`tim review`:** intentionally out of scope — it does not materialize reference artifacts.

All four call sites (generate + the three execution entry points, plus chat) go through the shared `tryMaterializeReferenceArtifactPathsForExecution(baseDir, planId)` helper, so there is exactly one place that decides where files land and the path-determinism promise holds. Materialization is best-effort: a failure logs a warning and returns no paths rather than aborting the run.

The materializer lives in `src/tim/reference_artifacts.ts` (path constants in `src/tim/reference_artifacts_paths.ts`); the generate prompt section is assembled in `src/tim/mcp/generate_mode.ts`, and the execution prompt section in `src/tim/prompt_builder.ts`.

### JSON output

`tim artifact add --json`, `tim artifact list --json`, and `tim artifact show --json` use the same artifact shape:

```json
{
  "uuid": "artifact UUID",
  "planUuid": "owning plan UUID",
  "projectUuid": "owning project UUID",
  "filename": "original-name.png",
  "mimeType": "image/png",
  "size": 12345,
  "sha256": "hex digest",
  "message": "optional note or null",
  "storagePath": "/absolute/local/path",
  "createdAt": "ISO timestamp",
  "updatedAt": "ISO timestamp",
  "deletedAt": null,
  "revision": 1,
  "fileExists": true,
  "fileLocation": "local"
}
```

`fileExists` is `false` when the database has the artifact but its file is missing from the storage directory. `tim artifact list` and `tim artifact show` check the file. Commands that do not check it give `null`.

`fileLocation` tells where the file is: `local` (on this machine), `server` (a remote host does not have the file yet), or `missing`. The `FILE` column of `tim artifact list` shows `present`, `on server`, or `missing`. `server` tells only that the server has the artifact. It does not prove that the file exists there.

Deletion has two tiers:

- **Soft-delete** (`tim artifact delete`) sets `deleted_at`, hides the row from default listings, but keeps the file on disk. Reversible via `tim artifact restore`.
- **Hard-delete** is performed by `tim artifact purge`, which removes files and rows for soft-deleted artifacts older than the retention threshold, artifacts on completed plans (`done`/`cancelled`/`deferred`) older than the threshold, and orphan files no longer linked to any row. The default retention is 30 days (configurable via `artifactRetentionDays`). The purge keeps orphan files that are newer than one hour, because the file of a new artifact is there before its database row. `--include-active` extends purge to active artifacts on non-terminal plans, and `--dry-run` reports counts without mutating.

`tim cleanup` runs an artifact purge alongside other cleanup steps, and agent shutdown triggers a best-effort opportunistic purge using the configured retention.

On a remote host that uses the plan data of a server, a new artifact is first uploaded to the server and then attached to the plan. If the upload fails, the command fails and the plan does not change. The host downloads the file of an artifact when a command must read it, and keeps it for later commands. `tim artifact list` downloads no files. See [Artifact files](docs/runner.md#artifact-files).

On such a host, `tim artifact purge` and `tim cleanup` remove only local artifact files. The artifacts and their files stay on the server. An agent run on a remote host starts no purge.

MCP tool `attach_plan_artifact` (input `{ planId, filePath, message?, reference? }`) exposes the add operation to agents running under the MCP server and returns `{ uuid, filename, mimeType, size }`. Setting `reference: true` marks the artifact as a reference artifact (see [Reference artifacts](#reference-artifacts)).

Web UI: the plan detail page shows an **Artifacts** section beneath review issues with mime-type icons, inline thumbnails for images, filename, message, size, a **File missing** badge, and Delete/Restore actions. A drag-drop uploader and file picker post to `POST /api/artifacts`; downloads stream via `GET /api/artifacts/[artifactUuid]`, and the plan-level **Download ZIP** action streams all active artifacts via `GET /api/plans/[planUuid]/artifacts/archive`. Proof artifacts open with `?view=1` so screenshots, videos, markdown, text, and code-like files render directly in a new browser tab when possible. A toggle reveals soft-deleted artifacts.

When the file of an artifact is missing, the download and ZIP endpoints return 409 with `file_missing`. A hard-delete keeps a tombstone, so a later attach operation with the same UUID cannot bring the artifact back.

## Configuration Reference Points

Start with:

```bash
tim init
tim show-config
tim config-path
```

`tim config-path` prints the path to the project config file. If the repository has a config in
`.tim/config/`, it prints that path. Otherwise it prints the external storage path,
`<tim-config-root>/repositories/<repo>/.rmfilter/config/tim.yml`. The file does not have to exist yet.

Important config areas:

- `issueTracker` - the default issue tracker: `github` (default), `linear`, or `boardflow`
- `additionalIssueTrackers` - other trackers that the project also uses, such as `[boardflow]`. URLs go to the tracker that owns them, and keys go to a tracker by prefix
- `boardflow.issuePrefix` - the prefix of Boardflow issue keys (default `BF`)
- `boardflowInbox` - global config: the tim project that handles the Boardflow inbox, and the inbox settings
- `boardflowDelegation` - global config: the tim project that handles Boardflow issues delegated to tim (default: `boardflowInbox.project`), `labelProjects` to send issues with a label to a different project, and `kbIntegration` (`executor`, `model`) for the agent that handles the knowledge base integration queue
- `nodeId` - global config: the stable ID of this machine. tim writes it when it first needs an ID. The automatic plan queue uses it to find the machine that runs the queue, so do not change it
- `runner` - global config: `serverUrl`, `hostId`, `name`, and `token` for `tim runner`. Set it with `tim runner configure`. tim ignores it in a repository config (see [`docs/runner.md`](docs/runner.md))
- `managedMachines` - global config: the provider, credentials, and limits for machines that the server creates. tim ignores it in a repository config (see [`docs/runner.md`](docs/runner.md#managed-machines))
- `overseer.directory` - global config: the directory of the overseer agent, with its [memory](docs/agent-conversations.md#memory) and [instructions](docs/agent-conversations.md#instructions). tim does not move these files when you change the directory. An absolute path or a path that starts with `~/` (default `agents/overseer` in the tim config directory). tim ignores it in a repository config
- `managedMachineSetupScript` - project config: the setup script for managed machines, relative to the repository root
- `branchPrefix` - prefix for generated branches, such as `di/`
- `requireBranchPrefix` - fail branch-creating flows if no prefix is configured
- `githubUsername` - avoids an API call when classifying PRs
- `timPath` - executable path for web-launched `tim` commands; overrides `TIM_PATH` for this project
- `lifecycle.commands` - start/stop dev servers or services around agent runs
- `lifecycle.env` - merge selected values into each managed workspace `.env`
- `subprocessMonitor` - opt-in timeouts for stuck Claude/Codex tool subprocesses
- `smallTasks` - executor/model for lightweight helper passes (defaults to `codex-cli` with `gpt-6-luna:medium`)
- `chat` - executor and model choices shown in the web Chat dialog
- `agentSession` - default executor and model for chat sessions started by the overseer or a project agent; falls back to `chat`
- `generate.linearChildIssueLabel` - optional Linear label to apply to issues created for child plans during generation
- `generate.queueWhenDone` - set to `true` to queue generated plans automatically
- `updateDocs` - controls automatic agent documentation updates; `applyLessons` is retained for manual finalization compatibility
- `artifactRetentionDays` - days before soft-deleted artifacts and artifacts on completed plans are eligible for purge (default 30)
- `mediaHost.baseUrl` - origin-only media host URL used by `tim pr upload-artifacts`
- `inbox.prs` - PR inbox behavior; `enabled` plus an `ignoreUsers` list that concatenates across config layers (see [PR inbox](#pr-inbox))
- `environment` - project-level variables rendered at process launch time with plan/workspace context
- `quality` - `production` (default) keeps the existing prompt requirements. With `quality: hobby`, the implementer writes code and tests, and the orchestrator reviews the changed code for logic errors, regressions, and missing required behavior. It verifies concrete fixes without repeated general reviews, separate tester or reviewer agents, or speculative production hardening. Explicit task requirements and existing protections still apply.
- `developmentWorkflow` - `pr-based` (default) uses pull requests, `trunk-based` hides pull request actions and adds `tim merge` and the **Merge to Main** action to merge a completed plan directly to `main`, or `squash-rebase` squashes a completed plan onto the latest `main` and pushes it directly. With `squash-rebase`, tim retries if `main` moves during the push and starts an agent only to resolve conflicts. It does not create a pull request and removes the plan branch after the push. Tim squashes only a plan that ends in `done` or `needs_review` with no open follow-up items. If the base branch of the plan is not merged yet, the run succeeds without a merge, the work stays on the plan branch, and the run result says so.
- `orchestratorInstructionMode` - how prescriptive the `tim agent` orchestrator is with its subagents; `detailed` (default) or `delegated`
- `subagents.advisor` - executor and model for the optional advisor consultation subagent; the orchestrator is only told about the advisor when both are set
- `review.remediationPlan` - set to `false` to stop a full-plan `tim review` from consulting the advisor for a remediation plan; only meaningful when `subagents.advisor` is configured
- `experimental` - opt-in flags for features not yet on by default. Set `implementerTests: true` to give code, tests, and checks to the implementer without a tester subagent. The review phase still runs. `agentMessaging` enables persistent collaborative agents.

PR creation and dual-review issue merging share the `smallTasks` defaults. Override both
in one place when you want to swap the lightweight model or executor:

```yaml
smallTasks:
  executor: codex-cli
  model: gpt-6-luna:medium
```

Configure the web Chat dialog with one or more executor/model choices. If `chat` is not set, the
dialog shows Claude Code and Codex CLI with their default models.

```yaml
chat:
  - executor: claude-code
    model: opus:medium
  - executor: codex-cli
    model: gpt-6-luna:high
```

To use a separate default for sessions started by the overseer or a project agent, add `agentSession` to the global or project config:

```yaml
agentSession:
  executor: codex-cli
  model: gpt-6
```

An explicit executor or model in the session request takes precedence. This does not change the model of the overseer or project agent conversation.

Ask the overseer or project agent to use `opus`, `sonnet`, `luna`, `terra`, `sol`, or `astra` for a chat session. Add an effort such as `luna:low` or `astra:persistent`; tim selects the executor. The agent can also choose Luna for a task it knows is very simple. See the [model choices and defaults](docs/session-tools.md#tools).

Add `chatPrompts` to show saved prompts on the left side of the Chat dialog. When you click a
prompt, its text replaces the text in the initial prompt field, so that you can edit it before
you start the session. You can set `chatPrompts` in the global config and in the project config.
tim merges the lists. When two prompts have the same name, the project prompt replaces the
global prompt.

```yaml
chatPrompts:
  - name: Review changes
    prompt: Review the changes on this branch and tell me about bugs.
  - name: Explain
    prompt: Explain how this code works.
```

The `simplify` block controls the optional code-simplification pass that runs after an agent finishes implementation and before proof generation and final review. `simplify.mode` accepts `after-completion` (default) or `never`; `simplify.model` and `simplify.executor` (`claude-code` or `codex-cli`) override the executor used for the pass; `simplify.include` and `simplify.exclude` add free-form scoping guidance. The standalone `tim simplify <planId>` command always runs regardless of `simplify.mode`.

```yaml
simplify:
  mode: after-completion
  executor: claude-code
  model: opus
  include:
    - Source and test files touched by the plan
  exclude:
    - Generated files
```

`orchestratorInstructionMode` picks how the `tim agent` orchestrator instructs its subagents. It changes the
orchestration prompt only; it is independent of the model and executor settings elsewhere in the config.

```yaml
orchestratorInstructionMode: delegated
```

- `detailed` (the default) assumes the orchestrator is the stronger model. It tells the orchestrator to name the
  files, required behavior, constraints, and verification steps for each subagent.
- `delegated` assumes the subagents are capable. The orchestrator points them at the plan details and the expected
  outcome, passes along what they cannot discover themselves (decisions already made, constraints from earlier
  phases, accepted review findings), and leaves the files, approach, and verification to them.

Both modes keep the same workflow: how the work is split, sequencing, review gates, plan updates, and the integrated
result stay with the orchestrator. The setting applies to the normal, simple, and TDD orchestration prompts, and
to the collaborative prompts used when `experimental.agentMessaging` is enabled.

### Advisor subagent

The advisor is an optional, read-only consultation role. The orchestrator is told to consult it whenever it
hits a question or a problem that would benefit from a smarter model reasoning with a more comprehensive
understanding of the system: architecture and design decisions, tradeoffs it cannot cleanly settle, confusing
or repeated failures, subtle bugs whose root cause is unclear, and review findings whose correct resolution is
not obvious. The advisor investigates and answers; it never edits files, writes tests, or commits, and it does
not replace the formal reviewer gate.

The advisor is off by default. It is enabled only when both an executor and a model for that executor are
configured, and only then does the orchestration prompt mention it at all:

```yaml
subagents:
  advisor:
    executor: claude-code
    model:
      claude: opus
```

Once it is configured, the advisor also does remediation planning. A full-plan `tim review` that reports a
blocking finding hands those findings to the advisor and asks for the root causes they share, the correct fix
for each cause, ordered remediation steps with file scope, findings to reject, and verification. The answer
comes back in the review output as `Advisor Remediation Plan` (`remediationPlan` in JSON), and the
orchestration prompt tells the orchestrator to drive its fixes from that plan rather than patching each
finding where it was reported — a literal fix at the reported line tends to move the defect a level up or down
and surface again in the next review round. The orchestrator is told to run the same consultation itself for
the rounds `tim review` does not cover, namely reviews it performed itself. See
[docs/review-iteration-policy.md](docs/review-iteration-policy.md#advisor-remediation-planning).

Only the model matching the configured executor counts, so setting `executor: claude-code` alongside a
`codex` model leaves the advisor disabled rather than running it on a default model. Custom advisor
instructions can be supplied with `agents.advisor.instructions`, like the other roles. You can also run it
directly with `tim subagent advisor <planId> --input "<question>"`; run by hand without configuration, it falls
back to the ordinary subagent executor and model precedence.

The `experimental` block holds opt-in flags for features that are not yet on by default. Every flag is optional and disabled when absent:

```yaml
experimental:
  agentMessaging: true
  implementerTests: true
```

`implementerTests` assigns implementation, test changes, and checks to the implementer in normal and TDD runs. It removes the tester subagent and keeps the existing review process. In TDD, the `tdd-tests` agent still writes the initial failing tests.

`agentMessaging` enables collaborative orchestration for `tim agent` sessions. When `true`, the orchestrator uses `StartTimAgent`, `ListTimAgents`, `SendTimAgentMessage`, and `StopTimAgent` tools to manage persistent subagents instead of synchronous `tim subagent` shell commands. Subagents can message each other and the orchestrator directly. Supported agent types are `implementer`, `tester`, `tdd-tests`, and `reviewer` (read-only, advisory). `FinishTimAgent` delivers its supplied result before returning, so the orchestrator can continue work while the subagent closes. A separate terminal notification reports exit or shutdown failure. Finish requests and the Claude process End control force shutdown after two minutes without provider output, using the existing stop policy. If a running subagent produces no output for 30 minutes, tim sends it a heartbeat message. The heartbeat tells the subagent to close lingering subprocesses and call `FinishTimAgent` only if its work is actually done; a subagent that is still working or waiting continues as before. Both `claude-code` and `codex-cli` executors are supported. The formal review gate remains a separate one-shot `tim review` command with fresh context and no messaging tools. When the flag is absent or `false`, all prompts and execution paths keep the current synchronous behavior. Config changes affect new `tim agent` sessions only; already running sessions keep their original mode. See [docs/agent-messaging.md](docs/agent-messaging.md) for the full operational reference, and [docs/agent-manager.md](docs/agent-manager.md), [docs/claude-mcp-bridge.md](docs/claude-mcp-bridge.md), [docs/persistent-claude-agent.md](docs/persistent-claude-agent.md), and [docs/persistent-codex-agent.md](docs/persistent-codex-agent.md) for internal details.

The web UI **Settings** tab stores per-project settings in SQLite. The project-level branch prefix there takes precedence over the config file value.

### Project Environment Variables

The top-level `environment` map defines project-level environment variables that tim renders with explicit plan and workspace context at process launch time. These variables and the reserved built-ins are applied across every tim-launched user process: lifecycle commands (startup/check/shutdown/daemon), post-apply commands, workspace post-clone/update commands, the Claude and Codex executor subprocesses, and the subagent, proof, review, and run-prompt workflows. Internal git/jj repository-maintenance plumbing is intentionally excluded.

```yaml
environment:
  DATABASE_NAME: 'app_{{ workspaceId ?? planId ?? "main" }}'
  DATABASE_URL:
    value: 'postgres://localhost/{{ workspaceId ?? planId ?? "main" }}'
    precedence: override-dotenv
```

**Key rules:**

- Variable names must use uppercase letters, digits, and underscores, and must not start with a digit.
- String shorthand uses normal priority (workspace `.env` can override it).
- Object form accepts `value` and optional `precedence: override-dotenv` to override workspace `.env`.
- Reserved built-in names cannot be redefined (see below).

**Template placeholders:**

| Placeholder     | Meaning                                                        |
| --------------- | -------------------------------------------------------------- |
| `workspaceId`   | Stable workspace task ID (recommended for deterministic names) |
| `workspaceName` | Mutable display name, falling back to `workspaceId` when unset |
| `workspacePath` | Absolute path to the selected execution workspace              |
| `repoPath`      | Absolute path to the original/main repository root             |
| `planId`        | Numeric plan ID                                                |
| `planUuid`      | Plan UUID                                                      |
| `planFilePath`  | Materialized plan file path                                    |
| `branch`        | Plan branch (from plan metadata or generated branch name)      |

Placeholders are referenced as `{{name}}` or `{{ name }}` (whitespace is allowed inside delimiters).

**Fallback expressions:** Use `??` to chain placeholders and quoted literals. The renderer picks the first available, non-empty value:

```yaml
DB_SUFFIX: '{{ workspaceId ?? planId ?? "main" }}'
```

- Unknown placeholder names are errors.
- Known placeholders whose values are unavailable are errors in simple `{{name}}` substitutions. Use a `??` fallback if a value may be absent.
- If no operand in a fallback chain resolves, tim fails before launching the child process.

**Reserved built-in variables:**

tim automatically provides these environment variables to child processes when their context values are available, even without an `environment` config block:

| Variable             | Corresponds to placeholder |
| -------------------- | -------------------------- |
| `TIM_WORKSPACE_ID`   | `workspaceId`              |
| `TIM_WORKSPACE_NAME` | `workspaceName`            |
| `TIM_WORKSPACE_PATH` | `workspacePath`            |
| `TIM_REPO_PATH`      | `repoPath`                 |
| `TIM_PLAN_ID`        | `planId`                   |
| `TIM_PLAN_UUID`      | `planUuid`                 |
| `TIM_PLAN_FILE_PATH` | `planFilePath`             |
| `TIM_BRANCH`         | `branch`                   |

Built-ins are tim-owned: they override same-named values from inherited shell env and workspace `.env`. Explicit per-command/per-executor `env` overrides are the only way to replace a reserved built-in.

The `environment` block also rejects the internal agent-identity variables `TIM_AGENT_MESSAGING_DIR`, `TIM_AGENT_ID`, `TIM_AGENT_NAME`, `TIM_AGENT_TYPE`, and `TIM_AGENT_ROLE`. These are set by tim for its own processes and have no template placeholder. See [docs/agent-messaging.md](docs/agent-messaging.md).

**Precedence (from lowest to highest):**

1. Inherited shell environment (`process.env`)
2. Normal-priority project `environment` variables
3. Workspace `.env` file
4. High-priority project `environment` variables (`precedence: override-dotenv`)
5. Reserved built-in `TIM_*` context variables
6. Explicit per-command/per-executor `env` overrides

**Workspace detection foundation:** The context helpers can detect when tim runs inside a registered workspace root or any child directory inside one, select the nearest workspace, and populate workspace context (`workspaceId`, `workspaceName`, `workspacePath`) without needing an explicit workspace flag. In an unregistered primary/main checkout, workspace-specific values are unavailable.

**Lifecycle command references:** Lifecycle commands receive the project environment layer and can reference configured variables with normal shell expansion because they run through a shell:

```yaml
lifecycle:
  commands:
    - title: Create workspace database
      command: 'createdb "$DATABASE_NAME"'
      runIn: [agent]
```

Each command may define `command` (run at startup), `shutdown` (run when the agent run ends), or both. For `mode: daemon`, `command` starts a background process and `shutdown` (optional) stops it gracefully; daemons are also force-killed on exit if no `shutdown` is given. Shutdown commands run in reverse config order.

**Shutdown-only commands:** Omit `command` and provide only `shutdown` to run something exclusively at shutdown (for cleanup that has no startup counterpart):

```yaml
lifecycle:
  commands:
    - title: Tear down test database
      shutdown: 'dropdb "$DATABASE_NAME"'
```

Use `runIn: [agent]`, `runIn: [review]`, `runIn: [proof]`, `runIn: [pr-fix]`, `runIn: [ci-fix]`, `runIn: [shell]`, or `runIn: [autoreview]` to scope setup to a specific command context. `pr-fix` also applies to `tim pr decide`. Omit `runIn` for shared setup.

**Workspace `.env` updates:** Use `lifecycle.env` for values that tim must write into each
managed workspace `.env` when it selects or creates that workspace. String values add or update
keys. A `null` value removes the key. Tim preserves unrelated workspace-specific values and does
not copy `.env` from the primary workspace.

```yaml
lifecycle:
  env:
    SHARED_API_URL: 'https://api.example.test'
    OLD_SHARED_VALUE: null
```

**Secrets:** The `environment` block is for deterministic, non-secret configuration values. Store secrets in your shell environment, global `~/.config/tim/config.yml` (which is not checked into source control), or workspace `.env` files.

## Proof Generation

The optional `proofGeneration` block adds a phase that finds out if a completed plan works. An executor runs the product in named scenarios and records a result for each one. tim calculates the overall result, writes a report, and attaches the report and the evidence (screenshots, videos, transcripts) to the plan. The phase applies to all plans, also to backend-only plans. If the block is not configured, the phase is skipped.

The scenarios come from the `## Acceptance Scenarios` section of the plan. The executor adds its own scenarios for risks that it sees in the diff. Older plans use their `Manual Testing Runbooks` instead. Each scenario has one or more checks, and each check has one state:

- **pass** - the expected result occurred. The report names each service that was simulated.
- **fail** - the observed result contradicts the expected result. The report shows the steps to reproduce it.
- **not verified** - the check did not run or did not decide the question. The report shows the reason and the action that would make the check possible.
- **outdated** - the expectation was changed on purpose, and the plan records the decision.

The overall result is **Failed**, **Not verified**, **Passed with gaps**, or **Passed**. A crashed run or an invalid results file never gives a pass. An earlier failure stays in the result until a later run checks it again and it passes.

On a remote host, tim also sends the proof result and its evidence to the server. If the server is not available, tim shows a warning and sends the result later. It does not send the evidence files later. Run proof again to get them on the server.

The `instructions` field is **prompt material, not a command**. The executor reads the plan, the changed-file list, and your `instructions`, and then uses the tools that make sense (Playwright, curl, scripts, dev server, …). It writes its files in `.tim/proofs`.

```yaml
proofGeneration:
  mode: after-completion # or 'never' to disable the automatic agent phase
  executor: claude-code
  model: opus
  maxFixRounds: 2 # fix sessions for failures; 0 starts none
  instructions: |
    To demo this SvelteKit app:
    1. Start the dev server with `bun run dev` (it listens on localhost:5173).
    2. Use Playwright (already installed) to drive the browser. A helper lives at tests/proof_helpers.ts.
    3. For each user-facing feature added in the plan, capture at least one screenshot and one short video.
    4. Save screenshots as PNG and videos as WebM. Keep file sizes small.
    5. Copy any seed-data scripts used for the proof run into the artifacts directory.
    6. Do not modify source files outside the artifacts directory.
```

Three entry points trigger proof generation:

- **Agent run** – when `proofGeneration.mode` is `after-completion`, the agent runs the proof phase and the fix loop after the simplify pass and before the final review. The documentation update with the mode `after-review` is after the final review. The agent skips proof only when the plan already has a result that is current and not **Failed**. The log says why proof runs: no result, Failed, stale (with the changed files), or unknown. A proof error never blocks the remaining steps.
- **CLI** – `tim proof <planId>` runs the phase manually and only reports. Add `--fix` to start the fix loop. Pass `--auto-workspace` to run in a free managed workspace instead of the current checkout (an epic always uses a workspace), `--executor <name>` and `--model <model>` to override the configured defaults.
- **Epics** – `tim proof <epicId>` checks the finished product of all implemented child plans in one run, and stores the result on the epic. It always uses a workspace. `--fix` works only when the child plans end in one branch that is not merged. **Ready for Epic Proof** on the Active Work page lists the epics that need this run: all child plans are reviewed (or their PRs are not drafts), and the epic has no result, a stale result, or a result that is **Failed** or **Not verified**. Run proof before the last PR merges, because `--fix` is not possible after that. See [Epics](docs/proof-generation.md#epics).
- **Web UI** – the **Generate Proof** action on the plan detail page launches `tim proof` as a detached session that streams output through the normal session-discovery infrastructure. The button is shown only when the project has `proofGeneration.instructions` configured and the plan status is `needs_review`, `review_deferred`, `reviewed`, or `done`. For an epic, one work-complete child plan is sufficient.
- **Results in the web UI** – the plan page and the PR page show a result label (**Failed**, **Not verified**, **Passed with gaps**, or **Passed**) with the counts and the run time. The label links to the proof page. The proof page shows the failures first, then the gaps with the action to verify them, the passes, and the outdated expectations. It also shows the fix history and the errors. When a failure can be fixed, the **Fix failures** button starts `tim proof <planId> --fix --only-failed`. Plans that have only proof files from before structured results show **No structured result**.
- **Current or stale** – tim stores a patch identity with each result: one hash for each changed file, without Markdown and test files. The label shows if the result is **current**, **stale**, or of unknown currency for the PR head or the plan branch. A rebase or a base change outside the patch keeps the result current. A stale result names the changed files and shows a **Run proof again** button. On the PR page, **Changes since proof** shows the diff between the checked code and the current code, without the changes that come only from a rebase.
- **Manual checks** – on the proof page, you can mark a gap as **Checked by hand** or accept a failure, each with a required note. A result where you accepted each failure shows **Accepted by hand**, never **Passed**. A manual check applies only while the newest result has the same check, no later run checked the scenario, and the code did not change. An accepted failure does not start a fix session, is not in the plan note and the PR failure block, and lets the agent skip a current result. Plan reviews get the notes. The stored result does not change.

### Fix loop

When a check failed, the fix loop starts a fix session with the failed checks and their steps to reproduce. tim then runs the `postApplyCommands`, commits, and runs proof again for the failed scenarios and the ones that the fix can affect. This repeats until no check fails, or until the limit is reached. A gap never starts a fix session.

- `proofGeneration.maxFixRounds` is the maximum number of fix sessions. The default is 2. The value 0 starts no fix session.
- The fix session uses `defaultExecutor` and the normal execution model. `proofGeneration.executor` and `proofGeneration.model` apply only to the proof agent.
- The fix agent can conclude that a failure is not a defect. It must give a reason. When it gives a reason for each failed check, the proof badge shows **Failures dismissed** in yellow. The stored result stays **Failed**, and the proof page shows each reason.
- If a `postApplyCommands` command fails after a fix, the loop stops. `tim agent` and `tim proof --fix` then stop with an error.

```bash
tim proof 123 --fix                      # Run proof, and then fix the failures
tim proof 123 --fix --only-failed        # Start with a fix session for the stored failures
tim proof 123 --fix --max-fix-rounds 1   # Override the configured limit
tim proof 123 --only-failed              # Run proof again for the failed scenarios, without a fix
```

A proof session linked to a PR counts as an active fix session for its stack. When the session ends, it wakes the shepherd bot if the bot watches that PR.

`tim proof --fix` commits your pending work before the first session. When the plan has an open PR, check out its branch first or use `--auto-workspace`. tim pushes the branch when a fix session changed the code. When the PR was split into a stack, the fix agent puts each fix on the branch that has the defect, and restacks and pushes the branches above it. `tim proof` does not change the plan status.

When failures remain in `tim agent`, the plan gets the status `needs_review`, and tim still creates the PR according to the project settings. After each proof run, tim writes the failed scenarios in a marked block at the start of the plan note, and removes the block when no failure remains. It does not change your own text in the note.

When a proof fix session changed the code, the final review also runs for a plan that the agent completed in one iteration. `--no-final-review` turns it off.

When final review saves open findings or proof failures remain, the plan stays in `needs_review`. The agent still creates a PR according to the project settings. When the final review adds follow-up items and you stop the agent, the plan has open follow-up items. Then the agent does not create a PR and does not request the draft preparation, also when proof failures remain. If the project normally sets completed plans to `done`, `prCreation.autoCreatePr: done` also applies to this run.

You can run proof again at any time. tim clears `.tim/proofs` before the run, and replaces the earlier proof artifacts (marked with a `tim-proof:` prefix) only after it saved the new result and attached the new files. If no check finished, the earlier artifacts stay. If the executor stops with an error, tim still saves the result and `tim proof` exits with an error. A **Failed** result is a completed run, so `tim proof` exits with 0. Files that are larger than the 100 MB artifact limit are skipped with a warning. `.tim/proofs` is in the tim-managed `.tim/.gitignore`.

Before the proof executor runs, `tim proof` starts configured `lifecycle.commands` in the `proof` context after workspace setup, so proof-specific setup can use `runIn: [proof]`.

Proof artifacts can be published to a PR with `tim pr upload-artifacts <planId>` after configuring `mediaHost.baseUrl` and exporting `MEDIA_HOST_API_KEY`. The command is mechanical: it does not run an executor or check out the PR branch. It uploads all current non-deleted plan artifacts except `report.md`, turns `report.md` into the comment body when present, rewrites markdown references to signed media-host URLs, uploads a rendered `index.html` full report, and updates the same per-plan marked PR comment on reruns. Use `--pr <urlOrNumber>` to target one PR; otherwise all open linked PRs are updated. If the plan has linked Linear issues and `LINEAR_API_KEY` is available from the plan project's workspace environment or process environment, the command also posts or updates a Linear comment using direct Linear uploads for image artifacts.

tim writes the newest result in the description of the open PR of the plan: a sentence about the remaining failures at the start, and a table with one row for each scenario at the end. Each block is between `<!-- tim:proof-` markers. tim replaces the blocks after each proof run and after a split, and does not change the other text. In a split stack, only the top PR has the blocks. This does not need a media host. The PR comment does not list `results.json`, and it shows the first part of a report that is too long, with a link to the complete report. Plan reviews, such as the final review, also get the newest result in their prompt.

See [`docs/proof-generation.md`](docs/proof-generation.md) for more detail.

## Split a Pull Request

The optional `prStacking` block adds a final `tim agent` phase for large changes. The phase runs after the main PR exists and after automatic proof upload. It asks the configured Claude Code or Codex CLI executor to rewrite the branch into one commit per vertical slice, create a branch and draft PR for each lower slice, and keep the original branch and PR at the top of the stack.

Set `autoStack: true` and `minChangedLines` to enable the automatic phase. Automatic stacking is disabled when `autoStack` is absent or false. You can keep `minChangedLines` configured as the target size for manual stacking. Tim measures additions plus deletions against the effective base of the main PR. It skips the phase when the measured value is lower than the configured value. If `minChangedLines` is absent, Tim skips the complete phase, including the GitHub PR lookup. No default threshold is applied.

```yaml
prStacking:
  autoStack: true # optional; disabled when absent
  minChangedLines: 500
  executor: codex-cli # optional; falls back to defaultExecutor
  model: gpt-6.2-sol # optional; falls back to models.execution
```

The executor can decide that the change has no useful vertical split. In that case, it must leave the history and PR unchanged. When it creates a stack, each PR body contains a marked Split section that lists the PRs in merge order and explains the scope of each slice. Each lower PR body uses the same Summary, Changes, and Decisions sections as `tim pr create`, written for that slice only. Plan-wide sections, such as the plan-level "Out of scope" subsection, stay only in the original PR. After the split, tim writes the proof result again in the original PR and removes it from the lower PRs. Tim associates every PR in the stack with the original plan without changing the plan file. New lower PRs are drafts. The original PR keeps its existing draft or ready state. Lower-slice branch names preserve a leading plan number from the original branch but do not repeat external issue-tracker IDs, such as a trailing Linear issue tag, and lower-slice PR descriptions use non-closing issue references such as `Related to ENG-123`. A split failure produces a warning and does not change the successful agent result.

During implementation, the agent records possible slice boundaries in a `### PR Split Hints` subsection of the plan's `## Current Progress` section. The split phase uses these hints as input, but it checks them against the diff and can ignore them. Most slices are substantial units of functionality, but the split can also make a small slice (for example, about 100 changed lines) for a self-contained change such as a preparatory refactor or a shared helper, when that makes the stack easier to review.

The agent runs the relevant checks on each slice. It reports confirmed pre-existing failures and continues with the split if the split does not make them worse. It corrects failures that the split introduces or makes worse before publishing the stack.

Run `tim pr split <planIdOrBranch>` to split a PR manually. The previous `tim pr stack` command is an alias. The argument can be a plan ID or the plan's branch name. Use `--base <branch>` to override the base branch, or to split a branch that does not belong to a known plan. In that case, Tim can rewrite the branch and its PR but cannot associate the resulting PRs with a plan. This command runs the phase even when the automatic `minChangedLines` threshold is not configured or the change is below that threshold. Select **Split PR** on the plan detail page or in the dashboard attention actions to start the same operation.

## Subprocess Monitor

Agent sessions can get stuck when Claude Code or Codex starts a long-running tool command, such as `pnpm test`, and that command hangs. `subprocessMonitor` lets the main tim process watch descendants of the Claude/Codex executor and kill matching commands that exceed a configured timeout, returning control to the coding agent.

The monitor is opt-in. If `subprocessMonitor.rules` is empty or unset, no monitor runs.

```yaml
subprocessMonitor:
  pollIntervalSeconds: 5
  rules:
    - match: ['pnpm test', 'bun run test']
      timeoutSeconds: 600
      description: Test commands
    - match:
        - vitest run
        - regex: 'pnpm\s+.*test'
          flags: i
      timeoutSeconds: 300
      description: Vitest and pnpm tests
```

String matchers are case-sensitive checks against the full command line that require word boundaries on both sides of the matched string. Regex matchers use `{ regex: string, flags?: string }`; allowed flags are `i`, `s`, `m`, `u`, and `v`. Stateful flags `g` and `y` are rejected when the monitor rules are normalized before an executor starts, and empty string or regex matchers are rejected.

If a process matches multiple rules, the shortest `timeoutSeconds` wins. Rule arrays concatenate across global, repo, and local config files; `pollIntervalSeconds` is a scalar and follows the usual local override behavior.

When a timeout is exceeded, tim sends `SIGTERM`, waits 5 seconds, then sends `SIGKILL` if the process is still alive. Each kill logs a structured warning with the PID, rule label, elapsed time, timeout, and command line.

Target leaf commands, such as `vitest run` or `pnpm test`, rather than broad process names like `node` or `bash`. The root executor PID is excluded automatically, but descendant shells are not. The monitor only runs during agent sessions that spawn Claude Code or Codex executors.

## Media Host

`bun run media-host` starts a small standalone Bun server (`src/media-host/server.ts`) for hosting uploaded text, images, and small videos. Uploads are gated by a bearer API key; reads are gated by a salted hash of the file path, so a URL can only be read by someone holding a signature minted from the signing secret.

To let `tim pr upload-artifacts` publish plan artifacts to this server, set the tim config `mediaHost.baseUrl` to the server's origin-only URL and export the same `MEDIA_HOST_API_KEY` in the shell that runs `tim`.

Configuration is read from the environment:

| Variable                      | Required | Default                         | Purpose                                           |
| ----------------------------- | -------- | ------------------------------- | ------------------------------------------------- |
| `MEDIA_HOST_API_KEY`          | yes      | —                               | Bearer token required to upload files             |
| `MEDIA_HOST_SIGNING_SECRET`   | yes      | —                               | Secret (salt) used to sign and verify read access |
| `MEDIA_HOST_DIR`              | no       | `~/.local/share/tim/media-host` | Directory that stores uploaded files              |
| `MEDIA_HOST_PORT`             | no       | `8125`                          | Listen port                                       |
| `MEDIA_HOST_HOST`             | no       | `0.0.0.0`                       | Listen host                                       |
| `MEDIA_HOST_MAX_UPLOAD_BYTES` | no       | `104857600` (100 MiB)           | Maximum upload size; larger uploads return `413`  |

**Upload** with `PUT` (or `POST`) to any path and a bearer token. The response includes the path-bound read URL:

```bash
curl -X PUT \
  -H "Authorization: Bearer $MEDIA_HOST_API_KEY" \
  --data-binary @cat.png \
  http://localhost:8125/images/cat.png
# => {"path":"images/cat.png","size":12345,"url":"/images/cat.png/sig=<hash>"}
```

**Read** with the signed path returned from the upload response. The server also accepts the older `?sig=<hash>` query form for existing links. The content type is inferred from the file extension. Requests without a valid signature get `403`:

```bash
curl "http://localhost:8125/images/cat.png/sig=<hash>"
```

Upload paths are confined to the storage directory — path-traversal attempts (including percent-encoded separators) are rejected with `400`.

## Known Issues and Workarounds

**Missing branch prefix**

Projects with `requireBranchPrefix: true` cannot create branches until a prefix is configured. Set one for the project in the web UI **Settings** tab or in `.tim/config/tim.local.yml`:

```yaml
branchPrefix: di/
```

Use a unique prefix per developer to prevent accidental PR-to-plan matching from branch names.

**Claude permissions in new workspaces**

Claude Code ignores `permissions.allow` entries in a project's `.claude/settings.json` and `.claude/settings.local.json` until you trust the directory. New workspaces are not trusted. When tim starts Claude, it reads the `allow`, `ask`, and `deny` rules from these files and gives them to Claude with `--settings`, so they apply in all workspaces. Claude can still show a warning that it ignored the entries from the project files.

## More Documentation

- [`docs/import_command.md`](docs/import_command.md) - CLI and web issue import behavior
- [`docs/linear-integration.md`](docs/linear-integration.md) - Linear setup and supported issue formats
- [`docs/boardflow-integration.md`](docs/boardflow-integration.md) - Boardflow setup, issue formats, and supported features
- [`docs/slack-integration.md`](docs/slack-integration.md) - Slack review notification setup and CLI reference
- [`docs/multi-workspace-workflow.md`](docs/multi-workspace-workflow.md) - active plans in workspaces, locking, and sync behavior
- [`docs/web-interface.md`](docs/web-interface.md) - web architecture and UI workflow details
- [`docs/runner.md`](docs/runner.md) - remote runners and hosts: Tailscale setup, registration, the connection protocol, fatal errors, and launchd and systemd services
- [`docs/database.md`](docs/database.md) - SQLite-backed plan storage and materialization
- [`docs/correct.md`](docs/correct.md) - repeated review findings: outcome rules, class states, decisions, and the weekly run
- [`docs/scheduled-tasks.md`](docs/scheduled-tasks.md) - scheduled agent prompts: schedule, result file, proposals, inbox, and the result command
- [`docs/proof-generation.md`](docs/proof-generation.md) - proof scenarios and results, the fix loop, currency, manual checks, and PR artifact uploads
- [`docs/agent-messaging.md`](docs/agent-messaging.md) - central reference for collaborative orchestration: flag, tool sets, agent types, naming, capacity, delivery, lifecycle, workspace coordination, TDD ordering, advisory vs formal review, and the mailbox transport
- [`docs/agent-manager.md`](docs/agent-manager.md) - the orchestrator-owned agent manager: naming, capacity, start, list, send, and the finish/stop/terminal lifecycle
- [`docs/agent-conversations.md`](docs/agent-conversations.md) - Codex and Claude conversations that the server owns: provider and model, permissions, file-based memory, start on demand, thread resume, idle stop, and the message record
- [`docs/claude-mcp-bridge.md`](docs/claude-mcp-bridge.md) - the internal `tim` MCP server for Claude: permission approval, role-scoped agent tools, and prompt serialization
