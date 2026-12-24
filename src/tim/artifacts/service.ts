import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { getGitRoot } from '../../common/git.js';
import { getDatabase } from '../db/database.js';
import {
  getArtifactByUuid,
  listAllArtifactUuids,
  listArtifactsForPlan,
  listArtifactsForPurge,
} from '../db/artifact.js';
import { getPlanByUuid } from '../db/plan.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import { getPlanServer } from '../plan_server/mode.js';
import { queueOutboxArtifact } from '../results/outbox.js';
import { isManagedMachineMode } from '../runner/managed_machine_mode.js';
import { parsePlanIdFromCliArg, PlanNotFoundError, resolvePlanByNumericId } from '../plans.js';
import {
  getProjectUuidForId,
  writePlanArtifactAttach,
  writePlanArtifactHardDelete,
  writePlanArtifactRestore,
  writePlanArtifactSoftDelete,
} from '../sync/write_router.js';
import { MAX_ARTIFACT_BYTES } from './constants.js';
import { ArtifactTooLargeError } from './errors.js';
import {
  artifactFileExists,
  artifactFileSize,
  getArtifactExtension,
  getArtifactsRoot,
  removeArtifactFile,
  storeArtifactFile,
} from './storage.js';
import type { PlanArtifact } from './types.js';

/**
 * The orphan purge keeps newer files. On the server, the file of a remote host is there before its
 * row, so this time must be much longer than the retries of an upload and its attach.
 */
export const ORPHAN_SAFETY_WINDOW_MS = 60 * 60_000;

export class ArtifactNotFoundError extends Error {
  constructor(uuid: string) {
    super(`Artifact not found: ${uuid}`);
    this.name = 'ArtifactNotFoundError';
  }
}

export type PlanArtifactWithFileState = PlanArtifact & {
  /** False when the database has the artifact but its file is not in the storage directory. */
  fileExists: boolean;
};

export interface ArtifactServiceOptions {
  db?: Database;
  config?: TimConfig;
  repoRoot?: string;
  configPath?: string;
}

export interface AddArtifactOptions extends ArtifactServiceOptions {
  planId: number | string;
  sourcePath: string;
  message?: string;
}

export interface AddArtifactByPlanUuidOptions extends ArtifactServiceOptions {
  planUuid: string;
  sourcePath: string;
  originalFilename?: string;
  message?: string;
}

export interface ListArtifactOptions extends ArtifactServiceOptions {
  planId: number | string;
  includeDeleted?: boolean;
}

export interface ListArtifactsForPlanUuidOptions extends ArtifactServiceOptions {
  planUuid: string;
  includeDeleted?: boolean;
}

export interface ArtifactStateChangeResult {
  changed: boolean;
  artifact: PlanArtifact;
}

export interface HardDeleteArtifactResult {
  changed: boolean;
}

export interface PurgeArtifactOptions extends ArtifactServiceOptions {
  olderThanDays?: number;
  includeActive?: boolean;
  dryRun?: boolean;
}

export interface PurgeReport {
  softDeletedRowsHardDeleted: number;
  completedPlanRowsHardDeleted: number;
  artifactFilesRemoved: number;
  orphanFilesRemoved: number;
  bytesReclaimed: number;
  dryRun: boolean;
  /** True on a remote host. The rows and the files on the server stay, and the row counts are 0. */
  localFilesOnly: boolean;
}

async function resolveRepoRoot(repoRoot?: string): Promise<string> {
  return repoRoot ?? (await getGitRoot()) ?? process.cwd();
}

async function resolveConfig(options: ArtifactServiceOptions): Promise<TimConfig> {
  return (
    options.config ??
    (await loadEffectiveConfig(options.configPath, { quiet: true, cwd: options.repoRoot }))
  );
}

function parsePlanId(planId: number | string): number {
  return typeof planId === 'number' ? planId : parsePlanIdFromCliArg(planId);
}

async function resolveArtifactPlan(options: ArtifactServiceOptions & { planId: number | string }) {
  const db = options.db ?? getDatabase();
  const repoRoot = await resolveRepoRoot(options.repoRoot);
  const resolved = await resolvePlanByNumericId(parsePlanId(options.planId), repoRoot);
  const planUuid = resolved.plan.uuid;
  if (!planUuid) {
    throw new Error(`Plan ${resolved.plan.id} does not have a UUID`);
  }

  const planRow = getPlanByUuid(db, planUuid);
  if (!planRow) {
    throw new Error(`Plan ${resolved.plan.id} is not present in the database`);
  }

  return {
    db,
    repoRoot,
    plan: resolved.plan,
    planRow,
    planUuid,
    projectUuid: getProjectUuidForId(db, planRow.project_id),
  };
}

function resolveArtifactPlanByUuid(options: ArtifactServiceOptions & { planUuid: string }) {
  const db = options.db ?? getDatabase();
  const planUuid = options.planUuid.trim();
  const planRow = getPlanByUuid(db, planUuid);
  if (!planRow) {
    throw new PlanNotFoundError(`Plan not found: ${planUuid}`);
  }

  return {
    db,
    planRow,
    planUuid,
    projectUuid: getProjectUuidForId(db, planRow.project_id),
  };
}

async function assertReadableRegularFile(sourcePath: string): Promise<string> {
  const resolvedSourcePath = path.resolve(process.cwd(), sourcePath);
  let realSourcePath;
  try {
    realSourcePath = await fs.realpath(resolvedSourcePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Artifact source file does not exist: ${resolvedSourcePath}`, {
        cause: error,
      });
    }
    throw error;
  }

  let stat;
  try {
    stat = await fs.stat(realSourcePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Artifact source file does not exist: ${resolvedSourcePath}`, {
        cause: error,
      });
    }
    throw error;
  }

  if (!stat.isFile()) {
    throw new Error(`Artifact source path is not a regular file: ${realSourcePath}`);
  }
  if (stat.size > MAX_ARTIFACT_BYTES) {
    throw new ArtifactTooLargeError(stat.size);
  }

  return realSourcePath;
}

function safeOriginalFilename(sourcePath: string, originalFilename?: string): string {
  const candidate = originalFilename?.trim();
  if (!candidate) {
    return path.basename(sourcePath);
  }
  // Preserve a relative subpath (e.g. `runbook-1/screenshot.png`) so grouped
  // artifacts stay together, while rejecting any traversal or absolute
  // components that could escape an intended directory when later written to
  // disk (zip export, download, etc.).
  const segments = candidate
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
  if (segments.length === 0) {
    return path.basename(sourcePath);
  }
  return segments.join('/');
}

async function addArtifactForResolvedPlan(options: {
  db: Database;
  config: TimConfig;
  planUuid: string;
  projectUuid: string;
  resolvedSourcePath: string;
  filename: string;
  message?: string;
}): Promise<PlanArtifact> {
  const { db, config, planUuid, projectUuid, resolvedSourcePath } = options;
  const artifactUuid = randomUUID();
  const stored = await storeArtifactFile(
    resolvedSourcePath,
    projectUuid,
    planUuid,
    artifactUuid,
    options.filename,
    db
  );

  try {
    // The server accepts the attach operation only when it has the file.
    await getPlanServer(db)?.uploadArtifact({
      projectUuid,
      planUuid,
      uuid: artifactUuid,
      extension: getArtifactExtension(options.filename),
      size: stored.size,
      sha256: stored.sha256,
      storagePath: stored.storagePath,
    });
    await writePlanArtifactAttach(db, config, projectUuid, {
      planUuid,
      artifactUuid,
      filename: options.filename,
      mimeType: stored.mimeType,
      size: stored.size,
      sha256: stored.sha256,
      message: options.message,
    });
    const artifact = getArtifactByUuid(db, artifactUuid);
    if (!artifact) {
      throw new Error(
        `Artifact ${artifactUuid} was not found after successful attach operation for plan ${planUuid}`
      );
    }
    return artifact;
  } catch (error) {
    // A managed machine is destroyed later, so keep the file until the server has it.
    if (isManagedMachineMode()) {
      queueOutboxArtifact(
        {
          id: artifactUuid,
          projectUuid,
          planUuid,
          filename: options.filename,
          mimeType: stored.mimeType,
          size: stored.size,
          sha256: stored.sha256,
          message: options.message,
        },
        stored.storagePath
      );
    }
    await removeArtifactFile(stored.storagePath).catch(() => undefined);
    throw error;
  }
}

/**
 * On a managed machine, keeps the file of an artifact for the delivery of the launch without an
 * upload, for example when the server is already known to be unavailable.
 */
export async function keepArtifactForDelivery(
  options: AddArtifactByPlanUuidOptions
): Promise<void> {
  const resolvedSourcePath = await assertReadableRegularFile(options.sourcePath);
  const { db, planUuid, projectUuid } = resolveArtifactPlanByUuid(options);
  const filename = safeOriginalFilename(resolvedSourcePath, options.originalFilename);
  const artifactUuid = randomUUID();
  const stored = await storeArtifactFile(
    resolvedSourcePath,
    projectUuid,
    planUuid,
    artifactUuid,
    filename,
    db
  );
  queueOutboxArtifact(
    {
      id: artifactUuid,
      projectUuid,
      planUuid,
      filename,
      mimeType: stored.mimeType,
      size: stored.size,
      sha256: stored.sha256,
      message: options.message,
    },
    stored.storagePath
  );
  await removeArtifactFile(stored.storagePath);
}

export async function addArtifact(options: AddArtifactOptions): Promise<PlanArtifact> {
  const resolvedSourcePath = await assertReadableRegularFile(options.sourcePath);
  const { db, planUuid, projectUuid } = await resolveArtifactPlan(options);
  const config = await resolveConfig(options);
  return addArtifactForResolvedPlan({
    db,
    config,
    planUuid,
    projectUuid,
    resolvedSourcePath,
    filename: path.basename(resolvedSourcePath),
    message: options.message,
  });
}

export async function addArtifactByPlanUuid(
  options: AddArtifactByPlanUuidOptions
): Promise<PlanArtifact> {
  const resolvedSourcePath = await assertReadableRegularFile(options.sourcePath);
  const { db, planUuid, projectUuid } = resolveArtifactPlanByUuid(options);
  const config = await resolveConfig(options);
  return addArtifactForResolvedPlan({
    db,
    config,
    planUuid,
    projectUuid,
    resolvedSourcePath,
    filename: safeOriginalFilename(resolvedSourcePath, options.originalFilename),
    message: options.message,
  });
}

export async function listArtifactsForPlanUuid(
  options: ListArtifactsForPlanUuidOptions
): Promise<PlanArtifactWithFileState[]> {
  const db = options.db ?? getDatabase();
  const { planUuid } = options;
  const artifacts = listArtifactsForPlan(db, planUuid, { includeDeleted: options.includeDeleted });
  return await Promise.all(
    artifacts.map(async (artifact) => ({
      ...artifact,
      fileExists: await artifactFileExists(artifact.storagePath),
    }))
  );
}

export async function listArtifacts(
  options: ListArtifactOptions
): Promise<PlanArtifactWithFileState[]> {
  const { db, planUuid } = await resolveArtifactPlan(options);
  return await listArtifactsForPlanUuid({
    db,
    planUuid,
    includeDeleted: options.includeDeleted,
  });
}

export function getArtifact(uuid: string, options: ArtifactServiceOptions = {}): PlanArtifact {
  const artifact = getArtifactByUuid(options.db ?? getDatabase(), uuid);
  if (!artifact) {
    throw new ArtifactNotFoundError(uuid);
  }
  return artifact;
}

/**
 * Makes sure that the file of an artifact is at its storage path. Call it before you read the file.
 * On a remote host, it downloads a file that is not complete on this machine.
 *
 * Returns false when the file does not exist: there is no plan server, or the server does not have
 * the file. Throws when the download fails.
 */
export async function ensureArtifactFile(
  artifact: PlanArtifact,
  options: Pick<ArtifactServiceOptions, 'db'> = {}
): Promise<boolean> {
  const planServer = getPlanServer(options.db ?? getDatabase());
  const localSize = await artifactFileSize(artifact.storagePath);
  if (!planServer) return localSize !== null;
  return localSize === artifact.size || (await planServer.downloadArtifact(artifact));
}

export async function softDeleteArtifact(
  uuid: string,
  options: ArtifactServiceOptions = {}
): Promise<ArtifactStateChangeResult> {
  const db = options.db ?? getDatabase();
  const before = getArtifact(uuid, { db });
  const config = await resolveConfig(options);
  await writePlanArtifactSoftDelete(db, config, before.projectUuid, {
    planUuid: before.planUuid,
    artifactUuid: before.uuid,
  });
  const artifact = getArtifact(uuid, { db });
  return { changed: before.deletedAt === null && artifact.deletedAt !== null, artifact };
}

export async function restoreArtifact(
  uuid: string,
  options: ArtifactServiceOptions = {}
): Promise<ArtifactStateChangeResult> {
  const db = options.db ?? getDatabase();
  const before = getArtifact(uuid, { db });
  const config = await resolveConfig(options);
  await writePlanArtifactRestore(db, config, before.projectUuid, {
    planUuid: before.planUuid,
    artifactUuid: before.uuid,
  });
  const artifact = getArtifact(uuid, { db });
  return { changed: before.deletedAt !== null && artifact.deletedAt === null, artifact };
}

export async function hardDeleteArtifact(
  uuid: string,
  options: ArtifactServiceOptions = {}
): Promise<HardDeleteArtifactResult> {
  const db = options.db ?? getDatabase();
  const artifact = getArtifactByUuid(db, uuid);
  if (!artifact) {
    if (hasArtifactTombstone(db, uuid)) {
      return { changed: false };
    }
    throw new ArtifactNotFoundError(uuid);
  }

  const config = await resolveConfig(options);
  await writePlanArtifactHardDelete(db, config, artifact.projectUuid, {
    planUuid: artifact.planUuid,
    artifactUuid: artifact.uuid,
  });
  const changed = !getArtifactByUuid(db, uuid);
  if (changed) {
    await removeArtifactFile(artifact.storagePath);
  }
  return { changed };
}

function hasArtifactTombstone(db: Database, uuid: string): boolean {
  const row = db
    .prepare('SELECT 1 FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?')
    .get('plan_artifact', uuid) as { 1: number } | null;
  return row !== null;
}

async function* walkFiles(root: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }

  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(entryPath);
    } else if (entry.isFile()) {
      yield entryPath;
    }
  }
}

export async function purgeArtifacts(options: PurgeArtifactOptions = {}): Promise<PurgeReport> {
  const db = options.db ?? getDatabase();
  const config = await resolveConfig(options);
  const olderThanDays = options.olderThanDays ?? 30;
  const dryRun = options.dryRun ?? false;
  const localFilesOnly = getPlanServer(db) !== null;
  const now = Date.now();
  const olderThanIso = new Date(now - olderThanDays * 86_400_000).toISOString();
  // Default purge covers soft-deleted past retention and completed-plan past retention.
  // options.includeActive further extends purge to active artifacts on non-terminal plans.
  const candidates = listArtifactsForPurge(db, {
    olderThanIso,
    includeActive: options.includeActive ?? false,
  });

  const report: PurgeReport = {
    softDeletedRowsHardDeleted: 0,
    completedPlanRowsHardDeleted: 0,
    artifactFilesRemoved: 0,
    orphanFilesRemoved: 0,
    bytesReclaimed: 0,
    dryRun,
    localFilesOnly,
  };

  for (const artifact of candidates) {
    if (!localFilesOnly) {
      if (artifact.deletedAt) {
        report.softDeletedRowsHardDeleted += 1;
      } else {
        report.completedPlanRowsHardDeleted += 1;
      }
    }
    const fileSize = await artifactFileSize(artifact.storagePath);
    if (fileSize !== null) {
      report.artifactFilesRemoved += 1;
    }
    if (dryRun && fileSize !== null) {
      report.bytesReclaimed += fileSize;
    }
    if (!dryRun) {
      if (!localFilesOnly) {
        await writePlanArtifactHardDelete(db, config, artifact.projectUuid, {
          planUuid: artifact.planUuid,
          artifactUuid: artifact.uuid,
        });
      }
      await removeArtifactFile(artifact.storagePath);
      if (fileSize !== null) {
        report.bytesReclaimed += fileSize;
      }
    }
  }

  const knownArtifactUuids = listAllArtifactUuids(db);
  for await (const filePath of walkFiles(getArtifactsRoot(db))) {
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    if (stat.mtimeMs >= now - ORPHAN_SAFETY_WINDOW_MS) {
      continue;
    }

    const artifactUuid = path.basename(filePath, path.extname(filePath));
    if (knownArtifactUuids.has(artifactUuid)) {
      continue;
    }

    report.orphanFilesRemoved += 1;
    report.bytesReclaimed += stat.size;
    if (!dryRun) {
      await removeArtifactFile(filePath);
    }
  }

  return report;
}
