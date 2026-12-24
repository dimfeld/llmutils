# Agent Conversations

The tim web server owns long-lived agent conversations. The first one is the **overseer**, which works outside any project and uses the [session tools](session-tools.md). `AgentConversationService` (`src/lib/server/agent_conversations.ts`) runs them. The web interface has no controls for it yet.

## Three IDs

| ID             | What it names                            | Lifetime                                 |
| -------------- | ---------------------------------------- | ---------------------------------------- |
| `native_id`    | The Codex thread                         | The conversation. It never changes       |
| `chat_id`      | The `tim chat` process (`projectChatId`) | One process. A new process gets a new ID |
| `connectionId` | The WebSocket connection of the session  | One connection                           |

The tables are in [database.md](database.md#agent-conversations).

## Use the service

- `getOrCreateOverseer()` creates the overseer conversation and its directory, `agents/overseer` below the tim data directory (mode 0700). It starts no process.
- `sendMessage(conversationId, content)` delivers a message. It starts a process if none runs. The provider must be `codex`. A `claude` conversation gives an error, and so does a conversation that is not the overseer.

A message has at most `SESSION_TOOL_LIMITS.messageCharacters` characters. The service stores the message before delivery. If delivery fails, it adds an `event` message with the reason and throws. It never sends a message or starts a process again by itself.

A message that waits in the queue, or for a process that is not ready, is not stored yet. If the server stops during this wait, `sendMessage()` throws and the conversation has no record of the message. The caller must keep the text.

## Processes

The service starts a detached `tim chat --agent-conversation overseer` in the directory of the conversation, with `--session-tools manager`. When `native_id` is set, it adds `--resume-thread`. See [Persistent threads](codex-cli-integration.md#persistent-threads).

Each process gets a `launched_chat` row with the access level `children`. The child sessions of the earlier process move to the new chat ID, so the agent keeps control of them. This includes chats that still wait for a managed machine. A failed start moves them back.

One queue for each conversation orders sends, starts, and idle stops. Each operation waits for the first local session discovery. The service does not start a process while the old one can be alive: its session is connected, its session file names a process that runs, or it was started less than two minutes ago and did not connect yet. A send waits for such a process for at most two minutes.

A browser connection has no effect. When the server stops, the processes continue, and the next server finds them.

### Idle stop

The service ends a process 30 minutes after its last activity. The activity times come from the session messages, so a server restart does not restart the time. The stop waits while:

- a turn runs,
- a prompt is open, or
- a session that the agent started is `starting`, `working`, or `needs_input`, or still waits for a managed machine.

If the process does not end, the service sends a forced end. If it still runs, the service sends no more input to it and starts no second process. Each message then fails after the two-minute wait, until the process ends. A server restart clears this mark.

## Record

The service stores the text of each response of the main agent, and each input: `user` for input of the user (also input that the user typed on the Sessions page), and `event` for input from another session, such as a notice about a child session. Nested agents are not stored. The `source_ref` `<chatId>:<seq>` prevents duplicates when a session replays its history.

`native_id` is stored only after the first turn has output, because Codex cannot resume a thread without a turn.

The service adds one `event` message for each of these:

- A turn ended without success.
- The process ended during a turn. tim does not repeat the work. The next message resumes the thread with only the new text.
- The process did not start, for example because the resume failed. `native_id` does not change, and no new thread starts.

## Limits

- A session keeps a limited history. In a very long turn, old output can be lost before a restarted server reads it.
- If the server is down when a process ends, the cause of the end is lost, and the event only says that the turn was interrupted.

## Tests

`src/lib/server/agent_conversations.test.ts` uses a real `SessionManager` and fake sessions. `agent_conversations.integration.test.ts` uses the real `codex` and its login. Run it with `SLOW_TESTS=true`.
