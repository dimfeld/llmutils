import type { Command } from 'commander';
import { log, warn } from '../../../logging.js';
import { ensureArtifactFile, getArtifact } from '../../artifacts/service.js';
import {
  getArtifactFileState,
  printJson,
  resolveArtifactCommandContext,
  serializeArtifactForCli,
} from './common.js';

export interface ArtifactShowOptions {
  json?: boolean;
}

export async function handleArtifactShowCommand(
  artifactUuid: string,
  options: ArtifactShowOptions = {},
  command?: Command
): Promise<void> {
  await resolveArtifactCommandContext(command);
  const artifact = getArtifact(artifactUuid);
  let fileState = getArtifactFileState(false);
  try {
    // False: the file is not on this machine, and also not on the server.
    fileState = (await ensureArtifactFile(artifact))
      ? getArtifactFileState(true)
      : { fileExists: false, fileLocation: 'missing' };
  } catch (err) {
    warn(`The artifact file is not available: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (options.json) {
    printJson(serializeArtifactForCli(artifact, fileState));
    return;
  }

  log(`UUID: ${artifact.uuid}`);
  log(`Plan UUID: ${artifact.planUuid}`);
  log(`Filename: ${artifact.filename}`);
  log(`MIME: ${artifact.mimeType}`);
  log(`Size: ${artifact.size}`);
  log(`Message: ${artifact.message ?? '-'}`);
  log(`Created: ${artifact.createdAt}`);
  log(`Deleted: ${artifact.deletedAt ?? '-'}`);
  log(`Path: ${artifact.storagePath}`);
  log(`File exists: ${fileState.fileExists ? 'yes' : 'no'}`);
}
