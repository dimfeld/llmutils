import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { getTimConfigRoot } from '../../common/config_paths.js';
import type { TimConfig } from '../configSchema.js';

function globalConfigPath(): string {
  return path.join(getTimConfigRoot(), 'config.yml');
}
async function readGlobalConfigFile(): Promise<Record<string, unknown>> {
  const configPath = globalConfigPath();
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

async function writeGlobalConfigFile(config: Record<string, unknown>): Promise<void> {
  const configPath = globalConfigPath();
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, yaml.dump(config), 'utf-8');
}

/** Returns the node ID of a raw config file. The config loader uses the same order. */
function nodeIdFromFile(config: Record<string, unknown>): string | undefined {
  const sync = config.sync as { nodeId?: unknown } | null | undefined;
  return [config.nodeId, sync?.nodeId].find(
    (value): value is string => typeof value === 'string' && value.length > 0
  );
}

/**
 * Returns the stable ID of this machine. Writes a new `nodeId` to the global config only when
 * neither the loaded config nor the config file has an ID.
 */
export async function ensureNodeId(config: TimConfig): Promise<string> {
  if (config.nodeId) {
    return config.nodeId;
  }

  const globalConfig = await readGlobalConfigFile();
  let nodeId = nodeIdFromFile(globalConfig);
  if (!nodeId) {
    nodeId = randomUUID();
    await writeGlobalConfigFile({ ...globalConfig, nodeId });
  }
  config.nodeId = nodeId;
  return nodeId;
}

export async function getLocalNodeId(config: TimConfig): Promise<string> {
  return ensureNodeId(config);
}
