import { createClaudePermissionPromptCoordinator } from '../../executors/claude_code/claude_permission_prompt_coordinator.js';
import type { ClaudePermissionPromptCoordinator } from '../../executors/claude_code/claude_mcp_protocol.js';
import {
  createClaudeAgentLauncher,
  type ClaudeAgentLauncherOptions,
} from '../../executors/claude_code/claude_agent_launcher.js';
import {
  createClaudeAgentToolDispatcher,
  getClaudeAgentToolNames,
  type ClaudeAgentToolContext,
} from '../../executors/claude_code/claude_mcp_protocol.js';
import {
  createCodexAgentLauncher,
  type CodexAgentLauncherOptions,
} from '../../executors/codex_cli/codex_agent_launcher.js';
import {
  createCodexAgentToolDispatcher,
  createCodexAgentToolProvider,
} from '../../executors/codex_cli/codex_agent_tools.js';
import type { CodexDynamicToolProvider } from '../../executors/codex_cli/app_server_dynamic_tools.js';
import {
  AgentManager,
  createAgentManager,
  createAgentPreparation,
  createResearchAgentPreparation,
  type ResearchPreparationOptions,
  type AgentLauncher,
} from '../../agent_messaging/index.js';
import {
  AGENT_EXECUTORS,
  MAX_RESEARCH_SUBAGENTS,
  RESEARCH_AGENT_TYPES,
  type AgentExecutor,
} from '../../agent_messaging/contracts.js';
import { sendStructured } from '../../../logging.js';
import { DeferredAgentInputAdapter } from '../../agent_messaging/agent_input_adapter.js';
import type {
  AgentInputDelivery,
  AgentInputMessage,
  AgentLaunchHandle,
  AgentLaunchRequest,
} from '../../agent_messaging/agent_manager_types.js';
import {
  createAgentEnvironmentIdentity,
  type OrchestratorEnvironmentIdentity,
} from '../../agent_messaging/environment.js';

export type CollaborativeAgentSessionOptions = {
  readonly orchestratorExecutor: AgentExecutor;
  readonly noninteractive: boolean;
} & (
  | {
      readonly planId: number;
      readonly repositoryRoot: string;
      readonly configPath?: string;
      readonly research?: undefined;
    }
  /** The session of an agent conversation: the root can start a few read-only researchers only. */
  | { readonly research: ResearchPreparationOptions }
);

/**
 * Root input of an agent conversation. The server records the input that the session reports, so
 * report each message of a subagent, which would otherwise not be in the conversation.
 */
class ReportedAgentInputAdapter extends DeferredAgentInputAdapter {
  public override async deliver(message: AgentInputMessage): Promise<AgentInputDelivery> {
    const delivery = await super.deliver(message);
    if (delivery !== 'temporarily-unavailable') {
      sendStructured({
        type: 'user_terminal_input',
        content: message.content,
        source: 'session',
        sourceName: message.source.name,
        timestamp: new Date().toISOString(),
      });
    }
    return delivery;
  }
}

/**
 * Owns activation-only state for one root `tim agent` session, or for the research subagents of
 * one `tim chat` process of an agent conversation.
 *
 * This composition belongs to the root command because it binds provider
 * launchers and tool transports to the provider-neutral AgentManager. The
 * agent-messaging package itself only owns the manager and its contracts.
 */
export class CollaborativeAgentSession {
  public readonly manager: AgentManager;
  public readonly claudePermissionPromptCoordinator: ClaudePermissionPromptCoordinator;
  public readonly claudeAgentToolContext: ClaudeAgentToolContext;
  public readonly codexDynamicToolProvider: CodexDynamicToolProvider;
  public readonly orchestratorEnvironmentIdentity: OrchestratorEnvironmentIdentity;
  /** Deferred root input bound by the active Claude or Codex orchestrator turn. */
  public readonly orchestratorInputAdapter: DeferredAgentInputAdapter;
  /** Result-time keep-alive check used by the root Claude executor. */
  public readonly hasActiveSubagents = (): boolean => this.manager.subagentCount > 0;

  private closePromise: Promise<void> | undefined;

  private constructor(
    manager: AgentManager,
    permissionPromptCoordinator: ClaudePermissionPromptCoordinator,
    claudeAgentToolContext: ClaudeAgentToolContext,
    codexDynamicToolProvider: CodexDynamicToolProvider,
    orchestratorInputAdapter: DeferredAgentInputAdapter,
    orchestratorEnvironmentIdentity: OrchestratorEnvironmentIdentity,
    private readonly researchOnly: boolean
  ) {
    this.manager = manager;
    this.claudePermissionPromptCoordinator = permissionPromptCoordinator;
    this.claudeAgentToolContext = claudeAgentToolContext;
    this.codexDynamicToolProvider = codexDynamicToolProvider;
    this.orchestratorInputAdapter = orchestratorInputAdapter;
    this.orchestratorEnvironmentIdentity = orchestratorEnvironmentIdentity;
  }

  public static async create(
    options: CollaborativeAgentSessionOptions
  ): Promise<CollaborativeAgentSession> {
    const permissionPromptCoordinator = createClaudePermissionPromptCoordinator();
    const researchOnly = options.research !== undefined;
    const orchestratorInputAdapter = researchOnly
      ? new ReportedAgentInputAdapter()
      : new DeferredAgentInputAdapter();
    let manager: AgentManager | undefined;
    let launcher: AgentLauncher | undefined;
    const deferredLauncher: AgentLauncher = {
      launch: async (request: AgentLaunchRequest): Promise<AgentLaunchHandle> => {
        if (launcher === undefined) {
          throw new Error('Collaborative agent launchers are not ready');
        }
        return launcher.launch(request);
      },
    };

    try {
      const agentPreparer = options.research
        ? createResearchAgentPreparation(options.research)
        : createAgentPreparation({
            planId: options.planId,
            configPath: options.configPath,
            repositoryRoot: options.repositoryRoot,
          });
      manager = await createAgentManager({
        orchestratorExecutor: options.orchestratorExecutor,
        agentPreparer,
        agentLauncher: deferredLauncher,
        orchestratorInputAdapter,
        ...(researchOnly
          ? {
              allowedAgentTypes: RESEARCH_AGENT_TYPES,
              maxSubagents: MAX_RESEARCH_SUBAGENTS,
              // The server does not stop an idle conversation while research runs.
              onSubagentCountChange: (active: number): void => {
                sendStructured({
                  type: 'research_agents',
                  active,
                  timestamp: new Date().toISOString(),
                });
              },
            }
          : {}),
      });

      const claudeDispatcher = createClaudeAgentToolDispatcher(manager);
      const codexDispatcher = createCodexAgentToolDispatcher(manager);
      const claudeLauncherOptions: ClaudeAgentLauncherOptions = {
        dispatcher: claudeDispatcher,
        permissionPromptCoordinator,
        noninteractive: options.noninteractive,
        messagingDirectory: manager.sessionRuntime.runtime.rootPath,
      };
      const codexLauncherOptions: CodexAgentLauncherOptions = {
        dispatcher: codexDispatcher,
        messagingDirectory: manager.sessionRuntime.runtime.rootPath,
      };
      const claudeLauncher = createClaudeAgentLauncher(claudeLauncherOptions);
      const codexLauncher = createCodexAgentLauncher(codexLauncherOptions);
      launcher = {
        launch: (request: AgentLaunchRequest): Promise<AgentLaunchHandle> => {
          switch (request.identity.executor) {
            case 'claude-code':
              return claudeLauncher.launch(request);
            case 'codex-cli':
              return codexLauncher.launch(request);
            default: {
              const unsupportedExecutor: never = request.identity.executor;
              throw new Error(
                `Unsupported collaborative agent executor: ${String(unsupportedExecutor)}`
              );
            }
          }
        },
      };

      const claudeAgentToolContext: ClaudeAgentToolContext = {
        caller: manager.orchestratorIdentity,
        allowedTools: new Set(getClaudeAgentToolNames('orchestrator')),
        dispatcher: claudeDispatcher,
        ...(researchOnly ? { researchOnly } : {}),
      };
      const codexDynamicToolProvider = createCodexAgentToolProvider({
        caller: manager.orchestratorIdentity,
        dispatcher: codexDispatcher,
        ...(researchOnly ? { researchOnly } : {}),
      });
      const orchestratorEnvironmentIdentity = createAgentEnvironmentIdentity(
        manager.sessionRuntime.runtime.rootPath,
        manager.orchestratorIdentity
      );

      return new CollaborativeAgentSession(
        manager,
        permissionPromptCoordinator,
        claudeAgentToolContext,
        codexDynamicToolProvider,
        orchestratorInputAdapter,
        orchestratorEnvironmentIdentity,
        researchOnly
      );
    } catch (error) {
      await manager?.close().catch(() => undefined);
      await orchestratorInputAdapter.release().catch(() => undefined);
      await permissionPromptCoordinator.dispose().catch(() => undefined);
      throw error;
    }
  }

  /** Shut down agents, root input, and the shared Claude coordinator in order. */
  public close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closePromise = (async (): Promise<void> => {
      let firstError: unknown;
      try {
        // A research has no work to save, and the server waits for the process to end. A graceful
        // stop of the manager could take minutes.
        if (this.researchOnly) await this.forceStopSubagents();
        await this.manager.close();
      } catch (error) {
        firstError = error;
      }
      try {
        await this.orchestratorInputAdapter.release();
      } catch (error) {
        firstError ??= error;
      }
      try {
        await this.claudePermissionPromptCoordinator.dispose();
      } catch (error) {
        firstError ??= error;
      }
      if (firstError !== undefined) throw firstError;
    })();
    return this.closePromise;
  }

  private async forceStopSubagents(): Promise<void> {
    const root = this.manager.orchestratorIdentity;
    const { agents } = this.manager.listAgents(root);
    await Promise.allSettled(
      agents.map((agent) => this.manager.stopAgent(root, { name: agent.name, force: true }))
    );
  }
}

export function isCollaborativeAgentExecutor(value: string): value is AgentExecutor {
  return (AGENT_EXECUTORS as readonly string[]).includes(value);
}
