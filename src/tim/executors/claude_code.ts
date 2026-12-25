import * as z from 'zod/v4';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import { randomUUID } from 'node:crypto';
import { debugLog, log, sendStructured, error, warn } from '../../logging.ts';
import { debug, spawnWithStreamingIO } from '../../common/process.ts';
import { getGitRoot, getUsingJj, getWorkingCopyStatus } from '../../common/git.ts';
import {
  normalizeSubprocessMonitorRules,
  startSubprocessMonitor,
  type SubprocessMonitorHandle,
} from '../../common/subprocess_monitor.js';
import type { TimConfig } from '../configSchema.ts';
import type { Executor, ExecutorCommonOptions, ExecutePlanInfo } from './types.ts';
import { createClaudeOutputStreamFormatter } from './claude_code/output_stream_formatter.ts';
import { claudeCodeOptionsSchema, ClaudeCodeExecutorName } from './schemas.js';
import chalk from 'chalk';
import { promptPrefixSelect } from '../../common/input.ts';
import stripAnsi from 'strip-ansi';
import { wrapForExecutionMode } from './shared/orchestration_wrapper.ts';
import type { OrchestrationOptions } from './shared/orchestration_options.ts';
import {
  parseFailedReportAnywhere,
  detectFailedLineAnywhere,
  inferFailedAgent,
} from './failure_detection.ts';
import { getReviewOutputJsonSchemaString } from '../formatters/review_output_schema.ts';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { addPermission } from '../db/permission.js';
import { getDatabase } from '../db/database.js';
import { getOrCreateProjectForIdentity } from '../db/project.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { createExecutorTunnelServer, type TunnelServer } from '../../logging/tunnel_server.js';
import { createPromptRequestHandler } from '../../logging/tunnel_prompt_handler.js';
import { TIM_OUTPUT_SOCKET } from '../../logging/tunnel_protocol.js';
import type { SessionExecutorLifecycle } from '../../common/session_process_control.js';
import { runClaudeSubprocess, buildAllowedToolsList } from './claude_code/run_claude_subprocess.js';
import {
  applyClaudeMcpLaunchArgs,
  prepareClaudeMcpLaunch,
  type ClaudeMcpLaunchResult,
} from './claude_code/claude_mcp_launch.js';
import { executeWithTerminalInput } from './claude_code/terminal_input_lifecycle.ts';
import type { EndSessionToolHandler } from './shared/end_session_tool.ts';
import { createSessionManagementTools } from './shared/session_management_handler.ts';
import { showImage, type ShowImageToolHandler } from './shared/show_image_tool.ts';
import { createOrderedClaudeCleanup } from './claude_code/claude_execution_cleanup.js';
import { loadClaudeProjectPermissionSettings } from './claude_code/project_permission_settings.js';
import { loadSharedPermissions } from './claude_code/shared_permissions.js';
import {
  FAST_NOOP_ORCHESTRATOR_RETRY_MS,
  shouldRetryFastNoopOrchestratorTurn,
} from './claude_code/fast_noop_retry.ts';
import { CallbackAgentInputAdapter } from '../agent_messaging/agent_input_adapter.js';
import { withAgentEnvironmentIdentity } from '../agent_messaging/environment.js';
import { formatAgentInputForProvider } from '../agent_messaging/provider_input.js';
import { isRecognizedClaudeModel, parseClaudeModel } from './claude_code/model.js';
import { resolveAdvisorConfiguration } from '../subagents/advisor.js';

export type ClaudeCodeExecutorOptions = z.infer<typeof claudeCodeOptionsSchema>;

// Constants for magic strings
const BASH_TOOL_NAME = 'Bash';
const DEFAULT_CLAUDE_MODEL = 'opus';

export class ClaudeCodeExecutor implements Executor {
  static name = ClaudeCodeExecutorName;
  static description = 'Executes the plan using Claude Code';
  static optionsSchema = claudeCodeOptionsSchema;
  static defaultModel = {
    execution: 'opus',
    answerPr: 'opus',
  };
  static supportsSubagents = true;
  readonly supportsSubagents = true;

  // readonly forceReviewCommentsMode = 'separate-context';
  readonly filePathPrefix = '@';
  readonly todoDirections = '- Use the TodoWrite tool to maintain your TODO list.';
  private alwaysAllowedTools = new Map<string, true | string[]>();
  private configAllowedTools = new Set<string>();
  private configToolsInitialized = false;

  /**
   * Parse the allowedTools configuration into efficient lookup structures for auto-approval.
   * This method is exposed for testing purposes.
   */
  private parseAllowedTools(allowedTools: string[]): void {
    // Only initialize config-based tools once to avoid clearing session-based approvals
    if (!this.configToolsInitialized) {
      this.configAllowedTools.clear(); // Only clear config tracking, not session data

      for (const tool of allowedTools) {
        // Input validation for malformed tool strings
        if (typeof tool !== 'string' || tool.trim() === '') {
          debugLog(`Skipping invalid tool configuration: ${tool}`);
          continue;
        }

        const trimmedTool = tool.trim();

        if (trimmedTool.startsWith(`${BASH_TOOL_NAME}(`)) {
          // Validate Bash command format
          if (!trimmedTool.endsWith(')')) {
            debugLog(
              `Skipping malformed Bash tool configuration: ${trimmedTool} (missing closing parenthesis)`
            );
            continue;
          }

          // Handle Bash command patterns like "Bash(jj commit:*)" or "Bash(pwd)"
          const bashCommand = trimmedTool.slice(5, -1); // Remove "Bash(" and ")"

          // Validate bash command is not empty
          if (bashCommand.trim() === '') {
            debugLog(`Skipping empty Bash command configuration: ${trimmedTool}`);
            continue;
          }

          let commandPrefix: string;
          if (bashCommand.endsWith(':*')) {
            // Wildcard pattern - extract the prefix
            commandPrefix = bashCommand.slice(0, -2).trim();
            if (commandPrefix === '') {
              debugLog(`Skipping empty Bash command prefix: ${trimmedTool}`);
              continue;
            }
          } else {
            // Exact match - use the full command
            commandPrefix = bashCommand.trim();
          }

          // Use safe method to add prefix (prevents duplicates and type safety issues)
          this.addBashPrefixSafely(commandPrefix);

          this.configAllowedTools.add(BASH_TOOL_NAME); // Track that Bash was configured
        } else {
          // Simple tool name like "Edit", "Write", etc.
          // Only set if not already session-approved
          if (!this.alwaysAllowedTools.has(trimmedTool)) {
            this.alwaysAllowedTools.set(trimmedTool, true);
          }
          this.configAllowedTools.add(trimmedTool); // Track that this tool was configured
        }
      }

      this.configToolsInitialized = true;
    }
  }

  /**
   * Test helper method to trigger parsing of allowedTools configuration.
   * This method is only used for testing purposes.
   */
  public testParseAllowedTools(allowedTools: string[]): void {
    // Reset initialization state to allow re-parsing for tests
    this.configToolsInitialized = false;
    this.parseAllowedTools(allowedTools);
  }

  /**
   * Test helper method to access the parsed allowedTools data structures.
   * This method is only used for testing purposes.
   */
  public testGetParsedAllowedTools(): {
    alwaysAllowedTools: Map<string, true | string[]>;
    configAllowedTools: Set<string>;
  } {
    return {
      alwaysAllowedTools: new Map(this.alwaysAllowedTools),
      configAllowedTools: new Set(this.configAllowedTools),
    };
  }
  private trackedFiles = new Set<string>();
  private planInfo?: ExecutePlanInfo;

  constructor(
    public options: ClaudeCodeExecutorOptions,
    public sharedOptions: ExecutorCommonOptions,
    public timConfig: TimConfig
  ) {}

  /**
   * Parses an rm command to extract file paths and normalize them to absolute paths.
   * Handles various rm command formats including flags and quoted paths.
   *
   * @param command - The bash command string to parse
   * @returns Array of absolute file paths that would be deleted, or empty array if not an rm command
   */
  private parseRmCommand(command: string): string[] {
    const trimmedCommand = command.trim();

    // Match rm commands - ensure it starts with 'rm' as a complete word
    if (!trimmedCommand.match(/^rm(\s|$)/)) {
      return [];
    }

    // Split the command into tokens while preserving quoted strings
    const tokens = this.parseCommandTokens(trimmedCommand);

    if (tokens.length === 0 || tokens[0] !== 'rm') {
      return [];
    }

    // Filter out the 'rm' command and any flags to get just the file paths
    const filePaths: string[] = [];

    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i];

      // Skip flags (starting with - or --)
      if (token.startsWith('-')) {
        continue;
      }

      filePaths.push(token);
    }

    // Normalize paths to absolute paths
    const normalizedPaths: string[] = [];
    for (const pathStr of filePaths) {
      // Skip empty paths
      if (!pathStr.trim()) {
        continue;
      }

      // Skip wildcard patterns or complex shell expansions for safety
      if (pathStr.includes('*') || pathStr.includes('?') || pathStr.includes('[')) {
        continue;
      }

      // Convert to absolute path
      let absolutePath: string;
      if (path.isAbsolute(pathStr)) {
        absolutePath = pathStr;
      } else {
        // Resolve relative paths from the executor workspace base directory.
        absolutePath = path.resolve(this.sharedOptions.baseDir, pathStr);
      }

      normalizedPaths.push(absolutePath);
    }

    return normalizedPaths;
  }

  /**
   * Parses command tokens while handling quotes and escaping properly.
   *
   * @param command - The command string to parse
   * @returns Array of tokens
   */
  private parseCommandTokens(command: string): string[] {
    const tokens: string[] = [];
    let currentToken = '';
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let escaped = false;

    for (let i = 0; i < command.length; i++) {
      const char = command[i];

      if (escaped) {
        currentToken += char;
        escaped = false;
        continue;
      }

      if (char === '\\') {
        escaped = true;
        currentToken += char;
        continue;
      }

      if (char === "'" && !inDoubleQuote) {
        inSingleQuote = !inSingleQuote;
        continue;
      }

      if (char === '"' && !inSingleQuote) {
        inDoubleQuote = !inDoubleQuote;
        continue;
      }

      if (!inSingleQuote && !inDoubleQuote && /\s/.test(char)) {
        // We've hit whitespace outside of quotes - end of current token
        if (currentToken.trim()) {
          tokens.push(currentToken.trim());
          currentToken = '';
        }
        continue;
      }

      currentToken += char;
    }

    // Add the final token if there is one
    if (currentToken.trim()) {
      tokens.push(currentToken.trim());
    }

    return tokens;
  }

  /**
   * Safely validates that the value for Bash tool is an array and adds a prefix to it.
   * This prevents type safety violations and duplicate entries.
   * @param prefix - The command prefix to add
   * @returns true if the prefix was added, false if it was already present
   */
  private addBashPrefixSafely(prefix: string): boolean {
    const existingValue = this.alwaysAllowedTools.get(BASH_TOOL_NAME);

    // Type safety validation
    if (existingValue !== undefined && !Array.isArray(existingValue) && !existingValue) {
      // This should not happen, but if it does, we need to handle it gracefully
      debugLog(
        `Warning: Unexpected value type for ${BASH_TOOL_NAME} in alwaysAllowedTools: ${typeof existingValue}`
      );
      // Reset to empty array to continue safely
      this.alwaysAllowedTools.set(BASH_TOOL_NAME, [prefix]);
      return true;
    }

    if (Array.isArray(existingValue)) {
      // Prevent duplicates
      if (!existingValue.includes(prefix)) {
        existingValue.push(prefix);
        return true;
      }
      return false; // Already exists
    } else if (existingValue === undefined) {
      // No existing entries, create new array
      this.alwaysAllowedTools.set(BASH_TOOL_NAME, [prefix]);
      return true;
    }

    // existingValue === true means Bash was already approved for all commands
    // No need to add specific prefixes in this case
    return false;
  }

  /**
   * Handles Bash command prefix approval logic shared between always_allow and session_allow.
   * @param input - The tool input containing the command
   * @param isPersistent - Whether this should be persisted to settings file
   * @param sessionMessage - Message to display for session approvals
   * @param persistentMessage - Message to display for persistent approvals
   */
  private async handleBashPrefixApproval(
    input: any,
    isPersistent: boolean,
    sessionMessage: string,
    persistentMessage: string
  ): Promise<void> {
    try {
      const command = input.command as string;
      const selectedPrefix = await promptPrefixSelect({
        message: isPersistent
          ? 'Select the command prefix to always allow:'
          : 'Select the command prefix to allow for this session:',
        command: command,
        timeoutMs: this.options.permissionsMcp?.timeout,
      });

      // Add the prefix using the safe method
      const wasAdded = this.addBashPrefixSafely(selectedPrefix.command);

      if (wasAdded) {
        const message = isPersistent ? persistentMessage : sessionMessage;
        log(chalk.blue(message.replace('{prefix}', selectedPrefix.command)));
      } else {
        // Prefix was already present
        log(
          chalk.yellow(`Bash prefix "${selectedPrefix.command}" was already in the allowed list`)
        );
      }

      // Save to settings file only for persistent approvals
      if (isPersistent) {
        await this.addPermissionToFile(BASH_TOOL_NAME, selectedPrefix);
      }
    } catch (error) {
      debugLog(`Error handling Bash prefix approval: ${error as Error}`);
      throw error; // Re-throw to let caller handle appropriately
    }
  }

  /**
   * The directory where Claude runs. The directory of a persistent thread can be inside an
   * unrelated repository, so it is used as it is.
   */
  private async getWorkingDirectory(): Promise<string> {
    const { baseDir, persistentThread } = this.sharedOptions;
    return persistentThread ? baseDir : getGitRoot(baseDir);
  }

  /**
   * Adds a new permission rule to the Claude settings file
   */
  private async addPermissionToFile(
    toolName: string,
    argument?: { exact: boolean; command?: string }
  ): Promise<void> {
    try {
      const root = await this.getWorkingDirectory();
      const settingsPath = path.join(root, '.claude', 'settings.local.json');

      // Try to read existing settings
      let settings: any = {};
      try {
        const settingsContent = await fs.readFile(settingsPath, 'utf-8');
        settings = JSON.parse(settingsContent);
      } catch {
        // File doesn't exist or can't be parsed - start with defaults
        settings = {
          permissions: {
            allow: [],
            deny: [],
          },
        };
      }

      // Ensure permissions structure exists
      settings.permissions ??= { allow: [], deny: [] };
      settings.permissions.allow ??= [];

      // Add the new permission rule
      let newRule: string;
      if (toolName === BASH_TOOL_NAME && argument) {
        if (argument.exact) {
          newRule = `${BASH_TOOL_NAME}(${argument.command})`;
        } else {
          newRule = `${BASH_TOOL_NAME}(${argument.command}:*)`;
        }
      } else {
        newRule = toolName;
      }

      // Only add if it doesn't already exist
      if (!settings.permissions.allow.includes(newRule)) {
        settings.permissions.allow.push(newRule);

        // Ensure directory exists
        const settingsDir = path.dirname(settingsPath);
        await fs.mkdir(settingsDir, { recursive: true });

        // Write the settings back to file
        await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2));
      }

      // Also save to shared permissions for cross-worktree sharing
      try {
        const identity = await getRepositoryIdentity({ cwd: this.sharedOptions.baseDir });
        const db = getDatabase();
        const project = getOrCreateProjectForIdentity(db, identity, { origin: 'discovered' });
        addPermission(db, project.id, 'allow', newRule);
      } catch (sharedErr) {
        debugLog('Could not save permission to shared storage:', sharedErr);
      }
    } catch (err) {
      debugLog('Could not save permission to Claude settings:', err);
    }
  }

  /**
   * Executes a review-mode prompt using structured JSON output.
   * This bypasses the full orchestration workflow and uses Claude's JSON schema
   * output format for reliable parsing of review results.
   */
  private async executeReviewMode(
    contextContent: string,
    planInfo: ExecutePlanInfo
  ): Promise<import('./types').ExecutorOutput> {
    const gitRoot = await getGitRoot(this.sharedOptions.baseDir);

    log('Running Claude in review mode with JSON schema output...');

    // Parse allowedTools into efficient lookup structure for auto-approval
    const sharedPermissions = await loadSharedPermissions(this.sharedOptions.baseDir);
    const allowedTools = buildAllowedToolsList({
      includeDefaultTools: this.options.includeDefaultTools,
      configAllowedTools: this.options.allowedTools,
      extraAllowedTools: this.sharedOptions.extraAllowedTools,
      disallowedTools: this.options.disallowedTools,
      sharedPermissions,
    });
    this.parseAllowedTools(allowedTools);

    const jsonSchema = getReviewOutputJsonSchemaString();
    let capturedOutput: object | undefined;

    const reviewTimeoutMs = 30 * 60 * 1000; // 30 minutes
    const result = await runClaudeSubprocess({
      prompt: contextContent + '\n\nBe sure to provide the structured output with your response',
      cwd: gitRoot,
      timConfig: this.timConfig,
      timEnvironment: this.sharedOptions.timEnvironment,
      agentEnvironmentIdentity: this.sharedOptions.agentEnvironmentIdentity,
      claudeCodeOptions: {
        ...this.options,
        reasoningEffort: this.options.reasoningEffort ?? 'high',
        extraAllowedTools: this.sharedOptions.extraAllowedTools,
      },
      noninteractive: this.sharedOptions.noninteractive ?? false,
      terminalInput: this.sharedOptions.terminalInput,
      model: this.sharedOptions.model,
      label: 'review',
      inactivityTimeoutMs: reviewTimeoutMs,
      extraArgs: ['--json-schema', jsonSchema],
      extraAccessDirs:
        this.timConfig.isUsingExternalStorage && this.timConfig.externalRepositoryConfigDir
          ? [this.timConfig.externalRepositoryConfigDir]
          : undefined,
      trackedFiles: this.trackedFiles,
      logModelSelection: true,
      processFormattedMessages: (messages) => {
        for (const r of messages) {
          if (r.structuredOutput) {
            if (typeof r.structuredOutput === 'string') {
              capturedOutput = JSON.parse(r.structuredOutput);
            } else {
              capturedOutput = r.structuredOutput as object;
            }
          }
        }
      },
    });

    if ((result.killedByTimeout || result.killedByInactivity) && !result.acceptedFinalResult) {
      throw new Error(
        `Claude review timed out after ${Math.round(reviewTimeoutMs / 60000)} minutes`
      );
    }

    if ((result.killedByTimeout || result.killedByInactivity) && result.acceptedFinalResult) {
      log(
        `Claude review was killed by inactivity timeout, but completed successfully (final result accepted)`
      );
    }

    if (result.exitCode !== 0 && !result.acceptedFinalResult) {
      throw new Error(`Claude review exited with non-zero exit code: ${result.exitCode}`);
    }

    if (result.exitCode !== 0 && result.acceptedFinalResult) {
      log(
        `Claude review exited with code ${result.exitCode}, but completed successfully (final result accepted)`
      );
    } else {
      log('Claude review output captured.');
    }

    return {
      content: '',
      structuredOutput: capturedOutput,
      metadata: { phase: 'review', jsonOutput: true },
    };
  }

  async execute(
    contextContent: string | undefined,
    planInfo: ExecutePlanInfo
  ): Promise<void | import('./types').ExecutorOutput> {
    // Clear tracked files set for proper state isolation between runs
    this.trackedFiles.clear();

    // Store plan information for use in agent file generation
    this.planInfo = planInfo;

    const parsedModel = parseClaudeModel(this.sharedOptions.model);
    const { persistentThread } = this.sharedOptions;
    // A conversation must not continue on a different model than the one it was given.
    if (persistentThread && parsedModel.model && !isRecognizedClaudeModel(parsedModel.model)) {
      throw new Error(`Not a Claude model: ${this.sharedOptions.model}`);
    }

    // Handle review mode with dedicated JSON schema execution path
    if (planInfo.executionMode === 'review') {
      if (contextContent == null) {
        throw new Error('Prompt content is required for review mode');
      }
      return this.executeReviewMode(contextContent, planInfo);
    }

    // Validate subprocess monitor rules up front, before any resource allocation,
    // so a bad regex fails cleanly without leaking permissions MCP or tunnel resources.
    const subprocessMonitorRules = this.timConfig.subprocessMonitor?.rules;
    if (subprocessMonitorRules?.length) {
      normalizeSubprocessMonitorRules(subprocessMonitorRules);
    }

    let promptContent = contextContent;

    const planId = planInfo.planId;
    const planFilePath = planInfo.planFilePath ?? '';
    const planContextAvailable = planId.trim().length > 0 && planFilePath.trim().length > 0;

    // In batch mode, prepend the plan file with @ prefix to make it accessible to Edit tool
    if (planInfo && planInfo.batchMode && planInfo.planFilePath && promptContent != null) {
      const planFileReference = `${this.filePathPrefix}${planInfo.planFilePath}`;
      promptContent = `${planFileReference}\n\n${promptContent}`;
    }

    // Apply the orchestration wrapper when plan information and an orchestrated execution mode
    // are provided. Other execution modes must run without orchestration wrapping.
    if (planContextAvailable && promptContent != null) {
      const useJj = await getUsingJj(this.sharedOptions.baseDir);
      const orchestrationOptions: OrchestrationOptions = {
        orchestratorExecutor: 'claude-code',
        batchMode: planInfo.batchMode,
        structuralReviewCompleted: planInfo.structuralReviewCompleted,
        planFilePath,
        reviewExecutor: this.sharedOptions.reviewExecutor,
        reviewerInstructionsPath: this.timConfig.agents?.reviewer?.instructions,
        simpleMode: this.sharedOptions.simpleMode,
        agentMessagingEnabled: this.sharedOptions.agentMessagingEnabled,
        implementerTests: this.sharedOptions.implementerTests,
        subagentExecutor: this.sharedOptions.subagentExecutor,
        dynamicSubagentInstructions: this.sharedOptions.dynamicSubagentInstructions,
        orchestratorInstructionMode: this.sharedOptions.orchestratorInstructionMode,
        quality: this.sharedOptions.quality,
        advisor: resolveAdvisorConfiguration(this.timConfig),
        useJj,
      };

      if (
        planInfo.executionMode === 'normal' ||
        planInfo.executionMode === 'simple' ||
        planInfo.executionMode === 'tdd'
      ) {
        promptContent = wrapForExecutionMode(
          planInfo.executionMode,
          promptContent,
          planId,
          orchestrationOptions
        );
      }
    }

    let { disallowedTools, allowAllTools, mcpConfigFile } = this.options;

    const isOrchestrator =
      planContextAvailable && ['normal', 'simple', 'tdd'].includes(planInfo.executionMode);

    const workingDirectory = await this.getWorkingDirectory();

    // The user of a persistent thread answers the prompts in the web interface.
    const interactiveApprovalRequested =
      persistentThread !== undefined || this.options.permissionsMcp?.enabled === true;
    let interactiveApprovalEnabled = interactiveApprovalRequested;
    if (process.env.CLAUDE_CODE_MCP) {
      interactiveApprovalEnabled = process.env.CLAUDE_CODE_MCP === 'true';
    }

    if (persistentThread) {
      allowAllTools = false;
    } else if (allowAllTools == null) {
      const allowAllToolsValue = process.env.ALLOW_ALL_TOOLS ?? 'false';
      const envAllowAllTools = ['true', '1'].includes(allowAllToolsValue.toLowerCase());
      allowAllTools = envAllowAllTools;
    }

    // Load shared permissions from cross-worktree storage
    const sharedPermissions = await loadSharedPermissions(this.sharedOptions.baseDir);

    // A rule, not --add-dir, which also permits edits. `//` starts an absolute path in a rule.
    const readRules = (persistentThread?.readOnlyDirectories ?? []).map(
      (directory) => `Read(/${directory}/**)`
    );
    const baseAllowedTools = buildAllowedToolsList({
      includeDefaultTools: this.options.includeDefaultTools,
      configAllowedTools: this.options.allowedTools,
      extraAllowedTools: [...(this.sharedOptions.extraAllowedTools ?? []), ...readRules],
      disallowedTools,
      sharedPermissions,
    });

    const agentToolContext = this.sharedOptions.claudeAgentToolContext;
    let terminalInputResult: ReturnType<typeof executeWithTerminalInput> | undefined;
    const endSessionHandler: EndSessionToolHandler | undefined =
      this.sharedOptions.endSessionTool === true
        ? ({ reason }): void => {
            log(`Agent requested to end the session after this turn: ${reason}`);
            terminalInputResult?.requestEndAfterCurrentTurn();
          }
        : undefined;
    const showImageHandler: ShowImageToolHandler | undefined =
      this.sharedOptions.showImageTool === true ? (args) => showImage(args) : undefined;
    const mcpLaunch: ClaudeMcpLaunchResult = await prepareClaudeMcpLaunch({
      cwd: workingDirectory,
      allowedTools: baseAllowedTools,
      mcpConfigFile,
      permissionSettingsDirectory: persistentThread ? workingDirectory : undefined,
      interactiveApprovalRequested: interactiveApprovalEnabled,
      allowAllTools,
      noninteractive: this.sharedOptions.noninteractive === true,
      disallowedTools,
      permissionsMcp: this.options.permissionsMcp,
      trackedFiles: this.trackedFiles,
      agentToolContext,
      permissionPromptCoordinator: this.sharedOptions.claudePermissionPromptCoordinator,
      endSessionHandler,
      showImageHandler,
      sessionManagementTools: createSessionManagementTools(
        this.sharedOptions.sessionManagementTools
      ),
    });
    interactiveApprovalEnabled = mcpLaunch.capabilities.interactiveApprovalEnabled;
    const tempMcpConfigDir = mcpLaunch.tempDir;
    const permissionsMcpCleanup = mcpLaunch.cleanup;
    const allowedTools = mcpLaunch.allowedTools;

    // Parse allowedTools into efficient lookup structure for auto-approval
    this.parseAllowedTools(allowedTools);

    // Create tunnel server for output forwarding from child processes
    let tunnelServer: TunnelServer | undefined;
    let tunnelTempDir: string | undefined;

    // Agent definitions (--agents flag) are no longer used in normal/simple orchestration modes.
    // The orchestrator prompt references `tim subagent` Bash commands instead.
    // Other modes (bare, planning, review) also don't use agent definitions.

    let rootInputAdapter: CallbackAgentInputAdapter | undefined;
    let monitorHandle: SubprocessMonitorHandle | undefined;
    let sessionProcessLifecycle: SessionExecutorLifecycle | undefined;
    const cleanupState = createOrderedClaudeCleanup([
      async (): Promise<void> => {
        // Close the shared input owner before removing the process and
        // transport handlers. Late provider output must not enqueue input
        // while the rest of this execution is being torn down.
        rootInputAdapter?.setActivity('temporarily-unavailable');
        terminalInputResult?.cleanup();
        if (rootInputAdapter !== undefined) {
          this.sharedOptions.orchestratorInputAdapter?.unbind(rootInputAdapter);
          await rootInputAdapter.release();
          rootInputAdapter = undefined;
        }
      },
      (): void => sessionProcessLifecycle?.setGracefulEndHandler(undefined),
      (): void => monitorHandle?.stop(),
      (): void => tunnelServer?.close(),
      async (): Promise<void> => {
        if (!tempMcpConfigDir && tunnelTempDir !== undefined) {
          await fs.rm(tunnelTempDir, { recursive: true, force: true });
        }
      },
      async (): Promise<void> => {
        await permissionsMcpCleanup?.();
      },
    ]);
    const cleanup = (): Promise<void> => cleanupState.cleanup();
    const inputIsClosed = (): boolean => terminalInputResult?.inputIsClosed?.() ?? true;

    try {
      tunnelTempDir = tempMcpConfigDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'tim-tunnel-')));
      const tunnelSocketPath = path.join(tunnelTempDir, 'output.sock');
      if (!isTunnelActive()) {
        try {
          const promptHandler = createPromptRequestHandler();
          tunnelServer = await createExecutorTunnelServer(tunnelSocketPath, {
            onPromptRequest: promptHandler,
          });
        } catch (err) {
          debugLog('Could not create tunnel server for output forwarding:', err);
        }
      }

      const args = ['claude', '--permission-mode', 'auto'];

      const extraAccessDirs = new Set<string>();
      if (this.timConfig.isUsingExternalStorage && this.timConfig.externalRepositoryConfigDir) {
        extraAccessDirs.add(this.timConfig.externalRepositoryConfigDir);
      }
      if (persistentThread?.memoryDirectory) {
        extraAccessDirs.add(persistentThread.memoryDirectory);
      }

      for (const dir of extraAccessDirs) {
        args.push('--add-dir', dir);
      }

      if (allowedTools.length) {
        args.push('--allowedTools', allowedTools.join(','));
      }

      if (allowAllTools) {
        args.push('--dangerously-skip-permissions');
      }

      if (disallowedTools) {
        args.push('--disallowedTools', disallowedTools.join(','));
      }

      applyClaudeMcpLaunchArgs(args, mcpLaunch, mcpConfigFile);

      // Claude ignores project permissions in untrusted directories, but applies them from --settings.
      const projectPermissionSettings = await loadClaudeProjectPermissionSettings(workingDirectory);
      if (projectPermissionSettings) {
        args.push('--settings', projectPermissionSettings);
      }

      // Automatic model selection for review and planning modes
      const modelToUse = parsedModel.model;
      if (isRecognizedClaudeModel(modelToUse)) {
        log(`Using model: ${modelToUse}\n`);
        args.push('--model', modelToUse);
      } else {
        log(`Using default model: ${DEFAULT_CLAUDE_MODEL}\n`);
        args.push('--model', DEFAULT_CLAUDE_MODEL);
      }

      const reasoningEffort = parsedModel.reasoningEffort ?? this.options.reasoningEffort;
      if (reasoningEffort) {
        args.push('--effort', reasoningEffort);
      }

      if (debug) {
        args.push('--debug');
      }

      const threadId = persistentThread && (persistentThread.resumeThreadId ?? randomUUID());
      const threadAction = persistentThread?.resumeThreadId
        ? `resume Claude session ${persistentThread.resumeThreadId}`
        : 'start a Claude session';
      if (threadId) {
        args.push(persistentThread.resumeThreadId ? '--resume' : '--session-id', threadId);
        // A resume keeps the recorded text only until the next compaction, so give it each time.
        if (persistentThread.developerInstructions) {
          args.push('--append-system-prompt', persistentThread.developerInstructions);
        }
      }

      args.push('--verbose', '--output-format', 'stream-json', '--input-format', 'stream-json');
      let threadStarted = false;
      let threadStartError: string | undefined;
      let threadMismatchError: string | undefined;
      /** The last turn reported its result, so a later exit loses no work. */
      let turnReported = false;
      let killProcess: (() => void) | undefined;
      let capturedOutputLines: string[] = [];
      let lastAssistantRaw: string | undefined;
      let failureSummary: string | undefined;
      let failureRaw: string | undefined;
      let acceptedFinalResult = false;
      let retryFollowUpSent = false;
      let resultHandlingPromise: Promise<void> | undefined;
      const followUpPrompts = planInfo.followUpPrompts ?? [];
      let followUpIndex = 0;
      let resultMessageCount = 0;
      const fastNoopOrchestratorRetryEnabled =
        planInfo.retryFastNoopOrchestratorTurn === true &&
        planContextAvailable &&
        (planInfo.executionMode === 'normal' ||
          planInfo.executionMode === 'simple' ||
          planInfo.executionMode === 'tdd');
      const workingCopyStatusBeforeRun = fastNoopOrchestratorRetryEnabled
        ? await getWorkingCopyStatus(workingDirectory)
        : undefined;

      log(`Interactive permissions MCP is`, interactiveApprovalEnabled ? 'enabled' : 'disabled');
      const disableInactivityTimeout = this.sharedOptions.disableInactivityTimeout !== false;
      const executionTimeoutMs = 60 * 60 * 1000; // 60 minutes
      let killedByTimeout = false;
      const streamFormatter = createClaudeOutputStreamFormatter();
      const streaming = await spawnWithStreamingIO(args, {
        sessionProcessLabel: 'Claude execution',
        sessionProcessControl: 'both',
        onSessionProcessReady: (lifecycle) => {
          sessionProcessLifecycle = lifecycle;
          lifecycle.setGracefulEndHandler(() => terminalInputResult?.endSession?.());
        },
        env: {
          CLAUDECODE: '',
          TIM_EXECUTOR: 'claude',
          TIM_NOTIFY_SUPPRESS: '1',
          TMPDIR: '/tmp/claude/',
          ...(tunnelServer ? { [TIM_OUTPUT_SOCKET]: tunnelSocketPath } : {}),
          ANTHROPIC_API_KEY: process.env.CLAUDE_API ? (process.env.ANTHROPIC_API_KEY ?? '') : '',
          CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: 'true',
          // An agent conversation has the notes of tim. The automatic memory of Claude Code could
          // give back a fact that was deleted there.
          ...(persistentThread ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } : {}),
          // Orchestrators do not use claude.ai connectors, and their tool names and
          // instructions add much to the context of each session.
          ...(isOrchestrator
            ? {
                ENABLE_CLAUDEAI_MCP_SERVERS: process.env.ENABLE_CLAUDEAI_MCP_SERVERS ?? 'false',
              }
            : {}),
        },
        agentName: this.sharedOptions.agentEnvironmentIdentity?.name,
        timEnvironment: this.sharedOptions.timEnvironment,
        transformEnvironment: this.sharedOptions.agentEnvironmentIdentity
          ? (env: Record<string, string>): Record<string, string> =>
              withAgentEnvironmentIdentity(env, this.sharedOptions.agentEnvironmentIdentity!)
          : undefined,
        cwd: workingDirectory,
        inactivityTimeoutMs: disableInactivityTimeout ? undefined : executionTimeoutMs,
        initialInactivityTimeoutMs: disableInactivityTimeout ? undefined : 2 * 60 * 1000,
        onInactivityKill: () => {
          killedByTimeout = true;
          log(
            `Claude execution timed out after ${Math.round(executionTimeoutMs / 60000)} minutes of inactivity; terminating.`
          );
        },
        formatStdout: (output) => {
          const { formattedResults, structuredMessages } = streamFormatter.formatChunk(output);
          // Capture output based on the specified mode
          const captureMode = planInfo?.captureOutput;

          // Extract file paths and add them to trackedFiles set
          for (const result of formattedResults) {
            if (threadId) {
              const { structured } = result;
              if (
                !Array.isArray(structured) &&
                structured?.type === 'agent_session_start' &&
                structured.sessionId !== threadId
              ) {
                threadMismatchError ??= `Claude reported the session ${structured.sessionId}, not the expected session ${threadId}`;
                error(threadMismatchError);
                killProcess?.();
              }
              // Nothing of a wrong session goes to the server, and above all not its ID.
              if (threadMismatchError) return '';

              if (result.startupFailure) {
                threadStartError = result.errorText;
                terminalInputResult?.endSession();
              } else if (result.type === 'result') {
                // Before the end of the turn, so that the server reports it as the cause.
                if (result.errorText) error(`Claude turn failed: ${result.errorText}`);
                turnReported = true;
              } else if (result.type === 'assistant' || result.type === 'user') {
                turnReported = false;
              }
              threadStarted ||=
                !Array.isArray(structured) && structured?.type === 'agent_session_start';
            }
            terminalInputResult?.observeFormattedMessage(result);

            if (result.type === 'result') {
              resultMessageCount++;
              const resultWasSuccessful = result.resultInfo?.success !== false;
              if (followUpIndex < followUpPrompts.length && terminalInputResult) {
                const nextPrompt = followUpPrompts[followUpIndex];
                followUpIndex++;
                void terminalInputResult.sendFollowUpForInterceptedResult(nextPrompt);
              } else if (
                fastNoopOrchestratorRetryEnabled &&
                resultMessageCount === 1 &&
                !retryFollowUpSent &&
                result.resultInfo?.success &&
                result.resultInfo.turns === 1 &&
                result.resultInfo.durationMs < FAST_NOOP_ORCHESTRATOR_RETRY_MS &&
                terminalInputResult
              ) {
                resultHandlingPromise = (async () => {
                  try {
                    const workingCopyStatusAfterRun = await getWorkingCopyStatus(workingDirectory);
                    const shouldRetry = shouldRetryFastNoopOrchestratorTurn(
                      result.resultInfo,
                      workingCopyStatusBeforeRun,
                      workingCopyStatusAfterRun
                    );

                    if (shouldRetry) {
                      retryFollowUpSent = true;
                      log(
                        'Claude orchestrator finished a single short turn without working copy changes; sending "continue".'
                      );
                      sendStructured({
                        type: 'workflow_progress',
                        timestamp: new Date().toISOString(),
                        phase: 'execution',
                        message:
                          'Claude orchestrator finished a single short turn without working copy changes; sending "continue".',
                      });
                      void terminalInputResult.sendFollowUpForInterceptedResult('continue');
                      return;
                    }
                  } catch (err) {
                    debugLog(
                      'Failed to evaluate Claude fast no-op orchestrator retry condition:',
                      err
                    );
                  }

                  terminalInputResult.onResultMessage(resultWasSuccessful);
                  rootInputAdapter?.setActivity(
                    inputIsClosed() ? 'temporarily-unavailable' : 'active'
                  );
                })();
              } else {
                terminalInputResult?.onResultMessage(resultWasSuccessful);
                if (terminalInputResult !== undefined) {
                  rootInputAdapter?.setActivity(
                    inputIsClosed() ? 'temporarily-unavailable' : 'active'
                  );
                }
              }
            }
            if (result.filePaths) {
              for (const filePath of result.filePaths) {
                // Resolve to absolute path
                const absolutePath = path.isAbsolute(filePath)
                  ? filePath
                  : path.resolve(workingDirectory, filePath);
                this.trackedFiles.add(absolutePath);
              }
            }

            if (result.message) {
              if (captureMode === 'all') {
                capturedOutputLines.push(result.rawMessage ?? stripAnsi(result.message));
              } else if (
                captureMode === 'result' &&
                result.type === 'assistant' &&
                result.rawMessage
              ) {
                // Only save the final message
                capturedOutputLines = [result.rawMessage];
              }
            }
            if (result.type === 'assistant' && result.rawMessage) {
              lastAssistantRaw = result.rawMessage;
            }
            if (result.failed && result.rawMessage) {
              failureSummary = result.failedSummary || 'Agent reported FAILED';
              failureRaw = result.rawMessage;
            }
          }

          return structuredMessages.length > 0 ? structuredMessages : '';
        },
      });

      killProcess = () => streaming.kill('SIGTERM');

      if (subprocessMonitorRules?.length) {
        monitorHandle = startSubprocessMonitor({
          rootPid: streaming.pid,
          rules: subprocessMonitorRules,
          pollIntervalSeconds: this.timConfig.subprocessMonitor?.pollIntervalSeconds,
          logger: { warn },
        });
      }

      terminalInputResult = executeWithTerminalInput({
        streaming,
        prompt: promptContent,
        sendStructured,
        debugLog,
        errorLog: error,
        log,
        label: 'execution',
        tunnelServer,
        terminalInputEnabled: this.sharedOptions.terminalInput === true,
        tunnelForwardingEnabled: isTunnelActive(),
        keepInteractiveInputOpenOnResult:
          (this.sharedOptions.closeTerminalInputOnResult ?? true) === false,
        hasExternalActivity: this.sharedOptions.hasActiveCollaborativeSubagents,
      });

      if (this.sharedOptions.orchestratorInputAdapter !== undefined) {
        rootInputAdapter = new CallbackAgentInputAdapter({
          onDeliver: async (message) => {
            if (terminalInputResult === undefined) return 'temporarily-unavailable';
            return (await terminalInputResult.sendFollowUpForInterceptedResult(
              formatAgentInputForProvider(message)
            ))
              ? 'steered'
              : 'temporarily-unavailable';
          },
        });
        rootInputAdapter.start();
        this.sharedOptions.orchestratorInputAdapter.bind(rootInputAdapter);
      }

      const result = await terminalInputResult.resultPromise;
      rootInputAdapter?.setActivity(inputIsClosed() ? 'temporarily-unavailable' : 'active');
      await resultHandlingPromise;
      acceptedFinalResult = terminalInputResult.acceptedSuccessfulFinalResult();

      if ((killedByTimeout || result.killedByInactivity) && !acceptedFinalResult) {
        throw new Error(
          `Claude execution timed out after ${Math.round(executionTimeoutMs / 60000)} minutes of inactivity`
        );
      }

      if ((killedByTimeout || result.killedByInactivity) && acceptedFinalResult) {
        log(
          `Claude execution was killed by inactivity timeout, but completed successfully (final result accepted)`
        );
      }

      if (threadMismatchError) {
        throw new Error(threadMismatchError);
      }
      if (threadId && (threadStartError || (!threadStarted && result.exitCode !== 0))) {
        const cause =
          threadStartError ??
          (stripAnsi(result.stderr).trim().slice(-2000) || `exit code ${result.exitCode}`);
        const message = `Could not ${threadAction}: ${cause}`;
        // Through the logger, so that the message goes to the session.
        error(message);
        throw new Error(message);
      }

      // Claude exits with an error when its last turn failed. That turn is reported already.
      if (result.exitCode !== 0 && !acceptedFinalResult && !(threadId && turnReported)) {
        throw new Error(`Claude exited with non-zero exit code: ${result.exitCode}`);
      }

      if (result.exitCode !== 0 && acceptedFinalResult) {
        log(
          `Claude exited with code ${result.exitCode}, but completed successfully (final result accepted)`
        );
      }

      // Determine failure from stream if not already captured
      if (!failureRaw && lastAssistantRaw) {
        const parsed = parseFailedReportAnywhere(lastAssistantRaw);
        if (parsed.failed) {
          failureRaw = lastAssistantRaw;
          failureSummary = parsed.summary || 'Agent reported FAILED';
        }
      }

      // If a failure was detected at any point, return structured failure regardless of capture mode
      if (failureRaw) {
        const parsedAny = parseFailedReportAnywhere(failureRaw);
        const failedLine = detectFailedLineAnywhere(failureRaw);
        const sourceAgent = inferFailedAgent(
          failedLine.failed ? failedLine.summary : undefined,
          failureRaw
        );

        return {
          content: failureRaw,
          metadata: { phase: 'orchestrator' },
          success: false,
          failureDetails:
            parsedAny.failed && parsedAny.details
              ? { ...parsedAny.details, sourceAgent }
              : { requirements: '', problems: failureSummary || 'FAILED', sourceAgent },
        };
      }

      // Return captured output if any capture mode was enabled, otherwise return void explicitly
      const captureMode = planInfo?.captureOutput;
      if (captureMode === 'all' || captureMode === 'result') {
        return {
          content: capturedOutputLines.join('\n\n'),
          metadata: { phase: 'orchestrator' },
        };
      }

      return; // Explicitly return void for 'none' or undefined captureOutput
    } finally {
      await cleanup();
    }
  }
}
