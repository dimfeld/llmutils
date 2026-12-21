import { randomUUID } from 'node:crypto';
import { readGlobalConfigFile, writeGlobalConfigFile } from '../global_config_file.js';
import type { TimConfig } from '../configSchema.js';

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
