import * as path from 'node:path';
import { getGitRoot, remoteBranchExists, trackJjSessionBookmarks } from '../../common/git.js';
import { commitAll } from '../../common/process.js';
import { getLoggerAdapter } from '../../logging/adapter.js';
import { HeadlessAdapter } from '../../logging/headless_adapter.js';
import { error, log, sendStructured, warn } from '../../logging.js';
import { checkoutPrBranch } from '../utils/pr_context_gathering.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { buildDescriptionFromPlan, getCombinedTitleFromSummary } from '../display_utils.js';
import { savePlanFileAfterRun } from '../plan_run_save.js';
import { refreshBeforeRead } from '../plan_server/activation.js';
import { resolvePlanByNumericId } from '../plans.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { runWithHeadlessAdapterIfEnabled, updateHeadlessSessionInfo } from '../headless.js';
import { startSessionTitleGeneration } from '../session_title.js';
import { CHAT_WAIT_INSTRUCTION } from '../launch/chat_prompts.js';
import * as z from 'zod';
import {
  AGENT_CONVERSATION_INSTRUCTIONS,
  RESEARCH_SUBAGENT_INSTRUCTIONS,
  type AgentConversationRole,
} from '../agent_conversation_roles.js';
import {
  CollaborativeAgentSession,
  isCollaborativeAgentExecutor,
} from './agent/collaborative_session.js';
import { buildAgentInstructionsSection } from '../agent_instructions.js';
import { buildAgentMemoryInstructions, buildProjectNotesInstructions } from '../agent_memory.js';
import { buildLinkedIssuesSection, buildReferenceArtifactsSection } from '../prompt_builder.js';
import { buildExecutorAndLog, DEFAULT_EXECUTOR } from '../executors/index.js';
import type { SessionToolSet } from '../executors/shared/session_management_tools.js';
import { ClaudeCodeExecutorName, CodexCliExecutorName } from '../executors/schemas.js';
import type { PersistentThreadOptions } from '../executors/codex_cli/codex_runner.js';
import { buildInteractiveExecutorOptions } from '../executors/shared/interactive_options.js';
import { watchPlanFile } from '../plan_file_watcher.js';
import type { PlanSchema } from '../planSchema.js';
import { resolveOptionalPromptInput, type PromptResolverDeps } from './prompt_input.js';
import {
  patchWorkspaceInfo,
  getWorkspaceInfoByPath,
  touchWorkspaceInfo,
} from '../workspace/workspace_info.js';
import { setupTrunkWorkspace, setupWorkspace } from '../workspace/workspace_setup.js';
import {
  materializePlansForExecution,
  prepareWorkspaceRoundTrip,
  runPostExecutionWorkspaceSync,
  runPreExecutionWorkspaceSync,
} from '../workspace/workspace_roundtrip.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { resolveChatModel } from '../model_aliases.js';
import { tryMaterializeReferenceArtifactPathsForExecution } from '../reference_artifacts.js';
import { consumeLaunchedProjectRepositoryId } from '../session_environment.js';
import { recordLaunchKnownHead } from '../runner/launch_records.js';

const CHAT_EXECUTOR_ALIASES = new Map<string, string>([
  ['claude', ClaudeCodeExecutorName],
  [ClaudeCodeExecutorName, ClaudeCodeExecutorName],
  ['codex', CodexCliExecutorName],
  [CodexCliExecutorName, CodexCliExecutorName],
]);

export { resolveChatModel };

export interface ChatCommandOptions {
  executor?: string;
  model?: string;
  promptFile?: string;
  nonInteractive?: boolean;
  terminalInput?: boolean;
  headlessAdapter?: boolean;
  workspace?: string;
  autoWorkspace?: boolean;
  newWorkspace?: boolean;
  workspaceSync?: boolean;
  commit?: boolean;
  plan?: number;
  branch?: string;
  /** PR number for --branch. When the branch is not on origin (a fork PR), check out the PR ref. */
  prNumber?: number;
  /**
   * ID of a chat that the web interface starts, so that it can find the session. Without --trunk
   * or --branch, the chat runs in the current directory with no workspace setup.
   */
  projectChatId?: string;
  /** Custom session title that the web interface shows instead of the default. */
  title?: string;
  trunk?: boolean;
  /** Install the session tools of this set. The server decides if the session can use them. */
  sessionTools?: SessionToolSet;
  /**
   * The chat runs a conversation that the tim server owns, with a provider thread that a later chat
   * can resume. Only for a directory chat.
   */
  agentConversation?: AgentConversationRole;
  /** With `agentConversation`: the Codex thread or Claude session to resume. */
  resumeThread?: string;
  /** With `agentConversation`: the absolute path of the memory notes of the agent. */
  agentMemoryDirectory?: string;
  /** With `agentConversation`: the absolute path of the instructions of the user for the agent. */
  agentInstructionsFile?: string;
  /**
   * With `agentConversation` of the overseer: the absolute path of the directories of the project
   * agents. The agent can read their notes there.
   */
  projectAgentsDirectory?: string;
}

export interface ChatGlobalOptions {
  config?: string;
}

async function updateWorkspaceDescriptionFromPlan(
  baseDir: string,
  planData: PlanSchema
): Promise<void> {
  try {
    const workspaceMetadata = getWorkspaceInfoByPath(baseDir);
    if (!workspaceMetadata) {
      return;
    }

    const description = buildDescriptionFromPlan(planData);
    const planId = planData.id ? String(planData.id) : '';
    const prefixedDescription = planId ? `${planId} - ${description}` : description;
    const planTitle = getCombinedTitleFromSummary(planData);

    patchWorkspaceInfo(baseDir, {
      description: prefixedDescription,
      planId,
      planTitle: planTitle || '',
      issueUrls: planData.issue && planData.issue.length > 0 ? [...planData.issue] : [],
    });
  } catch (err) {
    warn(`Failed to update workspace description: ${err as Error}`);
  }
}

export function resolveChatExecutor(input: string | undefined): string | undefined {
  if (!input) {
    return undefined;
  }

  return CHAT_EXECUTOR_ALIASES.get(input.trim().toLowerCase());
}

export function inferExecutorFromModel(model: string | undefined): string | undefined {
  if (!model) {
    return undefined;
  }
  const m = model.trim().toLowerCase();
  if (m.includes('haiku') || m.includes('sonnet') || m.includes('opus') || m.includes('fable')) {
    return ClaudeCodeExecutorName;
  }
  if (m.startsWith('gpt')) {
    return CodexCliExecutorName;
  }
  return undefined;
}

/**
 * Resolve the executor name for an interactive command (chat/autoreview), applying the same
 * alias resolution, model inference, throw-on-explicit-unsupported, and warn-on-config-default
 * fallback behavior. Shared so the two commands cannot drift.
 */
export function resolveInteractiveExecutor(params: {
  explicitExecutor: string | undefined;
  configDefaultExecutor: string | undefined;
  resolvedModel: string | undefined;
  commandName: string;
}): string {
  const requestedExecutorRaw = params.explicitExecutor ?? params.configDefaultExecutor;
  const requestedExecutor =
    resolveChatExecutor(requestedExecutorRaw) ??
    (params.explicitExecutor === undefined
      ? inferExecutorFromModel(params.resolvedModel)
      : undefined);
  if (requestedExecutorRaw && !requestedExecutor) {
    const allowed = [...CHAT_EXECUTOR_ALIASES.keys()].join(', ');
    if (params.explicitExecutor) {
      throw new Error(
        `Executor '${requestedExecutorRaw}' is not supported by '${params.commandName}'. Supported executors: ${allowed}`
      );
    }
    // config.defaultExecutor is incompatible, fall back to DEFAULT_EXECUTOR
    console.warn(
      `Warning: defaultExecutor '${requestedExecutorRaw}' is not supported by '${params.commandName}'. Falling back to '${DEFAULT_EXECUTOR}'.`
    );
  }
  return requestedExecutor ?? DEFAULT_EXECUTOR;
}

export async function resolveOptionalPromptText(
  promptText: string | undefined,
  options: {
    promptFile?: string;
    stdinIsTTY?: boolean;
    tunnelActive?: boolean;
    readStdinWhenNotTTY?: boolean;
  },
  deps: PromptResolverDeps = {}
): Promise<string | undefined> {
  const tunnelActive = options.tunnelActive ?? false;
  const hasPromptFile = Boolean(options.promptFile);
  const shouldReadStdinWhenNotTTY =
    options.readStdinWhenNotTTY ?? (!tunnelActive && !hasPromptFile);

  return resolveOptionalPromptInput(
    {
      promptText,
      promptFile: options.promptFile,
      stdinIsTTY: options.stdinIsTTY,
      readStdinWhenNotTTY: shouldReadStdinWhenNotTTY,
      preferPositionalPrompt: true,
    },
    deps
  );
}

export async function handleChatCommand(
  promptText: string | undefined,
  options: ChatCommandOptions,
  globalOpts: ChatGlobalOptions
): Promise<void> {
  // Capture the server project ID before config loading or executor setup can start child processes.
  consumeLaunchedProjectRepositoryId();
  const config = await loadEffectiveConfig(globalOpts.config);
  if (options.trunk) {
    if (options.plan !== undefined || options.workspace !== undefined || options.newWorkspace) {
      throw new Error('--trunk cannot be combined with --plan, --workspace, or --new-workspace');
    }
    if (options.branch !== undefined) {
      throw new Error('--trunk cannot be combined with --branch');
    }
  }
  if (options.branch !== undefined && options.plan !== undefined) {
    throw new Error('--branch cannot be combined with --plan; the plan selects its own branch');
  }
  if (options.prNumber !== undefined && options.branch === undefined) {
    throw new Error('--pr-number requires --branch');
  }
  // Trunk chats run in an auto-selected workspace that has the trunk branch checked out.
  const autoWorkspace = options.autoWorkspace === true || options.trunk === true;
  const workspaceMode =
    options.workspace !== undefined ||
    autoWorkspace ||
    options.newWorkspace === true ||
    options.plan !== undefined ||
    options.branch !== undefined;

  const projectChatId = options.projectChatId
    ? z.string().uuid().parse(options.projectChatId)
    : undefined;
  // Without --trunk or --branch, a chat that the web interface starts runs in the current
  // directory, with no workspace setup.
  const directoryChat =
    projectChatId !== undefined && !options.trunk && options.branch === undefined;
  if (directoryChat && workspaceMode) {
    throw new Error(
      '--project-chat-id without --trunk or --branch cannot be combined with --plan or workspace options'
    );
  }

  if (options.resumeThread !== undefined && !options.agentConversation) {
    throw new Error('--resume-thread requires --agent-conversation');
  }
  if (options.agentMemoryDirectory !== undefined) {
    if (!options.agentConversation) {
      throw new Error('--agent-memory-directory requires --agent-conversation');
    }
    if (!path.isAbsolute(options.agentMemoryDirectory)) {
      throw new Error('--agent-memory-directory must be an absolute path');
    }
  }
  if (options.agentInstructionsFile !== undefined) {
    if (!options.agentConversation) {
      throw new Error('--agent-instructions-file requires --agent-conversation');
    }
    if (!path.isAbsolute(options.agentInstructionsFile)) {
      throw new Error('--agent-instructions-file must be an absolute path');
    }
  }
  if (options.projectAgentsDirectory !== undefined) {
    if (options.agentConversation !== 'overseer') {
      throw new Error('--project-agents-directory requires --agent-conversation overseer');
    }
    if (!path.isAbsolute(options.projectAgentsDirectory)) {
      throw new Error('--project-agents-directory must be an absolute path');
    }
  }
  if (options.agentConversation && !directoryChat) {
    throw new Error(
      '--agent-conversation requires a directory chat: --project-chat-id without --trunk or --branch'
    );
  }

  // Validate that workspace-modifier flags require workspace mode
  if (!workspaceMode) {
    if (options.commit) {
      throw new Error('--commit requires a workspace option (-w, --aw, --nw, or --plan)');
    }
  }

  const resolvedModel = resolveChatModel(options.model);
  const tunnelActive = isTunnelActive();
  const noninteractive = options.nonInteractive === true;
  // Resolve repo root from config/plan arg once, for both plan resolution and workspace setup.
  // The directory of an agent conversation can be inside an unrelated repository.
  const configRepoRoot = options.agentConversation
    ? process.cwd()
    : options.plan || globalOpts.config
      ? await resolveRepoRoot(globalOpts.config)
      : (await getGitRoot()) || process.cwd();
  const workspaceConfig =
    path.resolve(configRepoRoot) === path.resolve(process.cwd())
      ? config
      : await loadEffectiveConfig(globalOpts.config, { cwd: configRepoRoot });

  const executorName = resolveInteractiveExecutor({
    explicitExecutor: options.executor,
    configDefaultExecutor: workspaceConfig.defaultExecutor,
    resolvedModel,
    commandName: 'tim chat',
  });
  const { sharedExecutorOptions, terminalInputEnabled } = buildInteractiveExecutorOptions({
    baseDir: process.cwd(),
    model: resolvedModel,
    noninteractive,
    requestedTerminalInput: options.terminalInput,
    configTerminalInput: workspaceConfig.terminalInput,
    stdinIsTTY: process.stdin.isTTY,
  });
  const prompt = await resolveOptionalPromptText(promptText, {
    promptFile: options.promptFile,
    stdinIsTTY: process.stdin.isTTY,
    tunnelActive,
    readStdinWhenNotTTY: terminalInputEnabled && !tunnelActive,
  });

  let currentBaseDir = process.cwd();
  let currentPlanFile = '';
  let currentPlanData: PlanSchema | undefined;
  let touchedWorkspacePath: string | null = null;
  let roundTripContext: Awaited<ReturnType<typeof prepareWorkspaceRoundTrip>> = null;
  let executionError: unknown;
  let executorStarted = false;
  let planWatcher: ReturnType<typeof watchPlanFile> | undefined;
  let researchSession: CollaborativeAgentSession | undefined;
  let referenceArtifactPaths: string[] = [];

  if (options.plan) {
    const resolvedPlan = await resolvePlanByNumericId(options.plan, configRepoRoot);
    currentPlanFile = resolvedPlan.planPath ?? '';
    currentPlanData = resolvedPlan.plan;
  }

  const customTitle = options.title?.trim() || undefined;
  await runWithHeadlessAdapterIfEnabled({
    enabled: options.headlessAdapter === true || !tunnelActive,
    command: 'chat',
    interactive: !noninteractive,
    plan: currentPlanData
      ? {
          id: currentPlanData.id,
          uuid: currentPlanData.uuid,
          title: currentPlanData.title,
        }
      : undefined,
    sessionInfo:
      projectChatId || customTitle
        ? {
            ...(projectChatId
              ? {
                  projectChatId,
                  chatKind: directoryChat ? ('directory' as const) : ('trunk' as const),
                }
              : {}),
            // A directory chat shows its directory, also when it is inside a repository.
            ...(directoryChat ? { workspacePath: process.cwd() } : {}),
            ...(customTitle ? { customTitle } : {}),
            ...(options.agentConversation ? { agentConversation: options.agentConversation } : {}),
          }
        : undefined,
    callback: async () => {
      // The executors do not log the initial prompt, so show it in the session as user input.
      if (prompt?.trim()) {
        sendStructured({
          type: 'user_terminal_input',
          content: prompt,
          timestamp: new Date().toISOString(),
        });
      }
      const adapter = getLoggerAdapter();
      const waitingForMessage = !prompt?.trim() || prompt.startsWith(CHAT_WAIT_INSTRUCTION);
      let stopTitleGeneration: (() => void) | undefined;
      if (!customTitle && waitingForMessage && adapter instanceof HeadlessAdapter) {
        adapter.setUserInputObserver((content) => {
          if (!content.trim()) return;
          adapter.setUserInputObserver(undefined);
          if (!adapter.customTitle) {
            stopTitleGeneration = startSessionTitleGeneration(content, workspaceConfig);
          }
        });
      } else if (!customTitle && prompt?.trim()) {
        stopTitleGeneration = startSessionTitleGeneration(prompt, workspaceConfig);
      }
      try {
        if (options.trunk) {
          // A trunk chat often moves between branches, for example to rebase a plan. Never
          // commit or push for it at the end; only the agent does that, when asked.
          currentBaseDir = await setupTrunkWorkspace(configRepoRoot, workspaceConfig, 'tim chat', {
            nonInteractive: options.nonInteractive,
          });
          if (projectChatId) {
            updateHeadlessSessionInfo({ workspacePath: currentBaseDir });
          }
          touchedWorkspacePath = currentBaseDir;
        } else if (workspaceMode) {
          currentBaseDir = configRepoRoot;

          // --plan and --branch imply auto-workspace selection when no explicit workspace
          // option is set
          const useAutoWorkspace =
            autoWorkspace ||
            ((options.plan !== undefined || options.branch !== undefined) &&
              !options.workspace &&
              !options.newWorkspace);

          // The head branch of a fork PR is not on origin. Check out the PR ref
          // (refs/pull/<n>/head) as a detached HEAD instead. Changes cannot be pushed back.
          const checkoutForkPr =
            options.branch !== undefined &&
            options.prNumber !== undefined &&
            !(await remoteBranchExists(configRepoRoot, options.branch));

          // With --plan, setupWorkspace resolves the plan's branch and base branch itself,
          // the same way `tim agent` does. With --branch, check out that existing branch.
          const workspaceResult = await setupWorkspace(
            {
              workspace: options.workspace,
              autoWorkspace: useAutoWorkspace,
              newWorkspace: options.newWorkspace,
              nonInteractive: options.nonInteractive,
              planId: currentPlanData?.id,
              planUuid: currentPlanData?.uuid,
              ...(options.branch && !checkoutForkPr
                ? {
                    checkoutBranch: options.branch,
                    branchName: options.branch,
                    createBranch: false,
                  }
                : {}),
              // Never detach HEAD in the primary checkout for a fork PR.
              ...(checkoutForkPr ? { requireWorkspace: true } : {}),
              allowPrimaryWorkspaceWhenLocked: true,
            },
            currentBaseDir,
            currentPlanFile || undefined,
            workspaceConfig,
            'tim chat'
          );
          currentBaseDir = workspaceResult.baseDir;
          currentPlanFile = workspaceResult.planFile;
          touchedWorkspacePath = currentBaseDir;

          if (checkoutForkPr) {
            log(
              `Branch "${options.branch}" is not on origin. Checking out refs/pull/${options.prNumber}/head for a fork PR. Tim will not commit or push changes from this chat.`
            );
            const head = await checkoutPrBranch({
              branch: options.branch!,
              prNumber: options.prNumber,
              skipDirtyCheck: true,
              cwd: currentBaseDir,
            });
            // Origin has this commit, but no branch of origin does.
            if (head) recordLaunchKnownHead(head);
          } else if (path.resolve(currentBaseDir) !== path.resolve(configRepoRoot)) {
            roundTripContext = await prepareWorkspaceRoundTrip({
              workspacePath: currentBaseDir,
              workspaceSyncEnabled: options.workspaceSync !== false,
              branchCreatedDuringSetup: workspaceResult.branchCreatedDuringSetup,
              commitMessage: 'workspace chat session',
            });
          }

          if (roundTripContext) {
            await runPreExecutionWorkspaceSync(roundTripContext);

            const materializedPlanFile = await materializePlansForExecution(
              currentBaseDir,
              currentPlanData?.id
            );
            if (materializedPlanFile) {
              currentPlanFile = materializedPlanFile;
            }

            if (currentPlanData) {
              referenceArtifactPaths = await tryMaterializeReferenceArtifactPathsForExecution(
                currentBaseDir,
                currentPlanData.id
              );
            }
          }

          if (currentPlanData) {
            await updateWorkspaceDescriptionFromPlan(currentBaseDir, currentPlanData);
          }
        }

        if (!workspaceMode && !options.trunk && !directoryChat) {
          try {
            await trackJjSessionBookmarks(currentBaseDir);
          } catch (err) {
            warn(`Failed to track stack bookmarks in ${currentBaseDir}: ${err as Error}`);
          }
        }

        let persistentThread: PersistentThreadOptions | undefined;
        if (options.agentConversation) {
          const memoryDirectory = options.agentMemoryDirectory;
          const instructions = [
            AGENT_CONVERSATION_INSTRUCTIONS[options.agentConversation],
            RESEARCH_SUBAGENT_INSTRUCTIONS,
          ];
          if (options.agentInstructionsFile) {
            const section = await buildAgentInstructionsSection(options.agentInstructionsFile);
            if (section) instructions.push(section);
          }
          if (memoryDirectory) {
            instructions.push(
              await buildAgentMemoryInstructions(options.agentConversation, memoryDirectory)
            );
          }
          const { projectAgentsDirectory } = options;
          if (projectAgentsDirectory) {
            instructions.push(buildProjectNotesInstructions(projectAgentsDirectory));
          }
          persistentThread = {
            ...(options.resumeThread ? { resumeThreadId: options.resumeThread } : {}),
            developerInstructions: instructions.join('\n\n'),
            ...(memoryDirectory ? { memoryDirectory } : {}),
            ...(projectAgentsDirectory ? { readOnlyDirectories: [projectAgentsDirectory] } : {}),
          };
        }

        const timEnvironment = buildTimWorkspaceCommandEnvironmentOptionsForPath(
          workspaceConfig,
          currentBaseDir,
          currentPlanData
            ? {
                planId: currentPlanData.id,
                planUuid: currentPlanData.uuid,
                planFilePath: currentPlanFile,
                branch: currentPlanData.branch,
              }
            : null,
          configRepoRoot
        );
        // The research subagents of an agent conversation, which live as long as this process.
        if (options.agentConversation && isCollaborativeAgentExecutor(executorName)) {
          researchSession = await CollaborativeAgentSession.create({
            orchestratorExecutor: executorName,
            noninteractive,
            research: {
              config: workspaceConfig,
              workingDirectory: currentBaseDir,
              timEnvironment,
            },
          });
        }

        const executor = buildExecutorAndLog(
          executorName,
          {
            ...sharedExecutorOptions,
            baseDir: currentBaseDir,
            showImageTool: true,
            sessionManagementTools: options.sessionTools,
            ...(persistentThread ? { persistentThread } : {}),
            ...(researchSession
              ? {
                  claudeAgentToolContext: researchSession.claudeAgentToolContext,
                  claudePermissionPromptCoordinator:
                    researchSession.claudePermissionPromptCoordinator,
                  codexDynamicToolProvider: researchSession.codexDynamicToolProvider,
                  orchestratorInputAdapter: researchSession.orchestratorInputAdapter,
                  hasActiveCollaborativeSubagents: researchSession.hasActiveSubagents,
                }
              : {}),
            timEnvironment,
          },
          workspaceConfig
        );
        let promptWithReferenceArtifacts = prompt;
        const referenceArtifactsSection = currentPlanData
          ? buildReferenceArtifactsSection(referenceArtifactPaths)
          : '';
        if (referenceArtifactsSection) {
          promptWithReferenceArtifacts = promptWithReferenceArtifacts
            ? `${promptWithReferenceArtifacts}\n\n${referenceArtifactsSection.trimEnd()}`
            : referenceArtifactsSection;
        }
        // Add linked issues only to an existing prompt. Without a prompt the chat waits for the
        // user, and the issue list alone must not start a turn.
        const linkedIssuesSection = currentPlanData
          ? buildLinkedIssuesSection(currentPlanData.issue)
          : '';
        if (linkedIssuesSection && promptWithReferenceArtifacts) {
          promptWithReferenceArtifacts = `${promptWithReferenceArtifacts}\n\n${linkedIssuesSection.trimEnd()}`;
        }

        const promptForExecution =
          executorName === CodexCliExecutorName
            ? (promptWithReferenceArtifacts ?? '')
            : promptWithReferenceArtifacts;

        const loggerAdapter = getLoggerAdapter();
        if (currentPlanFile && loggerAdapter instanceof HeadlessAdapter) {
          planWatcher = watchPlanFile(currentPlanFile, ({ content, tasks }) => {
            loggerAdapter.sendPlanContent(content, tasks);
          });
        }

        executorStarted = true;
        await executor.execute(promptForExecution, {
          planId: currentPlanData?.id ? String(currentPlanData.id) : 'chat',
          planTitle: currentPlanData?.title || 'Chat Session',
          planFilePath: currentPlanFile,
          executionMode: 'bare',
          interactiveSession: true,
        });

        if (options.commit) {
          await commitAll('workspace chat session', currentBaseDir);
        }
      } catch (err) {
        executionError = err;
      } finally {
        if (adapter instanceof HeadlessAdapter) adapter.setUserInputObserver(undefined);
        stopTitleGeneration?.();
        try {
          await researchSession?.close();
        } catch (err) {
          warn(`Failed to stop the research subagents: ${err as Error}`);
        }
        await planWatcher?.closeAndFlush();
        planWatcher = undefined;

        // Save the plan file before the workspace sync deletes it, also when the executor failed.
        let planSaveError: unknown;
        if (executorStarted && currentPlanFile && currentPlanData) {
          try {
            await refreshBeforeRead();
            await savePlanFileAfterRun(currentPlanData.id, currentBaseDir, { config });
          } catch (err) {
            planSaveError = err;
          }
        }

        let roundTripError: unknown;
        // Post-sync always runs when workspace roundtrip is active (matching generate/agent).
        // It commits and pushes as part of the workspace lifecycle, independent of --commit.
        if (roundTripContext) {
          try {
            // The agent can move to other branches during a chat. Do not commit or push
            // unless the workspace is still on the chat's own branch.
            await runPostExecutionWorkspaceSync(roundTripContext, 'workspace chat session', {
              requireRefCheckedOut: true,
            });
          } catch (err) {
            roundTripError = err;
          }
        }

        if (touchedWorkspacePath) {
          try {
            touchWorkspaceInfo(touchedWorkspacePath);
          } catch (err) {
            warn(`Failed to update workspace last used time: ${err as Error}`);
          }
        }

        if (executionError) {
          if (planSaveError) {
            error((planSaveError as Error).message);
          }
          if (roundTripError) {
            warn(`Workspace sync failed after chat error: ${roundTripError as Error}`);
          }
          throw executionError;
        }

        if (planSaveError) {
          if (roundTripError) {
            warn(`Workspace sync failed after plan save error: ${roundTripError as Error}`);
          }
          throw planSaveError;
        }

        if (roundTripError) {
          throw roundTripError;
        }
      }
    },
  });
}
