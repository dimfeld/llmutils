import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { getTimConfigRoot } from '../common/config_paths.js';

/**
 * Raw access to the global `config.yml`, for commands that change one key without the config
 * loader (which merges files and adds defaults). Other keys are kept as they are.
 */

export function globalConfigFilePath(): string {
  return path.join(getTimConfigRoot(), 'config.yml');
}

/** Reads the global config file as a plain object. A missing or empty file gives `{}`. */
export async function readGlobalConfigFile(): Promise<Record<string, unknown>> {
  const configPath = globalConfigFilePath();
  try {
    const content = await fs.readFile(configPath, 'utf-8');
    const parsed = yaml.load(content);
    if (parsed === null || parsed === undefined) {
      return {};
    }
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Global tim config must be a YAML object: ${configPath}`);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw err;
  }
}

export interface WriteGlobalConfigFileOptions {
  /** Set this file mode, also on an existing file. Use 0o600 when the file holds a secret. */
  mode?: number;
}

/** Writes the global config file. Returns its path. */
export async function writeGlobalConfigFile(
  config: Record<string, unknown>,
  options: WriteGlobalConfigFileOptions = {}
): Promise<string> {
  const configPath = globalConfigFilePath();
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, yaml.dump(config), { encoding: 'utf-8', mode: options.mode });
  if (options.mode !== undefined) {
    // `mode` in writeFile applies only when the file is created.
    await fs.chmod(configPath, options.mode);
  }
  return configPath;
}
