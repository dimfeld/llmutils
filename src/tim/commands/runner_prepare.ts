// `tim runner prepare-project`, which the server runs on a managed machine.

import { writeStdout } from '../../logging.js';
import { PREPARE_RESULT_PREFIX, prepareProject } from '../runner/project_prepare.js';
import { requireManagedRunner } from './runner_github.js';
import { getRootCommand } from './project_create_shared.js';

export interface RunnerPrepareProjectCommandOptions {
  path: string;
  base?: string;
  jj?: boolean;
  previousScript?: string;
  previousHash?: string;
}

export async function handleRunnerPrepareProjectCommand(
  options: RunnerPrepareProjectCommandOptions,
  command: any
): Promise<void> {
  await requireManagedRunner();
  const { previousScript, previousHash } = options;
  const result = await prepareProject({
    path: options.path,
    base: options.base,
    jj: options.jj,
    previousScript:
      previousScript && previousHash ? { path: previousScript, hash: previousHash } : undefined,
    configPath: getRootCommand(command).opts().config,
  });
  // On its own line, also after output without a line end.
  writeStdout(`\n${PREPARE_RESULT_PREFIX}${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
}
