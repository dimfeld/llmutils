# Orchestrator Instruction Modes

Claude Code orchestrator sessions (`normal`, `simple`, and `tdd` modes) start with claude.ai
connectors off (`ENABLE_CLAUDEAI_MCP_SERVERS=false`). The orchestrator does not use them, and they
added about 8,600 tokens to each session start when measured. If a project's orchestrator needs a
connector, set `ENABLE_CLAUDEAI_MCP_SERVERS=true` in the environment that runs `tim`.

`orchestratorInstructionMode` controls how prescriptive the `tim agent` orchestrator is when it
hands work to subagents. It only changes the orchestration prompt wording. It is deliberately
independent of the model, executor, and effort settings elsewhere in the config, so a project can
change the delegation posture without touching which models actually run.

```yaml
orchestratorInstructionMode: delegated # or: detailed (default)
```

## The two modes

`detailed` is the default and assumes a strong orchestrator driving weaker subagents. The
orchestrator is told that subagents may use a less capable model, and that it should name the files,
required behavior, constraints, and verification steps in every assignment.

`delegated` assumes capable subagents. The orchestrator describes the work and required behavior,
then lets each subagent decide which files to change, how to implement the change, and how to verify
it. It also passes along decisions, constraints, and accepted review findings.

In both modes, a subagent assignment must contain the requirements for its work. The
subagent prompt does not include the full plan details or open follow-up items. The plan file
path is available for optional high-level context.

The orchestrator may use its native Codex or Claude Code subagent tools for an
assignment when the tools are available and that provider is the selected
subagent executor. For another executor, it uses the tim delegation method.
Native agents do not automatically receive tim role prompts, configured role
instructions, model settings, or tim agent messaging tools. The orchestrator
must supply the needed assignment and instructions and use the native tools to
communicate. The formal review gate remains a separate `tim review` command.

Neither mode moves responsibility off the orchestrator. How the work is split, sequencing, the
review gates, the Review Iteration Policy, plan updates, marking follow-up items done, completing the
plan with `tim mark-complete`, and the integrated result stay with the orchestrator in both modes.

## What changes in the prompt

`delegated` adds a `## Subagent Instruction Style` section to the orchestration prompt and swaps the
assignment-related sentences for less prescriptive variants. Both modes include the subagent
assignment requirements.

Affected wording:

- The subagent capability sentence in the Important Guidelines of every wrapper.
- The `--input` / `--input-file` guidance for `tim subagent` invocations (normal and simple wrappers).
- The collaborative initial-assignment guidance, the StartTimAgent initial-message contract, the
  Agent Autonomy section, and the per-role StartTimAgent instruction.
- The collaborative implementation, simple, and TDD phase lines that previously demanded exact files,
  constraints, and verification steps. File ownership is still stated where concurrent agents could
  collide, because that is a shared-workspace safety requirement rather than a prescriptiveness one.

## Where it lives in the code

- `src/tim/executors/shared/orchestrator_instruction_mode.ts` owns the mode type and every
  mode-dependent sentence.
- `src/tim/configSchema.ts` declares the `orchestratorInstructionMode` enum.
- `src/tim/commands/agent/agent.ts` resolves the config value (defaulting to `detailed`) into
  `ExecutorCommonOptions`, and both the Claude Code and Codex CLI orchestrator paths forward it into
  `OrchestrationOptions`.

Adding a mode-aware sentence: move the literal into a builder in
`orchestrator_instruction_mode.ts`, return the existing text for `detailed`, and interpolate the
builder where the literal used to be.
