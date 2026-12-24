// Results of a managed machine that are not records and that the server did not get: artifact files
// and review dispositions. The delivery of a launch sends them. See "Delivery" in `docs/runner.md`.

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { getTimDataDir } from '../../common/config_paths.js';
import { isProofArtifact } from '../artifacts/proof.js';
import { readFileIfExists, writeFileAtomically } from '../runner/scheduled_task_run_files.js';

export interface ArtifactOutboxEntry {
  type: 'artifact';
  /** The UUID of the artifact. */
  id: string;
  projectUuid: string;
  planUuid: string;
  filename: string;
  mimeType: string;
  size: number;
  sha256: string;
  message?: string;
  /** When the entry was made. Entries are sent in this order. */
  queuedAt: string;
}

export interface ReviewOutboxEntry {
  type: 'review';
  id: string;
  /** The checkout in which the review ran. */
  repoRoot: string;
  planUuid: string;
  /** A `ReviewIssueDisposition`. */
  disposition: unknown;
  queuedAt: string;
}

export type OutboxEntry = ArtifactOutboxEntry | ReviewOutboxEntry;

const ENTRY_FILE = 'entry.json';
const CONTENT_FILE = 'content';

export function getOutboxDir(): string {
  return path.join(getTimDataDir(), 'runner', 'outbox');
}

/** The file of an artifact entry. */
export function getOutboxContentPath(id: string): string {
  return path.join(getOutboxDir(), id, CONTENT_FILE);
}

function writeEntry(entry: OutboxEntry): void {
  writeFileAtomically(path.join(getOutboxDir(), entry.id, ENTRY_FILE), JSON.stringify(entry));
}

/** Copies the file of an artifact into the outbox. */
export function queueOutboxArtifact(
  entry: Omit<ArtifactOutboxEntry, 'type' | 'queuedAt'>,
  sourcePath: string
): void {
  fs.mkdirSync(path.join(getOutboxDir(), entry.id), { recursive: true, mode: 0o700 });
  fs.copyFileSync(sourcePath, getOutboxContentPath(entry.id));
  // The entry comes last, so that each listed entry has its complete file.
  writeEntry({ type: 'artifact', ...entry, queuedAt: new Date().toISOString() });

  // A proof run writes its documents again, so only the newest file of a name counts. A normal
  // artifact with the same name can be a different file.
  if (!isProofArtifact(entry.message)) return;
  for (const older of listOutboxEntries()) {
    if (
      older.type === 'artifact' &&
      older.id !== entry.id &&
      older.planUuid === entry.planUuid &&
      older.filename === entry.filename &&
      older.message === entry.message
    ) {
      removeOutboxEntry(older.id);
    }
  }
}

export function queueOutboxReview(
  entry: Omit<ReviewOutboxEntry, 'type' | 'id' | 'queuedAt'>
): void {
  const id = randomUUID();
  fs.mkdirSync(path.join(getOutboxDir(), id), { recursive: true, mode: 0o700 });
  writeEntry({ type: 'review', id, ...entry, queuedAt: new Date().toISOString() });
}

export function listOutboxEntries(): OutboxEntry[] {
  let names: string[];
  try {
    names = fs.readdirSync(getOutboxDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return names
    .flatMap((name) => {
      const text = readFileIfExists(path.join(getOutboxDir(), name, ENTRY_FILE));
      return text === null ? [] : [JSON.parse(text) as OutboxEntry];
    })
    .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
}

export function removeOutboxEntry(id: string): void {
  fs.rmSync(path.join(getOutboxDir(), id), { recursive: true, force: true });
}
