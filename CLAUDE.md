# Repository Guide

Guidance for agents working in this repository.

## Build Commands

```bash
bun install          # Install dependencies
bun run check        # Type check (server)
bun run check-web    # Type check (web)
bun run lint         # Lint
bun run format       # Format
bun run test         # Run server/node tests
bun run test:client  # Run browser-mode Svelte tests
```

Use `bun run test` for the server/Node test project. Do not use `bun test` or `bunx vitest run` — they run the wrong test runner.

## Repository Overview

Top-level source layout:

- `src/common/` — shared utilities (CLI, fs, git, process, cleanup registry, terminal, config paths, GitHub integration, webhook ingest, prompts)
- `src/tim/` — plan management commands, DB layer, workspace management, MCP server, executors
- `src/lib/`, `src/routes/` — SvelteKit web interface (plans browser, sessions monitor)
- `src/rmfilter/` — legacy rmfilter CLI entry point

## Documentation Index

Read the relevant doc before working in these areas:

- **Testing** → `docs/testing.md`
- **Refactoring** → `docs/refactoring.md`
- **Web interface** (SvelteKit conventions, gotchas) → `docs/web-interface.md`
- **Database** → `docs/database.md`
- **Plan operations** (REQUIRED before changing plan, task, project setting, or artifact writes) → `docs/plan-operations-guide.md`
- **Multi-workspace workflow** → `docs/multi-workspace-workflow.md`
- **Remote runners and hosts** (`tim runner`, `tim host`, `/tim-runner` protocol, plan and PR launches on hosts, launch reservations, managed machine settings and records, managed launch queue, managed project chats and plan actions, delivery of repository work and results, reuse, sleep, recovery, and deletion of managed machines, Sprites 2 provider adapter, runner build and installation with source revisions, tailnet and runner enrollment, GitHub App access of managed machines, tools, agent credentials, and project preparation of managed machines, plan API, plan data of a remote host: server plans in all commands, local copy, refresh, results of a remote host, host tokens, Hosts page, launchd/systemd setup) → `docs/runner.md`
- **Project environment foundation** (`TIM_*` vars, reserved built-ins, renderer conventions) → `docs/project-environment.md`
- **Agent messaging** (collaborative orchestration, flag states, tool sets, roles, naming, capacity, delivery, lifecycle, workspace coordination, advisory vs formal review, contracts, mailbox transport) → `docs/agent-messaging.md`
- **Overseer user guide** (roles of the overseer and project agents, defaults, locations, permissions, approvals, notifications, recovery, troubleshooting; update it when user-visible agent behavior changes) → `docs/overseer.md`
- **Agent conversations** (overseer, project agents and the `projectAgent` setting, server-owned Codex and Claude conversations, provider and model, file-based memory, personal instructions, `overseer.directory`, on-demand start, thread resume, idle stop, interrupted work, delegation from the overseer to project agents, approval cards for protected actions, delivery and routing of session and project event reports, event categories, escalation to the overseer, help requests of stuck agents (`tim request-help`), unread reports and browser alerts, automatic actions and the automation that owns the fixes of a PR, project notes for the overseer, research subagents, related work list) → `docs/agent-conversations.md`
- **Session tools** (`*TimSession` tools, authorized chats, access levels, agent grants and project scope, parent and child sessions, notices to the parent, session states, output limits, `*TimPlan*` tools and tracked plan and PR actions of the overseer and project agents, inbox and scheduled task tools of the agents, project and host tools of the overseer) → `docs/session-tools.md`
- **Agent manager** (orchestrator authorization, naming, capacity, StartAgent/ListAgents/SendAgentMessage, FinishAgent/StopAgent lifecycle) → `docs/agent-manager.md`
- **Subagent launch service** (reusable preparation/launch contracts, execution-scoped Claude formatters) → `docs/subagent-launch-service.md`
- **Claude `tim` MCP bridge** (approval + role-scoped agent tools, config merge, prompt FIFO) → `docs/claude-mcp-bridge.md`
- **Persistent Claude agent provider** (`persistent-agent` mode, turn boundary, lifecycle controls, cleanup) → `docs/persistent-claude-agent.md`
- **Persistent Codex agent provider** (private app-server per agent, turn state machine, steer/idle delivery, cleanup) → `docs/persistent-codex-agent.md`
- **Parent-child plan relationships** → `docs/parent-child-relationships.md`
- **Planning workflow** → `docs/planning.md`
- **Agent execution loop** (whole-plan iterations, completion by `tim mark-complete`, `--steps`, post-completion steps) → `docs/agent-execution-loop.md`
- **Next-ready plan logic** → `docs/next-ready-feature.md`
- **Linear integration** → `docs/linear-integration.md`
- **Boardflow integration** (issue tracker for the Deviceflow board, REST client, credentials, inbox runner) → `docs/boardflow-integration.md`
- **Slack integration** → `docs/slack-integration.md`
- **GitHub diffs** → `docs/github-diffs.md`
- **Repeated review findings** (`tim correct`: findings, outcomes, mistake classes, proposals, decisions, weekly run) → `docs/correct.md`
- **Scheduled tasks** (`tim scheduled-task`: schedule, result file, proposals, result command, how to add a proposal type) → `docs/scheduled-tasks.md`
- **CI check classification, Actions logs, and `tim pr fix-ci`** → `docs/ci-check-logs.md`
- **Git/jj patterns** → `docs/git-jj-patterns.md`
- **OS process interaction** → `docs/os-process-interaction.md`
- **Executor stdin conventions** → `docs/executor-stdin-conventions.md`
- **Codex CLI integration** (execution modes, shared orchestration prompt) → `docs/codex-cli-integration.md`
- **Orchestrator instruction modes** (`orchestratorInstructionMode`, detailed vs delegated subagent instructions) → `docs/orchestrator-instruction-modes.md`
- **Implementer / reviewer instructions** → `docs/implementer-instructions.md`, `docs/reviewer-instructions.md`
- **Review iteration policy** (severity rubric, blocking gate, review scope tiers) → `docs/review-iteration-policy.md`
- **Import command** → `docs/import_command.md`
- **Proof generation** (scenario results, overall result rules, fix loop, currency/patch identity, manual checks, PR artifact uploads) → `docs/proof-generation.md`
- **Safe path handling** (containment checks, symlink safety, denylists) → `docs/path-safety.md`

## Always-On Rules

### Type safety

- Always annotate function parameters and return types.
- Run `bun run check` before considering work complete; no type errors.

### Configuration

When adding new values to `configSchema.ts`, do not put defaults in the zod schemas — it breaks merging of local and main configs. Apply defaults where values are read, or set them in `loadEffectiveConfig` after merging.

This "no defaults" rule does **not** forbid _validation_ in the schema. Format-correctness checks (`.refine()`, `.regex()`, enum/range constraints — e.g. an `HH:MM` time or an IANA timezone) belong in the zod schema so misconfiguration is rejected at config-load time. Prefer schema validation over a standalone validator helper: a validator that nothing calls on the read path gives no real protection.

### Testing

- Don't mock if you can help it. Tests must exercise real code.
- Cover happy path, edge cases, and error handling.
- When you change the follow-up item commands, reuse the cross-interface scenarios in `src/tim/commands/task-management.integration.test.ts`.
- Enable test console logging with `TEST_ALLOW_CONSOLE=true`. Do **not** set `TEST_ALLOW_CONSOLE=false` — the default is off and the var's presence confuses the Bash tool.
- Many of our slower tests are skipped by default. You can set SLOW_TESTS=true to run them if you are touching relevant
  code and see a lot of tests skipped.

### Prompts

Use prompts from `src/common/input.ts` for user questions — these wrap `@inquirer/prompts` and route correctly through tunnel/headless modes. Use `promptPrefixSelect()` for Bash command prefix selection.

### Workflow

- After changing files, look for related tests to update or add.
- After finishing a change, run `bun run test` and fix any failures.
- After adding a feature, update the README.
- Format code with `bun run format` after making changes.

## Quick Tips

- Don't use `await import('module')` for regular imports — use a top-level import.
- TypeScript exhaustive switches (`never` in default) only check at compile time. At runtime, unknown values silently return `undefined`. Add a real `default` if runtime safety matters.
- Validation that can throw must run **before** any resource allocation in the same function — otherwise the throw leaks resources because the surrounding `finally` hasn't been entered.
