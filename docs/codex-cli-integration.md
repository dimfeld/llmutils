# Codex CLI Integration

How the Codex CLI executor (`-x codex-cli` / `--orchestrator codex-cli`) runs
plan-backed agent execution, and how it shares the orchestration prompt with the
Claude executor.

## Overview

`tim agent` sends a plan's implementation prompt to a top-level executor. Both
the Claude (`src/tim/executors/claude_code.ts`) and Codex
(`src/tim/executors/codex_cli.ts`) executors use the same broad model: rather
than driving an implement/test/review loop in TypeScript, they wrap the prompt
in a single large **orchestration prompt** and launch one top-level process. That
process then coordinates the actual work by invoking `tim subagent ...` as shell
commands, or its native subagents when the chosen subagent executor matches the
orchestrator. In a whole-plan `tim agent` run (`batchMode`), the orchestrator
reviews each chunk of work itself and may use its native subagent mechanism for
help. It invokes `tim subagent reviewer ...` only for the final full-plan review
after the implementation pass for the whole plan is complete, and then completes
the plan with `tim mark-complete`. See
[docs/agent-execution-loop.md](agent-execution-loop.md).

Both executors set `supportsSubagents = true`. When `experimental.agentMessaging`
is absent or `false`, the orchestration prompts delegate through `tim subagent`
shell commands so each role gets tim-provided plan context, repository
instructions, custom subagent instructions, model selection, and output routing.
When the flag is `true` for a new session, the prompts use collaborative agent
tools (`StartTimAgent`, `ListTimAgents`, `SendTimAgentMessage`, `StopTimAgent`) instead.
Subagent launches are persistent and messageable rather than synchronous. See
[agent-messaging.md](agent-messaging.md) for the full collaborative mode
reference.

In either mode, the orchestrator may choose its native subagent tools for a
matching executor when those tools are available. Native agents do not receive
tim role prompts, role configuration, or tim messaging automatically; the
orchestrator supplies the assignment and communicates through the native tools.
The separate formal review gate is unchanged.

## Codex dynamic tools

The low-level Codex runner (`executeCodexStep()`) does not read
`experimental.agentMessaging` and does not enable the app-server dynamic-tool
protocol on its own. A trusted caller must pass one cohesive
`dynamicToolProvider` to `CodexStepOptions`. The provider contains the trusted
caller identity, the role-scoped definitions, and the handler. Definitions and a
handler cannot be supplied as separate options.

The provider is not installed unless the caller supplies it. This keeps formal
reviews, planning, chat, and bare execution unchanged. When
`experimental.agentMessaging` is `true` for a new root `tim agent` session,
`CollaborativeAgentSession` (`src/tim/commands/agent/collaborative_session.ts`)
builds one `codexDynamicToolProvider` for the session and passes it through
`ExecutorCommonOptions.codexDynamicToolProvider`. The Codex root orchestrator
(`orchestrator_mode.ts`) installs it for the root process, and the same session
launches it for every StartTimAgent-created persistent Codex subagent. When the
flag is absent or `false`, no `CollaborativeAgentSession` is created and no
provider reaches `CodexStepOptions`, so ordinary Codex runs keep no agent
tools.

Relevant code:

- `src/tim/executors/codex_cli/app_server_dynamic_tools.ts` — tolerant wire
  types, envelope and provider validation, result helpers, and the request
  composer. It is generic: the provider context is opaque here, and this module
  does not import the agent manager.
- `src/tim/executors/codex_cli/codex_agent_tools.ts` — the agent adapter that
  binds trusted identity, builds the role definitions, authorizes each call, and
  invokes the shared manager operations.
- `src/tim/executors/codex_cli/app_server_dynamic_tool_format.ts` —
  `dynamicToolCall` display formatting, called from `app_server_format.ts`.

Tool names, role allowlists, descriptions, and argument schemas are not defined
here. They come from `AGENT_TOOL_NAMES`, `getAgentToolNames()`,
`AGENT_TOOL_DESCRIPTIONS`, and `AGENT_ARGUMENT_SCHEMAS` in
`src/tim/agent_messaging/contracts.ts`, so Codex and the Claude MCP bridge
advertise identical tool metadata ([agent-messaging.md](agent-messaging.md)).

### Disabled wire behavior

When no provider is supplied, `initialize.params` contains exactly the existing
`clientInfo` object. It has no `capabilities` field. The first `thread/start`
request has no `dynamicTools` field. Tim does not send an empty capabilities
object, `experimentalApi: false`, or an empty tool list.

All Codex execution goes through the Codex app-server. There is no `codex exec`
fallback and no `CODEX_USE_APP_SERVER` toggle. Tim validates a supplied provider
before it reads an output-schema file or allocates tunnel, process, or other
execution resources.

### Negotiation and role tool sets

When a provider is present, Tim sends
`initialize.params.capabilities.experimentalApi: true`. It sends the provider's
top-level function definitions in `thread/start.params.dynamicTools`. If output
schema conversion starts a replacement thread in the same execution, that thread
receives the same definitions. The app-server wire responses, not a Codex version
string, decide whether the installed server supports the protocol.

The built-in provider uses the following definitions:

| Trusted caller role | Installed tools                                                         |
| ------------------- | ----------------------------------------------------------------------- |
| `orchestrator`      | `StartTimAgent`, `ListTimAgents`, `SendTimAgentMessage`, `StopTimAgent` |
| `subagent`          | `ListTimAgents`, `SendTimAgentMessage`, `FinishTimAgent`                |

Each definition is a top-level function. Its input schema is generated from the
same strict Zod schema that validates the call at runtime. The handler keeps an
independent role allowlist, so hiding a definition is not the authorization
boundary. Trusted identity and role are bound when the provider is created and
cannot be supplied in model arguments. `FinishTimAgent` has no target, and
`SendTimAgentMessage` does not accept a model-supplied source.

If the server rejects the experimental capability or the `dynamicTools` field,
Tim fails before the first turn with a compatibility error:

> Codex app-server does not support experimental dynamic tools. Update Codex CLI or disable experimental.agentMessaging.

Tim does not retry the unsupported thread without tools. Existing connection and
resource cleanup still runs. The one exception is the runner-owned tools
(`EndTimSession`, `ShowImage`, and the session management tools): when no other
tools are installed, Tim logs a warning and starts again without dynamic tools,
so the session runs without them.

The compatibility message covers only the two wire points that establish
support: `initialize` and the first `thread/start`. Process spawn, socket,
transport, and later replacement-thread failures keep their real errors, so a
crashed or unreachable app-server is not misreported as an out-of-date Codex
CLI. The original error is preserved as the `cause` for diagnostics.

### Sessions without user input

A planning-mode run normally uses the app-server mode `chat-session`, which stays open
after a turn while the web UI or a terminal can send input. When
`ExecutorCommonOptions.closeTerminalInputOnResult` is `true`, the run uses
`single-turn` and ends after its first turn. `tim pr fix --unattended` uses this.

When `ExecutorCommonOptions.noninteractive` is `true`, bare and planning runs decline
each approval request that is not allowed automatically, and log the request. Without
this, the prompt would wait forever.

### Persistent threads

`CodexStepOptions.persistentThread` (set from `ExecutorCommonOptions.persistentThread`, only in bare mode) keeps a thread that a later process can resume. `tim chat --agent-conversation <role>` sets it for the [agent conversations](agent-conversations.md) of the server, and `--resume-thread <id>` gives the thread. Both options need a directory chat with `--project-chat-id`. The Claude executor supports them too: see [Persistent root sessions](claude-mcp-bridge.md#persistent-root-sessions). Ordinary chats do not change.

- The runner sends `thread/resume` when `resumeThreadId` is set, and `thread/start` without it. Both get the developer instructions.
- Both send the sandbox `workspace-write` and the approval policy `on-request`, also when `ALLOW_ALL_TOOLS` is set. A resume without them keeps the old sandbox. The approval handler also ignores `ALLOW_ALL_TOOLS`.
- The working directory is the given directory, not the root of a Git repository around it.
- Both send a `config` that turns off the automatic memory of Codex and, if necessary, makes the memory directory of the agent writable. See [memory](agent-conversations.md#memory).
- A resume has no `dynamicTools`: Codex restores the tools of `thread/start`. The connection still uses the experimental API, and the runner answers `item/tool/call`.
- A failed start or resume ends the process with an error that names the thread and the cause. There is no retry without tools, and a failed resume starts no new thread. A resume also fails when Codex returns a different thread ID.
- The runner reports `agent_session_start` with the thread ID after a start and after a resume, because a resume has no `thread/started` notification. Its model is the one of the `thread/start` or `thread/resume` response, or else the requested one.
- A thread without a turn cannot be resumed (`no rollout found`). Codex compacts a long thread by itself.

### Runner-owned `EndTimSession` tool

`CodexStepOptions.endSessionTool` (set from `ExecutorCommonOptions.endSessionTool`
and passed through bare/planning mode) lets the agent of an interactive top-level
session (`tim pr fix`, `tim pr decide`, `tim pr fix-ci`, `tim pr rebase`) end its own session. The
shared contract (name, description, strict `{ reason }` schema, and result text)
is in `src/tim/executors/shared/end_session_tool.ts`; the Codex provider is in
`src/tim/executors/codex_cli/end_session_dynamic_tool.ts`.

- The app-server runner installs the tool only when the option is set and the
  session is an app-server `chat-session` that stays open for input (terminal,
  tunnel, or headless input source). Otherwise no definition is sent.
- When a caller also supplies `dynamicToolProvider`, the runner merges the two
  providers. Each call goes to the provider that defines the tool name. The
  merged provider is validated, so duplicate names are rejected.
- The handler validates the arguments and only marks the session to close.
  Invalid arguments return a `success: false` result and the session stays open.
- The session does not close while the turn runs, and Tim does not send
  `turn/interrupt`. When the turn completes (`turn/completed`, or the
  `thread/status/changed` idle fallback), the runner closes the chat input
  queue. The chat loop then exits and returns the final agent message. User
  input that arrives during the turn is steered into that turn as usual; input
  that is still queued when the turn completes is discarded.

### Runner-owned session management tools

`CodexStepOptions.sessionManagementTools` (set from
`ExecutorCommonOptions.sessionManagementTools` and passed through bare/planning
mode) installs the tools that start and manage independent sessions. The value
`manager` installs the six tools for sessions. The value `agent` also installs
`StartTimSessions` and the [plan tools](session-tools.md#plan-tools), and the
value `overseer` also installs those, `DelegateToTimAgent`, and the
[project and host tools](session-tools.md#project-and-host-tools). The value
`child` installs only `SendTimSessionMessage`,
for messages to the parent session.
`tim chat --session-tools <manager|child|agent|overseer>` sets it.

The names, descriptions, and schemas are in
`src/tim/executors/shared/session_management_tools.ts`. One provider
(`session_management_dynamic_tools.ts`) has all definitions and one handler. The
handler validates the arguments and sends the request to the tim server over the
connection of the session. The server decides if the session can use the tool. An
error comes back to the agent as a `success: false` result.

When Codex does not support dynamic tools, Tim logs a warning and the session
runs without these tools, as for the other runner-owned tools.

### Dynamic call dispatch and results

The app-server sends a dynamic call as an `item/tool/call` server request. Tim
routes this method to the dynamic-tool handler before the approval handler. This
priority is required even when `ALLOW_ALL_TOOLS` is enabled. Other server
requests keep the existing approval behavior. A dynamic call without a provider
is an unsupported-method JSON-RPC error; it is never treated as an approval.

The request envelope accepts the documented optional or null top-level namespace
and tolerates future fields. Tim requires non-empty thread, turn, call, and tool
IDs, JSON arguments, and a top-level Tim tool name. The selected strict agent
schema then validates the arguments. Validation, role, authorization, and normal
manager failures return a bounded `inputText` result with `success: false`, so the
model can correct the call. Successful manager results return JSON text in an
`inputText` item with `success: true`. Unexpected failures are logged for
diagnostics and return a generic bounded message without stack traces, paths, or
trusted identity values. An unknown or future manager error code also returns
the generic message rather than the raw manager text.

Every value that leaves the handler passes a shared JSON-safety boundary before
it reaches JSON-RPC encoding or the formatter. The sanitizer keeps `__proto__`
and similar keys as ordinary data, drops functions and other unsupported
values, breaks cycles, and bounds nesting depth. It cannot throw, so a hostile
or deeply nested model result cannot turn into a transport-level failure.

The formatter treats app-server `dynamicToolCall` items as ordinary structured
tool activity. `item/started` becomes `llm_tool_use` with the tool name, a readable
argument summary, and JSON-safe input. `item/completed` becomes
`llm_tool_result` with status, success, readable text content, and JSON-safe
content items. Namespaces appear only when the server sends a non-empty
namespace. Image and audio data are retained as structured data but are not
expanded into the display summary. Unknown status and future content shapes use
stable fallback text.

Persistent Codex agent turns, idle mailbox delivery, stop/finalization lifetime,
and other provider lifetime changes are provided by the AgentManager Codex
launcher described below. When `experimental.agentMessaging` is `true`, the
collaborative orchestration prompts use `StartTimAgent` with the `executor` field
instead of `tim subagent` shell commands. The dynamic-tool provider is installed
for both root orchestrators and StartTimAgent-created persistent subagents.
Ordinary one-shot Codex execution still has no agent tools and keeps its
existing lifetime.

## Persistent Codex agent sessions

`AgentManager` uses a separate persistent launch path for Codex subagents. It
does not change `executeCodexStep()` or the existing single-turn, steering, and
chat modes. In short:

- Each persistent agent owns one private `codex app-server` process and one
  Codex thread, and ignores an inherited `TIM_CODEX_APP_SERVER_SOCKET`.
- The process tree shows `Codex app-server (<agent-name>)` and
  `Codex thread (<agent-name>)` as sibling nodes.
- The AgentManager mailbox is the only pending-message queue. Active turns take
  input through `turn/steer`; an idle thread starts another `turn/start`.
- A completed turn leaves the process and thread alive and idle. FinishTimAgent,
  graceful stop, and forced stop close through provider-neutral controls.

Persistent sessions require app-server experimental dynamic-tool support. The full contract, state machine, and
cleanup order are in [persistent-codex-agent.md](persistent-codex-agent.md).

## Shared orchestration prompt

The reusable prompt builders live in a provider-neutral module:

```
src/tim/executors/shared/orchestrator_prompt.ts
```

It exports three wrappers:

- `wrapWithOrchestration()` — normal mode: implementer → tester → reviewer.
- `wrapWithOrchestrationSimple()` — simple mode: implementer → reviewer.
- `wrapWithOrchestrationTdd()` — TDD mode: flag off runs
  `tim subagent tdd-tests` before implementation, then the tester/reviewer
  path, or the reviewer path when simple TDD is enabled. Flag on starts a
  `StartTimAgent` `tdd-tests` agent per scope before that scope's implementer,
  then `implementer`/`tester`/advisory `reviewer` agents; independent scopes
  can run their red phases concurrently.

Neither executor calls those wrappers directly. Both build one
`OrchestrationOptions` object — the interface lives in
`src/tim/executors/shared/orchestration_options.ts` — and pass it with the
execution mode to `wrapForExecutionMode()` in
`src/tim/executors/shared/orchestration_wrapper.ts`, which selects the wrapper
and drops the options a given wrapper must not receive (simple mode gets no
`reviewExecutor`; only TDD mode gets `simpleMode`). Adding an orchestration
option therefore means one field in `orchestration_options.ts` plus its value at
each executor's single construction site, not an edit to six wrapper calls.

The prompt wording is provider-neutral (e.g. "shell command tool" rather than
"Bash tool") while preserving the literal `tim subagent ...`
command examples. The wrappers support `batchMode`, `planFilePath`,
`reviewExecutor`, `reviewerInstructionsPath`, `simpleMode`, a fixed
`subagentExecutor` (`-x codex-cli` or `-x claude-code`), dynamic
executor-selection guidance, `useJj` guidance, progress-section guidance, the
failure protocol, and the whole-plan completion guidance (`tim follow-up done`
and `tim mark-complete`).

All three wrappers also teach the review-fix scope rule. With
`experimental.agentMessaging` absent or `false`, a fix-round implementer,
tester, or `tdd-tests` run gets the findings and their file scope in `--input`
or `--input-file`. With the flag `true`, the same scope travels in the
`StartTimAgent` or `SendTimAgentMessage` assignment. In both modes the first
run for a part of the plan is not a fix round and carries no fix scope. See
`docs/review-iteration-policy.md`.

> **Gotcha — wording ≠ runtime config.** When "generalizing wording" in this
> prompt, only change human-readable prose (e.g. "Bash tool" → "shell command
> tool"). Do **not** touch strings the executor environment actually depends on
> at runtime — temp dir paths, command examples, file/output routing markers,
> etc. Those are configuration, not wording, and rephrasing them silently breaks
> execution even though the prompt still reads correctly.

## Codex execution modes

`CodexCliExecutor.execute()` routes on `executionMode` (defaulting to `normal`):

| Mode       | Path                                                |
| ---------- | --------------------------------------------------- |
| `normal`   | `wrapWithOrchestration()` → one Codex process       |
| `simple`   | `wrapWithOrchestrationSimple()` → one Codex process |
| `tdd`      | `wrapWithOrchestrationTdd()` → one Codex process    |
| `review`   | dedicated structured review path (unchanged)        |
| `planning` | bare single-turn pass-through path (unchanged)      |
| `bare`     | bare single-turn pass-through path (unchanged)      |

For the orchestration modes, the wrapped prompt is sent to Codex once via
`executeCodexStep(...)` with `appServerMode: 'single-turn-with-steering'`,
matching the Codex subagent path in `src/tim/subagents/service.ts`. The runner
behaves like a regular single-turn call when no interactive input source is
available.

The Codex orchestrator mirrors Claude's orchestration semantics — it does not
reimplement the old Codex implement/test/review loop, and it does not reimplement
Claude's `retryFastNoopOrchestratorTurn` continuation workaround.

### Prompt contents by mode

#### Flag off (disabled, default)

- **Normal** — `tim subagent implementer`, `tim subagent tester`, and review.
- **Simple** — `tim subagent implementer` and review.
- **TDD** — `tim subagent tdd-tests` before implementation, then tester/reviewer or
  reviewer depending on simple mode.

For non-batch execution, review uses `tim subagent reviewer`. For whole-plan
execution, chunk reviews are performed directly by the orchestrator; it may
start a native review subagent if useful. `tim subagent reviewer` is reserved
for the ordinary and structural full-plan review sequence after the
implementation pass. When `agents.reviewer.instructions` is configured, the
chunk review prompt references that configured path verbatim and directs the
orchestrator to read and apply the file.

#### Flag on (collaborative mode)

- **Normal** — `StartTimAgent` for `implementer`, `tester`, and advisory `reviewer`
  agents. Concurrent same-type agents are allowed for safely separable scopes.
- **Simple** — `StartTimAgent` for `implementer` and optional advisory `reviewer`.
  Smaller team, same safety rules.
- **TDD** — `StartTimAgent` for `tdd-tests` before implementation per scope, then
  `implementer`, optional `tester`, and advisory `reviewer`. Independent scopes
  can run parallel red-green pipelines.

Formal review uses `tim review` (not `tim subagent reviewer`) in every
execution mode, including the standalone `--structural-only` pass. The review
iteration policy is unchanged. StartTimAgent reviewers are advisory and read-only.
`SendTimAgentMessage` replaces shell `--input` for follow-up context to persistent
agents, but the formal review command keeps its own `--input` / `--input-file`
notes.

Chunk review ownership is also unchanged: the orchestrator still performs each
chunk review itself and owns its result. An advisory StartTimAgent reviewer may
contribute read-only findings, and the final full-plan sequence after the
implementation pass still runs through `tim review`.

### Option pass-through

`--executor` / `defaultSubagentExecutor` and dynamic subagent instructions are
reflected in the orchestration prompt the same way as for Claude.
`orchestratorInstructionMode` is threaded identically, so both providers get the
same detailed or delegated wording; see
[docs/orchestrator-instruction-modes.md](orchestrator-instruction-modes.md).
`--review-executor` is reflected in prompts that invoke `tim subagent reviewer`,
which delegates to the `tim review` handler. It applies to ordinary reviewer-
subagent passes. The final full-plan review intentionally omits `--executor` so
the review can run all configured agents for full coverage. In a whole-plan run
this applies after the orchestrator-owned chunk reviews. Ordinary
reviewer-subagent passes are stateless, so the orchestration
prompt picks the scope of each pass: the first review and the review that ends
the loop cover the complete plan scope, while intermediate fix-verification
reviews use `--since <commit>` over the same scope. The loop stops when a complete review produces no new blocking
(`critical`/`major`) findings, or when the four-review bound is reached.
Non-blocking findings are rejected with a reason or filed as follow-up items and
never trigger another round. The final full-plan review after the implementation
pass uses this same loop, under its own separate budget. See
`docs/review-iteration-policy.md` for the full policy.

The orchestrator itself compares successive findings and decides whether they
represent the same underlying defect, a newly exposed issue, or a regression
introduced by the latest fix. Recurrence is not inferred by the review command.
When one review reports the same defect class at several locations, the
orchestrator writes a single consolidation proposal instead of patching each
instance across rounds; this is unrelated to the structural pass below.
After ordinary full-plan findings converge, the orchestrator runs one separate
`--structural-only` Codex simplification review for code-layout and structural
smells. Accepted structural findings are fixed and checked with targeted tests;
the structural pass is not automatically repeated. A successful plan-backed
structural pass records `structuralReviewAt` on the plan, so that "run it once"
rule is durable state rather than prompt text alone; see
`docs/review-iteration-policy.md` ("Structural-review marker"). Plan-backed
`tim autoreview` uses the same ordinary-loop-then-structural sequence.
A final Codex orchestrator message containing `FAILED:` returns structured
failure output, matching the orchestrator-level failure contract used by the
agent loop.

## Related

- `docs/executor-stdin-conventions.md` — how interactive stdin reaches executor
  subprocesses.
- `docs/implementer-instructions.md`, `docs/reviewer-instructions.md` — the
  role-specific instructions assembled for subagents.
- `docs/review-iteration-policy.md` — severity rubric, severity gate, review
  scope tiers, and the loop termination rule.
