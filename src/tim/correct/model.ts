import type { TimConfig } from '../configSchema.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { ClaudeCodeExecutorName, CodexCliExecutorName } from '../executors/schemas.js';

/** Sends one prompt to a model, and returns its final message. */
export type ModelFunction = (prompt: string) => Promise<string>;

export interface CorrectModelSelection {
  executorName: typeof ClaudeCodeExecutorName | typeof CodexCliExecutorName;
  model: string | undefined;
}

/** Claude Opus. */
const DEFAULT_CLAUDE_MODEL = 'opus';

/** The tools of the proposal step. */
const REPOSITORY_TOOLS = ['Read', 'Grep', 'Glob'];

/** Tools that no step needs. The prompts contain untrusted text. */
const DISALLOWED_TOOLS = [
  'Agent',
  'Bash',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Task',
  'WebFetch',
  'WebSearch',
  'Write',
];

/** The strong model for the cluster and proposal steps. */
export function resolveCorrectExecutor(config: Pick<TimConfig, 'correct'>): CorrectModelSelection {
  const executorName = config.correct?.executor ?? ClaudeCodeExecutorName;
  return {
    executorName,
    model:
      config.correct?.model ??
      (executorName === ClaudeCodeExecutorName ? DEFAULT_CLAUDE_MODEL : undefined),
  };
}

/** A model function for a step that only reads its prompt, which contains untrusted text. */
export function createTextModel(
  selection: CorrectModelSelection,
  config: TimConfig,
  baseDir: string,
  title: string
): ModelFunction {
  return createModel(selection, config, baseDir, title, []);
}

/** A model function for a step that can also read and search the repository in `baseDir`. */
export function createRepositoryModel(
  selection: CorrectModelSelection,
  config: TimConfig,
  baseDir: string,
  title: string
): ModelFunction {
  return createModel(selection, config, baseDir, title, REPOSITORY_TOOLS);
}

function createModel(
  selection: CorrectModelSelection,
  config: TimConfig,
  baseDir: string,
  title: string,
  allowedTools: readonly string[]
): ModelFunction {
  return async (prompt: string): Promise<string> => {
    const executor = buildExecutorAndLog(
      selection.executorName,
      {
        baseDir,
        model: selection.model,
        noninteractive: true,
        timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(config, baseDir),
      },
      config,
      selection.executorName === ClaudeCodeExecutorName
        ? {
            allowAllTools: false,
            includeDefaultTools: false,
            allowedTools: [...allowedTools],
            disallowedTools: DISALLOWED_TOOLS,
          }
        : {}
    );
    const result = await executor.execute(prompt, {
      planId: 'correct',
      planTitle: title,
      captureOutput: 'result',
      executionMode: 'bare',
      readOnly: true,
    });
    return typeof result === 'string' ? result : (result?.content ?? '');
  };
}
