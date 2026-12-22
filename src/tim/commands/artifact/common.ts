import type { Command } from 'commander';
import { getGitRoot } from '../../../common/git.js';
import { loadEffectiveConfig } from '../../configLoader.js';
import type { TimConfig } from '../../configSchema.js';
import { resolveRepoRoot } from '../../plan_repo_root.js';
import type { PlanArtifact } from '../../artifacts/types.js';
import { getDatabase } from '../../db/database.js';
import { getPlanServer } from '../../plan_server/mode.js';

export interface ArtifactCommandContext {
  config: TimConfig;
  repoRoot: string;
}

export async function resolveArtifactCommandContext(
  command?: Command
): Promise<ArtifactCommandContext> {
  const globalOptions = command?.parent?.parent?.opts?.() ?? command?.parent?.opts?.() ?? {};
  const configPath = globalOptions.config as string | undefined;
  const config = await loadEffectiveConfig(configPath, { quiet: true });
  const repoRoot = await resolveRepoRoot(configPath, (await getGitRoot()) ?? process.cwd());
  return { config, repoRoot };
}

export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

/** `server`: a remote host does not have the file. This does not prove that the server has it. */
export type ArtifactFileLocation = 'local' | 'server' | 'missing';

export interface ArtifactFileState {
  fileExists: boolean;
  fileLocation: ArtifactFileLocation;
}

/** `fileExists` is the state of the file on this machine. */
export function getArtifactFileState(fileExists: boolean): ArtifactFileState {
  if (fileExists) return { fileExists, fileLocation: 'local' };
  return { fileExists, fileLocation: getPlanServer(getDatabase()) ? 'server' : 'missing' };
}

export interface CliArtifactJson {
  uuid: string;
  planUuid: string;
  projectUuid: string;
  filename: string;
  mimeType: string;
  size: number;
  sha256: string;
  message: string | null;
  storagePath: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  revision: number;
  /** Null, together with `fileLocation`, when the command does not look for the file. */
  fileExists: boolean | null;
  fileLocation: ArtifactFileLocation | null;
}

export function serializeArtifactForCli(
  artifact: PlanArtifact,
  fileState?: ArtifactFileState
): CliArtifactJson {
  return {
    ...artifact,
    fileExists: fileState?.fileExists ?? null,
    fileLocation: fileState?.fileLocation ?? null,
  };
}
