import yaml from 'yaml';
import { writeStdout } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { RepositoryConfigResolver } from '../repository_config_resolver.js';

function ensureTrailingNewline(text: string): string {
  return text.endsWith('\n') ? text : `${text}\n`;
}

export async function handleShowConfigCommand(_options: any, command: any): Promise<void> {
  const globalOpts = command.parent?.opts?.() ?? {};
  const config = await loadEffectiveConfig(globalOpts.config, {
    cwd: process.cwd(),
    quiet: true,
  });
  const output = yaml.stringify(config, {
    lineWidth: 0,
  });
  writeStdout(ensureTrailingNewline(output));
}

/**
 * Prints the path to the project-level tim config. Uses the repository config when one
 * exists, otherwise the external storage config path for this repository.
 */
export async function handleConfigPathCommand(_options: unknown, command: any): Promise<void> {
  const globalOpts = command.parent?.opts?.() ?? {};
  const resolver = await RepositoryConfigResolver.create({
    overridePath: globalOpts.config,
    cwd: process.cwd(),
  });
  const resolution = await resolver.resolve();
  if (!resolution.configPath) {
    throw new Error('Could not determine the project configuration path');
  }
  writeStdout(`${resolution.configPath}\n`);
}
