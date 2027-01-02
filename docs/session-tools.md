# Session Tools

With the session tools, the agent of an authorized chat can start and control other chat sessions, on the server or on a runner host. The overseer and project agents also get [tools for tim plans](#plan-tools), [tools for plan actions](#plan-actions), and [inbox and scheduled task tools](#inbox-and-scheduled-tasks), and the overseer gets [tools for projects and hosts](#project-and-host-tools).

For a user guide to the overseer and project agents, see [overseer.md](overseer.md).

## Terms

- **Session**: one running tim command that the web interface shows. The session tools start only `tim chat` sessions.
- **Parent session**: a session that started another session with the session tools.
- **Child session**: a session that a parent session started. It is a normal, independent chat. It continues when its parent ends.
- **Authorized session**: a chat that the server started with permission to use the session tools.
- **Agent chat**: the chat of an [agent conversation](agent-conversations.md), for the overseer or a project agent.
- **Turn**: the work of an agent from one input until it waits for the next input. A chat stays open after a turn.

The session list shows a child below its parent. See [Parent and Child Sessions](web-interface.md#parent-and-child-sessions).

These tools are not the `*TimAgent` tools, which control agents inside one session. See [agent-messaging.md](agent-messaging.md).

## Tools

| Tool                           | Use                                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `ListTimSessionTargets`        | List the hosts with their state, and the projects with their host policy and the hosts on which they can run         |
| `StartTimSession`              | Start a child session in a project or a directory. Without both, tim uses the project of the parent                  |
| `ListTimSessions`              | List the child sessions (`children`, the default) or each session (`all`)                                            |
| `ReadTimSession`               | Read the state, the prompts that wait, and the last result (`result`) or the end of the transcript (`recent`)        |
| `SendTimSessionMessage`        | Send a message to the agent of a session. In a child session, it has no `sessionId`: the target is always the parent |
| `StopTimSession`               | End a session. `force` stops the process immediately                                                                 |
| `StartTimSessions`             | Only for the overseer and project agents: start 1 to 20 child sessions together                                      |
| `DelegateToTimAgent`           | Only for the overseer: send a request to the agent of a project                                                      |
| `EscalateTimEvent`             | Only for project agents: [escalate](agent-conversations.md#escalation) a reported event to the overseer              |
| `SearchTimPlans`               | Only for agents: search plans by text and status                                                                     |
| `GetTimPlan`                   | Only for agents: read one plan, with its relationships, tasks, details, and revision                                 |
| `ListReadyTimPlans`            | Only for agents: list the ready plans, as `tim ready` does                                                           |
| `CreateTimPlan`                | Only for agents: create a plan                                                                                       |
| `UpdateTimPlan`                | Only for agents: change fields of a plan                                                                             |
| `DeleteTimPlan`                | Only for agents: propose to delete a plan                                                                            |
| `StartTimPlanAction`           | Only for agents: start generate, agent, proof, review, or merge for one or more plans                                |
| `ReadTimPrStatus`              | Only for agents: read the stored status of one pull request                                                          |
| `StartTimPrAction`             | Only for agents: start a review fix or CI fix for one pull request                                                   |
| `MergeTimPr`                   | Only for agents: propose to merge one pull request, or to turn on its auto-merge                                     |
| `ListTimActions`               | Only for agents: list the plan and PR action launches of the conversation                                            |
| `ReadTimAction`                | Only for agents: read the state and result of one launch                                                             |
| `CancelTimAction`              | Only for agents: cancel a launch that waits in the queue of managed machines                                         |
| `ListTimInbox`                 | Only for agents: list local inbox items and open Boardflow items                                                     |
| `ListTimScheduledTasks`        | Only for agents: list scheduled tasks with their latest run                                                          |
| `ReadTimScheduledTask`         | Only for agents: read one run, with its result or failure and its proposals                                          |
| `MarkTimInboxRead`             | Only for agents: mark local inbox items as read                                                                      |
| `AcknowledgeTimBoardflowItems` | Only for agents: acknowledge items in Boardflow                                                                      |
| `AnswerTimHelpRequest`         | Only for agents: answer the [help request](agent-conversations.md#help-requests) of a session that is stuck          |
| `ListTimProjects`              | Only for the overseer: list all projects, also archived and discovered ones                                          |
| `CreateTimProject`             | Only for the overseer: create a project on the server or on a runner host                                            |
| `UpdateTimProject`             | Only for the overseer: name, description, archive, unarchive, adopt                                                  |
| `DeleteTimProject`             | Only for the overseer: propose to delete a project                                                                   |
| `ListTimHosts`                 | Only for the overseer: list the hosts and their state                                                                |
| `AddTimHost`                   | Only for the overseer: register a runner host, without its token in the result                                       |
| `RevokeTimHost`                | Only for the overseer: propose to revoke the token of a runner host                                                  |
| `RemoveTimHost`                | Only for the overseer: propose to remove a runner host                                                               |

The session ID in the tools is the chat ID, or the connection ID when the session has no chat ID. The tools accept both.

`StartTimSession` finds a project by UUID, then by ID, then by name, then by repository ID, and a host by ID or name. For a session started by the overseer or a project agent, the project config can set `agentSession` to an executor and optional model. This is the first choice when the tool does not specify them. Explicit tool arguments take precedence. If the requested executor does not match `agentSession`, tim looks for it in the chat options. Without `agentSession`, tim uses the existing chat options, with the first option as the default. Ordinary chats always use the chat options. The same rules apply to each entry in `StartTimSessions`. Directory sessions use the global config.

The tool uses the same checks and start as `launchChat()`. Thus the host policy of the project applies, and tim never uses a different host. The server resolves the model from the project's config on the server before it starts or queues the session.

The overseer and project agent can select a model for a child chat with `model`. These names also select the executor:

| Name     | Model and default effort | Executor |
| -------- | ------------------------ | -------- |
| `opus`   | `claude-opus-5-5:medium` | Claude   |
| `sonnet` | `sonnet:medium`          | Claude   |
| `luna`   | `gpt-6-luna:high`        | Codex    |
| `terra`  | `gpt-6.1-terra:medium`   | Codex    |
| `sol`    | `gpt-6.2-sol:medium`     | Codex    |
| `astra`  | `gpt-6.3-astra:low`      | Codex    |

Add `:low`, `:medium`, or `:high` to choose an effort, for example `luna:low`. Astra also accepts `astra:persistent`. The full model names in the table work too. A conflicting explicit executor or an invalid effort for one of these names causes an error before any session starts. Other model names keep the existing behavior.

The agent instructions say to leave the model unset unless the user explicitly requests a model, or the agent knows the task is very simple and chooses Luna. This is an instruction to the agent, not an authorization check. Existing Codex threads keep the instructions from their start; create a new conversation to get this guidance.

**Queued sessions.** When the policy of the project selects a [managed machine provider](runner.md#choose-a-managed-machine) and no host is given, the chat waits in the queue. `StartTimSession` returns the session ID and says that the session is queued. `ListTimSessions` shows it as `queued`. Until it starts, the other tools refuse the session ID with a message that it has not started yet. The parent gets a notice when a queued child does not start, for example after a cancel.

A host can fail to confirm a start in time. The tool then returns the session ID and says that the start is not confirmed, because the session can still appear.

The tools get their arguments from `src/tim/executors/shared/session_management_tools.ts`. The Claude and Codex adapters and the server use the same schemas.

### Tool sets

`SESSION_TOOL_SETS` has the sets that a chat can install with `--session-tools`:

- `manager`: all tools except `StartTimSessions`, `DelegateToTimAgent`, the [plan tools](#plan-tools), the [plan action tools](#plan-actions), the [PR tools](#pr-status-and-pr-actions), the [inbox and scheduled task tools](#inbox-and-scheduled-tasks), the [project and host tools](#project-and-host-tools), and `AnswerTimHelpRequest`. An ordinary chat gets this set.
- `agent`: the tools of `manager`, `StartTimSessions`, the plan tools, the plan action tools, the PR tools, the inbox and scheduled task tools, `AnswerTimHelpRequest`, and `EscalateTimEvent`. A project agent gets this set.
- `overseer`: the tools of `agent` except `EscalateTimEvent`, plus `DelegateToTimAgent` and the project and host tools.
- `child`: only `SendTimSessionMessage`, to the parent.

The server selects the set again for each request from the authorization of the chat. Thus an installed tool gives no permission.

### Plan tools

The overseer uses the plans of all projects, and a project agent only the plans of its project. For a project agent, a plan of another project is the same as a plan that does not exist. `src/lib/server/agent_plan_tools.ts` runs the tools.

- A plan is named by its UUID, or by its number. A number belongs to one project. When the overseer gives no `project` and more than one project has the number, the tool refuses and lists the plans.
- A parent and dependencies must be in the project of the plan.
- `CreateTimPlan` and `UpdateTimPlan` use the plan writes of the web interface. `UpdateTimPlan` needs the revision from `GetTimPlan`, and writes nothing when the plan changed after that. `CreateTimPlan` accepts the status `queued` only together with `simple: true`, because a new plan has no generated guide.
- The search, ready list, get, create, and update tools give the link path of each plan (`/projects/<projectId>/plans/<uuid>`). The role instructions of the overseer and project agents tell them to write Markdown links with this path when they report plan numbers, and not to link to plan files.
- `DeleteTimPlan` creates an [approval card](agent-conversations.md#approvals). A change of the plan before the decision makes the approval stale.
- Without `project`, the lists of the overseer have only the projects that the user added. They do not have archived projects, or projects that a command only found. The overseer can still use a plan of such a project by its UUID or number, or name the project.
- A list has at most 50 plans, and says when it is cut. `ListReadyTimPlans` sorts the plans in each project, not across projects. Thus a cut list of all projects can omit an urgent plan of a later project. Give `project` for a full view.

### Plan actions

The plan action tools start and follow the work of a plan. `src/lib/server/agent_plan_actions.ts` starts them, and `agent_launches.ts` follows the launches.

`StartTimPlanAction` has these arguments:

| Argument    | Use                                                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `action`    | `generate`, `agent`, `proof`, `review`, or `merge` ([merge](#plan-merges))                                                                 |
| `plans`     | 1 to 20 plan UUIDs                                                                                                                         |
| `host`      | Optional host ID or name. Without it, the saved host of each plan applies, then the [tag rules](runner.md#tag-rules), then the host policy |
| `provider`  | Optional managed machine provider. Do not give it together with `host`, or with `merge`                                                    |
| `requestId` | Optional ID of the request. A repeated call with the same ID starts nothing                                                                |

- The server resolves all plans in the scope of the agent first. When one plan is unknown, or is outside the project of a project agent, nothing starts.
- Each plan goes through `launchStandardAction()`, as the actions of the plan page do. Thus the Git check, the [host policy](runner.md#project-locations-and-host-policy), the [reservations](runner.md#launch), the managed machine checks, and `getPlanActionRefusal()` apply. An offline selected host is a refusal. tim does not use a different host.
- Each plan has its own result. A refusal of one plan does not stop the others.
- There is no workspace choice. The launch path has none: each action selects a workspace automatically.
- The [limit of three](#start-a-batch) applies to plan actions, PR actions, and sessions together. With more than three, nothing starts, and the user decides on a card (`start_plan_actions`).

#### Plan merges

The action `merge` runs `tim merge` for plans of a project with `developmentWorkflow: trunk-based`, as **Merge to Main** of the plan page does. Both use `launchMerge()` (`src/lib/server/plan_launch.ts`).

- A merge to main always needs the approval of the user on a card (`merge_plan`), also for one plan and also when the user asked for it in a message. One card can cover several plans. It shows the project, status, and branch of each plan, and says when the stack below a plan, or the child plans of an epic, are merged too.
- tim refuses the request without a card when a project is not trunk-based or a plan is not eligible (`needs_review`, `reviewed`, or `done`; for an epic, all its child plans). After the approval tim checks again. When the server has no checkout of the project, it cannot read the workflow. Then the card appears, and the launch checks the workflow on the selected host.
- `provider` is not permitted: a managed machine does not run a merge.
- The launches of several plans start one at a time, in the given order. The merge processes can still run at the same time.
- A merge that `tim merge` refuses or that fails gives the state `failed`, and the output of the launch has the reason. The plan becomes `done` only after a successful merge. When a stack or an epic fails in the middle, the plans that are already merged stay merged, and a new merge request continues with the rest.

#### Tracking

This section applies to plan actions and to [PR actions](#pr-status-and-pr-actions). An action session has no parent chat. [Agent events](agent-conversations.md#events) report it to the conversation that started it. The table `agent_launch` links each launch to the conversation. The launch ID is the request ID of the launch reservation or of the managed launch. tim writes the row before the launch starts, and removes it when the launch is refused.

| State         | Meaning                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------- |
| `queued`      | The launch waits for a managed machine                                                        |
| `unconfirmed` | The host did not answer, so the work can run. No session or job shows it yet                  |
| `running`     | The launch started, or its session or job runs                                                |
| `finished`    | The process ended                                                                             |
| `failed`      | The job or the last turn failed, the managed launch failed, or no session and no job appeared |
| `cancelled`   | The queued launch was cancelled. It did not run                                               |

`refreshAgentLaunch()` finds the state from the managed launch record, the jobs of the launch, and the session with the same launch request ID. `SessionToolService` also calls it for each session change, so that the session ID and the last result stay after the session is gone. A session counts only on the host of the launch.

While the runner of the host is offline and no session or job shows the work, the state does not change, because the work can still run. tim decides after the host connects again. The [related work list](agent-conversations.md#related-work) of the web page shows such a launch as `Host offline`.

tim does not start the same work again:

- A call with the `requestId` of an earlier call for the same plan or PR and action returns the earlier launch, in each state.
- While a launch of the same plan or PR and action is `queued`, `unconfirmed`, or `running` in the conversation, a call returns that launch. The host and `stack` are not compared: a `pr-fix` of the stack returns the `pr-fix` of the single PR that is in progress.
- An `unconfirmed` launch of a runner host keeps its reservation. It becomes `running` when its session appears. It becomes `failed` only when the host reports late that the start failed, or after the user clears the launch on the page of the plan or PR.

`ReadTimAction` returns the state, the host, the session ID, and the job ID. For a finished or failed launch, it also returns the last result of the session, or the end of the transcript. For `merge`, it always returns the end of the transcript, because the turns of a merge session are only conflict resolution. The output limits are those of `ReadTimSession`.

`CancelTimAction` cancels only a launch that is in the managed launch queue.

The session tools give only a part of their functions for the session ID of a launch, because the session is not a chat and has no `launched_chat` row. The overseer can read the session with `ReadTimSession`. A project agent gets "not found", also for work of its project, and must use `ReadTimAction`. No agent can send a message to the session or stop it. The user does this in the web interface.

### PR status and PR actions

The overseer uses the PRs of all projects, and a project agent only the PRs of its project. A PR is named by `prNumber` with an optional `project` (UUID, ID, name, or repository ID), or by `prUrl`. A project agent can omit `project`. The overseer must give `project` or `prUrl`. A directory project, and a project without a GitHub repository, give a refusal.

`ReadTimPrStatus` (`src/lib/server/agent_pr_status.ts`) reads only the data that tim stored, and shows the time of that data. It does not ask GitHub. It returns:

- The state, author, and branches.
- The checks that do not pass, with a mark for required checks and for checks that `ciFix.ignoredChecks` excludes.
- The reviews, and a short text of each unresolved review thread.
- The mergeable state, and the [PR shepherd](database.md#pr-shepherd) evaluation with its reasons.
- Whether `pr-fix`, `pr-fix` of the stack, and `ci-fix` are possible, with the reason when not.

A PR that tim has no data for is reported as unknown.

`StartTimPrAction` (`src/lib/server/agent_pr_actions.ts`) has these arguments:

| Argument                       | Use                                                                         |
| ------------------------------ | --------------------------------------------------------------------------- |
| `action`                       | `pr-fix` or `ci-fix`                                                        |
| `project`, `prNumber`, `prUrl` | The PR                                                                      |
| `host`                         | Optional host ID or name. Without it, the host policy selects the host      |
| `stack`                        | Only for `pr-fix`: fix the whole open stack                                 |
| `requestId`                    | Optional ID of the request. A repeated call with the same ID starts nothing |

The web commands and this tool use the same functions (`src/lib/server/pr_fix_launch.ts`), so the eligibility, stack, busy, reservation, and host policy checks are the same. The run is unattended, with the executor and model of the project. Managed machines do not run PR actions. A refusal gives its reason and starts nothing.

- `pr-fix` needs an unresolved review thread or requested changes. With `stack`, one PR of the stack with these is sufficient.
- `ci-fix` needs a failing check that `ciFix.ignoredChecks` does not exclude, and the author of the PR must be the GitHub user of tim. See [the web launch rules](ci-check-logs.md#web-ui-launch).
- tim must have stored data for the PR. The checks use that data, so old data can give a wrong refusal until the user refreshes the pull requests.

More than [three starts in one turn](#start-a-batch) need a card (`start_pr_actions`). The launch is [tracked](#tracking) as a plan action is.

### PR merges and auto-merge

`MergeTimPr` has `mode` (`merge` or `auto-merge`), the PR arguments of `ReadTimPrStatus`, and an optional `method` (`merge`, `squash`, or `rebase`). Without `method`, tim uses the default method of the repository. It never merges directly. It asks GitHub for the live state and creates an [approval card](agent-conversations.md#approvals) (`merge_pr` or `enable_auto_merge`). The web merge commands and this tool use the same functions (`src/lib/server/pr_merge_operations.ts`). `src/lib/server/agent_pr_merge.ts` has the approval actions.

**Affected PRs.** In a native GitHub stack, GitHub merges the requested PR together with each open PR below it, so the card lists all of them, from the bottom up. PRs above the requested PR are not affected. A PR that is not stacked affects only itself. tim refuses a PR whose base is the branch of another open PR when it is not in a native stack. The card shows for each PR the project, operation, method, full head SHA, role, and URL.

tim gives no card when the PR is not open, the stack is not supported, or the repository does not allow the method. For `auto-merge`, it also gives no card when GitHub does not permit auto-merge, or when auto-merge is already on. Unlike `StartTimPrAction`, this tool does not need stored data for the PR. No tool turns auto-merge off. The user does this in the web interface or on GitHub.

**Stale approvals.** After the approval, tim loads the state again. The approval is `stale`, and nothing is done, when the head of the requested PR changed, the set of affected PRs or the head or title of one of them changed, or one of the refusals above applies. This also occurs when tim cannot load the state from GitHub. A change above the requested PR has no effect. GitHub also gets the approved head with the request.

**Outcomes.** When GitHub still processes a merge, tim polls it a few times. A read error during the polling gives "Merge pending", not "Failed", because GitHub accepted the merge.

| Outcome       | Meaning                                                              |
| ------------- | -------------------------------------------------------------------- |
| Completed     | GitHub merged the listed PRs                                         |
| Merge queue   | The PRs are in the merge queue. The merge is pending                 |
| Merge pending | GitHub did not finish in time. The agent can use `ReadTimPrStatus`   |
| Auto-merge on | GitHub merges when the requirements are met. The merge is pending    |
| Failed        | GitHub refused the request or the merge. The message of GitHub shows |

The agent gets only this one message. It gets no message when a pending merge completes later. `ReadTimPrStatus` reads stored data, so it shows the merge only after a webhook or a refresh updates the PR.

### Inbox and scheduled tasks

`src/lib/server/agent_inbox_tools.ts` runs these tools. The overseer uses the items of all projects, and a project agent only the items of its project. For a project agent, an item of another project is the same as an item that does not exist. A local inbox item without a project belongs to no project agent, so only the overseer can see and mark it.

- `ListTimInbox` has the optional arguments `project` and `includeRead`. It shows local items of all [kinds](../src/tim/db/inbox_item.ts), not only those of the web inbox, without dismissed items. Each line names its source, such as a PR comment, a CI failure, or a scheduled task result with its run ID. It shows the open Boardflow items, without snoozed threads, when the project that handles the Boardflow inbox is in the scope. It reads the data that tim stored, and does not poll Boardflow. A long list is cut, and says so.
- The IDs of local items and of Boardflow items are separate, so the same number can name one item of each type.
- `ListTimScheduledTasks` and `ReadTimScheduledTask` only read. `ReadTimScheduledTask` has `scheduledTaskId` (the latest run) or `runId`. A failed or interrupted run shows its error, for example a missing [result file](scheduled-tasks.md#result-file), and says that there is no result.
- `MarkTimInboxRead` and `AcknowledgeTimBoardflowItems` have `ids`. They check every ID before they change anything. One ID that is unknown or outside the scope refuses the whole request. `AcknowledgeTimBoardflowItems` changes Boardflow first. When Boardflow fails, the items stay open, and the agent gets the error.
- They send no reply, apply no proposal, and change no schedule. Listing and reading never change the read state. The instructions of the agents tell them to mark or acknowledge an item only after they handled it, and to leave an item that needs a decision of the user.

### Project and host tools

Only the overseer has these tools. The server verifies on each call that the caller is the overseer. An ordinary chat with `all` access, a child, and a project agent cannot use them. `src/lib/server/agent_admin_tools.ts` runs them with the same server functions as the web interface (`project_admin.ts`, `host_admin.ts`).

- A project is named by its UUID, ID, name, or repository ID. A reference that matches more than one project is refused, and the error lists the candidates.
- A host is named by its ID or name.
- A new project has an enabled project agent, unless `CreateTimProject` gets `projectAgent: false`. The tools cannot change the [settings](web-interface.md#available-settings) of an existing project. `CreateTimProject` can set the host policy, but only for a project on a runner host.
- `AddTimHost` never returns the enrollment token, because the result goes into the model transcript. The user opens the Hosts page and selects **New token** on the host. tim shows the token and the configure command one time. Only a host that never connected can get a new token.
- `DeleteTimProject`, `RevokeTimHost`, and `RemoveTimHost` only create an [approval card](agent-conversations.md#approvals). The card of a project shows the counts of the records that the delete removes. A change of the target or of a count before the decision makes the approval stale. Thus, when work in the project adds a plan or a job while the card waits, the agent must propose the delete again.
- `RemoveTimHost` refuses the host of a managed machine that is not destroyed, and creates no card. `RevokeTimHost` can propose to revoke it, with [permanent effects](runner.md#difference-from-ephemeral-hosts) that the card does not show.

### Start a batch

An agent chat can start at most three sessions in one turn without the user. More sessions need the approval of the user on a [card](agent-conversations.md#approvals), also when the user asked for them in a message. `StartTimSession` and `StartTimSessions` of an agent use the same check:

1. The server checks each session of the request: project, host policy, host, prompt length, and a directory on the server. When one session is not valid, no session starts.
2. It adds the sessions of the request to the sessions that the agent requested since the end of its last turn. The [plan actions](#plan-actions) of the turn also count. A session that did not start does not count. A session that waits on a card counts.
3. With at most three, all sessions of the request start together. The result has one part for each session, so a failed start does not hide the others.
4. With more than three, nothing of the request starts. The server creates a card, and the tool returns the approval ID. The outcome arrives automatically.

An ordinary chat has no such limit.

`src/lib/server/session_starts.ts` checks and starts the sessions for the tools and for an approved card. `prepareChatLaunch()` does all checks of a launch without a change, and `launchChat()` uses it.

### Delegate to a project agent

`DelegateToTimAgent` takes `{ projectUuid, request }`. Only a chat of the overseer, with a current [binding](#agent-grants), can use it. The conversation that is bound to the chat gets the reply. No argument selects it. The tool returns the request ID at once, and one reply arrives automatically. See [delegation](agent-conversations.md#delegation).

For the overseer, `ListTimSessionTargets` also shows the UUID of each project and whether its agent is enabled, and `ListTimSessions` also shows the requests of the calling conversation that have no delivered reply. Use it to check a request with an unknown result.

## Authorization

The `launched_chat` table is the only authorization (see [database.md](database.md)). The server creates each chat ID, and the row has the host of the chat. A session gets a permission only when its chat ID has a row and it runs on the host of that row. The chat ID in `session_info` is only a claim. The server does this check for the grant and again for each request.

| Row                                       | Start, list, read | Send a message and stop             |
| ----------------------------------------- | ----------------- | ----------------------------------- |
| Agent: the overseer (also delegation)     | All sessions      | Each chat session but itself        |
| Agent: a project agent                    | Only its project  | Each chat of its project but itself |
| Agent without a current binding           | No                | No                                  |
| Access level `children`                   | Yes               | Only its own child sessions         |
| Access level `all`                        | Yes               | Each chat session but itself        |
| Only a parent                             | No                | Only a message to the parent        |
| Only a project (a normal chat), or no row | No                | No                                  |

A child session never gets an access level from `StartTimSession`. An existing session cannot get or lose an access level.

**These checks cover only the tim tools.** A shell command of an agent, direct access to the database, and a child process have the permissions of the server account. A project scope is not a sandbox.

### Agent grants

The row of an agent chat names an agent identity (`agent_id`) and has no access level and no parent. `resolveAgentScope()` (`src/tim/db/agent_scope.ts`) gives the scope for each request. It gives one only while all of these are true:

- The agent identity exists.
- A conversation is bound to this chat ID, and it belongs to that agent.
- The conversation is not archived.
- For a project agent: the project exists, and its [agent is enabled](agent-conversations.md#disable).

Thus the permission ends when the binding is cleared or moves to another chat, when the conversation is archived, when the project agent is disabled, or when the identity is deleted. Such a row never gives an ordinary or child permission. Tool arguments and `session_info` cannot select a role or a scope.

### Project scope

A project agent gets the tools only for its project:

- The project of a session is the `project_id` of its `launched_chat` row, and nothing else. The project, Git remote, repository ID, and workspace path that a session reports are claims. A session without a row, or with a row without a project, has no known owner.
- A session outside the project, or with an unknown owner, gives the same "not found" error as an ID that does not exist. The lists do not show it. This also applies to queued chats.
- `ListTimSessionTargets` shows the hosts and only its project.
- `StartTimSession` refuses a `directory` and each other project.

`launchChat()` writes a row for each chat of a project, also for a normal chat of the user. Thus a project agent sees these chats. Chats that started in another way, for example `tim agent` runs or a chat from a terminal, have no row.

### Start an authorized chat from a feature

For an ordinary chat, call `launchChat()` with `origin: { sessionAccess: 'children' }` or `'all'`, or call the remote function `startChatOnHost` with `sessionAccess`. `launchChat()` writes the row and installs the tools. No control in the web interface sends `sessionAccess`. Only the session tools set `origin.parentChatId`.

For the chat of an agent, call `launchChat()` with `origin: { agentConversationId }`. Only server code can set it. `launchChat()` writes the row and binds the conversation in one transaction before the start, and a failed start restores the earlier binding. Rules:

- The conversation exists and is not archived.
- A project agent needs the `projectId` of its project, and cannot use a directory. It must be enabled.
- The host policy of the project applies.
- The chat cannot run on a managed machine, because the conversation cannot be bound before the machine exists.

Each process of an [agent conversation](agent-conversations.md) also gets an agent row. When a new process replaces an old one, the child sessions move to its chat ID.

## States

| State          | Meaning                                                            | Accepts a message |
| -------------- | ------------------------------------------------------------------ | ----------------- |
| `starting`     | The launch succeeded, but the agent has not started yet            | No                |
| `working`      | A turn is in progress                                              | Yes               |
| `needs_input`  | A prompt waits for an answer                                       | Yes               |
| `idle`         | The last turn ended, and the session waits for a message           | Yes               |
| `host_offline` | The runner of the host is not connected. The session can still run | No                |
| `ended`        | The session ended                                                  | No                |

`deriveSessionState()` in `src/lib/server/session_tool_state.ts` finds the state from the session and its row. A row that has no session is `starting` for two minutes, and then `ended`. The server never sends input before the first output of the agent, because the session would lose that input. This is also true when the session already shows a prompt.

`readTurnHistory()` divides a transcript into turns. A turn ends with an `agent_session_end` of the main agent (`triggersNotification`). A nested tim command does not end the turn.

## Output limits

`SESSION_TOOL_LIMITS` has all limits:

- A prompt or a message: 100,000 characters. For a start, the limit applies to the prompt together with the chat introduction.
- `ReadTimSession`: 20,000 characters by default, 50,000 at most.
- `ListTimSessions`: 50 sessions, newest activity first.
- The stored last result: 50,000 characters.
- `ReadTimScheduledTask`: 20,000 characters.

The text of a session is cut at the start, because the end of an agent message has the conclusion. The [inbox and scheduled task tools](#inbox-and-scheduled-tasks) cut at the end. Thus a run with a very long result can lose its proposals, which come last. Each output that is cut says so, and gives the shown and the total count.

## Notices to the parent

`ChildSessionNotices` (`src/lib/server/child_session_notices.ts`) sends a message to the parent when a child:

- **ends a turn**. The notice has the last 8,000 characters of the result. Turn ends in the same two seconds give one notice with the last result.
- **needs input**. There is one notice for each prompt request ID. The user answers the prompt in the web interface.
- **ends**. A session counts as ended when it is disconnected for ten seconds. A launched chat that never connects counts as ended after two minutes.

Notices for one child keep this order. When the parent chat is the chat of an agent conversation, tim does not send the notice to its process. It stores the notice for that conversation, and [agent events](agent-conversations.md#events) delivers it. The rest of this section about a parent that cannot receive input applies to ordinary chats.

Only the parent gets notices. An agent that sends a message to a session that it did not start gets none.

The first input of a turn decides who started it. A turn that the user started gives no notice, also when the parent sent a message during that turn. `SendTimSessionMessage` tells the agent about this case. The initial prompt and each message from another session count as an input from an agent. When Claude continues with a queued message in a new turn, the last input before that turn decides.

There is one exception. When a notice for an earlier turn still waits, for example because the host of the parent is offline, a later turn of the user replaces its result. The parent then gets one notice with the result of the last turn.

The `launched_chat` row decides which notices are necessary, and events only cause a check. The coordinator claims a notice in the database before it sends the notice, and restores the claim when the send fails. Thus a notice waits when the parent is starting or its host is offline, and it arrives one time after a reconnect or a server restart. A parent that ended gets no notices.

The coordinator also records the results and the end of launched chats:

- After the first local discovery, a chat of the server ended if it has no session and no running process.
- After a `session_sync` of a host, it waits until each session in the list has sent its `session_info`. Then a chat of that host without a session ended.
- Discovery disconnects all sessions when the server stops. Stop the coordinator before discovery. Otherwise it can record sessions as ended that still run.

A Codex chat turn ends with the first of `turn/completed` and the thread status `idle`. The second one gives no second `agent_session_end`, also when the next turn already started.

A session with an older tim version ignores `source` and records a message from the parent as a message from the user. The parent then gets no notice for that turn. Update tim on the host.

## Turns that an event started

tim starts a turn for each [event](agent-conversations.md#events) report when the conversation is idle. In such a turn, the work-start tools have these limits. The code is `WORK_START_TOOLS` and `EVENT_TURN_TOOLS` in `src/lib/server/agent_action_policy.ts`.

| Tool                                                        | In a turn that an event started                                                               |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `StartTimPrAction`                                          | One time, for a PR without an [automatic fix owner](agent-conversations.md#automatic-actions) |
| `DelegateToTimAgent`                                        | One time                                                                                      |
| `StartTimSession`, `StartTimSessions`, `StartTimPlanAction` | Refused                                                                                       |

- A turn has one action for both permitted tools together. A refused or failed start does not use the action.
- A report about work that the agent started (a launched action, a child chat, or the reply to a delegated request) starts a turn with no action. This prevents a loop of automatic starts.
- A repeated `StartTimPrAction` request gives the known launch and starts nothing, also without an action.
- An event never gives an approval. The [approval cards](agent-conversations.md#approvals) and launch limits apply as in other turns.
- A request that the overseer delegates in such a turn starts a project agent turn with the same limits. The ownership check also applies there.
- In an automatic turn, an agent cannot propose an action again that the user [rejected](agent-conversations.md#rejected-actions).
- An event that arrives during a turn does not change who started the turn. A message of the user, a delegated request from a turn of the user, or the outcome of an approval ends the limits.

## Messages between sessions

A message arrives as `user_input` with `source: 'session'` and `sourceName`. The session writes the same values in its `user_terminal_input` message, so the transcript shows who sent it. The text starts with a line that has the name and ID of the sender and says that the user did not write it.

## Protocol

The messages use the connection between the server and the embedded server of the session, also through the runner relay:

1. The server sends `session_tools_granted` after `session_info`, one time for each connection.
2. The session sends `session_tool_request` (`requestId`, `tool`, `input`) to one granted connection.
3. The server answers with `session_tool_response` (`requestId`, `ok`, and `result` or `error`).

When the connection closes, or no answer comes in 90 seconds, the tool call fails with an unknown result. tim does not send the request again, because the server possibly completed it.

`SessionManager` gives the request to `SessionToolService` (`src/lib/server/session_tools.ts`) with the server-only event `session:tool-request`. See [runner.md](runner.md) for the relay and for hosts with an older tim version.
