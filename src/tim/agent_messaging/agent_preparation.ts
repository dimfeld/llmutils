import { getUsingJj } from '../../common/git.js';
import type { TimWorkspaceCommandEnvironmentOptions } from '../../common/env.js';
import type { TimConfig } from '../configSchema.js';
import { getResearcherPrompt } from '../executors/claude_code/agent_prompts.js';
import { prepareSubagentExecution } from '../subagents/service.js';
import type { SubagentPreparationRequest } from '../subagents/types.js';
import type {
  AgentPreparation,
  AgentPreparationRequest,
  PreparedAgentExecution,
} from './agent_manager_types.js';

export interface AgentPreparationOptions {
  readonly planId: number;
  readonly configPath?: string;
  /** Explicit subagent model override for callers that intentionally provide one. */
  readonly model?: string;
  readonly repositoryRoot?: string;
}

/**
 * Build the preparation dependency used by AgentManager.
 *
 * Implementer, tester, TDD-test, and collaborative reviewer agents use the
 * reusable preparation boundary. Reviewers remain separate from the formal
 * one-shot review command and receive their read-only prompt context here.
 */
export function createAgentPreparation(options: AgentPreparationOptions): AgentPreparation {
  return {
    prepare: async (request: AgentPreparationRequest): Promise<PreparedAgentExecution> => {
      if (request.identity.type === 'researcher') {
        throw new Error('A researcher has no plan preparation');
      }
      const preparationRequest: SubagentPreparationRequest = {
        agentType: request.identity.type,
        planId: options.planId,
        executor: request.identity.executor,
        model: options.model,
        configPath: options.configPath,
        repositoryRoot: options.repositoryRoot,
        inputPolicy: {
          type: 'resolved',
          initialMessage: request.initialMessage,
        },
        promptContext: request.promptContext,
      };
      const prepared = await prepareSubagentExecution(preparationRequest);
      // The preparation service also serves roles AgentManager does not run as
      // persistent agents (the one-shot advisor), so its agentType is wider than
      // AgentType. The prepared role is exactly the requested identity's type.
      return { ...prepared, agentType: request.identity.type };
    },
  };
}

export interface ResearchPreparationOptions {
  readonly config: TimConfig;
  /** The directory of the conversation. It is used as it is, also inside another repository. */
  readonly workingDirectory: string;
  readonly timEnvironment: TimWorkspaceCommandEnvironmentOptions;
}

/** Preparation for the researchers of an agent conversation, which has no plan. */
export function createResearchAgentPreparation(
  options: ResearchPreparationOptions
): AgentPreparation {
  return {
    prepare: async (request: AgentPreparationRequest): Promise<PreparedAgentExecution> => ({
      agentType: request.identity.type,
      executor: request.identity.executor,
      // The provider default. The roles of `subagents` in the config are roles of plan work.
      model: undefined,
      gitRoot: options.workingDirectory,
      useJj: await getUsingJj(options.workingDirectory),
      prompt: getResearcherPrompt(request.initialMessage, request.identity.name),
      config: options.config,
      timEnvironment: options.timEnvironment,
    }),
  };
}
