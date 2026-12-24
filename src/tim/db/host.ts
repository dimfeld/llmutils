import type { Database } from 'bun:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';

import { hashToken } from '../../common/token_hash.js';
import { HOST_ID_PATTERN, runnerReportSchema, type RunnerReport } from '../runner/protocol.js';
import { failRunningJobsOfHost } from './job.js';
import { deleteRecentDirectoriesForHost } from './recent_directory.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * The host registry: the server itself, and each remote machine that runs `tim runner`.
 *
 * Only the SHA-256 hash of a runner token is stored. The token is returned once by
 * `createRunnerHost()`. The online state of a host is not stored here; the runner hub keeps it in
 * memory. `last_seen_at` records the last contact.
 */

export const HOST_KINDS = ['server', 'runner'] as const;
export type HostKind = (typeof HOST_KINDS)[number];

/** Prefix of runner host tokens. */
export const HOST_TOKEN_PREFIX = 'timh_';

export { HOST_ID_PATTERN };

export interface HostRow {
  host_id: string;
  name: string;
  kind: HostKind;
  platform: string | null;
  version: string | null;
  protocol_version: number | null;
  token_hash: string | null;
  token_created_at: string | null;
  revoked_at: string | null;
  last_seen_at: string | null;
  last_connected_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  /** The latest report of the host, or null when the host never sent a valid one. */
  report: RunnerReport | null;
  report_at: string | null;
  ephemeral: boolean;
  created_at: string;
  updated_at: string;
}

interface RawHostRow extends Omit<HostRow, 'report' | 'ephemeral' | 'kind'> {
  kind: string;
  report_json: string | null;
  ephemeral: number;
}

function parseReport(json: string | null): RunnerReport | null {
  if (!json) {
    return null;
  }
  const result = runnerReportSchema.safeParse(JSON.parse(json));
  return result.success ? result.data : null;
}

function toHostRow(raw: RawHostRow): HostRow {
  if (!(HOST_KINDS as readonly string[]).includes(raw.kind)) {
    throw new Error(`Host ${raw.host_id} has an unknown kind: ${raw.kind}`);
  }
  const { report_json, ephemeral, kind, ...rest } = raw;
  return {
    ...rest,
    kind: kind as HostKind,
    report: parseReport(report_json),
    ephemeral: ephemeral !== 0,
  };
}

export class HostIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostIdError';
  }
}

/** A managed machine that is not destroyed uses the host, so the host cannot be removed. */
export class ManagedHostError extends Error {
  constructor(hostId: string) {
    super(
      `Host "${hostId}" belongs to a managed machine that is not destroyed, so it cannot be removed. ` +
        'To stop its access, revoke its token.'
    );
    this.name = 'ManagedHostError';
  }
}

export function validateHostId(hostId: string): void {
  if (!HOST_ID_PATTERN.test(hostId)) {
    throw new HostIdError(
      `Invalid host ID "${hostId}". Use 1 to 64 lowercase letters, digits, "-", "_", or ".", starting with a letter or digit.`
    );
  }
}

export function generateHostToken(): string {
  return HOST_TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

export function getHost(db: Database, hostId: string): HostRow | null {
  const raw = db.prepare<RawHostRow, [string]>('SELECT * FROM host WHERE host_id = ?').get(hostId);
  return raw ? toHostRow(raw) : null;
}

/** Lists all hosts: the server host first, then runner hosts by name. */
export function listHosts(db: Database): HostRow[] {
  return db
    .prepare<RawHostRow, []>(
      "SELECT * FROM host ORDER BY CASE kind WHEN 'server' THEN 0 ELSE 1 END, name, host_id"
    )
    .all()
    .map(toHostRow);
}

/** Finds a host by its exact host ID, then by its name. Throws when there is not exactly one. */
export function resolveHostReference(db: Database, ref: string): HostRow {
  const trimmed = ref.trim();
  const byId = getHost(db, trimmed);
  if (byId) {
    return byId;
  }
  const byName = listHosts(db).filter((host) => host.name === trimmed);
  if (byName.length === 0) {
    throw new Error(`Host not found: ${ref}`);
  }
  if (byName.length > 1) {
    const ids = byName.map((host) => host.host_id).join(', ');
    throw new Error(`More than one host has the name "${trimmed}". Use a host ID: ${ids}`);
  }
  return byName[0];
}

/** Finds a host by the hash of its token. A revoked host is also returned. */
export function findHostByTokenHash(db: Database, tokenHash: string): HostRow | null {
  const raw = db
    .prepare<RawHostRow, [string]>('SELECT * FROM host WHERE token_hash = ?')
    .get(tokenHash.toLowerCase());
  return raw ? toHostRow(raw) : null;
}

export interface CreateRunnerHostInput {
  name: string;
  /** A readable, stable ID. A random ID is generated when it is omitted. */
  hostId?: string;
  /** An ephemeral host is removed automatically after a long time offline. */
  ephemeral?: boolean;
}

export interface CreateRunnerHostResult {
  host: HostRow;
  /** The token in clear text. It is not stored and cannot be read again. */
  token: string;
}

/** Registers a runner host. Throws `HostIdError` for an invalid or used host ID. */
export function createRunnerHost(
  db: Database,
  input: CreateRunnerHostInput
): CreateRunnerHostResult {
  const name = input.name.trim();
  if (!name) {
    throw new Error('A host name is required');
  }
  const hostId = input.hostId ?? randomUUID();
  if (input.hostId !== undefined) {
    validateHostId(hostId);
  }
  const token = generateHostToken();

  const host = db
    .transaction((): HostRow => {
      if (getHost(db, hostId)) {
        throw new HostIdError(`Host ID "${hostId}" is already in use`);
      }
      db.prepare(
        `INSERT INTO host (host_id, name, kind, token_hash, token_created_at, ephemeral)
       VALUES (?, ?, 'runner', ?, ${SQL_NOW_ISO_UTC}, ?)`
      ).run(hostId, name, hashToken(token), input.ephemeral ? 1 : 0);
      return getHost(db, hostId)!;
    })
    .immediate();

  return { host, token };
}

/**
 * Replaces the token of a runner host and returns the new token. Use it when the token is lost,
 * because only its hash is stored.
 */
export function rotateHostToken(db: Database, hostId: string): string {
  const token = generateHostToken();
  db.transaction((): void => {
    const host = getHost(db, hostId);
    if (!host) {
      throw new Error(`Host not found: ${hostId}`);
    }
    if (host.kind !== 'runner') {
      throw new Error('The server host has no token');
    }
    if (host.revoked_at) {
      throw new Error(`Host "${hostId}" is revoked, so it cannot get a new token`);
    }
    db.prepare(
      `UPDATE host SET token_hash = ?, token_created_at = ${SQL_NOW_ISO_UTC},
         updated_at = ${SQL_NOW_ISO_UTC}
       WHERE host_id = ?`
    ).run(hashToken(token), hostId);
  }).immediate();
  return token;
}

/** Revokes the token of a runner host. The hash stays, so that a later use gives a clear error. */
export function revokeHost(db: Database, hostId: string): HostRow {
  return db
    .transaction((): HostRow => {
      const host = getHost(db, hostId);
      if (!host) {
        throw new Error(`Host not found: ${hostId}`);
      }
      if (host.kind !== 'runner') {
        throw new Error('The server host cannot be revoked');
      }
      if (!host.revoked_at) {
        db.prepare(
          `UPDATE host SET revoked_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE host_id = ?`
        ).run(hostId);
      }
      return getHost(db, hostId)!;
    })
    .immediate();
}

/**
 * Deletes a runner host, and marks its running jobs as failed. Returns false when the host does not
 * exist. Throws `ManagedHostError` for the host of a managed machine that is not destroyed.
 */
export function deleteHost(db: Database, hostId: string): boolean {
  return db
    .transaction((): boolean => {
      const host = getHost(db, hostId);
      if (!host) {
        return false;
      }
      if (host.kind !== 'runner') {
        throw new Error('The server host cannot be removed');
      }
      const managed = db
        .prepare<{ id: string }, [string]>(
          "SELECT id FROM managed_machine WHERE host_id = ? AND phase <> 'destroyed'"
        )
        .get(hostId);
      if (managed) {
        throw new ManagedHostError(hostId);
      }
      db.prepare('DELETE FROM project_host_location WHERE host_id = ?').run(hostId);
      db.prepare('DELETE FROM host WHERE host_id = ?').run(hostId);
      deleteRecentDirectoriesForHost(db, hostId);
      failRunningJobsOfHost(db, hostId);
      return true;
    })
    .immediate();
}

export interface EnsureServerHostInput {
  hostId: string;
  name: string;
  platform: string;
  version: string;
}

/** Creates or updates the row of the server host. */
export function ensureServerHost(db: Database, input: EnsureServerHostInput): HostRow {
  return db
    .transaction((): HostRow => {
      const existing = getHost(db, input.hostId);
      if (existing && existing.kind !== 'server') {
        throw new Error(
          `Host ID "${input.hostId}" of this server is already used by a runner host. Remove that host.`
        );
      }
      db.prepare(
        `INSERT INTO host (host_id, name, kind, platform, version, last_seen_at, last_connected_at)
       VALUES (?, ?, 'server', ?, ?, ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC})
       ON CONFLICT(host_id) DO UPDATE SET
         name = excluded.name,
         platform = excluded.platform,
         version = excluded.version,
         last_seen_at = excluded.last_seen_at,
         last_connected_at = excluded.last_connected_at,
         updated_at = ${SQL_NOW_ISO_UTC}`
      ).run(input.hostId, input.name, input.platform, input.version);
      return getHost(db, input.hostId)!;
    })
    .immediate();
}

export interface RecordHostConnectedInput {
  platform: string;
  version: string;
  protocolVersion: number;
  /** The name that the runner reports. Omit it to keep the registered name. */
  name?: string;
}

/**
 * Records a successful connection (after the version check). This clears `last_error`, because
 * the error of an earlier attempt no longer describes the state of the host.
 */
export function recordHostConnected(
  db: Database,
  hostId: string,
  input: RecordHostConnectedInput
): void {
  db.prepare(
    `UPDATE host SET
       platform = ?,
       version = ?,
       protocol_version = ?,
       name = COALESCE(?, name),
       last_connected_at = ${SQL_NOW_ISO_UTC},
       last_seen_at = ${SQL_NOW_ISO_UTC},
       last_error = NULL,
       last_error_at = NULL,
       updated_at = ${SQL_NOW_ISO_UTC}
     WHERE host_id = ?`
  ).run(input.platform, input.version, input.protocolVersion, input.name?.trim() || null, hostId);
}

/** Records contact with the host (a heartbeat or another message). */
export function recordHostSeen(db: Database, hostId: string): void {
  db.prepare(`UPDATE host SET last_seen_at = ${SQL_NOW_ISO_UTC} WHERE host_id = ?`).run(hostId);
}

/** Replaces the stored report of the host. */
export function recordHostReport(db: Database, hostId: string, report: RunnerReport): void {
  db.prepare(
    `UPDATE host SET
       report_json = ?,
       report_at = ${SQL_NOW_ISO_UTC},
       last_seen_at = ${SQL_NOW_ISO_UTC},
       updated_at = ${SQL_NOW_ISO_UTC}
     WHERE host_id = ?`
  ).run(JSON.stringify(report), hostId);
}

/** Records a rejected connection or another error of the host. */
export function recordHostError(db: Database, hostId: string, message: string): void {
  db.prepare(
    `UPDATE host SET
       last_error = ?,
       last_error_at = ${SQL_NOW_ISO_UTC},
       updated_at = ${SQL_NOW_ISO_UTC}
     WHERE host_id = ?`
  ).run(message, hostId);
}

/**
 * Lists ephemeral runner hosts whose last contact (or creation, when they never connected) is
 * before `cutoffIso`. The caller must skip hosts that are online now. The host of a managed machine
 * that is not destroyed is never listed: such a machine can be asleep for a long time.
 */
export function listEphemeralHostsToRemove(db: Database, cutoffIso: string): HostRow[] {
  return db
    .prepare<RawHostRow, [string]>(
      `SELECT * FROM host
       WHERE kind = 'runner' AND ephemeral = 1
         AND COALESCE(last_seen_at, created_at) < ?
         AND NOT EXISTS (
           SELECT 1 FROM managed_machine
           WHERE managed_machine.host_id = host.host_id AND managed_machine.phase <> 'destroyed'
         )
       ORDER BY host_id`
    )
    .all(cutoffIso)
    .map(toHostRow);
}
