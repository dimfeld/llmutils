# Boardflow Integration

tim can use [Boardflow](https://board.deviceflow.com) as its issue tracker. Boardflow is the Deviceflow team's internal collaboration board. tim calls the Boardflow REST API (`<BOARD_URL>/api/v1`) directly. You do not need the `board` CLI, but tim reads the same credentials as the CLI.

## Setup

1. Register an agent in Boardflow: **Settings → Your agents**. Boardflow gives you a one-time setup code.
2. Run `board setup <code> --url https://board.deviceflow.com`. This writes `BOARD_URL`, `BOARD_CLIENT_ID` and `BOARD_CLIENT_SECRET` to `~/.config/boardflow/env`.
3. Set the tracker in `.tim/config/tim.yml`:

   ```yaml
   issueTracker: boardflow
   ```

   To use Boardflow together with Linear (or GitHub), keep one tracker as the default and add the other one. See [Using more than one tracker](#using-more-than-one-tracker).

tim reads the credentials from the first of these sources that sets `BOARD_URL`:

1. The `.env` file in the project's primary workspace (when tim knows the project)
2. The process environment
3. An env file. tim uses the first of these files:
   1. `boardflow.env` in the tim config directory (default `~/.config/tim/boardflow.env`, or the file at `TIM_BOARDFLOW_ENV_FILE`), when it exists
   2. The file at `BOARD_ENV_FILE`
   3. `$XDG_CONFIG_HOME/boardflow/env` (default `~/.config/boardflow/env`)

All settings come from the same source. tim does not mix values from two sources.

### Separate credentials for tim

To give tim a different Boardflow agent than the one that your `board` CLI uses, put its settings in `~/.config/tim/boardflow.env`. Use the same format as `~/.config/boardflow/env`. To make this file, run `BOARD_ENV_FILE=~/.config/tim/boardflow.env board setup <code> --url https://board.deviceflow.com`.

When this file exists, `tim` and the web server set `BOARD_ENV_FILE` to it when they start. This value replaces a `BOARD_ENV_FILE` value from your shell. All child processes get this value, which includes the agents, their subagents and the commands that they run. Thus the `board` CLI in an agent uses the same credentials as tim. A `BOARD_URL` in the process environment or in the workspace `.env` file still takes precedence over the file, for tim and for the `board` CLI.

| Variable              | Purpose                                                                 |
| --------------------- | ----------------------------------------------------------------------- |
| `BOARD_URL`           | Required. The Boardflow origin, such as `https://board.deviceflow.com`. |
| `BOARD_CLIENT_ID`     | The Cloudflare Access service token ID.                                 |
| `BOARD_CLIENT_SECRET` | The Cloudflare Access service token secret.                             |
| `BOARD_DEV_IDENTITY`  | A development identity. It works only with a local development server.  |

If Cloudflare Access rejects the token, the API answers with a redirect or a login page. tim then shows an error that tells you to check the credentials.

## Issue references

Boardflow issue keys have the form `BF-12`. The prefix is the same for all issues in one Boardflow deployment. tim accepts:

- An issue key: `BF-12`
- An issue number: `12` or `#12`
- An issue URL: `https://board.deviceflow.com/issues/BF-12`
- A thread URL: `https://board.deviceflow.com/threads/t_abc123def456`
- A branch name that ends with an issue key: `123-fix-login-bf-12`

A bare key such as `BF-12` has the same form as a Linear key. In a project that uses only Boardflow, all keys go to Boardflow. In a project that also uses Linear, tim uses the key prefix to select the tracker (see [Using more than one tracker](#using-more-than-one-tracker)).

tim stores the issue as `<BOARD_URL>/issues/<KEY>` in the plan's `issue` list. This form carries the key, so branch names, workspace descriptions and the triage bot can use it.

## Using more than one tracker

A project can use Boardflow and Linear at the same time:

```yaml
issueTracker: linear # the default tracker
additionalIssueTrackers:
  - boardflow
boardflow:
  issuePrefix: BF # optional; the default is BF
```

tim selects the tracker for each issue reference:

1. A URL goes to the tracker that owns it: Boardflow `/issues/` and `/threads/` URLs, `linear.app` URLs, and GitHub issue URLs.
2. A key such as `BF-12`, or a branch name that ends with one, goes to Boardflow when the project uses Boardflow and the prefix is `boardflow.issuePrefix`. Another key, such as `DF-123`, goes to Linear when the project uses Linear.
3. Other input, such as a bare number, goes to the default tracker.

This applies to `tim import`, `tim workspace add --issue`, and the web **Import Issue** page. The web page is available when any of the project's trackers has credentials.

A plan can link to issues in both trackers. When `tim agent` starts, tim moves each linked issue in its own tracker. tim changes only issues of trackers that the project uses.

Linear-only features, such as Linear documents during `tim generate` and the Linear review links on pull requests, work when Linear is the default tracker or an additional tracker.

The triage bot has a separate source switch for each tracker, so you can turn on Linear issues and Boardflow issues together.

## Features

### Import

`tim import BF-12`, `tim workspace add --issue BF-12`, and the web **Import Issue** page create a plan from a Boardflow issue.

- The first message of the thread is the issue description. The other messages are comments.
- Issues that this issue is `blocked_by` become dependencies when they already have plans. This uses the same rules as Linear.
- The Boardflow project name and description go into the plan's project information.
- Boardflow has no sub-issues. The `--with-subissues` and `--with-merged-subissues` options import the single issue and show a warning.

### Agent runs

When `tim agent` starts, tim moves each linked Boardflow issue that is in `triage` or `open` to `in_progress`. If the issue has no assignee, tim also assigns it to the person that the Boardflow credentials represent. A team automation without a person does not assign the issue. Issues in other statuses do not change. For a child plan, tim also moves the issue of the nearest ancestor plan that is linked to a Boardflow issue, because child plans do not get issues of their own.

### Branches and pull requests

The branch name for a plan that is linked to a Boardflow issue ends with the lowercase key, such as `123-fix-login-bf-12`. Boardflow's GitHub integration links a PR to the issue when the branch name ends with the key. It then moves the issue to `in_review` when the PR opens and to `ready_to_release` when it merges.

`tim pr create` tells the agent to put `Closes BF-12` in the PR body, which also links the PR as a closing PR.

### Plans split from a Boardflow issue

When `tim generate` splits a Boardflow-linked plan, the child plans do not get Boardflow issues. tim tracks their progress on the parent's issue (the issue of the nearest linked ancestor):

- **Agent start.** The first child that starts moves the issue from `triage` or `open` to `in_progress`.
- **Related PRs.** The PR of a child plan is related to the issue. The PR body has `Related to BF-12` and no closing keyword. A related PR does not change the issue status.
- **The final PR closes the issue.** The PR of the final child has `Closes BF-12`. A child is final when all of the other leaf plans under the linked ancestor are finished (`needs_review`, `reviewed`, `review_deferred`, `done`), `cancelled` or `deferred`, or already have a PR. So the last PR that tim creates closes the issue. Boardflow then moves the issue to `in_review` when that PR opens and to `ready_to_release` when it merges.
- **Split PRs.** When tim splits a child's PR, the lower PRs are related to the issue. The top PR uses the same closing or related rule as the child's original PR.
- **Hand-set links.** After tim creates or updates the PR, it also sets the link with `PUT /issues/BF-12/pull-requests` (`related` or `closing`). A hand-set link wins over the text in the PR body, so a wrong keyword from the agent does not close the issue too early.
- **Only one closing PR.** Before tim selects `closing` for a child's PR, it reads the PRs of the issue. When another PR that is not closed already closes the issue, the new link is `related`. This applies when you update the PR of an earlier child after the final child has a PR.

Limits:

- If the closing PR merges before a related PR, the issue moves to `ready_to_release` before all work is merged.
- If you add a new child plan after the closing PR exists, that PR still closes the issue. Change the link in Boardflow if necessary.

When `tim` splits a PR into a stack, the lower branches do not get the issue key. Only the top PR closes the issue.

### Triage bot

Select **Boardflow issues** in the triage settings. The bot fetches the open Boardflow issues (`triage`, `open`, `in_progress`, `in_review`, `blocked`) that are assigned to you, and the unassigned open issues that you created. The **Ask agent** action tells the agent to use the `board` CLI.

### Inbox

The web server can poll your Boardflow inbox and show it on the **Inbox** tab. Boardflow keeps one inbox for each person, so one tim project handles the whole inbox. Set it in the global config:

```yaml
boardflowInbox:
  project: github.com__owner__repo # a repository ID or a numeric project ID
  pollIntervalSeconds: 120 # optional
  prepare: false # optional: true drafts replies without a request from you
  executor: codex-cli # optional: codex-cli or claude-code
  model: gpt-6-luna:high # optional
  autoStartChatForMentions: false # optional
  chatExecutor: claude-code # optional
```

tim reads the credentials as described in [Setup](#setup), with the `.env` file of the handling project's primary workspace first.

How it works:

1. Every poll reads the open items (`GET /inbox?state=unacknowledged`) and stores them in the local tim DB (`boardflow_inbox_thread` and `boardflow_inbox_item`). Items are grouped by thread. Project updates without a thread get an entry of their own. Events that you caused are skipped. tim also stores a short detail of each event from its payload, such as `In progress → In review` for a status change or `Priority: None → High` for an issue update (`src/common/boardflow/inbox_detail.ts`). The Inbox tab and the preparation prompt show it after the reason, so you do not have to open the thread to see what changed. The inbox excerpt of Boardflow is cut at about 280 characters, so after it stores new items the poll also reads their threads (`GET /threads/{id}`, at most 10 threads in one poll) and stores the full text of each item's message in `boardflow_inbox_item.message_body`. When the thread or the message is gone, tim stores the excerpt instead. When the read fails, the next poll tries again. A list that Boardflow made before you acknowledged or reopened an item in tim does not change that item (`listedAt`). The Inbox tab shows the full text under each item, with the agent's summary below it. A long message shows three lines and a **Show full message** button.
2. Each thread gets a kind from its open items. A mention or a reply makes it a **conversation**. An assignment or a status change of an issue makes it an **issue**. Other items are **updates**. A `review.requested` event has no thread; tim reads the pull request from its payload (`src/common/boardflow/review_request.ts`), makes one entry for each pull request, and shows it as a **review request** with the login of the person who asked. **Review in Boardflow** opens the Boardflow review page, the `owner/repo#N` text opens GitHub, and **Open PR page** opens the PR in tim. The last link uses the tim project of the PR's repository, which can be different from the project that handles the inbox. It shows only when the tim PR page can show the PR: tim has its status, and you wrote it, reviewed it, or were asked directly (not only through a team) to review it. When tim has the status of the PR, the entry also shows it (`src/common/boardflow/pull_request_status.ts`): the state, the checks, conflicts, the people who approved it, requested changes, your own review, and if you are the only reviewer. This uses the same rules as the PR lists (`src/common/github/review_requests.ts`), so bots and the PR author do not count.
3. When you select **Prepare a draft reply**, the runner starts `tim boardflow-inbox prepare <id>` in the primary workspace. With `prepare: true`, it also does this for each conversation with new message items. The instructions that you type go into the prompt, together with the last draft when it still applies. One preparation runs at a time. When the handling project cannot launch on the server (for example, its host policy names a runner host), the request stays pending and only the server log tells why (see [Server-only launches](runner.md#server-only-launches)). The command marks the items as read in Boardflow (not acknowledged), locks an auto workspace on the trunk branch, and runs an agent there. The project must have auto workspaces; the preparation does not run in the primary workspace. The agent reads the code of `origin/<trunk>` with `git grep` and `git show`. When the thread refers to work that can be in progress, also when it has no linked issue, the agent tries to find the branch or PR of that work and reads it. It can fetch and check out that branch. It does not edit files. It names the branch in the context notes. tim gives the agent the PRs that are linked to the thread's issue. It returns a summary, the question for you, a draft reply, and notes about what it found. It does not post to Boardflow. With `prepare: true`, new message items in the thread start a new preparation. Items without a message, such as a status change or an assignment, do not start a preparation. When no open item of a thread has a message, for example when only a status change such as `In review → Ready to release` is open, the thread shows only its items. The Inbox tab does not show the result of an earlier preparation (its messages are acknowledged) and does not offer **Prepare a draft reply**. The runner also does not start such a preparation and stops one that runs.
4. The stored results apply only while a message that they cover is open (`result_item_id`, `resolveBoardflowInboxPreparation`). So the draft for an old message does not show for a new one. A reply removes the results.
5. When a preparation finishes or fails, the runner sends the `boardflow:prep-finished` event one time (`prep_notify`). The browser shows a notification, or a toast when the tim window has the focus. Both open `/projects/<id>/inbox?thread=<id>`, which scrolls to the thread and highlights it. The thread also shows in **The agent is done with** at the top of the inbox until you look at it (`prep_unseen`).
6. The Inbox tab shows a dot while there are items that you did not see, or finished preparations that you did not look at. Opening the Inbox page marks the items as seen.
7. The inbox has three parts (`groupBoardflowInboxThread`): conversations that can need a reply and review requests, then issues, then the collapsed **Updates**. A conversation does not move to a lower part while the page is open.
8. The reply field shows for each thread with an open message, also while the preparation waits, runs, or failed. Results that are ready when the thread first appears on the page show immediately. Results that arrive later (also from a second preparation) do not change the page: the thread shows a **Load context** button, and the summary, the notes, and the suggested reply show after you select it. If you already typed a reply, your text stays in the field. The suggested reply then shows above it, with a **Replace my text with this reply** button. When the field contains a suggested reply that you did not change, focus selects all of its text. A page reload shows the latest results. The browser keeps the text that you typed (`localStorage`) until you send it, acknowledge the thread, or the thread leaves the inbox.

Boardflow is the source of truth:

- **Send reply** posts the text (`POST /threads/{id}/messages` with an `Idempotency-Key`), then acknowledges the items of the thread that the page showed. An item that arrived later stays open. The key has the text and the message that the reply answers, so a retry does not post twice, but the same text can answer a different message. When only the acknowledgement fails, the UI says that the reply is posted. The reply is marked as a reply (`reply_to_id`) to a message of an open `mention` or `subscribed_reply` item of the thread. By default this is the newest such item. When the thread has more than one such message, an **In reply to** list above the reply lets you choose a different one. The UI always sends the selected message, and the selection stays fixed after you start to edit the reply, so a message that arrives while you type does not become the target. The server never chooses a message itself. When the thread has no such item, the reply goes to the thread itself. The reply shows your agent attribution, such as "Dan / Coding Agent".
- **Ack** acknowledges the items that the page shows, without a reply. The [overseer and project agents](session-tools.md#inbox-and-scheduled-tasks) can also acknowledge items that they handled, but they cannot send a reply with these tools. **Ack All** does this for all threads, except the snoozed ones, and **Ack all updates** for the updates. **Undo** in the toast opens the items again in Boardflow (`PATCH /inbox/{id}` with `acknowledged: false`).
- **Snooze** is local to tim. It hides the thread until the selected time (`snoozed_until`). A new item or a finished preparation ends it. The **Snoozed** list at the end of the inbox has a **Show now** button.
- **Start...** shows on a thread of a Boardflow issue that no plan of the handling project links to. It opens the same dialog as **Start...** on the Triage page: you can change the title and content, add context, and pick regular or simple mode. tim then imports the issue as a plan and starts generate or the agent. When a plan already links to the issue, the thread shows a **Plan N** link instead.
- When you acknowledge items in Boardflow or with the `board` CLI, the next poll removes them from tim. A preparation that is running for a thread that you handled is stopped.
- **Discuss...** starts an interactive chat. Its first message has the thread link, the open inbox items with their message text, the results of the preparation, and the reply that you edited. It tells the agent to post only after you approve the text. Your prompt comes last. When you type no prompt, the message tells the agent to wait for you and to do nothing before that. With `autoStartChatForMentions: true`, tim starts a chat by itself when the preparation of a direct mention is ready. That agent does not wait: it gives a summary and asks what you want to reply. This occurs one time for each new mention. **Open chat** goes to the last chat about the thread, also when you started it with **Discuss...**.
- **Branch of the chat.** A chat runs in an auto workspace on the trunk branch. When the thread is about an issue, tim reads the pull requests that are linked to the issue and uses the head branch of one of them:
  - Only open PRs (also drafts) in the repository of the handling project count. Without one, the chat stays on trunk.
  - When more than one PR is linked, tim uses the top of the stack. It also follows PRs of the stack that are not linked to the issue.
  - When the stack splits, or the PRs are in separate stacks, tim uses the most recently updated branch.
  - When tim cannot read Boardflow or GitHub, it uses the PRs that it knows, or trunk.
  - A chat about a review request always runs on trunk. The agent reads the PR with `gh`.

  A chat on a PR branch has the title of the thread, unless you type a title. At the end, tim commits and pushes changes to the PR branch, the same as for a PR chat (but not for a fork PR, and only while the workspace is still [on that branch](multi-workspace-workflow.md#workspace-creation-design-notes)). For a trunk chat, tim does not do this. The session is not linked to the PR: the chat button of the PR page does not open it, and starts a separate chat.

Code: `src/lib/server/boardflow_inbox.ts` (runner and actions), `src/lib/server/boardflow_inbox_chat_branch.ts` and `boardflow_inbox_chat_prompt.ts` (branch and first message of a chat), `src/tim/db/boardflow_inbox.ts` (tables), `src/tim/commands/boardflow_inbox.ts` (preparation), `src/tim/boardflow_inbox/prompt.ts`, and `src/lib/components/BoardflowInboxSection.svelte`.

### Delegation (agent webhooks)

You can delegate a Boardflow issue to your tim agent. Boardflow then sends signed agent webhook events to the tim webhook receiver. The web server reads them in the same poll as the GitHub events.

tim records which issues are delegated to it and logs each event. When the person who delegates the issue chooses a delegation action, tim also does the work of that action.

Setup:

1. Run the webhook receiver (`bun run webhook-receiver`) at a public `https` URL, as for GitHub webhooks.
2. In Boardflow, open **Settings → Your agents**, and set the webhook URL of your tim agent to `https://<receiver>/boardflow/webhook`. Or use `PUT /me/agents/{id}/webhook`. Boardflow shows the secret one time. Save it.
3. Set `BOARDFLOW_WEBHOOK_SECRET` to that secret in the environment of the receiver, and restart it. Without the secret, the receiver answers `404` on `/boardflow/webhook`.
4. Make sure that the web server polls the receiver (`TIM_WEBHOOK_SERVER_URL`, `WEBHOOK_INTERNAL_API_TOKEN`, and `TIM_WEBHOOK_POLL_INTERVAL`).
5. Send a test with **Test** in Boardflow (or `POST /me/agents/{id}/webhook/test`). The web server log shows `[boardflow_delegation] ping from Boardflow`.
6. Add the delegation actions to the webhook of the agent (**Delegation actions** in Boardflow, or `board agent webhook set <agent-id> --url <url> --action "run=Run it" --action "plan=Plan it" --action "import=Import only"`). The labels can be different. The values must be the values in the table below.
7. Set the tim project that handles delegated issues in the global config. Without it, tim uses `boardflowInbox.project`:

   ```yaml
   boardflowDelegation:
     project: github.com__owner__repo # a repository ID or a numeric project ID
   ```

8. Optional: send issues with a label to a different tim project. tim reads the labels of the issue (`GET /threads/{id}`) before the import. The first entry whose label is on the issue selects the project. Case is ignored. An issue without a matching label goes to `boardflowDelegation.project`. When no entry matches and no default project is set, the action fails.

   ```yaml
   boardflowDelegation:
     project: github.com__owner__repo
     labelProjects:
       - label: boardflow
         project: github.com__owner__boardflow
   ```

   tim reads the labels with the credentials of the default project (see [Setup](#setup)). When tim cannot read the labels, or the project of the matching entry does not exist, the result is `error: ...` and tim does not import the issue.

Delegation actions:

| Value    | What tim does                                                                                                                                                    |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`    | Imports the issue and its comments as a simple plan. Queues the plan when automatic execution is enabled; otherwise starts `tim agent` in the primary workspace. |
| `plan`   | Imports the issue and its comments as a regular plan, and starts `tim generate` in the primary workspace.                                                        |
| `import` | Imports the issue and its comments as a plan. It does not start anything.                                                                                        |

- The import uses the same code as the web **Import Issue** page. When a plan already links to the issue, tim adds the new comments to that plan and does not make a new plan.
- `run` sets an existing plan to simple only when the plan is not runnable (not planned and not simple). A planned plan keeps `simple` off. The follow-up items of the plan do not change.
- `plan` starts `tim generate` also for a plan that is already planned. The generate prompt then tells the planner to re-plan (check the plan against the current code).
- tim does not start work on a plan that is not `pending`, `queued`, or `in_progress`, or that already has a running session.
- `run` and `plan` start work only on the server. A queued `run` waits for the automatic execution scheduler. When the project cannot launch there, tim still imports the issue, and the result is `error: ...` with the reason (see [Server-only launches](runner.md#server-only-launches)).
- A delegation without an action, or with a value that tim does not know, only records the delegation. An unknown value shows a warning in the log.
- A repeated event (the same or an older `seq`) does not start work again.
- The row in `boardflow_delegation` stores the action (`delegate_action`, `delegate_action_label`), the plan (`plan_uuid`), and the result (`action_result`, such as `agent_started`, `generate_started`, `imported`, or `error: ...`).
- tim does not post to the Boardflow issue yet.

How it works:

- The receiver checks the `Boardflow-Signature` header (HMAC-SHA256 of `"<t>.<raw body>"`) and rejects a timestamp that is more than 5 minutes from its clock. It stores the raw body with the event type `boardflow.<type>`, such as `boardflow.issue.delegated`. The key of the stored event is the body `id` (the activity event ID), so a retry or a redelivery of the same event is stored only once.
- Boardflow events use the same stream and cursor as the GitHub events. The ingest code (`src/common/github/webhook_ingest.ts`) puts them in `IngestResult.boardflowAgentEvents`, and `ingestWebhookEventsWithInbox` sends them to `processBoardflowAgentEvents`. So all ingest paths (the poller, a manual refresh, `tim pr`) handle them.
- The `boardflow_delegation` table has one row for each issue that was delegated to the agent. `issue.delegated` creates the row or sets it active again, and stores its `action`. `issue.undelegated` sets it inactive. `issue.message_created` and `issue.status_changed` update the issue fields and the last event. An event with a `seq` that is not newer than the stored `seq` does not change the row.

Code: `src/webhooks/boardflow.ts` (signature and relay event), `src/common/boardflow/agent_webhook.ts` (event parser), `src/tim/db/boardflow_delegation.ts` (table), `src/lib/server/boardflow_delegation.ts` (handler).

### Knowledge base integration queue

When a handoff enters the KB integration queue of Boardflow, Boardflow can send a `kb_integration.queued` event to the webhook of the tim agent. tim then starts an agent that handles the queue.

Setup:

1. Set up the agent webhook and the handling project (see [Delegation](#delegation-agent-webhooks)). The agent runs in the default project (`boardflowDelegation.project`, or `boardflowInbox.project`). `labelProjects` does not apply.
2. Turn on **KB queue events** on the webhook of the agent, or run `board agent webhook set <agent-id> --url <url> --kb-queue-events true`.
3. Set the stored prompt: `board prompt set kb_integration --body-file prompt.md`. tim gives this prompt to the agent and adds nothing to it. So it must tell the agent to process all pending items of the queue, and to integrate or dismiss each one. tim does not start a run for an event without a prompt.
4. Optional: change the agent in the global config.

   ```yaml
   boardflowDelegation:
     project: github.com__owner__repo
     kbIntegration:
       executor: claude-code # optional: claude-code (default) or codex-cli
       model: opus # optional; opus is the default for claude-code
   ```

To check the queue from the terminal, run `tim boardflow-kb run-pending` on the server. On a [remote host](runner.md#plan-data-on-a-remote-host), it stops with an error. The command uses the same handling project and its Boardflow credentials. It exits if the queue is empty. If there are pending items, it reads the stored `kb_integration` prompt from Boardflow and runs one agent in an auto workspace on the trunk branch. An active run must finish first. The web server handles any follow-up runs when it is running.

How it works:

1. An event requests a run. When a run is active, the request waits until that run finishes. Events that come while a request waits do not add more runs. The newest prompt applies.
2. Before a run, tim reads the pending items (`GET /kb/integrations?state=pending`). When the queue is empty, no agent starts. When Boardflow cannot be read, tim tries again after one minute.
3. The web server starts `tim boardflow-kb run <id>` in the primary workspace. When the handling project cannot launch on the server, the run stays pending and only the server log tells why (see [Server-only launches](runner.md#server-only-launches)). The command locks an auto workspace on the trunk branch and runs the agent there. tim does not commit or push for the agent.
4. When the agent finishes, tim checks the queue again (step 2), and starts another run with the same prompt if items are left. When the queue has exactly the same items as before the run, the agent handled nothing. tim then stops and waits for the next event, so that it does not start agents without end.

A run that fails, or whose process stops, does not start again by itself. The items stay in the queue, and the next event starts a run for all of them. A run has no time limit: to stop it, end its session in the web interface.

The `boardflow_kb_run` table has a row for each run, with its status (`pending`, `running`, `done`, `failed`, or `skipped`) and a note that tells why it failed or was skipped. A unique index permits one pending and one running row.

Code: `src/lib/server/boardflow_kb.ts` (runner), `src/tim/db/boardflow_kb_run.ts` (table), `src/tim/commands/boardflow_kb.ts` (agent run).

### Proposals of scheduled tasks

A [scheduled task](scheduled-tasks.md) can propose a Boardflow issue (`boardflow_issue`) or a status update of a project (`boardflow_project_update`). tim writes to Boardflow only after you apply the proposal in the web interface. A new issue gets the status `triage`. Without credentials, you cannot select these types.

The agent and the editors get the lists of projects and people from Boardflow. Each request has an idempotency key, so a second try after a lost answer does not make a second item. See [the key rules](scheduled-tasks.md#boardflow).

## Not supported

Boardflow does not have these features, so tim does not support them for Boardflow:

- Sub-issues and hierarchical import
- Linked documents during `tim generate`
- File uploads, so `tim pr upload-artifacts` does not post artifact comments on Boardflow issues

When `tim generate` splits a Boardflow-linked plan into child plans, it does not create Boardflow issues for them. The child plans exist only in tim, and their PRs link to the parent's issue (see [Plans split from a Boardflow issue](#plans-split-from-a-boardflow-issue)).

## Code

- `src/common/boardflow/identifiers.ts`: parses keys, URLs and branch names
- `src/common/boardflow/credentials.ts`: finds the credentials, and sets `BOARD_ENV_FILE` for child processes (`applyTimBoardflowEnvFile`)
- `src/common/boardflow/api.ts`: the REST client. `createIssue` and `postProjectUpdate` need an idempotency key. `listProjects` and `listPeople` supply the lists for scheduled tasks
- `src/common/boardflow/issue_fields.ts`: the priorities, categories, and text limits of an issue. Browser code can import it
- `src/tim/scheduled_tasks/boardflow.ts`: the credentials check and the lists for scheduled tasks
- `src/common/issue_tracker/boardflow.ts`: the `IssueTrackerClient` implementation
- `src/tim/boardflow_plan_links.ts`: the PR links and the final-plan rule for child plans
- `src/tim/triage_bot/sources.ts`: `fetchBoardflowTriageItems`
- `src/lib/server/boardflow_inbox.ts`: the inbox runner
- `src/webhooks/boardflow.ts`, `src/common/boardflow/agent_webhook.ts`, `src/lib/server/boardflow_delegation.ts`: agent webhooks (delegation)
- `src/lib/server/boardflow_kb.ts`, `src/tim/commands/boardflow_kb.ts`: agent runs for the KB integration queue
