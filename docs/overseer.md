# Overseer and Project Agents

Press Alt+Shift+O to open the Overseer. Press Alt+Shift+G, or select **Agents** at the top of the Sessions tab, to see the Overseer and all enabled project agents together. The list shows each agent, also without a live session, and you can talk to it on the same page. Alt+Up and Alt+Down go to the previous or next agent. Add Shift to go to an agent that needs attention. Press Alt+Shift+S to go to the sessions list. The sessions list hides Overseer and project agent sessions by default. Select **Show Agents** to see them. Hidden agent sessions do not cause a dot on the Sessions tab or the app icon.

The tim web server can run long-lived Codex or Claude agents that manage your work. This guide tells you what they do and what their limits are. For the details of the implementation, see [agent conversations](agent-conversations.md) and [session tools](session-tools.md).

## The two roles

|                    | Overseer                                       | Project agent                          |
| ------------------ | ---------------------------------------------- | -------------------------------------- |
| Number             | One                                            | At most one for each project           |
| Enabled            | Always                                         | Off until you enable it                |
| Scope of the tools | All projects and hosts                         | Its own project                        |
| Page               | **Overseer** (`/overseer`)                     | **Agent** tab (`/projects/<id>/agent`) |
| Delegation         | Sends requests to project agents               | Answers the requests of the overseer   |
| Projects and hosts | Can create, change, and propose to delete them | No                                     |
| Notes              | Its own, and reads those of the project agents | Its own                                |

Both roles can read and change plans, start and follow sessions, plan actions, and PR fixes, read the inbox and scheduled task results, and start read-only research subagents. See [tools](session-tools.md#tools).

Each agent has one main conversation and any number of task conversations (**New conversation**). Each conversation has its own history, provider thread, and process. All conversations of one agent share its memory and instructions. You cannot rename, close, or delete a conversation.

The conversation follows new messages while you are near the bottom. Scroll up to stay in the history. Select **Jump to latest** or **New messages** to resume following.

## Enable a project agent

A new project has an enabled project agent. The opt-out is `--no-project-agent` on `tim project create`, `tim project adopt`, and `tim init`, the **Enable the project agent** checkbox of the New Project page, and `projectAgent: false` of `CreateTimProject`.

tim also enables the agent when it makes a project as part of other work, for example for the first plan in a repository or for `tim workspace register`, and when a discovered project becomes user-created, also with **Adopt** in the web interface. These paths have no opt-out. Disable the agent in the project settings after that.

Other projects keep their settings. To change the agent of an existing project, open **Settings** of the project and use **Project Agent**. There you can also select the default agent and model and the [event categories](agent-conversations.md#routing). The values are in the project setting `projectAgent`:

```json
{ "enabled": true, "provider": "codex", "model": null, "events": { "sessions": false } }
```

Without a setting, the agent is disabled. This is the case for user-created projects that existed before tim enabled the agent of new projects. A category without a value is selected.

When you disable the agent, its processes stop, also during a turn, and it gets no messages or requests. Its history, notes, instructions, and the sessions that it started stay. See [disable](agent-conversations.md#disable).

When the overseer or a project agent reports plans, it links each plan number to the plan page. Replies of a project agent also open the plan page from a link to a plan file.

## Defaults

| Item             | Default                                                               |
| ---------------- | --------------------------------------------------------------------- |
| Provider         | Codex                                                                 |
| Model            | `gpt-6-luna:high` for Codex, or `opus` for Claude                     |
| Project agent    | Enabled for a new project, disabled for a project without the setting |
| Event categories | All selected                                                          |
| Idle stop        | 30 minutes after the last activity. You cannot change it              |

The button next to **New conversation** selects the agent and model of one new conversation, or saves them as the default. A conversation keeps its agent and model. See [providers and models](agent-conversations.md#providers-and-models).

To set a different default for the chat sessions that the overseer or a project agent starts, add this to the project config (`tim config-path` shows the path):

```yaml
agentSession:
  executor: codex-cli
  model: gpt-6
```

You can also set it in the global config. Explicit executor and model arguments in a session request take precedence. Without this setting, sessions use the existing chat options. This setting does not change the agent conversation or its research subagents. See [session tools](session-tools.md#tools).

The overseer and project agent can also choose a model for a session when you request one. For a task that the agent knows is very simple, it can choose Luna. Otherwise it uses the configured default. You can request names such as `opus`, `luna:low`, or `astra:persistent`; tim selects the executor. See the [model names and default efforts](session-tools.md#tools). A new conversation gets these instructions.

The process of an agent does not stop as idle while a turn runs, a prompt or an approval waits, a session that it started still works, or a research subagent runs. See [idle stop](agent-conversations.md#idle-stop).

## Where the agents run

The overseer and the project agents run on the **web server machine**, never on a runner host. The host policy of a project has no effect on the agent process.

- A project agent works in the primary workspace of its project on the server, when that directory exists. Else it works in its own directory. It uses that checkout without a lock, so it can change the same files as you or another session.
- The sessions and actions that an agent **starts** follow the [host policy](runner.md) of the project, the same as launches from the web pages. A plan action uses the [saved host of the plan](runner.md#project-locations-and-host-policy) first, when it has one, and then the [tag rules](runner.md#tag-rules) of the project. When the selected host is offline, nothing starts. tim does not use a different host. For example:

  ```bash
  tim project host-policy my-project required laptop
  ```

- On a runner host, workspace setup uses the runner's `PATH`. If a setup command cannot find a tool, check the runner service's environment. See [Run the runner as a service](runner.md#run-the-runner-as-a-service).

## Memory and instructions

| Item                        | Location                                                 |
| --------------------------- | -------------------------------------------------------- |
| Overseer directory          | `~/.config/tim/agents/overseer`, or `overseer.directory` |
| Project agent directory     | `~/.config/tim/agents/projects/<project UUID>`           |
| Memory (notes of the agent) | `memory/` in the agent directory, with `MEMORY.md`       |
| Your instructions           | `INSTRUCTIONS.md` in the agent directory                 |

To move the overseer directory, set it in the global config (`~/.config/tim/config.yml`) and restart the web server. The value is an absolute path or starts with `~/`. tim does not move the earlier notes or instructions.

```yaml
overseer:
  directory: ~/notes/overseer
```

The **memory** is Markdown files that the agent writes: one file for each fact, and the index `MEMORY.md`. You can read and edit them. Each new process gets the current index. See [memory](agent-conversations.md#memory).

The **instructions** belong to you, for example about how to report or what to delegate. To edit them, open the button next to **New conversation**, change **Instructions for the agent**, and save. You can also edit the file with your editor on the server machine. The editor accepts at most 16,000 characters. A change applies when the next agent process starts. The instructions give no tool permission and do not change the approval rules. See [instructions](agent-conversations.md#instructions).

## Limits of permissions

**The permission checks cover only the tim tools.** The agents also have a shell and file tools, with the permissions of the account of the web server. A shell command can change the database, a checkout, or each other file of that account. A project scope is not a sandbox.

- **Claude** has no OS sandbox. Its permission rules are the only protection.
- **Codex** runs in the `workspace-write` sandbox and asks for your approval for more. A command that you permit runs outside that sandbox.

Permission prompts show on the agent page. The allow-all settings have no effect on agent conversations. See [permissions](agent-conversations.md#permissions).

## Approvals

Some tim tool actions need your decision on a card in the conversation:

- delete a plan or a project,
- revoke or remove a runner host,
- merge a PR or turn on its auto-merge,
- merge plans to main with `tim merge` (trunk-based projects),
- start more than three sessions, plan actions, or PR actions in one turn.

A message in the chat does not approve a card. Each decision works one time. A card stays after a reload or a server restart.

After **Reject**, nothing is done, and the agent gets the outcome. No action of this list runs without a new approval. In an automatic turn (an event, the reply to a delegated request, or a delegated request from such a turn), tim also refuses a new card for the same rejected action, for both roles. You can ask an agent to propose it again. Then you get a new card. See [rejected actions](agent-conversations.md#rejected-actions).

The limit of three starts counts one turn of one conversation. It does not find a batch that an agent divides over turns, or sessions that it starts with shell commands.

In a project with the trunk-based [development workflow](../README.md), you can ask an agent to merge completed plans. It finds the plans in `needs_review`, and starts the merge after you approve the card. It reports a refusal or a failure with its reason. In other projects, the agents use pull requests.

When you ask an agent to queue a plan, it marks the plan simple and queued at once, without a generate step.

## Delegation

The overseer can send a request to an enabled project agent. The request gets a new task conversation of the project agent, and one reply comes back to the conversation that asked, also after a server restart. For a disabled agent, the overseer can instead start a session in the project. See [delegation](agent-conversations.md#delegation).

A delegated request has no time limit. It stays open while the project agent waits for a prompt, an approval, or a session.

## Events and automatic actions

The agents get reports about sessions, PRs, the inbox, Boardflow, and scheduled tasks. A sleeping agent wakes up. An event of a project goes to its agent when it is enabled, and else to the overseer. You select the categories of the overseer on its page, and those of a project agent in the project settings. A project agent can escalate an event to the overseer. See [events](agent-conversations.md#events).

In the conversation, an event starts as one line. Select the line to show the full event and its links. Select it again to hide the details.

Reports about sessions you start show the tim command and available plan and pull request details. Completion reports also show the last completed turn's result when available.

From an event, an agent can start at most one PR fix or CI fix, or delegate one request. It starts no fix when the shepherd bot, draft preparation, or other work already owns the PR. A report never answers a prompt, except a [help request](#help-requests). See [automatic actions](agent-conversations.md#automatic-actions).

## Help requests

When the agent of a `tim agent` run is stuck, for example because two requirements conflict, it asks for help and waits. The question goes to the agent that started the run, or else to the project agent when it is enabled, or else to the overseer. That agent answers when the project or the plan gives the answer. When you must decide, it asks you in its conversation, and sends your decision to the run. You can also answer directly on the page of the session.

The run waits four hours. Without an answer, it stops with a failure report, as before. See [help requests](agent-conversations.md#help-requests).

## Notifications

A dot shows on **Overseer**, or on the **Agent** tab and the project in the sidebar, when a report is unread. It goes away when you view the conversation. With browser notification permission, you also get one alert for each report. To turn off the alerts in one browser, clear **Browser alerts for agent reports** in the panel next to **New conversation**. An unread report does not change the inbox. See [unread reports](agent-conversations.md#unread-reports).

## Recovery

- **Server restart.** The history, approvals, requests, and undelivered reports stay in the database. Processes that run continue and connect again. The next message to a conversation resumes its thread.
- **Interrupted work.** When a process ends during a turn, the conversation shows this. tim does not repeat the work. Send a message to continue, and tell the agent to check the current state.
- **Server stop during an approved action.** tim does not repeat the action. The agent gets a message that the result is not known.
- **Lost thread.** When a resume fails, the page shows the error. Each new message tries the same thread again. To continue without it, select **Start new conversation**. The earlier conversation stays readable, and tim does not copy its messages. The notes and instructions stay.

## Troubleshooting

| Symptom                                            | Cause and action                                                                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| The state is `failed`                              | Read the error on the page. Correct the cause and send a message again, or start a new conversation                                        |
| `The agent did not start`                          | Check that `codex` or `claude` is installed and logged in for the account of the web server                                                |
| The directory does not exist                       | The workspace of the conversation was removed or moved. Restore it, or start a new conversation                                            |
| A Claude conversation cannot resume                | Claude deletes old transcripts after `cleanupPeriodDays`. Start a new conversation                                                         |
| Messages fail after two minutes                    | The process does not get ready. Stop its session on the Sessions page. A server restart also clears the mark of a process that did not end |
| The state is `waiting`                             | Answer the prompt, or decide the approval card                                                                                             |
| A project has no **Agent** tab                     | Enable the project agent in the project settings                                                                                           |
| A run cannot get an answer from an agent           | The agent conversation started before this function. Answer on the page of the session, and create a new conversation                      |
| A report does not arrive                           | Check the event categories of the owner. A conversation with a failure gets no report until it works again                                 |
| A new instruction has no effect                    | The process started before the change. Create a new conversation, or wait for the idle stop                                                |
| A conversation from an earlier version has no tool | A Codex thread keeps the tools of its start. Create a new conversation                                                                     |
