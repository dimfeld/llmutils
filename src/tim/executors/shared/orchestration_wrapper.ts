import {
  wrapWithHobbyOrchestration,
  wrapWithOrchestration,
  wrapWithOrchestrationSimple,
  wrapWithOrchestrationTdd,
} from './orchestrator_prompt.ts';
import type { OrchestrationOptions } from './orchestration_options.ts';

export type OrchestrationExecutionMode = 'normal' | 'simple' | 'tdd';

function nativeSubagentGuidance(options: OrchestrationOptions): string {
  const executor = options.orchestratorExecutor;
  if (!executor) {
    return '';
  }
  const nativeName = executor === 'codex-cli' ? 'Codex' : 'Claude Code';
  const timMethod = options.agentMessagingEnabled ? 'StartTimAgent' : '`tim subagent`';
  return `## Native Subagents

You may use your native ${nativeName} subagent tools for a delegated assignment when those tools are available and you would select \`${executor}\` as the subagent executor. If another executor is selected or configured, use the tim delegation method for that executor. The instructions below to use ${timMethod} for an assignment also permit this native alternative.

Give native subagents the complete assignment, role instructions, constraints, verification, and expected handoff they need. Native agents do not automatically receive tim subagent prompts, configured role instructions, model settings, or tim agent messaging tools; supply the relevant instructions and use the native tools to communicate. If the native tools cannot honor a required model or role setting, use the tim delegation method. Instructions below to message or finish a tim agent apply only to tim agents; manage native agents with native tools. Coordinate shared file ownership and wait for results. Apply the same TDD ordering, testing, review-fix scope, and completion rules to either delegation method. When a formal review is required, run the specified one-shot tim review command; a native reviewer cannot replace it.

`;
}

/**
 * Applies the execution-mode-specific orchestration wrapper while keeping the
 * shared executor options in one place.
 *
 * Simple mode intentionally does not receive `reviewExecutor`, and only TDD
 * mode receives `simpleMode`. These omissions preserve the existing prompt
 * behavior for those wrappers.
 */
export function wrapForExecutionMode(
  mode: OrchestrationExecutionMode,
  contextContent: string,
  planId: string,
  options: OrchestrationOptions
): string {
  let prompt: string;
  if (options.quality === 'hobby') {
    prompt = wrapWithHobbyOrchestration(contextContent, planId, options);
    return `${nativeSubagentGuidance(options)}${prompt}`;
  }
  const { reviewExecutor, simpleMode, ...sharedOptions } = options;

  switch (mode) {
    case 'normal':
      prompt = wrapWithOrchestration(contextContent, planId, {
        ...sharedOptions,
        reviewExecutor,
      });
      break;
    case 'simple':
      prompt = wrapWithOrchestrationSimple(contextContent, planId, sharedOptions);
      break;
    case 'tdd':
      prompt = wrapWithOrchestrationTdd(contextContent, planId, {
        ...sharedOptions,
        simpleMode,
        reviewExecutor,
      });
      break;
    default:
      throw new Error('Unsupported orchestration execution mode');
  }
  return `${nativeSubagentGuidance(options)}${prompt}`;
}
