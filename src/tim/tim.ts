#!/usr/bin/env bun

/**
 * @fileoverview Main CLI entry point for tim - a command-line tool for generating and managing
 * step-by-step project plans using LLMs. This module implements a command delegation architecture
 * where each subcommand is handled by a dedicated module in src/tim/commands/, improving
 * modularity and maintainability.
 *
 * The CLI supports commands for:
 * - Generating plans from natural language descriptions
 * - Converting markdown plans to YAML format
 * - Managing plan execution lifecycle (next, done, list, show)
 * - Automated plan execution with various executor strategies
 * - Workspace management for plan isolation
 * - Plan dependencies and multi-phase projects
 *
 * Architecture:
 * - Each command uses dynamic imports to load its handler from src/tim/commands/
 * - Common functionality is abstracted into shared utilities in src/common/
 * - Error handling is centralized through handleCommandError utility
 * - Configuration is managed through the configLoader system
 *
 * @example
 * ```bash
 * # Generate a new plan
 * tim generate --plan "Add user authentication" src/auth
 *
 * # Execute the plan with automated agent
 * tim agent my-plan.yml --rmfilter
 *
 * # Mark steps as completed
 * tim done my-plan.yml --commit
 * ```
 */

import type { RequestHelpOptions } from './commands/request_help.js';
import { Command, InvalidArgumentError, Option } from 'commander';
import * as z from 'zod/v4';
import { loadEnv } from '../common/env.js';
import { applyTimBoardflowEnvFile } from '../common/boardflow/credentials.js';
import { setDebug } from '../common/process.js';
import { installStdinDebugTracing } from '../common/stdin_debug.js';
import { executors } from './executors/index.js';
import { handleCommandError } from './utils/commands.js';
import { prioritySchema, statusSchema } from './planSchema.js';
import { PROPOSAL_TYPES } from './scheduled_tasks/proposals.js';
import { CleanupRegistry } from '../common/cleanup_registry.js';
import { startMcpServer } from './mcp/server.js';
import { handleCleanupCommand } from './commands/cleanup.js';
import { AGENT_CONVERSATION_ROLES } from './agent_conversation_roles.js';
import { SESSION_TOOL_SETS } from './executors/shared/session_management_tools.js';
import { runWithLogger, warn } from '../logging.js';
import {
  type TunnelAdapter,
  createTunnelAdapter,
  createTunnelSessionProcessLifecycleSink,
} from '../logging/tunnel_client.js';
import { TIM_OUTPUT_SOCKET } from '../logging/tunnel_protocol.js';
import {
  createExecutorControlHandler,
  createNestedTimProcessRuntime,
  registerSessionProcessOwner,
  unregisterSessionProcessOwner,
} from '../common/session_process_control.js';
import { isDeferSignalExit, isShuttingDown, setShuttingDown } from './shutdown_state.js';
import { recordLaunchProcessStart } from './runner/launch_records.js';
import { prFixItemRefSchema } from './launch/action_spec.js';
import {
  getPlanParameters,
  createPlanParameters,
  updatePlanDetailsParameters,
  listReadyPlansParameters,
} from './tools/schemas.js';
import { parseOptionalPlanIdFromCliArg, parsePlanIdFromCliArg } from './plans.js';
import { getFullVersionString } from './build_info.js';

function parsePlanIdOption(value: string | undefined): number | undefined;
function parsePlanIdOption(value: string[] | undefined): number[] | undefined;
function parsePlanIdOption<T extends string | string[] | undefined>(
  value: T | undefined
): number | number[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (Array.isArray(value)) {
    const out = value.map((s) => parsePlanIdOption(s));
    return out as number[] | undefined;
  }

  return parsePlanIdFromCliArg(value);
}

function parsePositiveIntegerOption(value: string, optionName: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${optionName} must be a positive integer, got: "${value}"`);
  }
  return parsed;
}

function formatSchemaHelp(schema: z.ZodTypeAny): string {
  const jsonSchema = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
  });
  return `\nInput JSON Schema:\n${JSON.stringify(jsonSchema, null, 2)}\n`;
}

async function runWithCommandTunnelAdapter<T>(callback: () => Promise<T> | T): Promise<T> {
  const tunnelSocketPath = process.env[TIM_OUTPUT_SOCKET];
  if (!tunnelSocketPath) {
    return callback();
  }

  let tunnelAdapter: TunnelAdapter;
  try {
    tunnelAdapter = await createTunnelAdapter(tunnelSocketPath);
  } catch {
    // If tunnel connection fails, fall back to normal console output.
    // Clear the env var so isTunnelActive() returns false so print-mode logging
    // behavior is correct when the command starts.
    delete process.env[TIM_OUTPUT_SOCKET];
    return callback();
  }

  const cleanupRegistry = CleanupRegistry.getInstance();
  const unregisterCleanup = cleanupRegistry.register(() => tunnelAdapter.destroySync());
  const nestedRuntime = createNestedTimProcessRuntime(
    createTunnelSessionProcessLifecycleSink(tunnelAdapter),
    process.argv.slice(2, 4).join(' ') || 'nested tim',
    (executorId, result, error) => {
      if (
        result === 'signal_failed' ||
        result === 'unknown_process_state' ||
        result === 'end_failed' ||
        result === 'end_not_supported'
      ) {
        const detail = error instanceof Error ? `: ${error.message}` : '';
        warn(`Could not control executor ${executorId}${detail}`);
      }
    }
  );
  if (nestedRuntime) {
    registerSessionProcessOwner(tunnelAdapter, nestedRuntime.owner);
    tunnelAdapter.setExecutorControlHandler(createExecutorControlHandler(nestedRuntime.owner));
  }
  try {
    return await runWithLogger(tunnelAdapter, async () => await callback());
  } finally {
    if (nestedRuntime) {
      tunnelAdapter.setExecutorControlHandler(undefined);
      unregisterSessionProcessOwner(tunnelAdapter);
      nestedRuntime.dispose();
    }
    unregisterCleanup();
    try {
      await tunnelAdapter.destroy();
    } catch {
      // Ignore tunnel cleanup failures.
    }
  }
}

export const program = new Command();

program.command('__daemon-launch', { hidden: true }).action(async (): Promise<void> => {
  const { runDaemonLauncher } = await import('../common/daemon_process.js');
  await runDaemonLauncher();
});

program.command('__daemon-monitor', { hidden: true }).action(async (): Promise<void> => {
  const { runDaemonMonitor } = await import('../common/daemon_process.js');
  await runDaemonMonitor();
});

type SignalHandlerProcess = Pick<NodeJS.Process, 'on'>;

export function registerShutdownSignalHandlers(
  cleanupRegistry: Pick<CleanupRegistry, 'executeAll'> = CleanupRegistry.getInstance(),
  proc: SignalHandlerProcess = process
): void {
  proc.on('exit', () => {
    cleanupRegistry.executeAll();
  });

  const handleSignal = (exitCode: number) => {
    if (isShuttingDown()) {
      // Second signal — force exit immediately.
      // process.exit() triggers the 'exit' handler which runs cleanupRegistry.executeAll(),
      // so killDaemons() still fires as an emergency fallback.
      process.exit(exitCode);
      return;
    }
    setShuttingDown(exitCode);
    if (!isDeferSignalExit()) {
      // No async cleanup registered — run sync cleanup and exit immediately
      // (preserves behavior for non-agent commands)
      cleanupRegistry.executeAll();
      process.exit(exitCode);
    }
    // When deferSignalExit is set, the agent's finally block handles async lifecycle
    // shutdown (explicit shutdown commands, then daemon kills) before calling process.exit().
    // The cleanupRegistry is NOT run here so killDaemons() doesn't preempt explicit
    // shutdown commands. It remains registered for the force-exit path (second signal →
    // process.exit → 'exit' event → cleanupRegistry.executeAll).
  };

  proc.on('SIGINT', () => handleSignal(130));
  proc.on('SIGTERM', () => handleSignal(143));
  proc.on('SIGHUP', () => handleSignal(129));
}
program
  .name('tim')
  .description('Generate and execute task plans using LLMs')
  .version(getFullVersionString(), '-V, --version', 'Output the build version and exit');

const statusSchemaHelpText = `(${statusSchema.options.join(', ')})`;
program.option(
  '-c, --config <path>',
  'Specify path to the tim configuration file (default: .tim/config/tim.yml)'
);

program.option('--debug', 'Enable debug logging', () => setDebug(true));

// On a remote host, plan data comes from the tim server. An error here stops the command.
program.hook('preAction', async (_program, actionCommand) => {
  const { activatePlanServer, COMMANDS_WITHOUT_PLAN_SERVER, getFullCommandName } =
    await import('./plan_server/activation.js');
  const commandName = getFullCommandName(actionCommand);
  // Remove the ID before the command starts other processes. The daemon commands must keep it for
  // the process that they start.
  if (!COMMANDS_WITHOUT_PLAN_SERVER.includes(commandName)) recordLaunchProcessStart();
  await activatePlanServer(commandName);
});

// This does not run after a failed command, but such a command exits the process.
program.hook('postAction', async () => {
  const { finishBackgroundRefresh } = await import('./plan_server/activation.js');
  await finishBackgroundRefresh();
});

// Surface commonly used options that live on subcommands
program.addHelpText(
  'after',
  `\nExecution summaries:\n  'agent' and 'run' support '--no-summary' to disable end-of-run summaries\n  and '--summary-file <path>' to write a summary to a file.\n  Set 'TIM_SUMMARY_ENABLED=0/false' to disable summaries by default. When enabled by env,\n  '--no-summary' takes precedence. When disabled by env, '--summary-file' does not force-enable.\n`
);

program
  .command('mcp-server')
  .description('Start tim as an MCP server for interactive workflows')
  .option('--transport <transport>', 'Transport to use: stdio or http', 'stdio')
  .option('--port <port>', 'Port to listen on when using HTTP transport', (value) => {
    const parsed = Number(value);
    if (Number.isNaN(parsed)) {
      throw new Error(`Invalid port: ${value}`);
    }
    return parsed;
  })
  .option('--no-tools', 'Run server without tools (prompts and resources only)')
  .option(
    '--has-claude-plugin',
    'Omit generate-plan prompt and tools (assumes Claude Code plugin provides them)'
  )
  .action(async (options, command) => {
    const globalOpts = command.parent.opts();
    const transport = options.transport === 'http' ? 'http' : 'stdio';
    await startMcpServer({
      configPath: globalOpts.config,
      transport,
      port: options.port,
      noTools: options.tools === false,
      hasClaudePlugin: options.hasClaudePlugin,
    }).catch(handleCommandError);
  });

program
  .command('prompts [prompt] [planId]')
  .description('Print an MCP prompt to stdout for use in CLI workflows')
  .option('--plan <planId>', 'Plan ID to use')
  .option('--latest', 'Use the most recently updated plan')
  .option(
    '--next-ready <planId>',
    'Find and use the next ready dependency of the specified parent plan'
  )
  .option(
    '--no-allow-multiple-plans',
    'Disable allowing the prompt to recommend creating multiple plans (default is enabled)'
  )
  .option('--instructions <text>', 'Inline custom instructions. For review prompt only.')
  .option('--instructions-file <path>', 'File with custom instructions. For review prompt only.')
  .option('--focus <areas>', 'Comma-separated focus areas. For review prompt only.')
  .option('--base <branch>', 'Base branch for diff comparison. For review prompt only.')
  .action(async (promptName, planArg, options, command) => {
    const { handlePromptsCommand } = await import('./commands/prompts.js');
    const parsedPlanId = parseOptionalPlanIdFromCliArg(planArg);
    if (options.plan !== undefined) {
      options.plan = parsePlanIdFromCliArg(options.plan);
    }
    if (options.nextReady !== undefined) {
      options.nextReady = parsePlanIdFromCliArg(options.nextReady);
    }
    await handlePromptsCommand(promptName, parsedPlanId, options, command).catch(
      handleCommandError
    );
  });

const toolsCommand = program
  .command('tools')
  .description('Run MCP tool equivalents via CLI using JSON over stdin')
  .addHelpText(
    'after',
    `
Each subcommand accepts JSON input on stdin and supports:
  --json          Output structured JSON instead of text
  --help          Show help including the input JSON schema
  --print-schema  Print only the input JSON schema
`
  );

toolsCommand
  .command('get-plan')
  .description('Retrieve plan details (reads JSON from stdin)')
  .option('--json', 'Output as structured JSON')
  .option('--print-schema', 'Print the input JSON schema and exit')
  .addHelpText('after', formatSchemaHelp(getPlanParameters))
  .action(async (options, command) => {
    const { handleToolCommand } = await import('./commands/tools.js');
    await handleToolCommand('get-plan', options, command).catch(handleCommandError);
  });

toolsCommand
  .command('create-plan')
  .description('Create a new plan (reads JSON from stdin)')
  .option('--json', 'Output as structured JSON')
  .option('--print-schema', 'Print the input JSON schema and exit')
  .addHelpText('after', formatSchemaHelp(createPlanParameters))
  .action(async (options, command) => {
    const { handleToolCommand } = await import('./commands/tools.js');
    await handleToolCommand('create-plan', options, command).catch(handleCommandError);
  });

toolsCommand
  .command('update-plan-details')
  .description('Update plan details within generated section (reads JSON from stdin)')
  .option('--json', 'Output as structured JSON')
  .option('--print-schema', 'Print the input JSON schema and exit')
  .addHelpText('after', formatSchemaHelp(updatePlanDetailsParameters))
  .action(async (options, command) => {
    const { handleToolCommand } = await import('./commands/tools.js');
    await handleToolCommand('update-plan-details', options, command).catch(handleCommandError);
  });

toolsCommand
  .command('list-ready-plans')
  .description('List ready plans (reads JSON from stdin)')
  .option('--json', 'Output as structured JSON')
  .option('--print-schema', 'Print the input JSON schema and exit')
  .addHelpText('after', formatSchemaHelp(listReadyPlansParameters))
  .action(async (options, command) => {
    const { handleToolCommand } = await import('./commands/tools.js');
    await handleToolCommand('list-ready-plans', options, command).catch(handleCommandError);
  });

program
  .command('init')
  .description('Initialize a repository with a sample tim configuration file')
  .option('--force', 'Overwrite existing configuration file if it exists')
  .option('--minimal', 'Create a minimal configuration with only essential settings')
  .option('-y, --yes', 'Use default values without prompting')
  .option(
    '--no-project-agent',
    'Do not enable the agent of a new project. Existing projects and projects of a plan server keep their settings'
  )
  .action(async (options, command) => {
    const { handleInitCommand } = await import('./commands/init.js');
    await handleInitCommand(options, command).catch(handleCommandError);
  });

program
  .command('generate [planId]')
  .description('Generate a plan using an interactive executor')
  .option('--plan <planId>', 'Plan to use')
  .option('--latest', 'Use the most recently updated plan')
  .option(
    '--simple',
    'For simpler tasks, generate a single-phase plan that already includes the prompts'
  )
  .option('--commit', 'Commit changes to jj/git after successful plan generation')
  .option('--queue', 'Queue the generated plan for automatic execution')
  .option('-x, --executor <name>', 'The executor to use for generation (e.g., claude_code, codex)')
  .option(
    '--next-ready <planId>',
    'Find and operate on the next ready dependency of the specified parent plan'
  )
  .option(
    '-w, --workspace <id>',
    'ID for the task, used for workspace naming and tracking. If provided, a new workspace will be created.'
  )
  .option(
    '--aw, --auto-workspace',
    'Automatically select an available workspace or create a new one'
  )
  .option(
    '--nw, --new-workspace',
    'Allow creating a new workspace. When used with --workspace, creates a new workspace with the specified ID. When used with --auto-workspace, always creates a new workspace instead of reusing existing ones.'
  )
  .option('--no-workspace-sync', 'Disable automatic workspace round-trip sync')
  .option('--non-interactive', 'Do not prompt for user input (e.g., when clearing stale locks)')
  .option(
    '--no-terminal-input',
    'Disable terminal input forwarding to Claude Code during plan generation'
  )
  .option(
    '--require-workspace',
    'Fail if workspace creation is requested but fails (default: true)',
    true
  )
  .action(async (planArg, options, command) => {
    const { handleGenerateCommand } = await import('./commands/generate.js');
    const planId = parseOptionalPlanIdFromCliArg(planArg);
    if (options.plan !== undefined) {
      options.plan = parsePlanIdFromCliArg(options.plan);
    }
    if (options.nextReady !== undefined) {
      options.nextReady = parsePlanIdFromCliArg(options.nextReady);
    }
    await handleGenerateCommand(planId, options, command).catch(handleCommandError);
  });

program
  .command('add [title...]')
  .description('Create a new plan stub file that can be filled with tasks using generate')
  .option('--edit', 'Open the newly created plan file in your editor')
  .option('--details <text>', 'Plan details (markdown text)')
  .option('--editor-details', 'Open editor to write plan details')
  .option('--details-file <path>', 'Read details from file (use "-" for stdin)')
  .option('-d, --depends-on <ids...>', 'Specify plan IDs that this plan depends on')
  .option('-p, --priority <level>', 'Set the priority level (low, medium, high, urgent)')
  .option('--parent <planId>', 'Set the parent plan ID')
  .option(
    '--base-plan <planId>',
    "Stack this plan's branch on another plan's branch. Explicit --base-branch takes precedence when both are set."
  )
  .option('-s, --status <status>', `Set the initial status ${statusSchemaHelpText}`)
  .option('-i, --issue <urls...>', 'Add issue URLs to the plan')
  .option('--doc <paths...>', 'Add documentation file paths to the plan')
  .option('--tag <tags...>', 'Add tags to the plan (repeatable)')
  .option('--assign <username>', 'Assign the plan to a user')
  .option('--discovered-from <planId>', 'Set the plan this was discovered from')
  .option('--cleanup <planId>', 'Create a cleanup plan for the specified plan ID')
  .option('--temp', 'Mark this plan as temporary (can be deleted with cleanup-temp command)')
  .option('--simple', 'Mark this plan as simple (skips research phase in generation)')
  .option('--planned', 'Mark the new plan as planned, for plans created with full details')
  .option('--epic', 'Mark this plan as an epic')
  .action(async (title, options, command) => {
    const { handleAddCommand } = await import('./commands/add.js');
    options.dependsOn = parsePlanIdOption(options.dependsOn);
    options.parent = parsePlanIdOption(options.parent);
    options.basePlan = parsePlanIdOption(options.basePlan);
    options.cleanup = parsePlanIdOption(options.cleanup);
    options.discoveredFrom = parsePlanIdOption(options.discoveredFrom);
    await handleAddCommand(title, options, command).catch(handleCommandError);
  });

program
  .command('import <url|issue_id>')
  .description(
    'Import GitHub, Linear or Boardflow issues and create corresponding local plan files'
  )
  .option('--with-subissues', 'Include subissues when importing (Linear only)')
  .option(
    '--with-merged-subissues',
    'Include subissues when importing but merge everything into one plan file (Linear only)'
  )
  .option('-p, --priority <level>', 'Set the priority level (low, medium, high, urgent)')
  .option('--parent <planId>', 'Set the parent plan ID')
  .option('-s, --status <status>', `Set the initial status ${statusSchemaHelpText}`)
  .option('-d, --depends-on <ids...>', 'Specify plan IDs that this plan depends on')
  .option('--assign <username>', 'Assign the plan to a user')
  .option('--temp', 'Mark this plan as temporary (can be deleted with cleanup-temp command)')
  .option(
    '--clipboard',
    'Copy issue title, body, and selected comments to clipboard instead of creating a plan'
  )
  .option('--edit', 'Open the plan file in your editor after import')
  .action(async (issue, options, command) => {
    const { handleImportCommand } = await import('./commands/import/import.js');
    options.parent = parsePlanIdOption(options.parent);
    options.dependsOn = parsePlanIdOption(options.dependsOn);
    await handleImportCommand(issue, options, command).catch(handleCommandError);
  });

program
  .command('promote <taskIds...>')
  .description('Promote tasks from a plan to new top-level plans')
  .action(async (taskIds, options, _command) => {
    const { handlePromoteCommand } = await import('./commands/promote.js');
    await handlePromoteCommand(taskIds, options).catch(handleCommandError);
  });

program
  .command('update-docs <planId>')
  .description(
    'Run any remaining documentation and lessons finalization steps in a workspace-aware flow.'
  )
  .option('-x, --executor <name>', 'The executor to use for finalization steps')
  .option('-m, --model <model>', 'Model to use for the executor')
  .option(
    '-w, --workspace <id>',
    'ID for the task, used for workspace naming and tracking. If provided, a new workspace will be created.'
  )
  .option(
    '--aw, --auto-workspace',
    'Automatically select an available workspace or create a new one'
  )
  .option(
    '--nw, --new-workspace',
    'Allow creating a new workspace. When used with --workspace, creates a new workspace with the specified ID. When used with --auto-workspace, always creates a new workspace instead of reusing existing ones.'
  )
  .option('--no-workspace-sync', 'Disable automatic workspace round-trip sync')
  .option('--non-interactive', 'Do not prompt for user input (e.g., when clearing stale locks)')
  .option('--no-terminal-input', 'Disable terminal input forwarding during finalization')
  .option(
    '--require-workspace',
    'Fail if workspace creation is requested but fails (default: true)',
    true
  )
  .option('--apply-lessons', 'Apply lessons learned to documentation after plan completion')
  .action(async (planArg, options, command) => {
    const { handleFinishCommand } = await import('./commands/finish.js');
    const planId = parsePlanIdFromCliArg(planArg);
    await handleFinishCommand(planId, options, command).catch(handleCommandError);
  });

program
  .command('simplify <planId>')
  .description('Run a post-plan code simplification pass over the plan changes.')
  .option('-x, --executor <name>', 'The executor to use for the simplify pass')
  .option('-m, --model <model>', 'Model to use for the executor')
  .action(async (planArg, options, command) => {
    const { handleSimplifyCommand } = await import('./commands/simplify.js');
    await handleSimplifyCommand(planArg, options, command).catch(handleCommandError);
  });

program
  .command('proof <planId>')
  .description('Generate proof artifacts for a completed plan.')
  .option('-x, --executor <name>', 'The executor to use for proof generation')
  .option('-m, --model <model>', 'Model to use for the executor')
  .option(
    '--aw, --auto-workspace',
    'Automatically select an available workspace or create a new one'
  )
  .option('--no-terminal-input', 'Disable terminal input forwarding during proof generation')
  .option('--fix', 'Start fix sessions for the failures, and then run proof again')
  .option(
    '--only-failed',
    'Use only the scenarios that failed in the stored result. With --fix, start with a fix session.'
  )
  .option(
    '--max-fix-rounds <n>',
    'Maximum number of fix sessions. Requires --fix. Overrides proofGeneration.maxFixRounds.',
    (value: string) => {
      const n = Number(value);
      if (value.trim() === '' || !Number.isInteger(n) || n < 0) {
        throw new Error(`--max-fix-rounds must be an integer of 0 or more, saw ${value}`);
      }
      return n;
    }
  )
  .action(async (planArg, options, command) => {
    const { handleProofCommand } = await import('./commands/proof.js');
    await handleProofCommand(planArg, options, command).catch(handleCommandError);
  });

program
  .command('cleanup')
  .description('Run routine tim cleanup tasks')
  .option('--dry-run', 'Report artifact cleanup without mutating artifacts')
  .action(async (options, command) => {
    await handleCleanupCommand(options, command).catch(handleCommandError);
  });

program
  .command('cleanup-temp')
  .description('Delete all temporary plan files marked with temp: true')
  .action(async (options, command) => {
    const { handleCleanupTempCommand } = await import('./commands/cleanup-temp.js');
    await handleCleanupTempCommand(options, command).catch(handleCommandError);
  });

program
  .command('cleanup-materialized')
  .description('Delete stale materialized plan files from .tim/plans/')
  .action(async (options, command) => {
    const { handleCleanupMaterializedCommand } = await import('./commands/cleanup-materialized.js');
    await handleCleanupMaterializedCommand(options, command).catch(handleCommandError);
  });

const syncCommand = program
  .command('sync [planId]')
  .description('Sync materialized plans in .tim/plans/ back to the database')
  .option('--force', 'Sync even when the materialized file looks stale')
  .option('--verbose', 'Reserved for additional sync diagnostics')
  .action(async (planIdArg, options, command) => {
    const { handleSyncCommand } = await import('./commands/sync.js');
    const planId = parseOptionalPlanIdFromCliArg(planIdArg);
    await handleSyncCommand(planId, options, command).catch(handleCommandError);
  });

// Node sync was removed. Each old subcommand gives a clear error; without these entries the name
// is read as a plan ID.
for (const name of [
  'status',
  'push',
  'run',
  'catch-up',
  'bootstrap',
  'clear-rejected',
  'show-rejected',
  'conflicts',
  'resolve',
]) {
  syncCommand
    .command(`${name} [args...]`, { hidden: true })
    .allowUnknownOption()
    .helpOption(false)
    .action((): void => {
      handleCommandError(
        new Error(
          `'tim sync ${name}' was removed together with node sync. To sync materialized plan files, use 'tim sync [planId]'.`
        )
      );
    });
}

syncCommand
  .command('backfill-uuids')
  .description('Add UUIDs to DB project, plan, and plan task rows whose uuid column is NULL')
  .action(async () => {
    const { handleBackfillUuidsCommand } = await import('./commands/backfill-uuids.js');
    await handleBackfillUuidsCommand().catch(handleCommandError);
  });

const artifactCommand = program.command('artifact').description('Manage plan artifacts');

artifactCommand
  .command('add <planId> <files...>')
  .description('Attach a file to a plan')
  .option('-m, --message <message>', 'Message to store with the artifact')
  .option(
    '--reference',
    'Attach as a reference artifact (materialized into the workspace during planning and execution)'
  )
  .option('--proof', 'Attach as a proof artifact')
  .option('--evidence', 'Attach as evidence of the completed work, such as a screenshot')
  .option('--zip', 'Zip the given files (or directory contents) and attach a single ZIP archive')
  .option('--json', 'Output structured JSON')
  .action(async (planIdArg, files, options, command) => {
    const { handleArtifactAddCommand } = await import('./commands/artifact/add.js');
    await handleArtifactAddCommand(planIdArg, files, options, command).catch(handleCommandError);
  });

artifactCommand
  .command('list <planId>')
  .description('List artifacts attached to a plan')
  .option('--include-deleted', 'Include soft-deleted artifacts')
  .option('--json', 'Output structured JSON')
  .action(async (planIdArg, options, command) => {
    const { handleArtifactListCommand } = await import('./commands/artifact/list.js');
    await handleArtifactListCommand(planIdArg, options, command).catch(handleCommandError);
  });

artifactCommand
  .command('show <artifactUuid>')
  .description('Show artifact metadata')
  .option('--json', 'Output structured JSON')
  .action(async (artifactUuid, options, command) => {
    const { handleArtifactShowCommand } = await import('./commands/artifact/show.js');
    await handleArtifactShowCommand(artifactUuid, options, command).catch(handleCommandError);
  });

artifactCommand
  .command('delete <artifactUuid>')
  .description('Soft-delete an artifact, or hard-delete it with --hard')
  .option('--hard', 'Remove the artifact row and local file')
  .action(async (artifactUuid, options, command) => {
    const { handleArtifactDeleteCommand } = await import('./commands/artifact/delete.js');
    await handleArtifactDeleteCommand(artifactUuid, options, command).catch(handleCommandError);
  });

artifactCommand
  .command('restore <artifactUuid>')
  .description('Restore a soft-deleted artifact')
  .action(async (artifactUuid, _options, command) => {
    const { handleArtifactRestoreCommand } = await import('./commands/artifact/restore.js');
    await handleArtifactRestoreCommand(artifactUuid, {}, command).catch(handleCommandError);
  });

artifactCommand
  .command('purge')
  .description('Remove old artifact rows and orphaned artifact files')
  .option('--older-than <days>', 'Retention threshold in days (default: 30)')
  .option('--include-active', 'Include active artifacts on non-terminal plans')
  .option('--dry-run', 'Report what would be removed without mutating')
  .option('--json', 'Output structured JSON')
  .action(async (options, command) => {
    const { handleArtifactPurgeCommand } = await import('./commands/artifact/purge.js');
    await handleArtifactPurgeCommand(options, command).catch(handleCommandError);
  });

program
  .command('materialize <planId>')
  .description('Materialize a plan from the database to .tim/plans/ for editing')
  .action(async (planIdArg, options, command) => {
    const { handleMaterializeCommand } = await import('./commands/materialize.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleMaterializeCommand(planId, options, command).catch(handleCommandError);
  });

const executorNames = executors
  .values()
  .map((e) => e.name)
  .toArray()
  .join(', ');

function addReviewCommandOptions(command: Command): Command {
  return command
    .option(`-x, --executor <name>`, 'The executor to use for review execution')
    .addHelpText('after', `Available executors: ${executorNames}`)
    .option(
      '-m, --model <model>',
      'Specify the LLM model to use for the review. Overrides model from tim config.'
    )
    .option('--dry-run', 'Generate and print the review prompt but do not execute it', false)
    .option('-p, --print', 'Output JSON review results without interactive prompts')
    .option(
      '--instructions <text>',
      'Inline custom instructions for the review. Overrides config file instructions.'
    )
    .option(
      '--instructions-file <path>',
      'Path to file containing custom review instructions. Overrides config file instructions.'
    )
    .option('--input <text>', 'Additional context from the orchestrator (appended to instructions)')
    .option(
      '--input-file <paths...>',
      'Read additional context from file(s) (use "-" to read from stdin). Appended to instructions.'
    )
    .option(
      '--previous-response <path>',
      'Path to a file containing the previous review response to include in this review prompt.'
    )
    .option(
      '--focus <areas>',
      'Comma-separated list of focus areas (e.g., security,performance,testing). Overrides config focus areas.'
    )
    .option(
      '--format <format>',
      'Output format for review results: json, markdown, or terminal. Overrides config setting.',
      'terminal'
    )
    .option(
      '--serial-both',
      'When using --executor both, run Claude first and only run Codex if Claude reports no blocking issues.'
    )
    .option(
      '--verbosity <level>',
      'Output verbosity level: minimal, normal, or detailed.',
      'normal'
    )
    .option(
      '--output-file <path>',
      'Save review results to the specified file path. Format determined by --format option.'
    )
    .option('--save', 'Save review results to .rmfilter/reviews/ directory with metadata tracking.')
    .option('--no-save', 'Disable automatic saving of review results (overrides config settings).')
    .option('--git-note', 'Create a Git note with review summary attached to the current commit.')
    .option('--no-color', 'Disable colored output in terminal format.')
    .option(
      '--show-files',
      'Include changed files list in output (enabled by default except in minimal verbosity).'
    )
    .option('--no-suggestions', 'Hide suggestions in the formatted output.')
    .option(
      '--structural-only',
      'Run only the full-plan Codex structural simplification review after code-review findings converge.'
    )
    .option(
      '--include-structural',
      'Run the Codex structural simplification review alongside the ordinary full-plan review.'
    )
    .option(
      '--remediation-plan',
      'Consult the configured advisor after the review to turn the findings into a remediation plan.'
    )
    .option(
      '--no-remediation-plan',
      'Skip the advisor remediation plan even when an advisor is configured.'
    )
    .option(
      '--issues',
      'Act on previously saved unresolved review issues instead of running a new review.'
    )
    .option(
      '--save-issues',
      'Save review issues to the plan file in non-interactive mode (e.g. with --print).'
    )
    .option('--since <commit>', 'Review changes since the specified commit hash.')
    .option(
      '--base <branch>',
      'Base branch to compare against (defaults to auto-detected main/master/trunk)'
    )
    .option('--auto-workspace', 'Automatically select or create a workspace for review')
    .option('--autofix', 'Automatically fix issues found during review without prompting.')
    .option('--autofix-all', 'Automatically fix all issues without prompting for selection.')
    .option('--no-autofix', 'Disable automatic fixing of issues, even if configured elsewhere.')
    .option(
      '--create-cleanup-plan',
      'Create a cleanup plan for selected issues instead of fixing immediately.'
    )
    .option(
      '--cleanup-priority <level>',
      'Set the priority level for cleanup plan (low, medium, high, urgent)',
      'medium'
    )
    .option('--cleanup-assign <username>', 'Assign the cleanup plan to a user')
    .option(
      '-v, --verbose',
      'When used with --print, show progress output to stderr. Otherwise only JSON output is shown.'
    );
}

/**
 * Creates a shared command configuration for agent and run commands with common options.
 * This function encapsulates the complex option setup needed for automated plan execution,
 * including workspace management, executor selection, and execution control.
 *
 * @param command - The Commander.js command instance to configure
 * @param description - Human-readable description for the command
 * @returns The configured command with all agent/run options applied
 */
function createAgentCommand(command: Command, description: string) {
  return command
    .description(description)
    .option('-m, --model <model>', 'Model to use for LLM')
    .option('--orchestrator <name>', 'The orchestrator executor to use for the main agent loop')
    .addOption(
      new Option(
        '-x, --executor <name>',
        'Executor for subagents: codex-cli, claude-code, or dynamic (default: dynamic)'
      ).choices(['codex-cli', 'claude-code', 'dynamic'])
    )
    .option(
      '--review-executor <name>',
      'Executor to use for review steps: claude-code, codex-cli, or both'
    )
    .option(
      '--dynamic-instructions <text>',
      'Instructions for dynamic executor selection when choosing between claude-code and codex-cli for subagents'
    )
    .addHelpText(
      'after',
      `Available orchestrators: ${executorNames}\nSubagent executors: codex-cli, claude-code, dynamic`
    )
    .option('--steps <steps>', 'Maximum number of agent iterations to run')
    .option('--no-log', 'Do not log to file')
    .option('--no-summary', 'Disable execution summary display at the end')
    .option('--no-final-review', 'Disable automatic final review after plan completion')
    .option(
      '--summary-file <path>',
      'Write execution summary to the specified file instead of stdout (creates parent directories)'
    )
    .option(
      '-w, --workspace <id>',
      'ID for the task, used for workspace naming and tracking. If provided, a new workspace will be created.'
    )
    .option(
      '--aw, --auto-workspace',
      'Automatically select an available workspace or create a new one'
    )
    .option(
      '--nw, --new-workspace',
      'Allow creating a new workspace. When used with --workspace, creates a new workspace with the specified ID. When used with --auto-workspace, always creates a new workspace instead of reusing existing ones.'
    )
    .option('--no-workspace-sync', 'Disable automatic workspace round-trip sync')
    .option('--non-interactive', 'Do not prompt for user input (e.g., when clearing stale locks)')
    .option(
      '--no-terminal-input',
      'Disable terminal input forwarding to Claude Code during tim agent execution'
    )
    .option(
      '--require-workspace',
      'Fail if workspace creation is requested but fails (default: true)',
      true
    )
    .option('--next', 'Execute the next plan that is ready to be implemented')
    .option('--current', 'Execute the current plan (in_progress or next ready plan)')
    .option(
      '--next-ready <planId>',
      'Find and operate on the next ready dependency of the specified parent plan'
    )
    .option('--latest', 'Execute the most recently updated plan')
    .option('--with-dependencies', 'Also execute all dependencies first in the correct order')
    .option(
      '--direct',
      'Call LLM directly instead of copying prompt to clipboard during preparation'
    )
    .option('--dry-run', 'Print the generated prompt but do not execute it')
    .option('--simple', 'Use streamlined two-phase execution mode (implement then verify)')
    .option('--tdd', 'Use TDD mode: write tests first, then implement to make them pass')
    .option(
      '--update-docs <mode>',
      'Override when to update documentation: never, after-iteration, after-completion, after-review'
    )
    .allowExcessArguments(true)
    .allowUnknownOption(true)
    .action(async (planIdArg, options, command) => {
      const { handleAgentCommand } = await import('./commands/agent/agent.js');
      const planId = parseOptionalPlanIdFromCliArg(planIdArg);
      if (options.nextReady !== undefined) {
        options.nextReady = parsePlanIdFromCliArg(options.nextReady);
      }
      await runWithCommandTunnelAdapter(async () => {
        await handleAgentCommand(planId, options, command.parent.opts());
      }).catch(handleCommandError);
    });
}

// Create the agent command
createAgentCommand(
  program.command('agent [planId]'),
  'Automatically execute steps in a plan. Accepts a numeric plan ID.'
);

// Create the run command as an alias
createAgentCommand(
  program.command('run [planId]'),
  'Alias for "agent". Automatically execute steps in a plan. Accepts a numeric plan ID.'
);

program
  .command('agent-multi <planIds...>')
  .description('Run tim agent on multiple sibling plans in dependency order.')
  .option('--epic <id>', 'Validate that all selected plans belong to this epic plan')
  .option(
    '--max-parallel <n>',
    'Maximum number of child agents to run at once',
    (value: string) => parsePositiveIntegerOption(value, '--max-parallel'),
    3
  )
  .option('--terminal-input', 'Allow spawned child agents to read from terminal input')
  .option('--no-terminal-input', 'Disable terminal input forwarding')
  .option('--non-interactive', 'Run the orchestrator without interactive prompts')
  .action(async (planIdArgs, options, command) => {
    const { handleAgentMultiCommand } = await import('./commands/agent_multi/command.js');
    const planIds = (planIdArgs as string[]).map((planIdArg) => parsePlanIdFromCliArg(planIdArg));
    if (options.epic !== undefined) {
      options.epic = parsePlanIdFromCliArg(options.epic);
    }
    if (command.getOptionValueSource('terminalInput') !== 'cli') {
      options.terminalInput = false;
    }
    await runWithCommandTunnelAdapter(async () => {
      await handleAgentMultiCommand(planIds, options, command.parent.opts());
    }).catch(handleCommandError);
  });

program
  .command('chat [prompt]')
  .description('Start an interactive LLM session without a plan')
  .option(
    '-x, --executor <name>',
    'Executor to use: claude/claude-code (default) or codex/codex-cli'
  )
  .option('-m, --model <model>', 'Model to use')
  .option('--prompt-file <path>', 'Read initial prompt from a file')
  .option(
    '-w, --workspace <id>',
    'ID for the task, used for workspace naming and tracking. If provided, a new workspace will be created.'
  )
  .option(
    '--aw, --auto-workspace',
    'Automatically select an available workspace or create a new one'
  )
  .option(
    '--nw, --new-workspace',
    'Allow creating a new workspace. When used with --workspace, creates a new workspace with the specified ID. When used with --auto-workspace, always creates a new workspace instead of reusing existing ones.'
  )
  .option('--no-workspace-sync', 'Disable automatic workspace round-trip sync')
  .option('--commit', 'Commit changes to jj/git after successful chat execution')
  .option('--plan <planId>', 'Associate chat with a plan for branch and workspace selection')
  .option(
    '--branch <name>',
    'Check out this existing branch in an auto-selected workspace (cannot be used with --plan)'
  )
  .option(
    '--pr-number <number>',
    'PR number for --branch. If the branch is not on origin (a fork PR), check out the PR ref instead',
    (value: string) => parsePositiveIntegerOption(value, '--pr-number')
  )
  .option(
    '--project-chat-id <id>',
    'Session ID for a chat that the web interface starts. Without --trunk or --branch, the chat runs in the current directory'
  )
  .option('--title <title>', 'Custom title for the chat session in the web interface')
  .option('--trunk', 'Run the chat in an auto-selected workspace on the trunk branch')
  .addOption(
    new Option(
      '--session-tools <set>',
      'Install the tools to manage other sessions (manager), the same tools and the batch start (agent), the tools of agent and the delegation to project agents (overseer), or only the tool to send a message to the parent session (child). This gives no permission: the tim server decides if the session can use the tools'
    ).choices([...SESSION_TOOL_SETS])
  )
  .addOption(
    new Option(
      '--agent-conversation <role>',
      'Used by the tim server: run a conversation that the server owns, with the instructions of this role and a Codex thread or Claude session that can be resumed. Only with --project-chat-id and no --trunk or --branch'
    ).choices([...AGENT_CONVERSATION_ROLES])
  )
  .option(
    '--resume-thread <id>',
    'Used by the tim server with --agent-conversation: resume this Codex thread or Claude session'
  )
  .option(
    '--agent-memory-directory <path>',
    'Used by the tim server with --agent-conversation: the absolute path of the memory notes of the agent'
  )
  .option(
    '--agent-instructions-file <path>',
    'Used by the tim server with --agent-conversation: the absolute path of the instructions of the user for the agent'
  )
  .option(
    '--project-agents-directory <path>',
    'Used by the tim server with --agent-conversation overseer: the absolute path of the directories of the project agents, to read their notes'
  )
  .option('--non-interactive', 'Disable interactive terminal input')
  .option('--no-terminal-input', 'Disable terminal input forwarding')
  .option(
    '--headless-adapter',
    'Wrap chat output in a headless adapter even when tunnel forwarding is active'
  )
  .action(async (prompt, options, command) => {
    const { handleChatCommand } = await import('./commands/chat.js');
    if (options.plan !== undefined) {
      options.plan = parsePlanIdFromCliArg(options.plan);
    }
    await handleChatCommand(prompt, options, command.parent.opts()).catch(handleCommandError);
  });

program
  .command('autoreview [planId]')
  .description('Start an interactive review/fix loop for a plan, worktree, branch, or PR')
  .option(
    '-x, --executor <name>',
    'Executor to use: claude/claude-code (default) or codex/codex-cli'
  )
  .option('-m, --model <model>', 'Model to use')
  .option('--effort <effort>', 'Reasoning effort to use')
  .option('--current', 'Review the current worktree without requiring a plan')
  .option('--branch <branch>', 'Review an explicit branch without requiring a plan')
  .option('--pr <pr-url-or-number>', 'Review an explicit pull request without requiring a plan')
  .option('--base <branch>', 'Base branch to compare against')
  .option('--non-interactive', 'Disable interactive terminal input')
  .option('--no-terminal-input', 'Disable terminal input forwarding')
  .option(
    '--headless-adapter',
    'Wrap autoreview output in a headless adapter even when tunnel forwarding is active'
  )
  .option('-w, --workspace <workspace>', 'Use a specific managed workspace')
  .option('--aw, --auto-workspace', 'Automatically select a managed workspace')
  .option('--nw, --new-workspace', 'Create a new managed workspace')
  .option('--no-workspace-sync', 'Disable workspace pre/post sync for managed workspace execution')
  .option('--dry-run', 'Print the generated autoreview prompt without launching an agent', false)
  .action(async (planIdArg, options, command) => {
    const { handleAutoreviewCommand } = await import('./commands/autoreview.js');
    const planId = parseOptionalPlanIdFromCliArg(planIdArg);
    await handleAutoreviewCommand(planId, options, command).catch(handleCommandError);
  });

program
  .command('shell [planId]')
  .description('Start a login shell in a PTY after preparing a tim workspace')
  .option(
    '-w, --workspace <id>',
    'ID for the task, used for workspace naming and tracking. If provided, a new workspace will be created.'
  )
  .option(
    '--aw, --auto-workspace',
    'Automatically select an available workspace or create a new one'
  )
  .option(
    '--nw, --new-workspace',
    'Allow creating a new workspace. When used with --workspace, creates a new workspace with the specified ID. When used with --auto-workspace, always creates a new workspace instead of reusing existing ones.'
  )
  .option('--non-interactive', 'Do not prompt for user input (e.g., when clearing stale locks)')
  .option('--plan <planId>', 'Plan ID to use for branch and workspace selection')
  .option('--branch <branch>', 'Branch to check out in the prepared workspace')
  .option('--pr <pr-url-or-number>', 'Pull request to check out in the prepared workspace')
  .option('--shell <path>', 'Shell binary to spawn (defaults to $SHELL or zsh)')
  .option('--cols <cols>', 'Initial PTY column count', (value: string) =>
    parsePositiveIntegerOption(value, '--cols')
  )
  .option('--rows <rows>', 'Initial PTY row count', (value: string) =>
    parsePositiveIntegerOption(value, '--rows')
  )
  .action(async (planIdArg, options, command) => {
    const { handleShellCommand } = await import('./commands/pty.js');
    const planId = parseOptionalPlanIdFromCliArg(planIdArg);
    if (options.plan !== undefined) {
      options.plan = parsePlanIdFromCliArg(options.plan);
    }
    await handleShellCommand(planId, options, command).catch(handleCommandError);
  });

program
  .command('run-prompt [prompt]')
  .description(
    'Run a one-shot prompt through Claude Code or Codex CLI. Result is printed to stdout.'
  )
  .option(
    '-x, --executor <name>',
    'Executor to use: claude/claude-code (default) or codex/codex-cli',
    'claude'
  )
  .option('-m, --model <model>', 'Model to use for Claude')
  .option(
    '--reasoning-level <level>',
    'Reasoning effort level for Codex (low, medium, high, xhigh, max)'
  )
  .option(
    '--json-schema <schema>',
    'JSON schema for structured output (prefix with @ to load from file)'
  )
  .option('--prompt-file <path>', 'Read the prompt from a file')
  .option('-q, --quiet', 'Suppress execution log output on stderr')
  .action(async (promptText, options, command) => {
    const { handleRunPromptCommand } = await import('./commands/run_prompt.js');
    await handleRunPromptCommand(promptText, options, command.parent.opts()).catch(
      handleCommandError
    );
  });

program
  .command('list [searchTerms...]')
  .description('List plans from the database. Optionally filter by title search terms.')
  .option(
    '--dir <directory>',
    'Directory to search for plan files (defaults to configured tasks directory)'
  )
  .option(
    '--sort <field>',
    'Sort by: id, title, status, priority, created, updated (default: created)',
    'created'
  )
  .option('--reverse', 'Reverse sort order')
  .option(
    '--status <status...>',
    `Filter by status (can specify multiple). Valid values: ${statusSchema.options.join(', ')}, ready`
  )
  .option('--all', 'Show all plans regardless of status (overrides default filter)')
  .option('--show-files', 'Show file paths column')
  .option('-u, --user <username>', 'Filter by assignedTo username')
  .option('--mine', 'Show only plans assigned to current user')
  .option('--tag <tags...>', 'Filter by tag (repeatable)')
  .option(
    '--epic <id>',
    'Filter plans belonging to this epic (directly or indirectly)',
    parsePlanIdFromCliArg
  )
  .option('-n, --number <count>', 'Limit the number of results shown', (value: string) => {
    const n = Number(value);
    if (Number.isNaN(n) || n <= 0) {
      throw new Error(`Count must be a positive integer, saw ${value}`);
    }
    return n;
  })
  .action(async (searchTerms, options, command) => {
    const { handleListCommand } = await import('./commands/list.js');
    await handleListCommand(options, command, searchTerms).catch(handleCommandError);
  });

program
  .command('ready')
  .description(
    'List plans that are ready for work (pending/queued/in_progress with dependencies done)'
  )
  .option('--format <format>', 'Output format: list (default), table, json', 'list')
  .option('--sort <field>', 'Sort by: priority (default), id, title, created, updated', 'priority')
  .option('--reverse', 'Reverse sort order')
  .option('--pending-only', 'Show pending and queued plans (exclude in_progress)')
  .option('--priority <priority>', 'Filter by priority: low, medium, high, urgent, maybe')
  .option('--user <username>', 'Show ready plans assigned to the specified user')
  .option('--planned', 'Show only ready plans that are planned')
  .option('--has-tasks', 'Alias of --planned')
  .option('--tag <tags...>', 'Filter ready plans by tag (repeatable)')
  .option(
    '--epic <id>',
    'Filter ready plans belonging to this epic (directly or indirectly)',
    parsePlanIdFromCliArg
  )
  .option('-v, --verbose', 'Show additional details like file paths')
  .action(async (options, command) => {
    const { handleReadyCommand } = await import('./commands/ready.js');
    await handleReadyCommand(options, command).catch(handleCommandError);
  });

function registerShowCommand(parent: Command): Command {
  return parent
    .command('show [planId]')
    .description('Display detailed information about a plan.')
    .option('--next', 'Show the next plan that is ready to be implemented')
    .option('--current', 'Show the current plan (in_progress or next ready plan)')
    .option(
      '--next-ready <planId>',
      'Find and show the next ready dependency of the specified parent plan'
    )
    .option('--latest', 'Show the most recently updated plan')
    .option('--copy-details', 'Copy the plan details to the clipboard')
    .option('--full', 'Display full details without truncation')
    .option('-s, --short', 'Display a condensed summary view')
    .option('-w, --watch', 'Watch mode: re-print short output every 5 seconds')
    .action(async (planIdArg, options, command) => {
      const { handleShowCommand } = await import('./commands/show.js');
      const planId = parseOptionalPlanIdFromCliArg(planIdArg);
      if (options.nextReady !== undefined) {
        options.nextReady = parsePlanIdFromCliArg(options.nextReady);
      }

      const rootCommand = command.parent?.parent ?? command.parent;
      await handleShowCommand(planId, options, { parent: rootCommand }).catch(handleCommandError);
    });
}

registerShowCommand(program);

const planCommand = program.command('plan').description('Plan management commands.');
registerShowCommand(planCommand);

program
  .command('show-config')
  .description('Print the effective configuration for the current directory as YAML')
  .action(async (options, command) => {
    const { handleShowConfigCommand } = await import('./commands/show-config.js');
    await handleShowConfigCommand(options, command).catch(handleCommandError);
  });

program
  .command('config-path')
  .description(
    'Print the path to the project tim config (repository config if present, otherwise the external storage config)'
  )
  .action(async (options, command) => {
    const { handleConfigPathCommand } = await import('./commands/show-config.js');
    await handleConfigPathCommand(options, command).catch(handleCommandError);
  });

program
  .command('branch-name [planId]')
  .description('Generate a branch name from a plan.')
  .option('--next', 'Use the next plan that is ready to be implemented')
  .option('--current', 'Use the current plan (in_progress or next ready plan)')
  .option(
    '--next-ready <planId>',
    'Find and use the next ready dependency of the specified parent plan'
  )
  .option('--latest', 'Use the most recently updated plan')
  .action(async (planIdArg, options, command) => {
    const { handleBranchCommand } = await import('./commands/branch.js');
    const planId = parseOptionalPlanIdFromCliArg(planIdArg);
    if (options.nextReady !== undefined) {
      options.nextReady = parsePlanIdFromCliArg(options.nextReady);
    }
    await handleBranchCommand(planId, options, command).catch(handleCommandError);
  });

program
  .command('rebase [planId]')
  .description('Rebase a plan branch onto the latest main/trunk branch')
  .option('--current', 'Use the current plan')
  .option('--next', 'Use the next ready plan')
  .option('--base <branch>', 'Base branch to rebase onto instead of trunk')
  .option('-x, --executor <name>', 'Executor to use for conflict resolution')
  .option('-m, --model <model>', 'Model to use for conflict resolution')
  .option('--no-push', 'Skip pushing after rebase')
  .option('--no-terminal-input', 'Disable terminal input forwarding')
  .option('-w, --workspace <workspace>', 'Workspace to use')
  .option(
    '--aw, --auto-workspace',
    'Automatically select an available workspace or create a new one'
  )
  .option(
    '--nw, --new-workspace',
    'Allow creating a new workspace. When used with --workspace, creates a new workspace with the specified ID. When used with --auto-workspace, always creates a new workspace instead of reusing existing ones.'
  )
  .action(async (planIdArg, options, command) => {
    const { handleRebaseCommand } = await import('./commands/rebase.js');
    const planId = parseOptionalPlanIdFromCliArg(planIdArg);
    await handleRebaseCommand(planId, options, command).catch(handleCommandError);
  });

program
  .command('merge <planId>')
  .description(
    'Squash a completed plan branch, rebase it onto the latest main/trunk branch, push it as the new trunk, and mark the plan done (trunk-based workflow only)'
  )
  .option('-x, --executor <name>', 'Executor to use for conflict resolution')
  .option('-m, --model <model>', 'Model to use for conflict resolution')
  .option('--no-terminal-input', 'Disable terminal input forwarding')
  .option('-w, --workspace <workspace>', 'Workspace to use')
  .option(
    '--aw, --auto-workspace',
    'Automatically select an available workspace or create a new one'
  )
  .option(
    '--nw, --new-workspace',
    'Allow creating a new workspace. When used with --workspace, creates a new workspace with the specified ID. When used with --auto-workspace, always creates a new workspace instead of reusing existing ones.'
  )
  .action(async (planIdArg, options, command) => {
    const { handleMergeCommand } = await import('./commands/merge.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleMergeCommand(planId, options, command).catch(handleCommandError);
  });

program
  .command('edit <planId>')
  .description('Open a plan in your editor.')
  .option('--editor <editor>', 'Editor to use (defaults to $EDITOR or nano)')
  .action(async (planIdArg, options, command) => {
    const { handleEditCommand } = await import('./commands/edit.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleEditCommand(planId, options, command).catch(handleCommandError);
  });

const projectCommand = program.command('project').description('Manage known projects');

projectCommand
  .command('list')
  .description('List projects (discovered and archived projects only with --all)')
  .option('--format <format>', 'Output format: table (default), tsv, json', 'table')
  .option('--no-header', 'Omit header row (for tsv/table formats)')
  .option('--all', 'Also list discovered and archived projects')
  .action(async (options) => {
    const { handleProjectListCommand } = await import('./commands/project.js');
    await handleProjectListCommand(options).catch(handleCommandError);
  });

projectCommand
  .command('create [path]')
  .description(
    'Create a project from a local Git/jj repository (default), a Git URL, or a plain directory. The path defaults to the current directory; with --url it is the clone target'
  )
  .option('--url <git-url>', 'Clone this Git URL (default target: <tim data dir>/projects/<repo>)')
  .option('--directory', 'Create a project for a plain directory, not a repository')
  .option('--create-dir', 'With --directory: create the directory when it does not exist')
  .option('--name <name>', 'The project name (default: the suggested name)')
  .option('--description <text>', 'A description of the project')
  .option('--no-project-agent', 'Do not enable the agent of a new or adopted project')
  .option('--host-policy <mode>', 'Where chats run: any, default, or required')
  .option('--host <host>', 'The host ID or name for the default or required policy')
  .option(
    '--provider <provider>',
    'The managed machine provider (sprites) for the default or required policy, instead of a host'
  )
  .option(
    '--server',
    'On a runner machine: create the project on the tim server, with its location on this host (default policy: required)'
  )
  .option('--yes', 'Skip the confirmation prompt')
  .action(async (pathArg, options, command) => {
    const { handleProjectCreateCommand } = await import('./commands/project.js');
    await handleProjectCreateCommand(pathArg, options, command).catch(handleCommandError);
  });

projectCommand
  .command('show <project>')
  .description('Show the details of a project (by ID, UUID, repository ID, or name)')
  .option('--format <format>', 'Output format: table (default), json', 'table')
  .action(async (projectRef, options) => {
    const { handleProjectShowCommand } = await import('./commands/project.js');
    await handleProjectShowCommand(projectRef, options).catch(handleCommandError);
  });

projectCommand
  .command('host-policy <project> [mode] [host]')
  .description(
    'Show or set the host policy of a project: any, default <host>, or required <host> (host ID or name). Use --provider instead of a host for managed machines'
  )
  .option('--provider <provider>', 'The managed machine provider (sprites), instead of a host')
  .action(async (projectRef, mode, hostRef, options, command) => {
    const { handleProjectHostPolicyCommand } = await import('./commands/project.js');
    await handleProjectHostPolicyCommand(
      projectRef,
      mode,
      hostRef,
      command,
      options.provider
    ).catch(handleCommandError);
  });

projectCommand
  .command('edit <project>')
  .description('Change the name, description, or directory of a project')
  .option('--name <name>', 'The new project name')
  .option('--description <text>', 'The new description (an empty value clears it)')
  .option('--path <path>', 'The new directory of the project (see `tim project relocate`)')
  .action(async (projectRef, options, command) => {
    const { handleProjectEditCommand } = await import('./commands/project.js');
    await handleProjectEditCommand(projectRef, options, command).catch(handleCommandError);
  });

projectCommand
  .command('archive <project>')
  .description('Archive a project: hide it in lists and launch choices. Commands still work')
  .action(async (projectRef, _options, command) => {
    const { handleProjectArchiveCommand } = await import('./commands/project.js');
    await handleProjectArchiveCommand(projectRef, true, command).catch(handleCommandError);
  });

projectCommand
  .command('unarchive <project>')
  .description('Unarchive a project')
  .action(async (projectRef, _options, command) => {
    const { handleProjectArchiveCommand } = await import('./commands/project.js');
    await handleProjectArchiveCommand(projectRef, false, command).catch(handleCommandError);
  });

projectCommand
  .command('adopt <project>')
  .description('Make a discovered project a user-created project')
  .option('--name <name>', 'The project name (default: a name derived from the project)')
  .option('--no-project-agent', 'Do not enable the project agent')
  .action(async (projectRef, options, command) => {
    const { handleProjectAdoptCommand } = await import('./commands/project.js');
    await handleProjectAdoptCommand(projectRef, options, command).catch(handleCommandError);
  });

projectCommand
  .command('delete <project>')
  .alias('rm')
  .description('Delete a project and all of its database records. Files on disk are not removed')
  .option('--yes', 'Skip the confirmation prompt')
  .action(async (projectRef, options, command) => {
    const { handleProjectDeleteCommand } = await import('./commands/project.js');
    await handleProjectDeleteCommand(projectRef, options, command).catch(handleCommandError);
  });

projectCommand
  .command('relocate [project]')
  .description(
    'Point a project at its new directory after the directory moved. Without a project, choose from the projects whose directory is missing'
  )
  .option('--path <path>', 'The new directory (default: the current directory)')
  .action(async (projectRef, options) => {
    const { handleProjectRelocateCommand } = await import('./commands/project.js');
    await handleProjectRelocateCommand(projectRef, options).catch(handleCommandError);
  });

const projectLocationCommand = projectCommand
  .command('location')
  .description('Manage the locations of server projects on this runner machine');

projectLocationCommand
  .command('add [project] [path]')
  .description(
    'Record a directory of this runner machine as the location of a project on the tim server. The path defaults to the current directory. Without a project, choose from the server projects'
  )
  .option('--yes', 'Skip the prompts; without a project, use the project with the same repository')
  .action(async (projectRef, pathArg, options, command) => {
    const { handleProjectLocationAddCommand } = await import('./commands/project_runner.js');
    await handleProjectLocationAddCommand(projectRef, pathArg, options, command).catch(
      handleCommandError
    );
  });

const runnerCommand = program
  .command('runner')
  .description('Connect this machine to a tim server as a remote host')
  .action(async (_options, command) => {
    const { handleRunnerCommand } = await import('./commands/runner.js');
    const { RUNNER_FATAL_EXIT_CODE } = await import('./runner/client.js');
    const result = await handleRunnerCommand(command.parent.opts()).catch(handleCommandError);
    process.exit(result?.kind === 'fatal' ? RUNNER_FATAL_EXIT_CODE : 0);
  });

runnerCommand
  .command('configure')
  .description('Save the server URL, host ID, and host token in the global config')
  .requiredOption('--server <url>', 'WebSocket URL of the tim server (ws:// or wss://)')
  .requiredOption('--host-id <id>', 'Host ID from `tim host add`')
  .option('--token <token>', 'Host token from `tim host add` (default: TIM_RUNNER_TOKEN)')
  .option('--name <name>', 'Display name of this host (default: the hostname)')
  .option(
    '--managed',
    'This machine was created by the server: get GitHub tokens from the server, and never use a personal token'
  )
  .action(async (options) => {
    const { handleRunnerConfigureCommand } = await import('./commands/runner.js');
    await handleRunnerConfigureCommand(options).catch(handleCommandError);
  });

runnerCommand
  .command('check')
  .description('Test that the server accepts the runner settings of this machine')
  .option('--json', 'Print the result as JSON')
  .action(async (options, command) => {
    const { handleRunnerCheckCommand } = await import('./commands/runner.js');
    await handleRunnerCheckCommand(options, command).catch(handleCommandError);
  });

runnerCommand
  .command('refresh')
  .description(
    'Replace the local plan data on this machine with the plan data of the tim server. Local plan changes are lost'
  )
  .option(
    '--full',
    'Get all plans of the projects that this machine uses again, also the plans without changes'
  )
  .action(async (options, command) => {
    const { handleRunnerRefreshCommand } = await import('./commands/runner.js');
    await handleRunnerRefreshCommand(options, command).catch(handleCommandError);
  });

runnerCommand
  .command('setup-github')
  .description('Configure git and gh of a managed machine to use GitHub tokens of the server')
  .action(async () => {
    const { handleRunnerSetupGithubCommand } = await import('./commands/runner_github.js');
    await handleRunnerSetupGithubCommand().catch(handleCommandError);
  });

runnerCommand
  .command('prepare-project', { hidden: true })
  .description('Prepare a project checkout on a managed machine')
  .requiredOption('--path <path>', 'The main checkout of the project')
  .option('--base <branch>', 'Base branch on origin (default: the trunk of origin)')
  .option('--jj', 'Use jj in the checkout')
  .option('--previous-script <path>', 'Setup script of the last successful setup')
  .option('--previous-hash <hash>', 'Content hash of that script')
  .option('--json', 'Print the result as JSON (this is the only format)')
  .action(async (options, command) => {
    const { handleRunnerPrepareProjectCommand } = await import('./commands/runner_prepare.js');
    await handleRunnerPrepareProjectCommand(options, command).catch(handleCommandError);
  });

runnerCommand
  .command('git-credential <operation>', { hidden: true })
  .description('Git credential helper of a managed machine')
  .action(async (operation) => {
    const { handleRunnerGitCredentialCommand } = await import('./commands/runner_github.js');
    await handleRunnerGitCredentialCommand(operation);
  });

runnerCommand
  .command('gh', { hidden: true })
  .description('Run gh with a GitHub token of the server (managed machines)')
  // All arguments, also --help and --version, are for gh.
  .helpOption(false)
  .allowUnknownOption()
  .argument('[args...]')
  .action(async (args) => {
    const { handleRunnerGhCommand } = await import('./commands/runner_github.js');
    await handleRunnerGhCommand(args).catch(handleCommandError);
  });

const hostCommand = program
  .command('host')
  .description('Register and manage remote runner hosts (run on the server machine)');

hostCommand
  .command('add <name>')
  .description('Register a runner host and print its token once')
  .option('--host-id <id>', 'A readable, stable host ID (default: a random ID)')
  .option('--ephemeral', 'Remove the host automatically after 24 hours offline')
  .option('--server-url <url>', 'The URL that the runner uses to reach this server')
  .action(async (name, options, command) => {
    const { handleHostAddCommand } = await import('./commands/host.js');
    await handleHostAddCommand(name, options, command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

hostCommand
  .command('list')
  .description('List the registered hosts')
  .action(async () => {
    const { handleHostListCommand } = await import('./commands/host.js');
    await handleHostListCommand().catch(handleCommandError);
  });

hostCommand
  .command('revoke <hostId>')
  .description('Revoke the token of a runner host')
  .action(async (hostId) => {
    const { handleHostRevokeCommand } = await import('./commands/host.js');
    await handleHostRevokeCommand(hostId).catch(handleCommandError);
  });

hostCommand
  .command('remove <hostId>')
  .alias('rm')
  .description('Remove a runner host')
  .action(async (hostId) => {
    const { handleHostRemoveCommand } = await import('./commands/host.js');
    await handleHostRemoveCommand(hostId).catch(handleCommandError);
  });

const slackCommand = program.command('slack').description('Manage Slack review notifications');

slackCommand
  .command('enable')
  .description('Enable Slack review notifications for the current project')
  .requiredOption('--workspace <name>', 'Configured Slack workspace name')
  .requiredOption('--channel <channel>', 'Slack channel to post review requests to')
  .action(async (options, command) => {
    const { handleSlackEnableCommand } = await import('./commands/slack.js');
    await handleSlackEnableCommand(options, command).catch(handleCommandError);
  });

slackCommand
  .command('disable')
  .description('Disable Slack review notifications for the current project')
  .action(async (options, command) => {
    const { handleSlackDisableCommand } = await import('./commands/slack.js');
    await handleSlackDisableCommand(options, command).catch(handleCommandError);
  });

slackCommand
  .command('test')
  .description('Send a Slack test message to a channel')
  .requiredOption('--workspace <name>', 'Configured Slack workspace name')
  .requiredOption('--channel <channel>', 'Slack channel to send the test message to')
  .option('--message <text>', 'Custom test message text')
  .action(async (options, command) => {
    const { handleSlackTestCommand } = await import('./commands/slack.js');
    await handleSlackTestCommand(options, command).catch(handleCommandError);
  });

slackCommand
  .command('mark-closed-notified')
  .description('Mark pending Slack notifications for closed or merged PRs as already notified')
  .option('--dry-run', 'Show how many rows would be marked without changing the database')
  .action(async (options) => {
    const { handleSlackMarkClosedNotifiedCommand } = await import('./commands/slack.js');
    await handleSlackMarkClosedNotifiedCommand(options).catch(handleCommandError);
  });

const slackDigestCommand = slackCommand
  .command('digest')
  .description('Manage Slack daily PR digest settings')
  .option('--dry-run', 'Preview the daily PR digest without posting to Slack')
  .action(async (options, command) => {
    const { handleSlackDigestRunCommand } = await import('./commands/slack.js');
    await handleSlackDigestRunCommand(options, command).catch(handleCommandError);
  });

slackDigestCommand
  .command('enable')
  .description('Enable the Slack daily PR digest for the current project')
  .action(async (options, command) => {
    const { handleSlackDigestEnableCommand } = await import('./commands/slack.js');
    await handleSlackDigestEnableCommand(options, command).catch(handleCommandError);
  });

slackDigestCommand
  .command('disable')
  .description('Disable the Slack daily PR digest for the current project')
  .action(async (options, command) => {
    const { handleSlackDigestDisableCommand } = await import('./commands/slack.js');
    await handleSlackDigestDisableCommand(options, command).catch(handleCommandError);
  });

slackDigestCommand
  .command('update')
  .description(
    "Update today's daily PR digest message for the current project, or post a new one if none exists"
  )
  .option('--dry-run', "Show whether today's digest message would be updated or a new one posted")
  .option('--pin', 'Pin the updated digest message and unpin the previous digest message')
  .option('--refresh', 'Refresh cached open PRs from GitHub before updating the digest')
  .option('--refresh-concurrency <count>', 'Number of PRs to refresh at once (default: 2)')
  .action(async (options, command) => {
    const { handleSlackDigestUpdateCommand } = await import('./commands/slack.js');
    await handleSlackDigestUpdateCommand(options, command).catch(handleCommandError);
  });

slackCommand
  .command('map <github-login> <slack-user-id>')
  .description('Map a GitHub login to a Slack user ID in a workspace')
  .requiredOption('--workspace <name>', 'Configured Slack workspace name')
  .option('--display <name>', 'Slack display name for humans')
  .action(async (githubLogin, slackUserId, options, command) => {
    const { handleSlackMapCommand } = await import('./commands/slack.js');
    await handleSlackMapCommand(githubLogin, slackUserId, options, command).catch(
      handleCommandError
    );
  });

slackCommand
  .command('unmap <github-login>')
  .description('Remove a GitHub-to-Slack user mapping from a workspace')
  .requiredOption('--workspace <name>', 'Configured Slack workspace name')
  .action(async (githubLogin, options, command) => {
    const { handleSlackUnmapCommand } = await import('./commands/slack.js');
    await handleSlackUnmapCommand(githubLogin, options, command).catch(handleCommandError);
  });

slackCommand
  .command('list')
  .description('List Slack settings for the current project and user mappings')
  .option('--workspace <name>', 'Filter mappings to a configured Slack workspace')
  .action(async (options, command) => {
    const { handleSlackListCommand } = await import('./commands/slack.js');
    await handleSlackListCommand(options, command).catch(handleCommandError);
  });

program
  .command('validate')
  .description('Validate all plan files for Zod schema errors and unknown keys')
  .option('--dir <directory>', 'Directory to validate (defaults to configured task directory)')
  .option('-v, --verbose', 'Show valid files as well as invalid ones')
  .option('--no-fix', 'Report validation issues without auto-fixing them')
  .action(async (options, command) => {
    const { handleValidateCommand } = await import('./commands/validate.js');
    await handleValidateCommand(options, command).catch(handleCommandError);
  });

const followUpCommand = program
  .command('follow-up')
  .description("Add, complete, and remove a plan's follow-up items");

followUpCommand
  .command('add <planId> <title>')
  .description('Add an open follow-up item to a plan')
  .option('--description <desc>', 'Follow-up item description')
  .option('--review', 'Mark this item as review follow-up work; keeps the structural-review marker')
  .action(async (planIdArg, title, options) => {
    const { handleFollowUpAddCommand } = await import('./commands/follow_up.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleFollowUpAddCommand(
      planId,
      title,
      { description: options.description, review: options.review },
      program.opts()
    ).catch(handleCommandError);
  });

followUpCommand
  .command('done <planId>')
  .description('Mark a follow-up item done by title (exact match or unique prefix)')
  .option('--title <title>', 'Title of the follow-up item to mark done (required)')
  .option('--commit', 'Commit changes to jj/git')
  .action(async (planIdArg, options) => {
    const { handleFollowUpDoneCommand } = await import('./commands/follow_up.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleFollowUpDoneCommand(planId, options, program.opts()).catch(handleCommandError);
  });

followUpCommand
  .command('remove <planId>')
  .description('Remove a follow-up item by title (case-insensitive partial match)')
  .option('--title <title>', 'Title of the follow-up item to remove (required)')
  .action(async (planIdArg, options) => {
    const { handleFollowUpRemoveCommand } = await import('./commands/follow_up.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleFollowUpRemoveCommand(planId, options, program.opts()).catch(handleCommandError);
  });

// Hidden aliases for older prompts and running sessions. They call the same handlers.
program
  .command('add-task <planId>', { hidden: true })
  .description('Alias of `tim follow-up add`')
  .option('--title <title>', 'Follow-up item title')
  .option('--description <desc>', 'Follow-up item description')
  .option('--review-follow-up', 'Mark this item as review follow-up work')
  .action(async (planIdArg, options) => {
    const { handleFollowUpAddCommand } = await import('./commands/follow_up.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleFollowUpAddCommand(
      planId,
      options.title,
      { description: options.description, review: options.reviewFollowUp },
      program.opts()
    ).catch(handleCommandError);
  });

program
  .command('set-task-done <planId>', { hidden: true })
  .description('Alias of `tim follow-up done`')
  .option('--title <title>', 'Title of the follow-up item to mark done')
  .option('--commit', 'Commit changes to jj/git')
  .action(async (planIdArg, options) => {
    const { handleFollowUpDoneCommand } = await import('./commands/follow_up.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleFollowUpDoneCommand(planId, options, program.opts()).catch(handleCommandError);
  });

program
  .command('remove-task <planId>', { hidden: true })
  .description('Alias of `tim follow-up remove`')
  .option('--title <title>', 'Title of the follow-up item to remove')
  .action(async (planIdArg, options) => {
    const { handleFollowUpRemoveCommand } = await import('./commands/follow_up.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleFollowUpRemoveCommand(planId, options, program.opts()).catch(handleCommandError);
  });

program
  .command('mark-complete <planId>')
  .description("Mark the plan's work complete (refuses while follow-up items are open)")
  .option('--commit', 'Commit changes to jj/git')
  .action(async (planIdArg, options, command) => {
    const { handleMarkCompleteCommand } = await import('./commands/mark_complete.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleMarkCompleteCommand(planId, options, command).catch(handleCommandError);
  });

program
  .command('remove <planIds...>')
  .description('Remove one or more plans and clean up references')
  .option('-f, --force', 'Force removal even if other plans depend on this one')
  .action(async (planIdArgs, options, command) => {
    const { handleRemoveCommand } = await import('./commands/remove.js');
    const planIds = planIdArgs.map((planIdArg: string) => parsePlanIdFromCliArg(planIdArg));
    await handleRemoveCommand(planIds, options, command).catch(handleCommandError);
  });

program
  .command('set <planId>')
  .description('Update plan properties like priority, status, note, dependencies, and rmfilter.')
  .option('-p, --priority <level>', 'Set the priority level', (value) => {
    if (!prioritySchema.options.includes(value as any)) {
      throw new Error(`Priority must be one of: ${prioritySchema.options.join(', ')}`);
    }
    return value;
  })
  .option('-s, --status <status>', 'Set the status', (value) => {
    if (!statusSchema.options.includes(value as any)) {
      throw new Error(`Status must be one of: ${statusSchema.options.join(', ')}`);
    }
    return value;
  })
  .option('-d, --depends-on <planIds...>', 'Add plan IDs as dependencies')
  .option('--no-d, --no-depends-on <planIds...>', 'Remove plan IDs from dependencies')
  .option('--parent <planId>', 'Set the parent plan ID')
  .option('--no-parent', 'Remove the parent plan association')
  .option('--discovered-from <planId>', 'Set the plan this was discovered from')
  .option('--no-discovered-from', 'Remove the discoveredFrom association')
  .option(
    '--base-plan <planId>',
    "Stack this plan's branch on another plan's branch. Explicit --base-branch takes precedence when both are set."
  )
  .option('--no-base-plan', 'Remove the basePlan association')
  .option('-i, --issue <urls...>', 'Add issue URLs to the plan')
  .option('--no-i, --no-issue <urls...>', 'Remove issue URLs from the plan')
  .option('--doc <paths...>', 'Add documentation file paths to the plan')
  .option('--no-doc <paths...>', 'Remove documentation file paths from the plan')
  .option('--tag <tags...>', 'Add tags to the plan (repeatable)')
  .option('--no-tag <tags...>', 'Remove tags from the plan')
  .option('--assign <username>', 'Assign the plan to a user')
  .option('--no-assign', 'Remove the assigned user from the plan')
  .option('--epic', 'Mark the plan as an epic')
  .option('--no-epic', 'Mark the plan as not an epic')
  .option('--simple', 'Mark the plan as simple')
  .option('--no-simple', 'Mark the plan as not simple')
  .option('--planned', 'Mark the plan as planned (ready to run without generation)')
  .option('--no-planned', 'Clear the planned mark of the plan')
  .option('--note <text>', 'Replace the note field with the given text')
  .option('--base-branch <branch>', 'Set the base branch for stacked PRs')
  .option('--no-base-branch', 'Remove the base branch and all base tracking fields')
  .option('--base-commit <hash>', 'Set the base commit hash')
  .option('--no-base-commit', 'Remove the base commit')
  .option('--base-change-id <id>', 'Set the JJ base change ID')
  .option('--no-base-change-id', 'Remove the JJ base change ID')
  .option('--details <text>', 'Replace the entire details field with the given text')
  .action(async (planIdArg, options, command) => {
    const { handleSetCommand } = await import('./commands/set.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    const rawArgs = command.rawArgs ?? [];
    const sourceArgs =
      command.parent?.rawArgs && command.parent.rawArgs.length > 0
        ? command.parent.rawArgs
        : rawArgs;
    const hasFlag = (flag: string, alias?: string) =>
      sourceArgs.some(
        (arg: string) =>
          arg === flag || (alias !== undefined && arg === alias) || arg.startsWith(`${flag}=`)
      ) ||
      (alias !== undefined && sourceArgs.some((arg: string) => arg.startsWith(`${alias}=`)));
    const parsedDependsOn = parsePlanIdOption(options.dependsOn);
    const parsedNoDependsOn = parsePlanIdOption(options.noDependsOn);
    const parsedIssue = options.issue;
    const parsedNoIssue = options.noIssue;
    const parsedDoc = options.doc;
    const parsedNoDoc = options.noDoc;
    const parsedTag = options.tag;
    const parsedNoTag = options.noTag;
    const isRemovingDependsOn = hasFlag('--no-depends-on', '--no-d');
    const isRemovingIssue = hasFlag('--no-issue', '--no-i');
    const isRemovingDoc = hasFlag('--no-doc');
    const isRemovingTag = hasFlag('--no-tag');

    if (isRemovingDependsOn) {
      options.noDependsOn = parsedDependsOn ?? parsedNoDependsOn;
      options.dependsOn = undefined;
    } else {
      options.dependsOn = parsedDependsOn;
    }

    if (isRemovingIssue) {
      options.noIssue = parsedIssue ?? parsedNoIssue;
      options.issue = undefined;
    } else {
      options.noIssue = parsedNoIssue;
    }

    if (isRemovingDoc) {
      options.noDoc = parsedDoc ?? parsedNoDoc;
      options.doc = undefined;
    } else {
      options.noDoc = parsedNoDoc;
    }

    if (isRemovingTag) {
      options.noTag = parsedTag ?? parsedNoTag;
      options.tag = undefined;
    } else {
      options.noTag = parsedNoTag;
    }

    if (options.basePlan === false) {
      options.noBasePlan = true;
      options.basePlan = undefined;
    } else {
      options.basePlan = parsePlanIdOption(options.basePlan);
    }
    options.parent = parsePlanIdOption(options.parent);
    options.discoveredFrom = parsePlanIdOption(options.discoveredFrom);
    if (options.baseBranch === false) {
      options.noBaseBranch = true;
      options.baseBranch = undefined;
    }
    if (options.baseCommit === false) {
      options.noBaseCommit = true;
      options.baseCommit = undefined;
    }
    if (options.baseChangeId === false) {
      options.noBaseChangeId = true;
      options.baseChangeId = undefined;
    }
    await handleSetCommand(planId, options, command.parent.opts()).catch(handleCommandError);
  });

addReviewCommandOptions(
  program
    .command('review [planId]')
    .description(
      'Analyze code changes on current branch against plan requirements using reviewer agent. If no plan is specified, automatically selects the oldest plan that exists only on this branch.'
    )
    .option('--current', 'Review the current worktree without requiring a plan')
    .option('--branch <branch>', 'Review an explicit branch without requiring a plan')
    .option('--pr <pr-url-or-number>', 'Review an explicit pull request without requiring a plan')
).action(async (planIdArg, options, command) => {
  const { handleReviewCommand } = await import('./commands/review.js');
  const planId = parseOptionalPlanIdFromCliArg(planIdArg);
  await runWithCommandTunnelAdapter(async () => {
    await handleReviewCommand(planId, options, command);
  }).catch(handleCommandError);
});

const reviewIssuesCommand = program
  .command('review-issues')
  .description("List, clear, reject, fix, and resolve a plan's saved review issues");

reviewIssuesCommand
  .command('list <planId>')
  .description("List a plan's saved unresolved review issues")
  .option('--json', 'Print saved review issues as JSON')
  .action(async (planIdArg, options, command) => {
    const planId = parsePlanIdFromCliArg(planIdArg);
    await runWithCommandTunnelAdapter(async () => {
      const { handleReviewIssuesListCommand } = await import('./commands/review.js');
      await handleReviewIssuesListCommand(planId, options, command.parent);
    }).catch(handleCommandError);
  });

reviewIssuesCommand
  .command('resolve <planId> [issueIndexes...]')
  .description('Mark saved plan review issues resolved by removing them from the saved issue queue')
  .option('--all', 'Resolve all saved review issues')
  .action(async (planIdArg, issueIndexes, options, command) => {
    const planId = parsePlanIdFromCliArg(planIdArg);
    await runWithCommandTunnelAdapter(async () => {
      const { handleReviewIssuesResolveCommand } = await import('./commands/review.js');
      await handleReviewIssuesResolveCommand(planId, issueIndexes, options, command.parent);
    }).catch(handleCommandError);
  });

reviewIssuesCommand
  .command('reject <planId>')
  .description('Record a disposition for a saved or newly supplied review issue')
  .requiredOption('--reason <reason>', 'Why this review issue has this disposition')
  .option('--state <state>', 'Disposition: rejected (default) or non-blocking')
  .option('--from-review <path>', 'Read the issue from a structured review output JSON file')
  .option('--issue <index>', 'One-based issue index in --from-review output')
  .option('--file <path>', 'File path for an explicitly supplied review issue')
  .option('--line <line>', 'Line or line range for an explicitly supplied review issue')
  .option('--content <content>', 'Content for an explicitly supplied review issue')
  .option('--severity <severity>', 'Severity for an explicitly supplied review issue')
  .option('--category <category>', 'Category for an explicitly supplied review issue')
  .option('--suggestion <suggestion>', 'Suggested fix for an explicitly supplied review issue')
  .action(async (planIdArg, options, command) => {
    const planId = parsePlanIdFromCliArg(planIdArg);
    await runWithCommandTunnelAdapter(async () => {
      const { handleReviewIssuesRejectCommand } = await import('./commands/review.js');
      await handleReviewIssuesRejectCommand(planId, options, command.parent);
    }).catch(handleCommandError);
  });

reviewIssuesCommand
  .command('clear <planId>')
  .description("Clear a plan's open saved review issues")
  .option('--all', 'Clear rejected and non-blocking review issues too')
  .action(async (planIdArg, options, command) => {
    const planId = parsePlanIdFromCliArg(planIdArg);
    await runWithCommandTunnelAdapter(async () => {
      const { handleReviewIssuesClearCommand } = await import('./commands/review.js');
      await handleReviewIssuesClearCommand(planId, options, command.parent);
    }).catch(handleCommandError);
  });

const reviewGuideCommand = program
  .command('review-guide')
  .description('Generate, list, and manage stored review guides');

reviewGuideCommand
  .command('generate <planId>')
  .description('Generate a stored review guide for a plan without requiring a PR')
  .option('-x, --executor <name>', 'Run with a single executor (claude-code or codex-cli)')
  .option('-m, --model <model>', 'Model override for executors')
  .option('-w, --workspace <name>', 'Use a specific workspace')
  .option('--aw, --auto-workspace', 'Auto-select or create a workspace')
  .option('--terminal-input', 'Enable terminal input')
  .option('--no-terminal-input', 'Disable terminal input')
  .option('--non-interactive', 'No user prompts')
  .option('--guide-only', 'Only generate the review guide; skip issue generation prompts')
  .option('--verbose', 'Verbose output')
  .action(async (planIdArg, options, command) => {
    const planId = parsePlanIdFromCliArg(planIdArg);
    await runWithCommandTunnelAdapter(async () => {
      const { handlePlanReviewGuideCommand } = await import('./commands/review_plan.js');
      await handlePlanReviewGuideCommand(planId, options, command);
    }).catch(handleCommandError);
  });

reviewGuideCommand
  .command('list-issues <target>')
  .description('List unresolved issues on the latest review guide for a plan ID, branch, or PR URL')
  .option('--all', 'Include resolved issues')
  .action(async (target, options) => {
    await runWithCommandTunnelAdapter(async () => {
      const { handleReviewGuideListIssuesCommand } =
        await import('./commands/review_guide_manage.js');
      await handleReviewGuideListIssuesCommand(target, options);
    }).catch(handleCommandError);
  });

reviewGuideCommand
  .command('diffview [target]')
  .description(
    'Write diffview-compatible review-guide.json for a plan ID, branch, or PR URL (defaults to current branch)'
  )
  .option('-o, --output <path>', 'Write the JSON to this path instead of ./review-guide.json')
  .action(async (target, options) => {
    await runWithCommandTunnelAdapter(async () => {
      const { handleReviewGuideDiffviewCommand } =
        await import('./commands/review_guide_diffview_command.js');
      await handleReviewGuideDiffviewCommand(target, options);
    }).catch(handleCommandError);
  });

reviewGuideCommand
  .command('resolve-issue <issueId> [target]')
  .description(
    'Mark a review-guide issue resolved, optionally scoped to a plan ID, branch, or PR URL'
  )
  .option('--unresolved', 'Mark the issue unresolved instead')
  .action(async (issueId, target, options) => {
    await runWithCommandTunnelAdapter(async () => {
      const { handleReviewGuideResolveIssueCommand } =
        await import('./commands/review_guide_manage.js');
      await handleReviewGuideResolveIssueCommand(issueId, target, options);
    }).catch(handleCommandError);
  });

const shepherdBotCommand = program
  .command('shepherd-bot')
  .description('PR shepherd bot commands (normally started by the web server)');

shepherdBotCommand
  .command('run <runId>')
  .description('Run one queued shepherd bot batch')
  .action(async (runId, _options, command) => {
    const { handleShepherdBotRunCommand } = await import('./commands/shepherd_bot.js');
    await handleShepherdBotRunCommand(runId, command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

const triageBotCommand = program
  .command('triage-bot')
  .description('Issue triage bot commands (normally started by the web server)');

triageBotCommand
  .command('run <runId>')
  .description('Run one triage bot pass that ranks open issues and plans')
  .action(async (runId, _options, command) => {
    const { handleTriageBotRunCommand } = await import('./commands/triage_bot.js');
    await handleTriageBotRunCommand(runId, command.parent.parent.opts()).catch(handleCommandError);
  });

triageBotCommand
  .command('prompt')
  .description(
    'Print the prompt that a triage bot run would use now (debug; fetches items, starts no agent)'
  )
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .action(async (options, command) => {
    const { handleTriageBotPromptCommand } = await import('./commands/triage_bot.js');
    await handleTriageBotPromptCommand(options, command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

const correctCommand = program
  .command('correct')
  .description('Find mistakes that repeat in the review findings of a project');

correctCommand
  .command('run')
  .description(
    'Find the mistakes that repeat in different PRs, and report them with proposed preventions'
  )
  .option('--since <time>', 'Start of the range: an age such as 30d, 2w, or 12h, or a date', '30d')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .option(
    '--author <login>',
    'Include the PRs of this author. Can be repeated. "all" includes every author (default: correct.authors, then githubUsername)',
    (value: string, previous: string[] | undefined): string[] => [...(previous ?? []), value]
  )
  .option('--limit <n>', 'Maximum number of new proposals', '10')
  .option('--json', 'Print only the report data on stdout, as JSON')
  .option('--collect-only', 'Store the findings and print their counts, without a model call')
  .addOption(new Option('--run-id <id>', 'Use this run (for the web server)').hideHelp())
  .action(async (options, command) => {
    const { handleCorrectRunCommand } = await import('./commands/correct.js');
    await handleCorrectRunCommand(options, command.parent.parent.opts()).catch(handleCommandError);
  });

correctCommand
  .command('list')
  .description('List the mistake classes that wait for a decision')
  .option(
    '--all',
    'Include accepted, rejected, and completed classes, and classes that occur in one PR'
  )
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .option('--json', 'Output as structured JSON')
  .action(async (options, command) => {
    const { handleCorrectListCommand } = await import('./commands/correct.js');
    await handleCorrectListCommand(options, command.parent.parent.opts()).catch(handleCommandError);
  });

correctCommand
  .command('show <classId>')
  .description('Show a mistake class with all its findings and its proposal')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .option('--json', 'Output as structured JSON')
  .action(async (classId, options, command) => {
    const { handleCorrectShowCommand } = await import('./commands/correct.js');
    await handleCorrectShowCommand(classId, options, command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

correctCommand
  .command('report [runId]')
  .description('Print a stored report (default: the latest one)')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .option('--json', 'Output as structured JSON')
  .action(async (runId, options) => {
    const { handleCorrectReportCommand } = await import('./commands/correct.js');
    await handleCorrectReportCommand(runId, options).catch(handleCommandError);
  });

correctCommand
  .command('accept <classId>')
  .description('Accept a mistake class, and create a plan that prevents the mistake')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .option('--context <text>', 'Where the rule applies. It has priority over the proposal')
  .addOption(
    new Option(
      '--as <type>',
      'Add a check (mistake), change the reviewer instructions (review-rule), or both. Required for a class that needs a decision (default: the kind of the class)'
    ).choices(['mistake', 'review-rule', 'both'])
  )
  .action(async (classId, options, command) => {
    const { handleCorrectAcceptCommand } = await import('./commands/correct.js');
    await handleCorrectAcceptCommand(classId, options, command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

correctCommand
  .command('reject <classId>')
  .description('Reject a mistake class, and hide it until there is new evidence from two PRs')
  .requiredOption('--reason <text>', 'Why you do not want this class')
  .option('--permanent', 'Never show the class again, also with new evidence')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .action(async (classId, options, command) => {
    const { handleCorrectRejectCommand } = await import('./commands/correct.js');
    await handleCorrectRejectCommand(classId, options, command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

correctCommand
  .command('context <classId> <text>')
  .description('Store where a mistake class applies, without a decision. An empty text removes it')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .action(async (classId, text, options, command) => {
    const { handleCorrectContextCommand } = await import('./commands/correct.js');
    await handleCorrectContextCommand(classId, text, options, command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

correctCommand
  .command('complete <classId>')
  .description('Record that a check for a mistake class exists, when it was added without its plan')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .action(async (classId, options, command) => {
    const { handleCorrectCompleteCommand } = await import('./commands/correct.js');
    await handleCorrectCompleteCommand(classId, options, command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

correctCommand
  .command('review')
  .description('Go through the classes of the latest report with an agent')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .action(async (options, command) => {
    const { handleCorrectReviewCommand } = await import('./commands/correct.js');
    await handleCorrectReviewCommand(options, command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

const boardflowInboxCommand = program
  .command('boardflow-inbox')
  .description('Boardflow inbox commands (normally started by the web server)');

boardflowInboxCommand
  .command('prepare <threadId>')
  .description('Read a Boardflow inbox thread, research the repository, and draft a reply')
  .action(async (threadId, _options, command) => {
    const { handleBoardflowInboxPrepareCommand } = await import('./commands/boardflow_inbox.js');
    await handleBoardflowInboxPrepareCommand(threadId, command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

const boardflowKbCommand = program
  .command('boardflow-kb')
  .description('Boardflow knowledge base commands (normally started by the web server)');

boardflowKbCommand
  .command('run <runId>')
  .description('Run the agent that handles the Boardflow KB integration queue')
  .action(async (runId, _options, command) => {
    const { handleBoardflowKbRunCommand } = await import('./commands/boardflow_kb.js');
    await handleBoardflowKbRunCommand(runId, command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

boardflowKbCommand
  .command('run-pending')
  .description('Fetch the pending Boardflow KB items and run the agent')
  .action(async (_options, command) => {
    const { handleBoardflowKbRunPendingCommand } = await import('./commands/boardflow_kb.js');
    await handleBoardflowKbRunPendingCommand(command.parent.parent.opts()).catch(
      handleCommandError
    );
  });

const scheduledTaskCommand = program
  .command('scheduled-task')
  .description('Run agent prompts of a project on a schedule (needs an active web server)');

/** Add the options that `add` and `set` have in common. */
function addScheduledTaskSettingsOptions(command: Command): Command {
  return command
    .option('--prompt <text>', 'The instructions for the agent')
    .option('--prompt-file <path>', 'Read the prompt from a file')
    .option('--schema <json>', 'JSON Schema for the custom data of the result')
    .option('--schema-file <path>', 'Read the JSON Schema from a file')
    .option(
      '--proposals <types>',
      `Proposal types that the agent can use, with commas between them: ${PROPOSAL_TYPES.join(', ')}`
    )
    .option('--notify-when-empty', 'Make an inbox item also when there is nothing to report')
    .option('--result-command <command>', 'Shell command that receives the result')
    .option('--result-command-mode <mode>', 'When the result command starts: automatic or manual')
    .option('--executor <name>', 'claude-code or codex-cli')
    .option('--model <model>', 'Model of the executor')
    .option('--project <id>', 'Project ID (default: the project of the current repository)');
}

addScheduledTaskSettingsOptions(
  scheduledTaskCommand
    .command('add')
    .description('Create a scheduled task')
    .option('--name <name>', 'Name of the scheduled task (generated from the prompt if omitted)')
    .requiredOption('--cron <expression>', 'Cron schedule with 5 fields, or a name such as @daily')
    .option('--timezone <zone>', 'Time zone of the schedule (default: the one of the system)')
    .option('--disabled', 'Create it without a next run')
).action(async (options) => {
  const { handleScheduledTaskAddCommand } = await import('./commands/scheduled_task.js');
  await handleScheduledTaskAddCommand(options).catch(handleCommandError);
});

addScheduledTaskSettingsOptions(
  scheduledTaskCommand
    .command('set <scheduledTaskId>')
    .description('Change the given settings of a scheduled task')
    .option('--name <name>', 'Name of the scheduled task')
    .option('--cron <expression>', 'Cron schedule with 5 fields, or a name such as @daily')
    .option('--timezone <zone>', 'Time zone of the schedule')
)
  .option('--no-schema', 'Remove the JSON Schema')
  .option('--no-proposals', 'Permit no proposals')
  .option('--no-notify-when-empty', 'Make no inbox item when there is nothing to report')
  .option('--no-result-command', 'Remove the result command')
  .option('--no-model', 'Use the default model of the executor')
  .action(async (scheduledTaskId, options) => {
    const { handleScheduledTaskSetCommand } = await import('./commands/scheduled_task.js');
    await handleScheduledTaskSetCommand(scheduledTaskId, options).catch(handleCommandError);
  });

scheduledTaskCommand
  .command('list')
  .description('List the scheduled tasks of a project')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .option('--json', 'Output as structured JSON')
  .action(async (options) => {
    const { handleScheduledTaskListCommand } = await import('./commands/scheduled_task.js');
    await handleScheduledTaskListCommand(options).catch(handleCommandError);
  });

scheduledTaskCommand
  .command('show <scheduledTaskId>')
  .description('Show the settings and the latest runs of a scheduled task')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .option('--json', 'Output as structured JSON')
  .action(async (scheduledTaskId, options) => {
    const { handleScheduledTaskShowCommand } = await import('./commands/scheduled_task.js');
    await handleScheduledTaskShowCommand(scheduledTaskId, options).catch(handleCommandError);
  });

for (const enabled of [true, false]) {
  scheduledTaskCommand
    .command(`${enabled ? 'enable' : 'disable'} <scheduledTaskId>`)
    .description(enabled ? 'Turn a scheduled task on' : 'Turn a scheduled task off')
    .option('--project <id>', 'Project ID (default: the project of the current repository)')
    .action(async (scheduledTaskId, options) => {
      const { handleScheduledTaskEnabledCommand } = await import('./commands/scheduled_task.js');
      await handleScheduledTaskEnabledCommand(scheduledTaskId, enabled, options).catch(
        handleCommandError
      );
    });
}

scheduledTaskCommand
  .command('remove <scheduledTaskId>')
  .description('Delete a scheduled task with its runs and its proposals')
  .option('-y, --yes', 'Do not ask for a confirmation')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .action(async (scheduledTaskId, options) => {
    const { handleScheduledTaskRemoveCommand } = await import('./commands/scheduled_task.js');
    await handleScheduledTaskRemoveCommand(scheduledTaskId, options).catch(handleCommandError);
  });

scheduledTaskCommand
  .command('run <scheduledTaskId>')
  .description('Run a scheduled task now, also when it is disabled')
  .option('--project <id>', 'Project ID (default: the project of the current repository)')
  .addOption(new Option('--run-id <id>', 'Use this run (for the web server)').hideHelp())
  .action(async (scheduledTaskId, options, command) => {
    const { handleScheduledTaskRunCommand } = await import('./commands/scheduled_task.js');
    await handleScheduledTaskRunCommand(
      scheduledTaskId,
      options,
      command.parent.parent.opts()
    ).catch(handleCommandError);
  });

const scheduledTaskProposalsCommand = scheduledTaskCommand
  .command('proposals')
  .description('Show and decide on the proposals of scheduled tasks');

/** Add a subcommand of `proposals`, with the option that all of them have. */
function addProposalCommand(name: string, description: string, isDefault = false): Command {
  return scheduledTaskProposalsCommand
    .command(name, { isDefault })
    .description(description)
    .option('--project <id>', 'Project ID (default: the project of the current repository)');
}

addProposalCommand('list', 'List the undecided proposals of a project', true)
  .option('--json', 'Output as structured JSON')
  .action(async (options) => {
    const { handleScheduledTaskProposalListCommand } = await import('./commands/scheduled_task.js');
    await handleScheduledTaskProposalListCommand(options).catch(handleCommandError);
  });

addProposalCommand('show <proposalId>', 'Show one proposal with its current payload')
  .option('--json', 'Output as structured JSON')
  .action(async (proposalId, options) => {
    const { handleScheduledTaskProposalShowCommand } = await import('./commands/scheduled_task.js');
    await handleScheduledTaskProposalShowCommand(proposalId, options).catch(handleCommandError);
  });

addProposalCommand('edit <proposalId>', 'Replace the payload of a pending proposal')
  .option('--payload <json>', 'The new payload')
  .option('--payload-file <path>', 'Read the new payload from a file')
  .action(async (proposalId, options) => {
    const { handleScheduledTaskProposalEditCommand } = await import('./commands/scheduled_task.js');
    await handleScheduledTaskProposalEditCommand(proposalId, options).catch(handleCommandError);
  });

addProposalCommand('apply <proposalId>', 'Do the action of a proposal (only on a remote host)')
  .option('--executor <name>', 'For a chat: claude-code (default) or codex-cli')
  .option('--model <model>', 'For a chat: the model')
  .option('--start <action>', 'For a plan: none (default), generate, or agent')
  .action(async (proposalId, options) => {
    const { handleScheduledTaskProposalApplyCommand } =
      await import('./commands/scheduled_task.js');
    await handleScheduledTaskProposalApplyCommand(proposalId, options).catch(handleCommandError);
  });

addProposalCommand('dismiss <proposalId>', 'Dismiss a pending proposal').action(
  async (proposalId, options) => {
    const { handleScheduledTaskProposalDismissCommand } =
      await import('./commands/scheduled_task.js');
    await handleScheduledTaskProposalDismissCommand(proposalId, options).catch(handleCommandError);
  }
);

// `tim runner` starts this for a run on its host.
scheduledTaskCommand
  .command('agent-run', { hidden: true })
  .requiredOption('--spec-file <file>', 'The launch spec from the server')
  .requiredOption('--output <file>', 'Where to write how the agent ended')
  .action(async (options) => {
    const { handleScheduledTaskAgentRunCommand } = await import('./commands/scheduled_task_run.js');
    await handleScheduledTaskAgentRunCommand(options).catch(handleCommandError);
  });

const prCommand = program.command('pr').description('GitHub PR commands');

prCommand
  .command('status [planId]')
  .description('Fetch and display GitHub PR status for a plan')
  .option('--force-refresh', 'Bypass webhooks and fetch directly from GitHub API')
  .action(async (planIdArg, options, command) => {
    const { handlePrStatusCommand } = await import('./commands/pr.js');
    const planId = parseOptionalPlanIdFromCliArg(planIdArg);
    await handlePrStatusCommand(planId, options, command).catch(handleCommandError);
  });

prCommand
  .command('refresh [projectId|all]')
  .description('Fetch all open GitHub PR statuses for a project or all projects')
  .action(async (target, _options, command) => {
    const { handlePrRefreshCommand } = await import('./commands/pr.js');
    await handlePrRefreshCommand(target, command).catch(handleCommandError);
  });

prCommand
  .command('link <planId> [prUrlOrBranch]')
  .description('Link a GitHub PR to a plan (accepts PR URL, branch name, or auto-detects)')
  .action(async (planIdArg, prUrl, options, command) => {
    const { handlePrLinkCommand } = await import('./commands/pr.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handlePrLinkCommand(planId, prUrl, options, command).catch(handleCommandError);
  });

prCommand
  .command('unlink <planId> <prUrl>')
  .description('Unlink a GitHub PR from a plan ')
  .action(async (planIdArg, prUrl, options, command) => {
    const { handlePrUnlinkCommand } = await import('./commands/pr.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handlePrUnlinkCommand(planId, prUrl, options, command).catch(handleCommandError);
  });

prCommand
  .command('comment <pr> <body...>')
  .description('Add a standalone comment to a GitHub PR')
  .action(async (pr, body) => {
    const { handlePrCommentCommand } = await import('./commands/pr.js');
    await handlePrCommentCommand(pr, body.join(' ')).catch(handleCommandError);
  });

prCommand
  .command('resolve <threadId>')
  .description('Resolve a GitHub PR review thread')
  .action(async (threadId) => {
    const { handlePrResolveCommand } = await import('./commands/pr.js');
    await handlePrResolveCommand(threadId).catch(handleCommandError);
  });

prCommand
  .command('create <planId>')
  .description('Create or update a draft PR for a plan using an AI agent')
  .option('-x, --executor <name>', 'The executor to use')
  .option('-m, --model <model>', 'Model override (default: smallTasks.model)')
  .option('--aw, --auto-workspace', 'Auto-select or create a workspace')
  .option('-w, --workspace <name>', 'Use a specific workspace')
  .option('--no-terminal-input', 'Disable terminal input')
  .option('--non-interactive', 'No user prompts')
  .action(async (planIdArg, options, command) => {
    const { handleCreatePrCommand } = await import('./commands/create_pr.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleCreatePrCommand(planId, options, command).catch(handleCommandError);
  });

prCommand
  .command('split <planIdOrBranch>')
  .alias('stack')
  .description('Split a pull request into a stack (accepts a plan ID or branch name)')
  .option('--aw, --auto-workspace', 'Auto-select or create a workspace')
  .option('-w, --workspace <name>', 'Use a specific workspace')
  .option('--base <branch>', 'Override the PR stack base branch')
  .option('--no-terminal-input', 'Disable terminal input')
  .option('--non-interactive', 'No user prompts')
  .action(async (planIdOrBranch, options, command) => {
    const { handlePrStackCommand } = await import('./commands/stack_pr.js');
    await handlePrStackCommand(planIdOrBranch, options, command).catch(handleCommandError);
  });

prCommand
  .command('upload-artifacts <planId>')
  .description('Upload plan artifacts to the linked GitHub PR comment')
  .option('--aw, --auto-workspace', 'Accepted for UI compatibility; no workspace checkout is used')
  .option('--no-terminal-input', 'Disable terminal input')
  .option('--pr <urlOrNumber>', 'Upload artifacts to a specific PR URL or number')
  .action(async (planIdArg, options, command) => {
    const { handleUploadArtifactsCommand } = await import('./commands/upload_artifacts.js');
    await handleUploadArtifactsCommand(planIdArg, options, command).catch(handleCommandError);
  });

prCommand
  .command('fix [planIdOrPr]')
  .description(
    'Fix unresolved PR review threads using an AI agent. Without unresolved threads, address changes that a reviewer still requests.'
  )
  .option('--pr <pr-url-or-number>', 'Fix unresolved review threads for a PR without a plan')
  .option('--stack', 'Fix review feedback across the entire open PR stack')
  .option('--plan <planId>', 'Fix unresolved review threads for a plan-linked PR')
  .option('--current', 'Unsupported for pr fix; use tim review --current')
  .option('--branch <branch>', 'Unsupported for pr fix; use tim review --branch')
  .addOption(
    new Option('-x, --executor <name>', 'The executor to use').choices(['claude-code', 'codex-cli'])
  )
  .option('-m, --model <model>', 'Model override')
  .addOption(
    new Option('--effort <level>', 'Reasoning effort override').choices([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  )
  .option('--aw, --auto-workspace', 'Auto-select or create a workspace')
  .option('-w, --workspace <name>', 'Use a specific workspace')
  .option('--nw, --new-workspace', 'Create a new workspace instead of reusing an existing one')
  .option('--no-workspace-sync', 'Disable automatic workspace round-trip sync')
  .option('--non-interactive', 'No user prompts')
  .option('--no-terminal-input', 'Disable terminal input')
  .addOption(
    new Option(
      '--unattended',
      'Handle the clear items, record the items that need a decision, and end without user input'
    ).hideHelp()
  )
  .action(async (planIdOrPr, options, command) => {
    const { handlePrFixCommand } = await import('./commands/pr.js');
    await handlePrFixCommand(planIdOrPr, options, command).catch(handleCommandError);
  });

prCommand
  .command('decide [pr]')
  .description(
    'Decide the open review items of a PR and of the PRs below it in its stack, and apply the decisions with an AI agent. Without an argument, use the PR of the current branch.'
  )
  .addOption(
    new Option('-x, --executor <name>', 'The executor to use').choices(['claude-code', 'codex-cli'])
  )
  .option('-m, --model <model>', 'Model override')
  .addOption(
    new Option('--effort <level>', 'Reasoning effort override').choices([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  )
  .option(
    '--message <text>',
    'Your decisions or instructions. The agent applies the items that the text decides without a question'
  )
  .addOption(
    new Option(
      '--item-ids <ids>',
      'Comma-separated database IDs of the items, in the order of the numbers in --message'
    )
      .argParser((value) =>
        value.split(',').map((id) => {
          if (!/^[1-9]\d*$/.test(id)) {
            throw new InvalidArgumentError('Give positive integers with commas between them.');
          }
          return Number(id);
        })
      )
      .hideHelp()
  )
  .addOption(
    new Option(
      '--item-refs <json>',
      'Like --item-ids, for items of a different machine: an array of {prNumber, sourceKey, itemNumber}'
    )
      .argParser((value) => {
        try {
          return z.array(prFixItemRefSchema).parse(JSON.parse(value));
        } catch (err) {
          throw new InvalidArgumentError((err as Error).message);
        }
      })
      .hideHelp()
  )
  .option('--aw, --auto-workspace', 'Auto-select or create a workspace')
  .option('-w, --workspace <name>', 'Use a specific workspace')
  .option('--nw, --new-workspace', 'Create a new workspace instead of reusing an existing one')
  .option('--no-workspace-sync', 'Disable automatic workspace round-trip sync')
  .option('--no-terminal-input', 'Disable terminal input')
  .action(async (pr, options, command) => {
    const { handlePrDecideCommand } = await import('./commands/pr_decide.js');
    await handlePrDecideCommand(pr, options, command).catch(handleCommandError);
  });

prCommand
  .command('prepare [pr]')
  .description(
    'Queue preparation for an open draft PR by URL or number. Defaults to the current branch.'
  )
  .action(async (pr, _options, command) => {
    const { handlePrPrepareCommand } = await import('./commands/pr.js');
    await handlePrPrepareCommand(pr, command).catch(handleCommandError);
  });

prCommand
  .command('draft-prep-stats')
  .description('Show how long draft PRs take from the agent run to prepared, ready, and merged')
  .action(async () => {
    const { handlePrDraftPrepStatsCommand } = await import('./commands/pr_draft_prep_stats.js');
    try {
      handlePrDraftPrepStatsCommand();
    } catch (err) {
      handleCommandError(err);
    }
  });

prCommand
  .command('record-fix-items <pr>', { hidden: true })
  .description('Store the review items that a PR fix session handled')
  .requiredOption('--input <file>', 'JSON file with the items')
  .option(
    '--update-items',
    'Replace only the items with the same source key and number, and keep the other items'
  )
  .option('--job-id <id>', 'Job of the session that handled the items', (value: string) =>
    Number(value)
  )
  .action(async (pr, options) => {
    const { handlePrRecordFixItemsCommand } = await import('./commands/pr_fix_items.js');
    await handlePrRecordFixItemsCommand(pr, options).catch(handleCommandError);
  });

prCommand
  .command('fix-ci [planIdOrPr]')
  .description('Diagnose and fix failing CI checks using an AI agent')
  .option('--pr <pr-url-or-number>', 'Fix failing CI checks for a PR without a plan')
  .option('--plan <planId>', 'Fix failing CI checks for a plan-linked PR')
  .option('--current', 'Unsupported for pr fix-ci; use tim review --current')
  .option('--branch <branch>', 'Unsupported for pr fix-ci; use tim review --branch')
  .addOption(
    new Option('-x, --executor <name>', 'The executor to use').choices(['claude-code', 'codex-cli'])
  )
  .option('-m, --model <model>', 'Model override')
  .addOption(
    new Option('--effort <level>', 'Reasoning effort override').choices([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  )
  .option('--aw, --auto-workspace', 'Auto-select or create a workspace')
  .option('-w, --workspace <name>', 'Use a specific workspace')
  .option('--nw, --new-workspace', 'Create a new workspace instead of reusing an existing one')
  .option('--no-workspace-sync', 'Disable automatic workspace round-trip sync')
  .option('--non-interactive', 'No user prompts')
  .option('--no-terminal-input', 'Disable terminal input')
  .action(async (planIdOrPr, options, command) => {
    const { handleCiFixCommand } = await import('./commands/ci_fix.js');
    await handleCiFixCommand(planIdOrPr, options, command).catch(handleCommandError);
  });

prCommand
  .command('rebase [planIdOrPr]')
  .description('Rebase a PR onto its base branch and resolve conflicts using an AI agent')
  .option('--pr <pr-url-or-number>', 'Rebase a PR without a plan')
  .option('--plan <planId>', 'Rebase a plan-linked PR')
  .option('--current', 'Unsupported for pr rebase; use tim rebase --current')
  .option('--branch <branch>', 'Unsupported for pr rebase')
  .addOption(
    new Option('-x, --executor <name>', 'The executor to use').choices(['claude-code', 'codex-cli'])
  )
  .option('-m, --model <model>', 'Model override')
  .addOption(
    new Option('--effort <level>', 'Reasoning effort override').choices([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  )
  .option('--aw, --auto-workspace', 'Auto-select or create a workspace')
  .option('-w, --workspace <name>', 'Use a specific workspace')
  .option('--nw, --new-workspace', 'Create a new workspace instead of reusing an existing one')
  .option('--no-workspace-sync', 'Disable automatic workspace round-trip sync')
  .option('--non-interactive', 'No user prompts')
  .option('--no-terminal-input', 'Disable terminal input')
  .action(async (planIdOrPr, options, command) => {
    const { handlePrRebaseCommand } = await import('./commands/pr_rebase.js');
    await handlePrRebaseCommand(planIdOrPr, options, command).catch(handleCommandError);
  });

const prReviewGuideCommand = prCommand
  .command('review-guide [pr-url-or-number]')
  .description('Run standalone AI review on any PR')
  .option('--plan <id>', 'Resolve PR from a plan-linked pull request')
  .option('-x, --executor <name>', 'Run with a single executor (claude-code or codex-cli)')
  .option('--aw, --auto-workspace', 'Auto-select or create a workspace')
  .option('-m, --model <model>', 'Model override for executors')
  .option('--no-terminal-input', 'Disable terminal input')
  .option('--non-interactive', 'No user prompts')
  .option('--guide-only', 'Only generate the review guide; skip issue generation prompts')
  .option('--verbose', 'Verbose output')
  .action(async (prUrlOrNumber, options, command) => {
    if (options.plan !== undefined) {
      options.plan = parsePlanIdFromCliArg(options.plan);
    }
    await runWithCommandTunnelAdapter(async () => {
      const { handleReviewGuideCommand } = await import('./commands/review_pr.js');
      await handleReviewGuideCommand(prUrlOrNumber, options, command);
    }).catch(handleCommandError);
  });

prReviewGuideCommand
  .command('materialize <pr-url-or-number>')
  .description('Materialize the latest stored standalone PR review into .tim/reviews/')
  .action(async (prUrlOrNumber, options, command) => {
    await runWithCommandTunnelAdapter(async () => {
      const { handleMaterializeCommand } = await import('./commands/review_pr.js');
      await handleMaterializeCommand(prUrlOrNumber, options, command);
    }).catch(handleCommandError);
  });

const prReviewGuideCommentCommand = prCommand
  .command('review-guide-comment')
  .description('Generate a concise review guide and post it as a comment on the PR')
  .argument('[pr-url-or-number]', 'PR URL or number')
  .option('-x, --executor <name>', 'Executor to use (claude-code or codex-cli; default codex-cli)')
  .option('-m, --model <model>', 'Model override for the executor')
  .option('--aw, --auto-workspace', 'Auto-select or create a workspace')
  .option('--force', 'Update an existing review-guide comment, or post one if none exists')
  .option('--dry-run', 'Generate and print the guide comment without posting it')
  .option(
    '--post-review',
    'Also generate review issues and post them as a review (default: project setting)'
  )
  .option('--no-post-review', 'Do not post a review, even if the project setting enables it')
  .option(
    '--review-only',
    'Post only a new automatic review; do not post, check for, or edit the guide comment'
  )
  .addOption(
    new Option(
      '--trigger-comment-id <id>',
      'PR comment that requested the review; it gets reactions for progress and failure'
    )
      .argParser((value: string) => Number(value))
      .hideHelp()
  )
  .addOption(
    new Option(
      '--trigger-label <name>',
      'PR label that requested the review; it is removed when the review is posted'
    ).hideHelp()
  )
  .addOption(
    new Option('--run-id <id>', 'Run record that the process that started this command made')
      .argParser((value: string) => Number(value))
      .hideHelp()
  )
  .option('--no-terminal-input', 'Disable terminal input')
  .option('--non-interactive', 'No user prompts')
  .option('--verbose', 'Verbose output')
  .action(async (prUrlOrNumber, options, command) => {
    await runWithCommandTunnelAdapter(async () => {
      const { handlePrReviewGuideCommentCommand } =
        await import('./commands/review_guide_comment.js');
      await handlePrReviewGuideCommentCommand(prUrlOrNumber, options, command);
    }).catch(handleCommandError);
  });

prCommand
  .command('draft-review', { hidden: true })
  .description('Generate the review of a draft preparation and send it to the tim server')
  .argument('<pr-url>', 'PR URL')
  .option('--guide', 'Generate the guide comment')
  .option('--review', 'Generate the review')
  .option('--aw, --auto-workspace', 'Auto-select or create a workspace')
  .option('--no-terminal-input', 'Disable terminal input')
  .action(async (prUrl, options, command) => {
    await runWithCommandTunnelAdapter(async () => {
      const { handlePrDraftReviewCommand } = await import('./commands/pr_draft_review.js');
      await handlePrDraftReviewCommand(prUrl, options, command);
    }).catch(handleCommandError);
  });

prReviewGuideCommentCommand
  .command('enable')
  .description('Enable automatic PR review-guide comments for the current project')
  .option('--review', 'Also generate review issues and post them as a review')
  .option('--no-review', 'Post only the guide comment, without a review')
  .action(async (options, command) => {
    const { handlePrReviewGuideCommentEnableCommand } =
      await import('./commands/review_guide_comment.js');
    await handlePrReviewGuideCommentEnableCommand(options, command).catch(handleCommandError);
  });

prReviewGuideCommentCommand
  .command('disable')
  .description('Disable automatic PR review-guide comments for the current project')
  .action(async (options, command) => {
    const { handlePrReviewGuideCommentDisableCommand } =
      await import('./commands/review_guide_comment.js');
    await handlePrReviewGuideCommentDisableCommand(options, command).catch(handleCommandError);
  });

prReviewGuideCommentCommand
  .command('status')
  .description('Show automatic PR review-guide comment status for the current project')
  .action(async () => {
    const { handlePrReviewGuideCommentStatusCommand } =
      await import('./commands/review_guide_comment.js');
    await handlePrReviewGuideCommentStatusCommand().catch(handleCommandError);
  });

const prReviewCommandCommand = prCommand
  .command('review-command')
  .description('Manage `/tim review` PR comment commands for the current project');

prReviewCommandCommand
  .command('enable')
  .description('Respond to `/tim review` PR comments with an automatic review')
  .action(async (options, command) => {
    const { handlePrReviewCommandEnableCommand } =
      await import('./commands/review_guide_comment.js');
    await handlePrReviewCommandEnableCommand(options, command).catch(handleCommandError);
  });

prReviewCommandCommand
  .command('disable')
  .description('Ignore `/tim review` PR comments')
  .action(async (options, command) => {
    const { handlePrReviewCommandDisableCommand } =
      await import('./commands/review_guide_comment.js');
    await handlePrReviewCommandDisableCommand(options, command).catch(handleCommandError);
  });

prReviewCommandCommand
  .command('status')
  .description('Show whether `/tim review` PR comments are enabled for the current project')
  .action(async () => {
    const { handlePrReviewCommandStatusCommand } =
      await import('./commands/review_guide_comment.js');
    await handlePrReviewCommandStatusCommand().catch(handleCommandError);
  });

const githubAppCommand = program
  .command('github-app')
  .description('Configure and manage GitHub App authentication (act as the App via a bot token)');

githubAppCommand
  .command('set')
  .description('Store GitHub App credentials and mint an installation token to verify them')
  .option('--app-id <id>', 'GitHub App ID')
  .option('--installation-id <id>', 'Installation ID (auto-detected if the App has one install)')
  .option('--private-key <path>', 'Path to the App private key (.pem)')
  .action(async (options) => {
    const { handleGitHubAppSetCommand } = await import('./commands/github_app.js');
    await handleGitHubAppSetCommand(options).catch(handleCommandError);
  });

githubAppCommand
  .command('token')
  .description('Print a valid installation token (mints/refreshes as needed)')
  .option('--refresh', 'Force minting a fresh token even if a cached one is still valid')
  .option('--installation-id <id>', 'Installation ID to mint a token for')
  .option('--owner <owner>', 'GitHub organization/user owner to resolve to an installation')
  .action(async (options) => {
    const { handleGitHubAppTokenCommand } = await import('./commands/github_app.js');
    await handleGitHubAppTokenCommand(options).catch(handleCommandError);
  });

githubAppCommand
  .command('status')
  .description('Show GitHub App configuration and cached token status')
  .action(async () => {
    const { handleGitHubAppStatusCommand } = await import('./commands/github_app.js');
    await handleGitHubAppStatusCommand().catch(handleCommandError);
  });

githubAppCommand
  .command('refresh')
  .description('Mint a fresh installation token now, or keep it refreshed with --watch')
  .option('--watch', 'Keep refreshing the token before it expires until interrupted')
  .option('--installation-id <id>', 'Installation ID to refresh a token for')
  .option('--owner <owner>', 'GitHub organization/user owner to resolve to an installation')
  .option(
    '--interval <minutes>',
    'Refresh interval in minutes when watching (default: near expiry)'
  )
  .action(async (options) => {
    const { handleGitHubAppRefreshCommand } = await import('./commands/github_app.js');
    await handleGitHubAppRefreshCommand(options).catch(handleCommandError);
  });

githubAppCommand
  .command('installations')
  .description('List the accounts/orgs where the App is installed')
  .action(async () => {
    const { handleGitHubAppInstallationsCommand } = await import('./commands/github_app.js');
    await handleGitHubAppInstallationsCommand().catch(handleCommandError);
  });

githubAppCommand
  .command('logout')
  .description('Remove stored GitHub App credentials and the cached token')
  .action(async () => {
    const { handleGitHubAppLogoutCommand } = await import('./commands/github_app.js');
    handleGitHubAppLogoutCommand();
  });

function registerPrDescriptionCommand(
  targetCommand: Command,
  signature: string,
  hidden = false
): void {
  const descriptionCommand = hidden
    ? targetCommand.command(signature, { hidden: true })
    : targetCommand.command(signature);

  descriptionCommand
    .description(
      'Generate a comprehensive pull request description from plan context and code changes'
    )
    .option(`-x, --executor <name>`, 'The executor to use for description generation')
    .addHelpText('after', `Available executors: ${executorNames}`)
    .option(
      '-m, --model <model>',
      'Specify the LLM model to use for description generation. Overrides model from tim config.'
    )
    .option('--dry-run', 'Generate and print the description prompt but do not execute it', false)
    .option(
      '--instructions <text>',
      'Inline custom instructions for the PR description. Overrides config file instructions.'
    )
    .option(
      '--instructions-file <path>',
      'Path to file containing custom description instructions. Overrides config file instructions.'
    )
    .option(
      '--base <branch>',
      'Base branch to compare against (defaults to auto-detected main/master/trunk)'
    )
    .option('--output-file <path>', 'Save the generated description to the specified file')
    .option('--copy', 'Copy the generated description to the clipboard')
    .option('--create-pr', 'Create a GitHub PR using the generated description with gh CLI')
    .action(async (planIdArg, options, command) => {
      const { handleDescriptionCommand } = await import('./commands/description.js');
      const planId = parsePlanIdFromCliArg(planIdArg);
      const rootParent = command.parent?.parent ?? command.parent;
      await handleDescriptionCommand(planId, options, {
        ...command,
        parent: rootParent,
      }).catch(handleCommandError);
    });
}

registerPrDescriptionCommand(prCommand, 'description <planId>');
registerPrDescriptionCommand(program, 'pr-description <planId>', true);

// Create the workspace command
const workspaceCommand = program.command('workspace').description('Manage workspaces for plans');

// Add the 'list' subcommand to workspace
workspaceCommand
  .command('list')
  .description('List all workspaces and their lock status')
  .option('--repo <id>', 'Filter by repository ID (defaults to current repo)')
  .option('--format <format>', 'Output format: table (default), tsv, json', 'table')
  .option('--no-header', 'Omit header row (for tsv/table formats)')
  .option('--all', 'List workspaces across all repositories')
  .action(async (options, command) => {
    const { handleWorkspaceListCommand } = await import('./commands/workspace.js');
    await handleWorkspaceListCommand(options, command).catch(handleCommandError);
  });

// Add the 'add' subcommand to workspace
workspaceCommand
  .command('add [planId]')
  .description('Create a new workspace, optionally linked to a plan or issue')
  .option('--id <workspaceId>', 'Specify a custom workspace ID')
  .option('--issue <issueId>', 'Import a GitHub/Linear issue as a new plan in the workspace')
  .option('--clone-method <method>', 'Clone method: git, cp, cow, or mac-cow (overrides config)')
  .option('--source-dir <path>', 'Source directory for cp/cow methods (overrides config)')
  .option('--repo-url <url>', 'Repository URL for git method (overrides config)')
  .option('--create-branch', 'Create a new branch (default when a plan ID is given)')
  .option('--no-create-branch', 'Do not create a new branch (default without a plan ID)')
  .option('--primary', 'Mark the new workspace as primary')
  .option('--auto', 'Mark the new workspace as auto-selectable')
  .option('--reuse', 'Reuse an existing unlocked workspace (fails if none available)')
  .option('--try-reuse', 'Try to reuse an existing workspace, create new if unavailable')
  .option('--from-branch <branch>', 'Create new branch from this base instead of main/master')
  .option(
    '--target-dir <path>',
    'Target directory name or path (relative to cloneLocation or absolute)'
  )
  .action(async (planIdArg, options, command) => {
    if (options.reuse && options.tryReuse) {
      console.error('Error: Cannot use both --reuse and --try-reuse');
      process.exit(1);
    }
    const { handleWorkspaceAddCommand } = await import('./commands/workspace.js');
    const planId = parseOptionalPlanIdFromCliArg(planIdArg);
    await handleWorkspaceAddCommand(planId, options, command).catch(handleCommandError);
  });

workspaceCommand
  .command('register [path]')
  .description('Register an existing directory as a workspace')
  .option('--name <name>', 'Set a name for the workspace (also used as task ID)')
  .option('--primary', 'Mark the workspace as primary')
  .option('--auto', 'Mark the workspace as auto-selectable')
  .action(async (target, options, command) => {
    const { handleWorkspaceRegisterCommand } = await import('./commands/workspace.js');
    await handleWorkspaceRegisterCommand(target, options, command).catch(handleCommandError);
  });

workspaceCommand
  .command('lock [workspaceIdentifier]')
  .description('Lock a workspace by task ID, directory, or current directory')
  .option('-a, --available', 'Lock the first available workspace for this repository')
  .option('-c, --create', 'Create a new workspace if none are available')
  .action(async (workspaceIdentifier, options, command) => {
    const { handleWorkspaceLockCommand } = await import('./commands/workspace.js');
    await handleWorkspaceLockCommand(workspaceIdentifier, options, command).catch(
      handleCommandError
    );
  });

workspaceCommand
  .command('unlock [workspaceIdentifier]')
  .description('Unlock a workspace by task ID, directory, or current directory')
  .action(async (workspaceIdentifier, options, command) => {
    const { handleWorkspaceUnlockCommand } = await import('./commands/workspace.js');
    await handleWorkspaceUnlockCommand(workspaceIdentifier, options, command).catch(
      handleCommandError
    );
  });

workspaceCommand
  .command('update [workspaceIdentifier]')
  .description('Update workspace name and description metadata')
  .option('--name <name>', 'Set the workspace name (use empty string to clear)')
  .option(
    '--description <description>',
    'Set the workspace description (use empty string to clear)'
  )
  .option('--from-plan <planId>', 'Seed description from plan. Only sets description, not name.')
  .option(
    '--primary',
    'Mark this workspace as primary (used as the primary sync/push target and excluded from auto-selection)'
  )
  .option('--no-primary', 'Set this workspace type back to standard')
  .option('--auto', 'Mark this workspace as auto-selectable')
  .option('--no-auto', 'Set this workspace type back to standard')
  .action(async (workspaceIdentifier, options, command) => {
    const { handleWorkspaceUpdateCommand } = await import('./commands/workspace.js');
    if (options.fromPlan !== undefined) {
      options.fromPlan = parsePlanIdFromCliArg(options.fromPlan);
    }
    await handleWorkspaceUpdateCommand(workspaceIdentifier, options, command).catch(
      handleCommandError
    );
  });

workspaceCommand
  .command('push [workspaceIdentifier]')
  .description('Push a branch/bookmark between workspaces')
  .option('--from <workspace>', 'Source workspace task ID or path (defaults to current)')
  .option(
    '--to <workspace>',
    'Destination workspace task ID or path (defaults to positional/primary)'
  )
  .option('--branch <branch>', 'Branch/bookmark to push (defaults to current source branch)')
  .action(async (workspaceIdentifier, options, command) => {
    const { handleWorkspacePushCommand } = await import('./commands/workspace.js');
    await handleWorkspacePushCommand(workspaceIdentifier, options, command).catch(
      handleCommandError
    );
  });

workspaceCommand
  .command('cleanup')
  .description(
    "Disable old 'auto' workspaces and delete workspaces that have been disabled long enough"
  )
  .option('--dry-run', 'Print what would change without disabling or deleting anything')
  .option('--all', 'Clean up workspaces across all repositories')
  .option('--repo <id>', 'Repository ID to clean up (defaults to current repo)')
  .action(async (options, command) => {
    const { handleWorkspaceCleanupCommand } = await import('./commands/workspace.js');
    await handleWorkspaceCleanupCommand(options, command).catch(handleCommandError);
  });

workspaceCommand
  .command('pull-plan <planId>')
  .description('Fetch and check out a plan branch/bookmark if it exists')
  .option('--workspace <workspace>', 'Workspace task ID or path (defaults to current workspace)')
  .option('--branch <branch>', 'Branch/bookmark override (defaults to plan branch)')
  .option('--remote <remote>', 'Remote name to fetch from (default: origin)')
  .action(async (planIdArg, options, command) => {
    const { handleWorkspacePullPlanCommand } = await import('./commands/workspace.js');
    const planId = parsePlanIdFromCliArg(planIdArg);
    await handleWorkspacePullPlanCommand(planId, options, command).catch(handleCommandError);
  });

program
  .command('shell-integration')
  .description('Print a shell function for interactive workspace switching using fzf')
  .option('--shell <shell>', 'Shell type: bash or zsh (default: zsh)', 'zsh')
  .action(async (options) => {
    const { handleShellIntegrationCommand } = await import('./commands/shell-integration.js');
    handleShellIntegrationCommand(options);
  });

const storageCommand = program
  .command('storage')
  .description('Manage external tim storage directories');

storageCommand
  .command('list')
  .description('List external tim storage directories')
  .option('--json', 'Output directory information as JSON')
  .option('--size', 'Include directory size information (may be slow on large trees)')
  .action(async (options) => {
    const { handleStorageListCommand } = await import('./commands/storage.js');
    await handleStorageListCommand(options).catch(handleCommandError);
  });

storageCommand
  .command('clean [names...]')
  .description('Remove external storage directories when they are no longer needed')
  .option('--all', 'Remove all external storage directories without prompting')
  .option('--force', 'Remove directories even if plan files are present')
  .option('--dry-run', 'Print the directories that would be removed without deleting them')
  .action(async (names, options) => {
    const { handleStorageCleanCommand } = await import('./commands/storage.js');
    await handleStorageCleanCommand(names, options).catch(handleCommandError);
  });

// Register the subagent command with implementer, tester, tdd-tests, advisor, and reviewer subcommands
const subagentCommand = program
  .command('subagent')
  .description('Run a subagent for the orchestrator');

for (const agentType of ['implementer', 'tester', 'tdd-tests', 'advisor'] as const) {
  subagentCommand
    .command(`${agentType} <planId>`)
    .description(`Run the ${agentType} subagent`)
    .addOption(
      new Option('-x, --executor <name>', 'Executor to use: codex-cli or claude-code').choices([
        'codex-cli',
        'claude-code',
      ])
    )
    .addOption(
      new Option(
        '--difficulty <level>',
        'Expected task difficulty; selects an optional model override'
      )
        .choices(['low', 'high'])
        .default('high')
    )
    .option('-m, --model <model>', 'Model to use')
    .option('--input <text>', 'Additional instructions from orchestrator')
    .option(
      '--input-file <paths...>',
      'Read additional instructions from file (use "-" to read from stdin)'
    )
    .option('--output-file <path>', 'Write the final subagent message to a file')
    .action(async (planIdArg: string, options: any, command: any) => {
      const { handleSubagentCommand } = await import('./commands/subagent.js');
      const planId = parsePlanIdFromCliArg(planIdArg);
      await runWithCommandTunnelAdapter(async () => {
        await handleSubagentCommand(agentType, planId, options, command.parent.parent.opts());
      }).catch(handleCommandError);
    });
}

addReviewCommandOptions(
  subagentCommand
    .command('reviewer <planId>')
    .description('Run the reviewer subagent by delegating to tim review')
).action(async (planIdArg: string, options: any, command: any) => {
  const { handleReviewCommand } = await import('./commands/review.js');
  const planId = parsePlanIdFromCliArg(planIdArg);
  const reviewCommand = { parent: command.parent.parent };
  await runWithCommandTunnelAdapter(async () => {
    await handleReviewCommand(planId, options, reviewCommand);
  }).catch(handleCommandError);
});

program
  .command('request-help')
  .description(
    'For the agent of a tim session that is stuck: ask the project agent and the user for help, and wait for the answer'
  )
  .option('--input <text>', 'The question, with the context that is necessary to answer it')
  .option('--input-file <paths...>', 'Read the question from files (use "-" to read from stdin)')
  .option('--timeout <minutes>', 'How long to wait for an answer (default: 240)', Number)
  .action(async (options: RequestHelpOptions) => {
    const { handleRequestHelpCommand } = await import('./commands/request_help.js');
    await runWithCommandTunnelAdapter(async () => {
      console.log(await handleRequestHelpCommand(options));
    }).catch(handleCommandError);
  });

async function run() {
  installStdinDebugTracing();
  await loadEnv();
  applyTimBoardflowEnvFile();

  // Set up signal handlers for cleanup
  registerShutdownSignalHandlers();

  await program.parseAsync(process.argv);
}

if (import.meta.main) {
  run().catch(handleCommandError);
}
