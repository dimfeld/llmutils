# Scheduled tasks

A scheduled task is an agent prompt with a schedule, in one project. The agent writes a structured result, and you review this result in the web interface. tim does an action only after you apply a proposal, or through the result command that you set.

## Terms

- **Scheduled task**: a prompt with a schedule, in one project.
- **Run**: one execution of a scheduled task.
- **Result file**: the JSON file that the agent writes.
- **Proposal**: one item in a result that you can edit, and then apply or dismiss. Each proposal has a **type**.
- **Apply**: do the action of a proposal, such as start a chat.
- **Result command**: an optional shell command that receives the result.

In tim, a "task" is a part of a plan. Thus, do not use "task" alone for this feature in the code or in the UI.

## Use

You can do all of these actions in the **Scheduled** tab of a project, and also with the CLI:

```bash
tim scheduled-task add --name "Flaky tests" --cron "0 9 * * 1-5" \
  --prompt-file prompts/flaky.md --proposals chat,plan
tim scheduled-task list
tim scheduled-task show 3                       # The settings and the latest runs
tim scheduled-task set 3 --cron "0 7 * * 1" --timezone Europe/Berlin
tim scheduled-task set 3 --no-proposals --result-command "./scripts/report.sh"
tim scheduled-task disable 3
tim scheduled-task enable 3
tim scheduled-task run 3                        # Run it now
tim scheduled-task remove 3                     # Asks first. --yes does not ask
```

The commands work on the server and on a [remote host](#use-from-a-remote-host).

- The project is the one of the current repository. Use `--project <id>` to select a different one.
- `list` and `show` have `--json`.
- `set` changes only the settings that you give. `--no-schema`, `--no-proposals`, `--no-notify-when-empty`, `--no-result-command`, and `--no-model` remove a setting.

| Setting                | Option                                               | Default                                       |
| ---------------------- | ---------------------------------------------------- | --------------------------------------------- |
| Prompt                 | `--prompt` or `--prompt-file`                        | Required                                      |
| Schedule               | `--cron`                                             | Required                                      |
| Time zone              | `--timezone`                                         | The time zone of the system                   |
| Permitted proposals    | `--proposals` (names with commas between them)       | None                                          |
| JSON Schema for `data` | `--schema` or `--schema-file`                        | None                                          |
| Report an empty result | `--notify-when-empty`                                | Off                                           |
| Result command         | `--result-command`                                   | None                                          |
| Start of the command   | `--result-command-mode` with `automatic` or `manual` | `automatic`                                   |
| Executor               | `--executor` with `claude-code` or `codex-cli`       | `claude-code`                                 |
| Model                  | `--model`                                            | `opus` for Claude. Codex uses its own default |
| State                  | `--disabled`                                         | On                                            |

The CLI and the web interface use the same checks (`src/tim/scheduled_tasks/service.ts`).

When you create a scheduled task, you can leave its name blank. Luna generates a name from the prompt. If generation fails, tim uses the first line of the prompt.

A run has a copy of the settings that it uses. An edit has an effect on the next run, and not on an active run. You cannot delete a scheduled task while one of its runs is active. Deletion also removes its runs, proposals, and inbox items.

### Proposals in the CLI

```bash
tim scheduled-task proposals                    # The undecided proposals of the project
tim scheduled-task proposals show 12            # The current payload, with your edits, and the state
tim scheduled-task proposals edit 12 --payload-file payload.json   # Or --payload <json>
tim scheduled-task proposals apply 12           # Only on a remote host
tim scheduled-task proposals dismiss 12
```

- All these commands have `--project <id>`. `list` and `show` have `--json`.
- `edit` replaces the complete payload. It has the fields of the [proposal type](#proposals).
- `apply` uses the stored payload. For a `chat`, `--executor` (default `claude-code`) and `--model` select the agent. For a `plan`, `--start` is `none` (default), `generate`, or `agent`. An option that does not fit the type is an error.
- On the server, `apply` stops with an error and changes nothing, because only the web server can start the action. Use the **Inbox** page there.

### Use from a remote host

On a [remote host](runner.md#plan-data-on-a-remote-host), the server owns the scheduled tasks. `tim scheduled-task` sends each read and change to the server through the [runner API](runner.md#scheduled-tasks-of-a-remote-host). It does not use the local scheduled task tables.

- The IDs, also `project_id` in `--json` output and the links of applied proposals, are those of the server. `--project <id>` is the project ID on this machine, as for other commands.
- `--prompt-file`, `--schema-file`, and `--payload-file` are read on the host. The default time zone is that of the host.
- `run` asks the server to start the run, shows the run ID and the machine of the run, and returns. It does not wait for the end of the run. Use `tim scheduled-task show <id>` to see the result. The run is on the server or on a runner host, as for **Run now**.
- A change gets one attempt. When the answer is lost, the error says that the server possibly did the change. Check with `list`, `show`, or `proposals` before you try again.

## Schedule

The schedule is a cron expression with 5 fields (minute, hour, day, month, weekday), or a name such as `@daily`. It uses an IANA time zone, such as `America/New_York`. `Bun.cron.parse` calculates the times (`src/tim/scheduled_tasks/schedule.ts`).

**Daylight saving time:**

- When the clock goes forward, a fixed time that does not exist moves one hour later. A schedule for 02:30 runs at 03:30 on this day.
- When the clock goes back, a fixed time that occurs twice runs only the first time.
- A schedule for each hour, such as `30 * * * *`, also runs in the repeated hour.

**When a run starts:**

- The web server does a check each minute (`ScheduledTaskRunner` in `src/lib/server/scheduled_tasks.ts`). Without an active web server, no scheduled run starts. A run that starts with `tim scheduled-task run` does not need the web server.
- Each project has at most one active run. Other scheduled tasks stay due, and start after it ends.
- When times were missed, there is one late run, not one for each missed time. The next time is then calculated from now.
- A project that runs on the server needs a primary workspace. Without one, it starts no runs, and its scheduled tasks stay due.
- The [host policy](runner.md#project-locations-and-host-policy) of the project selects the host. When this host is offline, or cannot run the project for a different reason, no run is created and the scheduled task stays due. The server logs each reason one time. The run starts at the first check after the host connects. It never starts on a different host.
- Scheduled tasks do not run on [managed machines](runner.md#choose-a-managed-machine). When the host policy names a provider (`default` or `required`), scheduled tasks stay due, **Run now** and `tim scheduled-task run` are refused, and the **Scheduled** tab shows the reason. To run them, set a policy that names a host, or `any`.
- The `plan` proposal can start only on the server: when the policy names a runner host or a provider, tim refuses to apply the proposal and creates no plan, also with no start selected. The proposal stays pending.
- When tim cannot calculate the next time (for example, the time zone does not exist any more), it stores one failed run and makes an inbox item. The scheduled task then has no next time until you correct its schedule or its time zone.
- **Run now** and `tim scheduled-task run` also work for a scheduled task that is off. They do not change the next time.
- A failed run does not start again by itself. The next run is at the next time of the schedule.

## Run

The web server starts `tim scheduled-task run <id> --run-id <run>` in the primary workspace. The command locks an auto workspace on the trunk branch, and starts the agent there. tim does not commit or push for the agent. The run is a session, so you can see its transcript in the **Sessions** tab.

The prompt of the agent has:

- Your instructions.
- The rules: there is no user, and the agent must not commit, push, or change external systems, unless your instructions tell it to do this.
- The summary of the last completed run.
- The earlier proposals of this scheduled task that you did not decide on, or that you decided on in the last 30 days. The agent must not repeat them.
- The path and the format of the result file.
- For Boardflow proposal types, the lists of projects and people. When Boardflow does not answer, the run continues without the lists, and you select the project later.

These rules are only instructions. tim does not prevent a commit, a push, or a write to an external system by the agent.

### Runs on a runner host

When the host policy names a [runner host](runner.md), the agent runs on that host, in the location of the project there. A repository project gets an auto workspace on the trunk branch, as on the server. The agent of a `directory` project runs in the project directory itself.

- **The server** keeps the scheduled task, the run, the proposals, and the inbox items. It sends the settings of the run, the summary of the last run, the earlier proposals, and the Boardflow lists to the host.
- **The host** makes the prompt, runs the agent, asks for one correction if necessary, and sends the result to the server. The server checks the result again before it stores it. The host stores nothing about scheduled tasks in its own database.
- **The tim config** for the agent, such as the executor settings, is the config on the host. The config on the server has no effect on the agent.
- **The transcript** shows in the **Sessions** tab of the project on the server. The run page shows the name of the host.
- **A lost connection** does not stop the agent. The host keeps the result until the server confirms it. But when the server gets no heartbeat for 3 minutes, the run becomes `interrupted`, and the server ignores a later result.
- **Run now** shows an error when the host cannot start the run, for example "Host Laptop is offline." Then no run is created.
- **The CLI.** On the server, `tim scheduled-task run` refuses such a project, because only the web server has the connection to the host. Use **Run now** in the web interface, or run the command on a [remote host](#use-from-a-remote-host), which asks the web server.
- **The result command** runs on the host too. See [Result commands on a runner host](#result-commands-on-a-runner-host).

See [runner.md](runner.md#scheduled-task-runs) for the messages and the files on the host.

### Result file

The agent writes one JSON object to `<workspace>/.tim/tmp/scheduled-task-result-<run ID>.json`. The last message of the agent is not the result.

```json
{
  "summary": "Two tests failed sometimes in the last week.",
  "nothingToReport": false,
  "proposals": [
    { "type": "chat", "title": "Fix the sync test", "prompt": "The test ... Find and fix it." }
  ],
  "data": { "failures": 2 }
}
```

| Field             | Rule                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `summary`         | Required. Markdown text.                                                                                     |
| `nothingToReport` | Optional, default `false`.                                                                                   |
| `proposals`       | Optional, default empty. Each item has a permitted `type` and the fields of this type, with no other fields. |
| `data`            | Any JSON value. It is required when the scheduled task has a JSON Schema, and it must agree with the schema. |

Other fields are errors. The run page shows `data`, and the result command receives it. `src/tim/scheduled_tasks/output.ts` has the checks.

**Correction.** When the file is missing or not valid, tim starts one new agent session that corrects only the file. This session gets all the errors, the format, and the last message of the first session. When the file is then still not valid, the run fails.

**A reported failure.** The executors mark a session as failed when its last message has a line such as `FAILED: ...`. A report about tests can have such a line, so a valid result file has precedence, and the run completes. Without a valid file, the run fails with the reported failure, and there is no correction. When the executor itself stops with an error, the run fails, also when a file exists.

tim deletes the file before and after the run.

### States of a run

| State         | Meaning                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------- |
| `running`     | The process is active. It writes a heartbeat every 30 seconds. A runner host sends the heartbeat to the server. |
| `completed`   | The result is valid and stored.                                                                                 |
| `failed`      | The agent, the result, or the start of the process had an error.                                                |
| `interrupted` | The process stopped, sent no heartbeat for 3 minutes, or took more than 2 hours. After 2 hours, tim stops it.   |

## Proposals

| Type                       | Fields                                                                      | Action                                                                                                      |
| -------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `chat`                     | `title`, `prompt`                                                           | Start a chat on the trunk branch, on the target of the host policy. You select the executor and the model.  |
| `plan`                     | `title`, optional `goal`, `details`, `priority`                             | Create a plan, and optionally start `tim generate` or `tim agent`. With `agent`, the plan is a simple plan. |
| `boardflow_issue`          | `title`, `body`, optional `priority`, `category`, `projectId`, `assigneeId` | Create an issue with the status `triage`.                                                                   |
| `boardflow_project_update` | `body`, optional `projectId` and `progress` (an integer from 0 to 100)      | Post a status update of a project. Select the project before you apply it, if the agent did not.            |

You can edit a proposal before you apply it. tim keeps the original text and your edits.

### States of a proposal

| State       | Meaning                                                                   |
| ----------- | ------------------------------------------------------------------------- |
| `pending`   | It waits for your decision. After a failed action, it also has the error. |
| `applying`  | The action is active.                                                     |
| `applied`   | The action occurred. The proposal has a link to what it made.             |
| `dismissed` | You do not want it.                                                       |

`applied` and `dismissed` are final. Only one action can have a proposal at a time, so two browser tabs do not make two items. When the server stops during an action, the proposal is `pending` again after 5 minutes, with a note to check if the action occurred.

A plan that was created but did not start is `applied` with an error, so that a second try does not make a second plan.

### Boardflow

The Boardflow types need [credentials](boardflow-integration.md#setup). Without them, you cannot add these types to a scheduled task. A scheduled task that already has them keeps them, and the action gives an error.

Each request to Boardflow has an idempotency key. The key is stored in `scheduled_task_proposal.open_request` before the request, so it also survives a stop of the server.

| Answer of Boardflow                                                   | Key of the next attempt                                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| No valid answer, a 5xx, 408, 409, or 429                              | The same key. Boardflow returns the first item when it already made one.                                                  |
| 401 or 403: the credentials are not accepted                          | The key of an earlier attempt without an answer, because that attempt possibly made an item. If there is none, a new key. |
| A refusal: a different 4xx                                            | A new key, because Boardflow can connect the old key to the refused text.                                                 |
| A refusal of text that you changed after an attempt without an answer | The key of the attempt without an answer, because that attempt possibly made an item.                                     |

When you change the text after a lost answer, and Boardflow already made the item, Boardflow refuses the new text (`idempotency_key_reused`). tim then tells you to change the item in Boardflow, and to dismiss the proposal.

### Add a proposal type

A new type needs no migration. Add one entry to each of these maps. The compiler finds a missing entry.

1. `PROPOSAL_TYPE_REGISTRY` in `src/tim/scheduled_tasks/proposals.ts`: the label, the zod schema of the fields, the text and the example for the agent, and the title. Set `needsBoardflow` when the action needs the Boardflow credentials. The form and the service then refuse the type without credentials, and the agent gets the lists of projects and people. Browser code imports this module, so do not import Bun, Node, or Ajv there.
2. `PROPOSAL_ACTIONS` in `src/lib/server/scheduled_task_proposals.ts`: the zod schema of the options, and `apply`. `apply` must throw only when nothing was made, because the proposal is then pending again. Return a later problem as `error`.
3. `PROPOSAL_EDITORS` in `src/lib/components/ScheduledTaskProposalCard.svelte`: a Svelte component with the props of `scheduled_task_proposal_editor.ts`.

Do not remove or rename a type that has stored rows.

## Inbox and notifications

Each run has at most one inbox item (kind `scheduled_task_result`). It links to the run page. tim makes it when:

- The result has proposals.
- The result does not say `nothingToReport`.
- **Report an empty result** is on.
- The run failed or was interrupted.
- The result command failed. This replaces the text of the item, and makes it unread again.

For the same reasons, the process of the run also runs the `notifications` command of the config, with the event `scheduled_task_result`. It sends at most one notification. When an automatic result command fails, its failure replaces the notification of the result. A manual command sends its own notification when it fails. When the process cannot start, or when the run or the command is interrupted, there is an inbox item but no notification.

For a run on a runner host, the web server sends the notification of the run and of its result command, not the host. It uses the config of the primary workspace on the server. When the project has no primary workspace there, it uses only the global config of the server.

The **Inbox** page shows the undecided proposals in their own section above the items, grouped by run. Reading or dismissing the inbox item does not change the proposals. This also applies when an agent marks the item as read with the [inbox tools](session-tools.md#inbox-and-scheduled-tasks), which can show proposals but cannot decide on them. After you decide on the last proposal of a run, its inbox item is marked as read, unless the result command failed. The number on the bell counts unread inbox items, and not proposals.

## Result command

The result command connects a scheduled task to other systems. tim runs it with `sh -c` after a run completes.

- **Input.** It gets one line of JSON on stdin, with the fields of the result file: `summary`, `nothingToReport`, `proposals`, and, if it exists, `data`. The proposals have the text of the agent, not your edits.
- **Directory.** It runs in the primary workspace of the project, not in the workspace of the agent. For a run on a runner host, it runs in the location of the project on that host.
- **Environment.** It gets the [project environment](project-environment.md) of the machine where it runs, `TIM_SCHEDULED_TASK_NAME`, and `TIM_SCHEDULED_TASK_RUN_ID`.
- **Time limit.** After 10 minutes, tim sends SIGTERM to the command and its children, and SIGKILL 5 seconds later.
- **Output.** tim stores the last 20,000 characters of stdout and stderr together. The run page shows them.
- **Failure.** An exit code that is not 0 is a failure. The run stays `completed`, and its proposals stay available. tim makes or updates the inbox item.

Example: `jq -r .summary >> ~/reports/flaky.md`

| Mode        | Start                                                       | Run on the server       | Run on a runner host                 |
| ----------- | ----------------------------------------------------------- | ----------------------- | ------------------------------------ |
| `automatic` | Immediately after the result is stored.                     | The process of the run. | The web server sends it to the host. |
| `manual`    | When you select the button in the inbox or on the run page. | The web server process. | The web server sends it to the host. |

The state is `not_started`, `running`, `succeeded`, or `failed`. Only one execution of the command of a run is active at a time. You can run the command again in both modes after it ends. After a success, the page asks for a confirmation first, because tim does not know if the command is safe to repeat. The inbox shows the button for an automatic command only after a failure.

The command is the one that the scheduled task had when the run started. When the tim process of the command stops, the command is stopped too, and its state is `failed`.

### Result commands on a runner host

The result command of a run always runs on the host that ran the agent, in the current location of the project there. A later change of the host policy has no effect on it, and it never runs on the server. The input, the time limit, and the output limit are the same as on the server.

- **Offline host.** A manual start is refused, for example with "Host Laptop is offline." Nothing changes, so you can try again later. An automatic command becomes `failed` with "The host was offline". You can start it again when the host is connected.
- **No location.** When the project is not on the host any more, a manual start is refused, and an automatic command becomes `failed`.
- **Lost connection.** When the host disconnects during the command, the command becomes `failed` with "The host disconnected while the result command ran". The server ignores a later answer, and it does not send the command again. The command can continue on the host, so check its effects before you run it again.
- **Restart of the web server.** The command becomes `failed`, but it is not stopped. As for a lost connection, it can continue on the host.
- **Old tim version on the host.** The runner ignores the message, so the command becomes `failed` only after about 11 minutes. Update tim on the host and restart the runner.

See [runner.md](runner.md#result-commands) for the messages.

## Storage and retention

The tables `scheduled_task`, `scheduled_task_run`, and `scheduled_task_proposal` are in the tim database (see [database.md](database.md#scheduled-tasks)). Once each day, the web server deletes runs that ended more than 90 days ago. A run with an undecided proposal stays.

## Limits

- **One server.** A scheduled task is only on the server where you created it, or where a remote host of this server created it. Its agent and its result command run on that server or on the runner host of the [host policy](runner.md#project-locations-and-host-policy).
- **Active web server.** Scheduled runs start only while the web server is active.
- **Instructions, not technical blocks.** See [Run](#run).
- **Background children.** A result command that leaves a child process that keeps its output open counts as `running` until this child ends or the time limit passes. tim does not stop a process that left the process group, for example with `setsid`.
- **Commands at the same time.** A result command is not part of the limit of one run for each project. Thus the commands of two runs can be active at the same time.
- **A stop during an action.** When the server stops after a plan or a chat was made, but before this was stored, the proposal becomes pending again. A second try then makes a second item. Check this first, as the note tells you.

## Code

- `src/tim/db/scheduled_task.ts`: tables and state changes
- `src/tim/scheduled_tasks/`: schedule, checks, prompt, result contract, proposal types, result command, notices
- `src/tim/scheduled_tasks/agent_input.ts`, `agent_run.ts`: the agent part of a run, for the server and for a runner host
- `src/tim/commands/scheduled_task.ts`, `scheduled_task_run.ts`: the CLI and the run
- `src/tim/scheduled_tasks/backend.ts`: the local database or the server, for the CLI
- `src/tim/scheduled_tasks/proposal_decisions.ts`: read, edit, and dismiss a proposal
- `src/tim/plan_server/scheduled_task_schema.ts`, `src/lib/server/runner_scheduled_task_api.ts`: the runner API actions for a remote host
- `src/lib/server/scheduled_tasks.ts`: the runner in the web server
- `src/lib/server/scheduled_task_remote_runs.ts`: the heartbeats and the results from runner hosts
- `src/lib/server/scheduled_task_remote_command.ts`, `remote_result_command.ts`: the result commands of runs on runner hosts
- `src/tim/runner/scheduled_task_runs.ts`, `result_command_handler.ts`: the runs and the result commands on a runner host
- `src/lib/server/scheduled_task_proposals.ts`: apply
- `src/lib/remote/scheduled_tasks.remote.ts`: the functions for the browser
- `src/lib/components/ScheduledTask*.svelte`, `src/routes/projects/[projectId]/scheduled/`: the tab, the run page, and the inbox section
