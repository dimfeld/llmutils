# Agent Conversations

This document describes the implementation. For the user guide, see [overseer.md](overseer.md).

The tim web server owns long-lived agent conversations. It has one **overseer**, which works outside any project, and one optional [**project agent**](#project-agents) for each project. All of them use the [session tools](session-tools.md). `AgentConversationService` (`src/lib/server/agent_conversations.ts`) runs them. The user talks to them in the [web interface](#web-page).

## Main and task conversations

An agent has one `main` conversation and any number of `task` conversations. All of them use one agent identity, one [memory](#memory), and one set of [instructions](#instructions). A new conversation of the overseer has the [directory of the agent](#agent-directory) as its working directory. For a project agent, see [Working directory](#working-directory). Each one has its own transcript, provider thread, process, queue, and idle time. A message goes to the conversation with the given ID only, and the output of its process goes to that conversation only. The page that the browser shows has no effect on this.

The ID of the main conversation does not change when tasks are created, used, or archived. To continue a conversation, send a message to its ID. After a server restart, this message resumes the thread of that conversation.

A new task has the title `New task`. The first message gives it a title: the first line with text, cut to 60 characters. The title is set before the process starts. The title of the main conversation does not change.

The user cannot rename, close, or delete a conversation. A conversation is archived only when the user [replaces it after a failure](#start-a-new-conversation), so unused tasks stay in the selector. There is no limit on the number of tasks that run at the same time. Because they share a directory and a memory, two tasks can change the same file.

## Project agents

The user enables a project agent in the settings of the project. The project has one agent identity (`getOrCreateProjectAgent()`), and the title of its main conversation is the project name with `agent`.

### Setting

The project setting `projectAgent` (`src/tim/project_agent/settings.ts`) is the only source of the settings of a project agent:

```json
{ "enabled": true, "provider": "codex", "model": null, "events": { "sessions": false } }
```

- A missing or invalid value means: disabled, Codex with its default model, and every event selected.
- A write through the web server checks the provider and model. A read does not, so a stored value stays readable.
- `events` holds the selection of the user for each [event category](#routing). A category without a value is selected.
- The setting is synced like the other project settings, so runners see it. It has no paths, history, or notes. Notes, conversations, and processes stay on the server.

`agent_identity.default_*` is a copy of the provider and model. The service updates it when it uses the agent or finds a change. **Save as default** on the agent page writes the project setting, with the revision that the page showed, and keeps `enabled` and `events`. A conflict gives an error.

### Working directory

A new conversation (main, task, or replacement) has the primary workspace of the project on this server, when that directory exists. This also applies to a directory project. Else it has the [directory of the agent](#agent-directory). The host policy of the project and offline runners have no effect: the agent runs on the server. Memory and instructions are always in the directory of the agent, never in the checkout.

The process runs directly in the primary checkout, with no workspace setup and no workspace lock. Thus the agent can change the same files as the user or another session there.

tim never creates a missing checkout. When the stored directory of a conversation is missing, the start fails. A new conversation selects a directory again.

### Disable

A project agent has access to sessions only while it is enabled (see [agent grants](session-tools.md#agent-grants)). While it is disabled, tim refuses messages, new tasks, replacements, and a change of the defaults. A message that waits fails, and starts no process.

tim stops each process of the agent, main and tasks, also during a turn, with an open prompt, or with working child sessions. A process that connects later is stopped then. When a turn was in progress, the conversation gets one event that says so. This is not a failure.

The conversations, history, `native_id`, notes, and instructions stay. Child sessions are not stopped. The [reports](#events) for its conversations wait, and do not go to the overseer. After the user enables the agent again, the next message or waiting report resumes the thread, and the children move to the new process.

`AgentConversationService.reconcile()` applies the settings: after a write through the web server, at the server start after the first local discovery, and each 10 seconds, because a CLI or a remote host can also write the setting.

## Delegation

The overseer can send a request to the agent of a project with the session tool `DelegateToTimAgent` (see [session tools](session-tools.md#delegate-to-a-project-agent)). `src/lib/server/agent_requests.ts` handles the requests. The `agent_request` row decides what is necessary, and events only cause a check.

The overseer uses one route for each request: it answers directly, it starts a project chat with `StartTimSession` (also when the project has an enabled agent), or it delegates. An explicit choice of the user decides.

### Request

Each request gets a new task conversation of the project agent, with a title from the first line of the request. Thus the turns of that conversation belong to that request only, and messages of the user in the main conversation do not mix with the reply. The message has the source `delegated` and a header that names the request ID and says that the user did not write it. It goes through the same queue, launch, and failure records as each other message.

The tool returns at once. The call creates nothing for an unknown project UUID or a disabled agent. An open request of the same conversation with the same project and identical text is returned instead of a new one.

After a server restart, tim sends a request only when its conversation has no message and no chat, so it was never sent. It never sends a request two times.

### Outcome

A request is `open` until it is `answered` or `failed`, and it changes only one time. It fails when:

- The conversation of the project agent was deleted, for example with its project.
- The project agent is disabled before the answer, also while the message waits or a turn runs. A later enable does not open the request again.
- The conversation has a failure (`last_error`): the process did not start, a turn failed, or a turn was interrupted.
- The message could not be delivered.

It is answered when the message was sent and all of these are true: no turn is in progress, no prompt is open, no session that the agent started is working or queued, the agent got each notice about those sessions, and the session had no output for two seconds. When no process runs and no turn is open, it is answered at once. The answer is the last message of the agent in that conversation.

### Reply

The conversation that made the request gets one message with the source `event`: the result or the reason of the failure, the last message of the project agent (cut at the start to 20,000 characters), and the sessions that the project agent started, with their state. It goes to the stored conversation ID, so it wakes a sleeping overseer, also with a new chat ID. The page that the user shows has no effect. When that conversation is archived, the reply goes to the conversation that replaced it.

tim sets `delivered_at` in the transaction that stores the reply in that conversation. When delivery stops before that, a later check or server start delivers it. `ChildSessionNotices` sends nothing for a request.

## Approvals

Some actions of an agent need a separate decision of the user on a card in the conversation. A request of the user in chat does not replace the card. The rules apply to the overseer and to project agents, also when an event or a delegated request caused the action.

| Operation                       | Overseer     | Project agent                  | Needs an approval                                                 |
| ------------------------------- | ------------ | ------------------------------ | ----------------------------------------------------------------- |
| `delete_plan`                   | Each project | Only its project               | Always                                                            |
| `delete_project`                | Yes          | No                             | Always                                                            |
| `remove_host`, `revoke_host`    | Yes          | No                             | Always                                                            |
| `merge_pr`, `enable_auto_merge` | Each project | Only its project               | Always                                                            |
| `start_sessions`                | Yes          | Only its project, no directory | For [more than three in one turn](session-tools.md#start-a-batch) |
| `start_plan_actions`            | Yes          | Only its project               | For [more than three in one turn](session-tools.md#plan-actions)  |
| `start_pr_actions`              | Yes          | Only its project               | For [more than three in one turn](session-tools.md#plan-actions)  |

`checkAgentAction()` (`src/lib/server/agent_action_policy.ts`) has this table. It refuses an action that the role cannot do before anything is stored. `start_sessions`, `start_plan_actions` (see [plan actions](session-tools.md#plan-actions)), `start_pr_actions` (see [PR actions](session-tools.md#pr-status-and-pr-actions)), `delete_plan` (see [plan tools](session-tools.md#plan-tools)), `merge_pr` and `enable_auto_merge` (see [PR merges](session-tools.md#pr-merges-and-auto-merge)), `delete_project`, `revoke_host`, and `remove_host` (see [project and host tools](session-tools.md#project-and-host-tools)) have tools.

### Card

`AgentApprovals` (`src/lib/server/agent_approvals.ts`) stores each proposal in `agent_approval`, with the agent, the conversation, the operation, the exact action, and its exact targets. An identical pending proposal of the same conversation gives no second card. The card shows each target, with **Approve** and **Reject**.

Only the remote function `decideAgentApproval` gives a decision. No session tool and no message can: a message of the user, of another session, or of an event is only text.

- **Reject**: nothing is done. See [rejected actions](#rejected-actions).
- **Approve**: the server stores the decision first, so it is used only one time. Then it checks the permission of the agent and the targets again. When the agent is disabled, or something changed (for example the host, the project, or the directory of a session), the action is not done, and the approval is `stale`. A new proposal needs a new decision. Else the action runs one time, and the card shows this.

The agent gets one message with the source `approval`: the outcome, or that the user rejected the action. It wakes a sleeping agent. When the conversation was replaced, the message goes to the conversation that replaced it. A disabled agent gets it after the user enables it again.

A pending card stays after a reload, an end of the process, and a server restart. When the server stops during an approved action, the next server does not repeat it, and tells the agent that the result is not known. A [replacement](#start-a-new-conversation) of the conversation ends its pending cards.

### Rejected actions

No action runs without a new approval. In addition, tim refuses a new card for an action that the user rejected before, when the turn is automatic:

- an [event](#events) or a report started the turn (also the reply to a delegated request), or
- the turn works on an open [delegated request](#delegation) that the overseer sent from such a turn. This includes the turn with the outcome of the rejection.

The check uses the operation and the exact action (`agent_approval.payload`) of all agents. Thus the other role cannot propose the rejected action again. In a turn that the user started, an agent can propose it again, and it needs a new card. This rule does not apply to shell commands. A changed action, for example with a new PR head, is a different action.

Two limits are easy to miss:

- When an agent proposed the action itself in an event turn, without a delegated request, the message with the rejection ends the automatic turn. In the turn that this message starts, the agent can propose the action again. It still needs a new card.
- A rejection does not expire, and a later approval of the same action does not clear it. Automatic turns continue to refuse that action.

### Add an operation

Add an `ApprovalAction` to `approvalActions` of `AgentConversationService` in `src/hooks.server.ts`. `resolve()` gives the exact targets and changes nothing. It runs for the proposal and again after the approval, and the two results must be equal, so include each value that the decision depends on, for example the head of a PR. `execute()` does the action. The tool calls `requestApproval()` and returns the approval ID to the agent.

`checkAgentAction()` compares the `projectId` of each target with the project of a project agent. Read it from the stored record of the target, not from the arguments of the tool.

An operation that is not in the table above also needs an entry in `PROTECTED_OPERATIONS` (`src/tim/db/agent_approval.ts`), a policy in `agent_action_policy.ts`, and a title in `AgentApprovalCard.svelte`.

## Events

tim reports session results, prompts, and changes of project objects to agent conversations. `AgentEventDelivery` (`src/lib/server/agent_event_delivery.ts`) delivers the reports. No browser is necessary. A delivery changes no read or acknowledgment state.

### Store and delivery

Each report is a row of `agent_event_delivery` with the target conversation and an event key. The key is the identity of one transition: the child chat with the prompt request ID, the turn end number, or the time of its end; the `agent_launch` ID with `finished`, `failed`, `cancelled`, or the prompt request ID; the session with the prompt request ID or its end; and the launch ID of a failed queued launch. A key is stored one time, so repeated callbacks and replays after a restart give no second report.

The delivery uses `send()` with the source `event`, so it starts or resumes the process. A row is delivered when the message is in the conversation. After the first local discovery, a restarted server delivers the other rows. Later triggers are a new row, `agent-conversation:updated`, and a check every ten seconds. The reports of one conversation are delivered one at a time, in order.

tim tries a delivery only when the agent is enabled, the conversation has no `last_error`, no process of it is stuck, and it is not `starting`. A conversation that is starting gets the report after its state changes, so a slow start does not make the send fail. A launch is checked only after the first local discovery. A send that fails leaves the row undelivered. It adds the normal failure event one time, and the failure stops further tries until the conversation works again: after a message of the user, or after the user starts a new conversation. A failed turn stops the deliveries in the same way. The transcript then has the report two times: the failed one and the delivered one. A report for an archived conversation goes to the one that replaced it.

### Project events

Producers store each transition in the table `project_event` (`src/tim/db/project_event.ts`), also producers in a CLI process. The server makes reports from the rows that wait, at least every ten seconds. The event key is the identity of the transition, not of an inbox item. Thus a webhook, a poll, and a second write of the same change give one event, and a change of an inbox item gives a new event.

| Category (setting) | Source                                             | Event key                                                                                      |
| ------------------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `prReadyToMerge`   | PR shepherd                                        | `pr:<url>:ready:<head SHA>`                                                                    |
| `prMergeConflicts` | PR shepherd                                        | `pr:<url>:conflicts:<head SHA>`                                                                |
| `prCiStatus`       | PR shepherd, inbox producer, webhook ingest        | `pr:<url>:ci:<number>:failed` or `:recovered`                                                  |
| `prReviewFeedback` | Inbox producer, PR shepherd (requested changes)    | `pr:<url>:feedback:<author>:<time>`                                                            |
| `inboxItems`       | Inbox producer, shepherd bot, PR draft preparation | `pr:<url>:` with `review_requested`, `merged`, `dequeued`, `shepherd_bot`, or `draft_prepared` |
| `boardflow`        | Boardflow poll (new item), preparation (question)  | `boardflow:<item ID>`, `boardflow:question:<thread>:<hash>`                                    |
| `scheduledTasks`   | Result, failure, or result command of a run        | `scheduled:<run ID>:<hash of the content>`                                                     |
| `proposals`        | Scheduled task run, `tim correct` run              | `scheduled:<run ID>:proposals`, `correct:<run ID>:proposals`                                   |
| `correctReports`   | `tim correct` interval run with a new notice       | `correct:<run ID>:report`                                                                      |

- A CI failure is one event until the checks pass again. Pending checks change nothing. A later failure is a new event. A webhook failure that is older than the recorded recovery is a replay, and tim ignores it.
- A PR that becomes ready again, or has conflicts again, on the same head commit gives no second event. A new commit does.
- The PR shepherd reads the stored state of the shepherded PRs, so it also finds changes that only a poll saw. Comments, replies, and approvals come only from webhooks, as for the inbox.
- The first shepherd pass after an upgrade reports a CI failure or a request for changes that exists then.
- **Batching.** The events of one object (a PR, a Boardflow thread, or a run) that wait together for one agent become one message. It has one status line for each event. Events that arrive later are a new message.

### Routing

| Work                                       | Reports                             | Conversation                                                               |
| ------------------------------------------ | ----------------------------------- | -------------------------------------------------------------------------- |
| Child chat of an agent conversation        | Turn end, prompt, end               | The task or main conversation that started it (`parent_conversation_id`)   |
| Plan or PR action (`agent_launch`)         | Prompt, finished, failed, cancelled | The conversation that started it                                           |
| Session that no agent and no chat started  | Prompt, finished or failed          | The main conversation of the project agent, or of the overseer (see below) |
| Queued launch without a parent that failed | Failed                              | As for the line above                                                      |
| Project event                              | See above                           | As for the line above. Without a project, the overseer                     |

- The sessions of the overseer and of project agents give no report. A child of an ordinary chat is reported only to that chat.
- An offline host and an `unconfirmed` launch are not failures. tim reports the state after it knows it.
- A session counts as ended when it stays disconnected for ten seconds while the runner of its host is online.
- **Owner.** The owner of an event is the enabled agent of its project, or else the overseer. An event without a project goes to the overseer. The report goes to the main conversation of the owner, never to a task conversation.
- **Categories.** Each agent has a selection of [event categories](../src/tim/agent_events.ts). All are selected by default. The selection of a project agent is in the `events` of its project setting. The selection of the overseer is on the Overseer page, behind the button next to **New conversation**. It is stored in the server database. When the owner does not select a category, nobody gets the report, and the other agent does not get it. The item stays in its source, such as the inbox.
- The selections do not apply to work that an agent started: it always gets those reports.
- tim never answers a prompt. The report says that the user answers it in the web interface. Only a [help request](#help-requests) also accepts an answer of an agent.

A session of the user that ends while the server is down gives no report.

### Plan action notices

The enabled agent of a project gets notices about the work in its project, so that it can keep its [status](#current-status) current. They have no event category, so the selection of `events` does not apply, and the overseer never gets them. Their event keys start with `plan-action:`. They go to the main conversation, and the turn that they start has no action.

A **plan action** is a session that has a plan and runs one of the commands in `PLAN_ACTION_COMMANDS` (`agent_event_reports.ts`), such as `agent`, `generate`, `review`, `proof`, or `pr-fix`. Chats are not plan actions. It does not matter who started it.

- **Start.** When the session is connected and has replayed its history, not when a launch is requested or queued. The notice has the action, the plan number and title, and the session ID for the session tools.
- **End.** When the session counts as ended. The notice says that the action finished or failed. It failed when the last turn or the job record failed. tim sends no second notice when the final report of the [launch](session-tools.md#tracking), or the report about the end of a session of the user, goes to the same main conversation. The report of the user session then also has the `Action` and `Plan` lines.
- **Plan status.** A plan that changes to `in_progress` gives a notice, also without a session: a command in a terminal, or a change from sync. Triggers on the `plan` table store the change in `plan_start_event`, and the server handles it within ten seconds. The notice has the action and the session ID when a connected session runs the plan. There is no notice when the start notice of a session of this plan arrived less than a minute before. A duplicate is possible when the session connects after the change.

Each notice is sent one time, also after a restart of the server. A session that ends while the server is down gives no end notice.

### Help requests

An agent that cannot continue can ask for help instead of a `FAILED` report. It runs `tim request-help --input "<question>"` (or `--input-file`). The command waits for the first answer, prints it, and the work continues. The prompts of the plan orchestrators (`orchestrator_prompt.ts`) tell the orchestrator to do this before it stops for a genuine failure. A subagent still reports `FAILED` to its orchestrator, which decides if help is necessary.

- **Transport.** The question is an `input` prompt with `promptConfig.helpRequest`. It uses the same path as each other prompt, so it also works on runner hosts and after a reconnect. The user can answer it in the web interface or in the terminal of the session.
- **Routing.** The report goes to the conversation in the table above, with a `Help request ID` line. A request of a session that no agent started is always delivered, also when its owner does not select the `sessions` category, because the session asked for it.
- **Answer.** The agent answers with the session tool `AnswerTimHelpRequest`. When the user must decide, the agent asks the user in its conversation first. A project agent can also escalate the event to the overseer. An answer of an agent starts with a line that says that the user did not write it.
- **Permission.** A project agent can answer only a request that tim reported to it. The overseer can answer each request. No agent can answer a different prompt, for example a permission prompt. The first answer is used, and a later one is refused.
- **No answer.** The command fails after the timeout (`--timeout <minutes>`, 240 by default), or at once when the session has no terminal and no connection to a server. It also fails outside a tim session. The agent then uses its failure protocol. When the command is stopped, its prompt is cancelled.

The turn that the report starts has the limits of an [event turn](session-tools.md#turns-that-an-event-started). `AnswerTimHelpRequest` starts no work, so it is permitted.

### Escalation

A project agent can give an event that it got to the overseer with `EscalateTimEvent`. Project events, sessions of the user, failed queued launches, and [plan action notices](#plan-action-notices) have an `Event ID` line in the notice to a project agent. Reports of work that the agent started do not have it. The overseer gets the report with the key `<event ID>:escalated`, the source link, and the status, and it is then responsible to tell the user. A repeated call does nothing. The escalation closes and acknowledges nothing, so a Boardflow question stays open. An escalation is always delivered, also when the overseer does not select the category, because the project agent chose it. The delivery and its retry are the same as for other reports.

In a turn that an event started, the agent can start at most one action. See [automatic actions](#automatic-actions).

### Automatic actions

An agent can respond to an event without a request of the user. It can start one `pr-fix` or `ci-fix`, or delegate one request to a project agent. See [turns that an event started](session-tools.md#turns-that-an-event-started) for the limits of the tools.

The existing automation keeps control of its work. `src/lib/server/automation_ownership.ts` finds the owner of the automatic fixes of a PR. It reads the stored state, not only the list of sessions. An owner of one PR of an open stack owns the whole stack.

| Owner             | When                                                                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Shepherd bot      | The bot is on for the project, and it watches the PR or a PR in its stack. This is also true between bot runs. A PR that is only on the Shepherd page is not owned by the bot. |
| Draft preparation | A preparation of a PR of the stack is `requested`, `reviewing`, `fixing`, or `proving`.                                                                                        |
| Work in progress  | A session, launch reservation, managed launch, workspace lock, running fix job, or an unfinished agent launch is on the stack.                                                 |

- The reports about a PR have an `Automation:` line with the owner, or with `No automatic fix owner.` These are project events, reports about sessions of the user with a linked PR, and escalated PR events.
- `StartTimPrAction` in an event turn checks the owner again before the start. With an owner, it refuses, and tells the agent to report or escalate.
- All other checks of the tool also apply, such as required checks and `ciFix.ignoredChecks`. The result of the fix comes back to the conversation that started it.

## Project notes for the overseer

The overseer can read the [memory](#memory) of each project agent. The service starts it with `--project-agents-directory <agents/projects directory>`, and `tim chat` adds instructions: where the notes are, to start at `MEMORY.md`, that a missing directory means no notes, and that only the project agent changes them. A read does not start the project agent.

Claude gets an allow rule `Read(//<directory>/**)`, not `--add-dir`, which would also permit edits. Codex can read the directory in its `workspace-write` sandbox already, so it gets no writable root. tim creates no directory or file for this.

## Research

The `agentSession` config sets the default executor and model for chat sessions that the overseer or a project agent starts. It does not set the model of a research subagent. See [session tools](session-tools.md#tools).

The conversation instructions permit an explicit model choice for a child chat when the user asks for it, and permit Luna for a known very simple task. Otherwise the agent uses the configured default. The session tools resolve the supported names, executor, and effort before a start or approval. See [model names](session-tools.md#tools).

An agent in a conversation, the overseer or a project agent, can start a research subagent with `StartTimAgent` and the type `researcher`. The subagent looks up one question and sends the answer to the same conversation. It is a part of the conversation process. It is not a session: it has no chat, no plan, and no transcript of its own. For real project work, the agent starts a session with `StartTimSession`.

- `researcher` is the only type that a conversation can start. The [agent manager](agent-manager.md) refuses other types before a launch.
- A conversation process has at most three active research subagents (`MAX_RESEARCH_SUBAGENTS`). One more start fails with the capacity error. A slot is free again after a subagent ends.
- The agent selects the executor of each subagent. The subagent uses the default model of that executor, and runs in the working directory of the conversation.
- A researcher must not change files. Codex runs it in the `read-only` sandbox and declines each approval request. Claude gets no file edit tools, and asks for the permission of the user for other tools that need it. Claude has no OS sandbox.
- A researcher has no session tools and cannot start subagents.
- The run of a researcher ends when its turn ends. The agent gets the result, or a failure explanation, as a message. This message starts a turn when the agent is idle. The conversation stores it with the source `event`.
- The end of the conversation process stops its research subagents, for example after a disable or a stop of the session. Their results are lost.

`tim chat` adds this only with `--agent-conversation` (`CollaborativeAgentSession` in research mode). It does not depend on `experimental.agentMessaging`. A Codex thread keeps the tools that it got at its start, so a conversation from an earlier version of tim has no research tools. Create a new conversation to get them.

## Providers and models

A conversation runs with Codex or Claude (`provider`) and, optionally, a model. A null model means the default model of the provider: the one of the Codex configuration, or `opus` for Claude, which the executor always passes. A conversation keeps its provider on each resume. tim never changes the provider or the model after a failure.

**Defaults.** Each agent identity has a default provider and model for new conversations. Without a setting, it is Codex with its default model. A project agent takes them from its [project setting](#setting). A change of the defaults does not change a conversation that started. There is one exception: a main conversation that is not archived and has no message, process, or provider thread takes the new defaults in the same transaction.

**Choices.** The user can select the agent and model of one new conversation, without a change of the defaults. A [replacement](#start-a-new-conversation) keeps the provider and model of the conversation that it replaces, unless the user selects different ones. `validateAgentModelChoice()` (`src/tim/agent_model_choice.ts`) checks each choice before a write. An empty model is null. A Claude model must be a recognized Claude model, and a Codex model must not be one. Codex aliases such as `spark` are resolved as in `tim chat`. A reasoning effort suffix (`opus:high`) is part of the model.

**Effective model.** When `native_id` is stored for the first time, the model that the provider reported in `agent_session_start` replaces the selected model, in the same transaction. The effort suffix stays: `opus:high` with the report `claude-opus-5-6` becomes `claude-opus-5-6:high`. Thus a later change of a default or an alias does not change the conversation. When the provider reports no model, the stored value stays.

An effort that is not in the suffix is not stored. Each process then reads it from the executor settings, so a change of these settings also changes a conversation that started.

## Permissions

`ALLOW_ALL_TOOLS`, and the allow-all setting of the executor, have no effect on an agent conversation. The user answers the permission prompts on the web page.

- Codex runs in the sandbox `workspace-write` with the approval policy `on-request`.
- Claude has **no OS sandbox** like `workspace-write`. Its permission rules are the protection. It runs with `--permission-mode auto`, with the allowed tools of an ordinary chat (which include file edits and some Bash commands), with the allow rules of its directory and the shared allow rules, and with approval through the [MCP bridge](claude-mcp-bridge.md#persistent-root-sessions) for other requests, also without `permissionsMcp.enabled`. The environment variable `CLAUDE_CODE_MCP` still overrides this.

## Agent directory

`resolveAgentDirectory()` (`src/tim/agent_memory.ts`) gives the directory of an agent. It never comes from a checkout or a working directory.

| Agent         | Directory                                                                        |
| ------------- | -------------------------------------------------------------------------------- |
| Overseer      | `agents/overseer` below the tim configuration directory, or `overseer.directory` |
| Project agent | `agents/projects/<project UUID>` below the tim configuration directory           |

`overseer.directory` is an absolute path or a path that starts with `~/`. Only the global config can set it. The server reads it at its start.

A new conversation (main, task, or replacement) stores its directory as its `working_directory` (for a project agent, see [Working directory](#working-directory)). A conversation keeps this value, also after a change of the setting, because Claude finds a session by its directory.

## Memory

An agent keeps durable facts as Markdown notes in the `memory` subdirectory of its directory: one file for each fact, and the index `MEMORY.md` with one line for each note. The notes are files only. They are not in the database or in plan data. The agent writes them with its normal file tools, and the user can read and edit them.

Memory belongs to the agent. Each process gets the current memory directory, also when its conversation has an earlier working directory. tim does not move notes after a change of `overseer.directory`.

Before each process start, the service creates a missing directory (mode 0700) and a missing index. It does not change an existing file.

`tim chat --agent-memory-directory <path>` reads the index at its start and adds it, with the [rules for notes](../src/tim/agent_memory.ts), to the instructions of a new or resumed thread. The index in the instructions is a copy, so a running process does not see a later change unless it reads the file. An index of more than 32,000 characters is cut in the instructions, because one process argument has a size limit.

Both providers can write to the memory directory outside the working directory:

- **Claude** gets it with `--add-dir`.
- **Codex** gets it in `sandbox_workspace_write.writable_roots` of the thread config, only when it is outside the working directory. This list replaces the list of the Codex config of the user for that thread.

The automatic memory of the provider is off for agent conversations, so that it cannot give back a fact that was deleted from the notes: `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` for Claude, and `memories.use_memories=false` and `memories.generate_memories=false` for Codex. Codex ignores a config key that it does not know, so check these keys after a change of Codex.

## Instructions

The user can write personal instructions for an agent, for example about reports, style, and delegation. They are one file, `INSTRUCTIONS.md`, in the [agent directory](#agent-directory), beside `memory`. The name is not `CLAUDE.md` or `AGENTS.md`, because the providers load those files themselves. The file belongs to the user. The agent keeps its own notes in memory.

The user edits the file on the [web page](#web-page), or with an editor on the server machine. `src/lib/server/agent_instructions.ts` loads and saves it for an agent identity, never for a path from the caller:

- A load does not create the file. A missing file gives an empty text.
- A save writes the exact text in place, so a symlink stays, and a read-only file gives an error. It creates a missing agent directory. It refuses a text of more than 16,000 characters.

`tim chat --agent-instructions-file <path>` reads the file at its start. It adds the text to the instructions of a new or resumed thread, after the rules of the role and before the memory. A missing or blank file adds nothing. The added part says that the user wrote the text, that it gives no tool permission and does not change approval rules, and that the agent must not edit the file. A longer file (from an external editor) is cut there, with a note that names the file.

A change applies when the next process starts. A process that runs keeps its earlier instructions, and a new conversation gets the change. Each process gets the file of the current agent directory, also when its conversation has an earlier working directory. tim does not move the file after a change of `overseer.directory`.

## Three IDs

| ID             | What it names                            | Lifetime                                 |
| -------------- | ---------------------------------------- | ---------------------------------------- |
| `native_id`    | The Codex thread or Claude session       | The conversation. It never changes       |
| `chat_id`      | The `tim chat` process (`projectChatId`) | One process. A new process gets a new ID |
| `connectionId` | The WebSocket connection of the session  | One connection                           |

The tables are in [database.md](database.md#agent-conversations).

## Use the service

An `AgentOwner` names the agent: `{ role: 'overseer' }` or `{ role: 'project', projectUuid }`.

- `getOrCreateMain(owner)` creates the main conversation, with the defaults of the agent. It starts no process.
- `createTask(owner, choice?)` creates a task conversation, with the choice or the defaults of the agent. It starts no process.
- `setDefaults(owner, choice, baseRevision?)` sets the [defaults](#providers-and-models). A choice is `{ provider, model }`.
- `sendMessage(conversationId, content)` delivers a message. It starts a process if none runs. A conversation that is archived, or of a disabled agent, gives an error.
- `getStatus(conversationId)` returns the [state](#states) and the `connectionId` of the live session. It changes nothing.
- `loadInstructions(owner)` and `saveInstructions(owner, content)` read and write the [instructions](#instructions).
- `startNewConversation(conversationId, choice?)` replaces a failed conversation. See [Start a new conversation](#start-a-new-conversation).
- `reconcile()` applies the settings of the [project agents](#project-agents), and checks the [requests](#delegation).
- `requestApproval(proposal)`, `listApprovals(conversationId)`, and `decideApproval(conversationId, approvalId, decision)` are for [approvals](#approvals). Only the command of the user can call the last one.
- `delegate(originConversationId, projectUuid, request)` and `listPendingRequests(originConversationId)` are for [delegation](#delegation).

A message has at most `SESSION_TOOL_LIMITS.messageCharacters` characters. The service stores the message before delivery. If delivery fails, it adds an `event` message with the reason and throws. It never sends a message or starts a process again by itself.

A message that waits in the queue, or for a process that is not ready, is not stored yet. If the server stops during this wait, `sendMessage()` throws and the conversation has no record of the message. The caller must keep the text.

## Processes

The service starts a detached `tim chat --agent-conversation <overseer|project>` in the directory of the conversation, with `--executor` of the conversation, `--session-tools` (`overseer` for the overseer, `agent` for a project agent), `--agent-memory-directory`, `--agent-instructions-file`, and for the overseer `--project-agents-directory`. When `native_id` is set, it adds `--resume-thread`. See [Persistent threads](codex-cli-integration.md#persistent-threads) for Codex and [Persistent root sessions](claude-mcp-bridge.md#persistent-root-sessions) for Claude.

Each process gets a `launched_chat` row with the agent identity of the conversation (an [agent grant](session-tools.md#agent-grants)), and for a project agent with its project. The overseer can read, message, and stop the chat sessions of all projects, also sessions that it did not start. A project agent can do this in its project only. The child sessions of the earlier process of the same conversation move to the new chat ID, so the conversation keeps control of them. A conversation does not get the children of other conversations. A [replacement](#start-a-new-conversation) gets the children of the conversation that it replaced. This includes chats that still wait for a managed machine. A failed start moves them back.

One queue for each conversation orders sends, starts, and idle stops. Each operation waits for the first local session discovery. The service does not start a process while the old one can be alive: its session is connected, its session file names a process that runs, or it was started less than two minutes ago and did not connect yet. A send waits for such a process for at most two minutes.

A browser connection has no effect. When the server stops, the processes continue, and the next server finds them.

### Idle stop

The service ends a process 30 minutes after its last activity. The activity times come from the session messages, so a server restart does not restart the time. The stop waits while:

- a turn runs,
- a prompt is open,
- an [approval](#approvals) waits for the decision, runs, or has an outcome that the agent did not get yet,
- a session that the agent started is `starting`, `working`, or `needs_input`, or still waits for a managed machine, or
- a [research subagent](#research) is active. The process sends the count in a `research_agents` message.

If the process does not end, the service sends a forced end. If it still runs, the service sends no more input to it and starts no second process. Each message then fails after the two-minute wait, until the process ends. A server restart clears this mark.

## Record

The service stores the text of each response of the main agent, and each input: `user` for input of the user (also input that the user typed on the Sessions page), `delegated` for a [request of the overseer](#delegation), `approval` for the outcome of an [approval](#approvals), and `event` for a reply to such a request, a [report about a session](#events), and input from another session. Nested agents are not stored. The `source_ref` `<chatId>:<seq>` prevents duplicates when a session replays its history.

`native_id` is stored only after the first turn has output, because Codex cannot resume a thread without a turn. It is the `threadId` (Codex) or the `sessionId` (Claude) of `agent_session_start`. For Claude, tim makes the UUID of a new session and gives it with `--session-id`. A resume with `--resume`, also after a compaction, keeps the same ID.

The service adds one `event` message for each of these:

- A turn ended without success.
- The process ended during a turn. tim does not repeat the work. The next message resumes the thread with only the new text.
- The process did not start, for example because the resume failed. `native_id` does not change, and no new thread starts.

A failure event also sets `last_error` of the conversation. The next message that is not a failure clears it: a message of the user, a response of the agent, or an event from another session. A message that was not delivered, and a failed turn, are failures. The marker is in the database, so it stays after a server restart. Do not read a failure from the text of an event.

## States

`getStatus()` applies these rules in order.

| Condition                                                           | State                                                                                                                                                  |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A session is connected, and its process is not stuck                | `starting` during the replay or before the agent starts, `waiting` with an open prompt, `working` during a turn, `failed` with `last_error`, or `idle` |
| A send is in progress, or the first local discovery is not complete | `starting`                                                                                                                                             |
| A process exists without a usable session                           | `failed` if it is stuck (it did not end when the server stopped it) or `last_error` is set, or else `starting`                                         |
| No process                                                          | `failed` with `last_error`, or else `asleep`                                                                                                           |

`waiting` replaces `idle` and `asleep` while the conversation has a pending [approval](#approvals).

The service emits the SessionManager event `agent-conversation:updated` with `{ conversationId }` when it stores a message, when an approval changes, and when the state or the `connectionId` changes. It does not emit for each session message. The event goes to the web clients.

## Start a new conversation

A failed resume does not change `native_id`, so each new message tries the same thread again. The user can instead call `startNewConversation()`, which works only in the `failed` state.

1. The service ends the live process, if there is one. If the process does not end, it gets no more input.
2. It archives the conversation (`archived_at`). The messages stay, and the conversation is read-only.
3. It creates a new conversation of the same kind with no messages and no provider thread. It has the provider and model of the old one, or the ones that the user selected. A new task has the title of the old one. The new conversation has the directory that a new conversation of the agent gets now. `replaces_id` of the new conversation names the old one.

Other conversations do not change. The child sessions of the old process move to the first process of the new conversation. If that start fails, they move back. If the new conversation is replaced before it has a process, the service follows `replaces_id` to find the children.

A call for a conversation that is archived already returns the current main conversation, or the task that replaced the old task.

## Web page

`/overseer` shows the main conversation of the overseer, its state, its agent and model, and a message box. It needs no project. `/projects/<id>/agent` shows the same for the agent of a project. The [Agents subtab](web-interface.md#agents-subtab) of the Sessions tab shows the same pages next to a list of all agents. All of them use `AgentPage.svelte`, keyed by project. The **Agent** tab shows only for a project with an enabled agent. For a disabled agent, the page shows only a link to the project settings: the history and the instructions editor are not available until the user enables the agent again. The page of the overseer or an enabled agent also shows the open prompt of the live session and a link to its session page. The cards of the [approvals](#approvals) show between the history and the message box, and the selector marks each conversation with a pending one. After a failure it shows the error, a selector for the agent and model (preset to those of the failed conversation), and **Start new conversation**.

A selector is always visible. It has the main conversation, the open tasks (newest first), and the archived conversations. **New conversation** creates a task, opens it (`?conversation=<id>`), and puts the focus in the message box. It uses the defaults. The button next to it opens a panel that shows the default, where the user selects an agent and model and then creates a conversation with them or saves them as the default. The choices come from the `chat` setting of the config: the global config for the overseer, and the effective config of the project for a project agent. Each agent is always offered with its default model. An archived conversation is read-only. While the selected conversation loads, the page shows no history and no message box, so that no input goes to the earlier conversation.

The same panel has the editor of the [instructions](#instructions) (`AgentInstructionsEditor.svelte`). It loads the file each time the panel opens, unless there are unsaved edits. When the load fails, it shows the error and **Retry**, and no text box, so that a save cannot replace the file with an empty text. Unsaved edits stay after a failed save, after the panel closes, and after a change of conversation. They are lost when the user leaves the page.

The page uses the remote functions in `src/lib/remote/agent_conversations.remote.ts`, with a `projectId` for a project agent. It loads them again on `agent-conversation:updated`, and after each new connection of the event stream (`session:list`). `AgentConversation.svelte` shows the selector and one conversation. It is not specific to one agent: it gets its data and operations as properties. It stays mounted when the user selects a different conversation, and it keeps the pending send and the errors of each conversation apart. The unsent text of each conversation is kept in the UI state of the browser tab.

A report of tim about a session has its links in `agent_message.attribution`. `AgentConversation.svelte` shows such a message as `tim:` with the kind of the report, a link to the session page, and a link to the plan or PR when tim knows it. The text shows as plain text. An open prompt is answered on the session page.

### Current status

A project agent describes its current work with the session tool `SetTimProjectAgentStatus`, at most 300 characters. The page of the agent shows it as **Current work**. An empty text removes it. It is in the server database (`project_agent_status`), not in a project setting, and it is not synced. The agent cannot name a project: tim uses the project of the agent. The [instructions](#instructions) of the role ask the agent to keep the status current, and to check the present state with its tools instead of relying on the notices that it remembers.

### Unread reports

A **report** is a response of the agent in a turn that tim started for an event. `agent_message.is_report` marks it. `agent_conversation.report_from_seq` has the message that started such a turn, and is null after any other new turn. A response to the user is not a report. This is also true when an event arrives during the turn of a user message, because the event starts no turn.

A conversation is unread when it has a report after `last_read_seq`. The reports of a turn count only after the turn ends. A turn that calls `EscalateTimEvent` has no reports, so only the report of the overseer is unread. The transcript of the project agent keeps the event and the responses. Archived conversations and disabled project agents are never unread. These report indicators are separate from the Sessions tab dot, which counts agent sessions only when **Show Agents** is on.

The indicators are a dot on **Overseer** in the header, on the **Agent** tab, on the project in the sidebar, and on the agent in the [Agents subtab](web-interface.md#agents-subtab), and a mark in the conversation selector. The header link, the tab, the sidebar dot, and the row in the subtab open the unread conversation. The conversation is read when its history shows on a visible page. Read progress is separate from the inbox: it changes no inbox or Boardflow state, and an acknowledgment there does not mark a report as read. No browser permission is necessary for the indicators.

The root layout loads the reports with `getAgentUnread` through `initAgentNotifications` (`src/lib/stores/agent_notifications.ts`), again on `agent-conversation:updated` and `session:list`.

### Browser alerts

A new report gives one browser notification, unless the user views that conversation in a focused window (on the agent page or in the Agents subtab). The reports of the first load of a page give none. The conversation ID and the message number identify a report, so a reconnect does not alert again. The user can turn the alerts off for one browser, in the panel behind the button next to **New conversation**.

One event gives one alert:

- When `session_notifications.ts` showed a notification for a session (a prompt, or the end of a turn), the report about that session gives no alert.
- The process of an agent is a session too. While its turn is an event turn, the notification that the turn completed does not show, because the report alerts. A failed turn keeps its notification. With agent alerts off, all session notifications show.

## Related work

Beside the conversation, the web page lists the work that the conversation started: its child chats
and its plan and PR actions. `listRelatedWork()` (`src/lib/server/related_work.ts`) reads it, and
`getAgentRelatedWork` checks the agent and the conversation first. The list sends no notices.

Sources and links:

- Actions: the `agent_launch` rows of the conversation, with the state of `refreshAgentLaunch()`.
- Chats: the `launched_chat` rows with its `parent_conversation_id`. The parent chat ID moves to the
  new process of a conversation, and to the replacement of a failed one. The conversation ID does not
  change, so each conversation keeps the list of the work that it started.
- Chats that wait for a managed machine: the `managed_launch` rows of the present chat. The launch
  ID is also the chat ID, so the entry is the same after the start. A waiting chat has no
  conversation ID yet. If a new conversation replaces a failed one before the chat starts, the chat
  shows in the list of the new conversation.

An action has the states of its [launch](session-tools.md#tracking), and a chat has the states of its
[session](session-tools.md#states), with these differences:

- Work that did not end shows `Host offline` while the runner of its host is offline. After a
  reconnect, the same entry shows the present state.
- An action whose session waits for a prompt shows `Needs input`. Its launch state stays `running`.
- A chat with no session shows `Unconfirmed` for two minutes after its launch, and then `Finished`,
  also if it never started. When its managed launch failed or was cancelled, it shows that state.

The list shows the newest 50 entries, the start of each prompt, and the end of each result. It
refreshes on session, host, and managed launch events. Ended chats go away when their records are
deleted (30 days).

## Limits

- A delegated request has no time limit. It stays open while the project agent waits for a prompt, an approval, or a session.
- The limit for session starts counts the starts of one turn of one conversation, and only in the memory of the server. It does not find a batch that an agent divides over turns or conversations, or sessions that it starts with shell commands. A delegation is not a session start, so it does not count.
- When the process of a project agent ends while a session that it started still works, the request is answered at once, and the reply shows that session with its state.
- A session keeps a limited history. In a very long turn, old output can be lost before a restarted server reads it.
- If the server is down when a process ends, the cause of the end is lost, and the event only says that the turn was interrupted.
- Claude has no OS sandbox. See [Permissions](#permissions).
- Claude deletes old transcripts after its `cleanupPeriodDays` setting. A resume of such a conversation fails, and the user must start a new one. The history in tim stays.
- Claude finds a session by its working directory. A resume fails when the stored directory of a conversation is removed or moved.
- An earlier version used `agents/overseer` below the tim data directory. Conversations from that version keep it, and use the current memory directory.

## Tests

`src/lib/server/agent_workflows.integration.test.ts` tests workflows that cross these features, with both providers: continuation after a server restart, delegation with a launch on a required runner host, events during a task, and a rejected card across both roles. It uses a real database, filesystem, services, and runner hub, with fake agent processes and a fake runner, and it runs in the default tests.

`src/lib/server/agent_conversations.test.ts` uses a real `SessionManager` and fake sessions, `agent_requests.test.ts` tests [delegation](#delegation) in the same way, and `agent_event_delivery.test.ts` tests [events](#events) and [unread reports](#unread-reports). `src/lib/stores/agent_notifications.test.ts` tests the [browser alerts](#browser-alerts) together with the session notifications. `agent_approvals.test.ts` tests [approvals](#approvals) with the real session tools, `agent_plan_tools.test.ts` tests the [plan tools](session-tools.md#plan-tools), `agent_inbox_tools.test.ts` tests the [inbox and scheduled task tools](session-tools.md#inbox-and-scheduled-tasks), `agent_plan_actions.test.ts` tests the [plan actions](session-tools.md#plan-actions) and the [PR tools](session-tools.md#pr-status-and-pr-actions), `agent_admin_tools.test.ts` tests the [project and host tools](session-tools.md#project-and-host-tools), and `related_work.test.ts` tests the [related work](#related-work) list. `src/tim/agent_memory.test.ts` tests the directories and the memory instructions. `src/lib/server/agent_instructions.test.ts` tests the file of the user, and `src/tim/commands/chat.test.ts` tests what a new or resumed thread gets. `src/tim/commands/agent/research_session.test.ts` tests the [research](#research) tools of both providers with fake provider processes. The remote functions, the component, and the page have tests next to their files. `src/tim/executors/claude_code_persistent.test.ts` tests the Claude adapter with a fake `claude` program. `agent_conversations.integration.test.ts` uses the real `codex` and `claude` (model `haiku`) and their logins. Run it with `SLOW_TESTS=true`. It skips a provider whose program is not installed.
