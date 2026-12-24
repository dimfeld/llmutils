import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { hashToken } from '../../common/token_hash.js';
import type { RunnerReport } from '../runner/protocol.js';
import { openDatabase } from './database.js';
import { getJobById, recordJobStart, storeRemoteJob } from './job.js';
import {
  createRunnerHost,
  deleteHost,
  ensureServerHost,
  findHostByTokenHash,
  getHost,
  HostIdError,
  listEphemeralHostsToRemove,
  listHosts,
  recordHostConnected,
  recordHostError,
  recordHostReport,
  recordHostSeen,
  revokeHost,
  rotateHostToken,
} from './host.js';

const SERVER = { hostId: 'server-node', name: 'server', platform: 'linux', version: 'v1' };

describe('host DB helpers', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
  });

  test('rotates the token of a runner host, but not of a revoked, missing, or server host', () => {
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    ensureServerHost(db, SERVER);

    const next = rotateHostToken(db, 'laptop');
    expect(findHostByTokenHash(db, hashToken(next))?.host_id).toBe('laptop');
    expect(findHostByTokenHash(db, hashToken(token))).toBeNull();

    expect(() => rotateHostToken(db, 'missing')).toThrow('Host not found');
    expect(() => rotateHostToken(db, SERVER.hostId)).toThrow('server host');
    revokeHost(db, 'laptop');
    expect(() => rotateHostToken(db, 'laptop')).toThrow('revoked');
    expect(getHost(db, 'laptop')?.token_hash).toBe(hashToken(next));
  });

  test('creates a runner host with a given ID and stores only the token hash', () => {
    const { host, token } = createRunnerHost(db, { name: ' Laptop ', hostId: 'laptop' });

    expect(token).toMatch(/^timh_[A-Za-z0-9_-]{43}$/);
    expect(host).toMatchObject({
      host_id: 'laptop',
      name: 'Laptop',
      kind: 'runner',
      token_hash: hashToken(token),
      revoked_at: null,
      last_seen_at: null,
      ephemeral: false,
      report: null,
    });
    expect(host.token_created_at).not.toBeNull();

    const raw = db.query('SELECT * FROM host').all();
    expect(JSON.stringify(raw)).not.toContain(token);
  });

  test('generates a host ID when none is given', () => {
    const a = createRunnerHost(db, { name: 'ci', ephemeral: true });
    const b = createRunnerHost(db, { name: 'ci' });
    expect(a.host.host_id).not.toBe(b.host.host_id);
    expect(a.host.host_id.length).toBeGreaterThan(0);
    expect(a.host.ephemeral).toBe(true);
    expect(a.token).not.toBe(b.token);
  });

  test('rejects invalid and used host IDs', () => {
    for (const hostId of ['Laptop', 'has space', '-start', '', 'a'.repeat(65), 'x/y']) {
      expect(() => createRunnerHost(db, { name: 'x', hostId })).toThrow(HostIdError);
    }
    expect(createRunnerHost(db, { name: 'x', hostId: 'a'.repeat(64) }).host.host_id).toHaveLength(
      64
    );
    expect(createRunnerHost(db, { name: 'x', hostId: 'my-box_1.local' }).host.host_id).toBe(
      'my-box_1.local'
    );

    createRunnerHost(db, { name: 'Laptop', hostId: 'laptop' });
    expect(() => createRunnerHost(db, { name: 'Other', hostId: 'laptop' })).toThrow(
      'already in use'
    );

    ensureServerHost(db, SERVER);
    expect(() => createRunnerHost(db, { name: 'Other', hostId: 'server-node' })).toThrow(
      HostIdError
    );
    expect(() => createRunnerHost(db, { name: '  ' })).toThrow('name is required');
  });

  test('finds hosts by token hash and keeps the hash after revoke', () => {
    const { token } = createRunnerHost(db, { name: 'Laptop', hostId: 'laptop' });
    expect(findHostByTokenHash(db, hashToken(token))?.host_id).toBe('laptop');
    expect(findHostByTokenHash(db, hashToken('timh_other'))).toBeNull();

    const revoked = revokeHost(db, 'laptop');
    expect(revoked.revoked_at).not.toBeNull();
    // Revoking again keeps the first time.
    expect(revokeHost(db, 'laptop').revoked_at).toBe(revoked.revoked_at);

    const found = findHostByTokenHash(db, hashToken(token));
    expect(found?.host_id).toBe('laptop');
    expect(found?.revoked_at).not.toBeNull();

    expect(() => revokeHost(db, 'missing')).toThrow('Host not found');
  });

  test('deletes runner hosts, and the same ID can be registered again', () => {
    const first = createRunnerHost(db, { name: 'Laptop', hostId: 'laptop' });
    revokeHost(db, 'laptop');
    expect(deleteHost(db, 'laptop')).toBe(true);
    expect(deleteHost(db, 'laptop')).toBe(false);
    expect(findHostByTokenHash(db, hashToken(first.token))).toBeNull();

    const second = createRunnerHost(db, { name: 'Laptop', hostId: 'laptop' });
    expect(second.host.revoked_at).toBeNull();
  });

  // AS-6 of plan 497
  test('the removal of a host ends only its running jobs', () => {
    createRunnerHost(db, { name: 'Laptop', hostId: 'laptop' });
    createRunnerHost(db, { name: 'Desktop', hostId: 'desktop' });
    const addJob = (hostId: string, status: 'running' | 'completed'): number =>
      storeRemoteJob(db, hostId, {
        uuid: crypto.randomUUID(),
        projectUuid: null,
        jobType: 'agent',
        planId: null,
        planUuid: null,
        planTitle: null,
        prUrl: null,
        prNumber: null,
        workspacePath: '/work/app',
        gitRemote: null,
        buildSha: null,
        buildTime: null,
        binaryPath: null,
        status,
        startedAt: '2026-01-01T10:00:00.000Z',
        finishedAt: status === 'running' ? null : '2026-01-01T11:00:00.000Z',
      })!.job.id;
    const running = addJob('laptop', 'running');
    const others = [
      addJob('laptop', 'completed'),
      addJob('desktop', 'running'),
      recordJobStart(db, { jobType: 'agent', pid: process.pid }),
    ];
    const before = others.map((id) => getJobById(db, id));

    expect(deleteHost(db, 'laptop')).toBe(true);

    expect(getJobById(db, running)).toMatchObject({
      status: 'failed',
      host_id: 'laptop',
      finished_at: expect.any(String),
    });
    expect(others.map((id) => getJobById(db, id))).toEqual(before);
  });

  test('the server host is upserted and cannot be revoked or removed', () => {
    const created = ensureServerHost(db, SERVER);
    expect(created).toMatchObject({ host_id: 'server-node', kind: 'server', token_hash: null });

    const updated = ensureServerHost(db, { ...SERVER, name: 'renamed', version: 'v2' });
    expect(updated).toMatchObject({ name: 'renamed', version: 'v2', kind: 'server' });
    expect(updated.created_at).toBe(created.created_at);

    expect(() => revokeHost(db, 'server-node')).toThrow('cannot be revoked');
    expect(() => deleteHost(db, 'server-node')).toThrow('cannot be removed');

    createRunnerHost(db, { name: 'Laptop', hostId: 'laptop' });
    expect(() => ensureServerHost(db, { ...SERVER, hostId: 'laptop' })).toThrow('runner host');

    createRunnerHost(db, { name: 'Alpha', hostId: 'alpha' });
    expect(listHosts(db).map((host) => host.host_id)).toEqual(['server-node', 'alpha', 'laptop']);
  });

  test('records connection, contact, error, and report', () => {
    createRunnerHost(db, { name: 'Laptop', hostId: 'laptop' });

    recordHostError(db, 'laptop', 'incompatible protocol version');
    expect(getHost(db, 'laptop')).toMatchObject({ last_error: 'incompatible protocol version' });
    expect(getHost(db, 'laptop')?.last_error_at).not.toBeNull();

    recordHostConnected(db, 'laptop', { platform: 'darwin', version: 'abc', protocolVersion: 1 });
    let host = getHost(db, 'laptop')!;
    expect(host).toMatchObject({
      name: 'Laptop',
      platform: 'darwin',
      version: 'abc',
      protocol_version: 1,
      last_error: null,
      last_error_at: null,
    });
    expect(host.last_connected_at).not.toBeNull();
    expect(host.last_seen_at).not.toBeNull();

    recordHostConnected(db, 'laptop', {
      platform: 'darwin',
      version: 'abc',
      protocolVersion: 1,
      name: 'MacBook',
    });
    expect(getHost(db, 'laptop')?.name).toBe('MacBook');

    db.run("UPDATE host SET last_seen_at = '2020-01-01T00:00:00.000Z'");
    recordHostSeen(db, 'laptop');
    expect(getHost(db, 'laptop')!.last_seen_at! > '2020-01-01T00:00:00.000Z').toBe(true);

    const first: RunnerReport = {
      projects: [{ repositoryId: 'github.com__a__b', remoteUrl: 'git@x', gitRoot: '/src/b' }],
      workspaces: [
        {
          repositoryId: 'github.com__a__b',
          path: '/src/b-1',
          name: 'one',
          branch: 'main',
          workspaceType: 0,
          locked: true,
          disabled: false,
        },
      ],
    };
    recordHostReport(db, 'laptop', first);
    host = getHost(db, 'laptop')!;
    expect(host.report).toEqual(first);
    expect(host.report_at).not.toBeNull();

    const second: RunnerReport = { projects: [], workspaces: [] };
    recordHostReport(db, 'laptop', second);
    expect(getHost(db, 'laptop')?.report).toEqual(second);
  });

  test('lists ephemeral hosts that were offline or never connected before the cutoff', () => {
    createRunnerHost(db, { name: 'old ephemeral', hostId: 'old-eph', ephemeral: true });
    createRunnerHost(db, { name: 'never connected', hostId: 'never-eph', ephemeral: true });
    createRunnerHost(db, { name: 'recent ephemeral', hostId: 'recent-eph', ephemeral: true });
    createRunnerHost(db, { name: 'new never', hostId: 'new-never-eph', ephemeral: true });
    createRunnerHost(db, { name: 'old permanent', hostId: 'old-perm' });
    ensureServerHost(db, SERVER);

    const old = '2026-01-01T00:00:00.000Z';
    const recent = '2026-01-03T00:00:00.000Z';
    db.run(`UPDATE host SET created_at = '${old}'`);
    db.run("UPDATE host SET created_at = ? WHERE host_id = 'new-never-eph'", [recent]);
    db.run('UPDATE host SET last_seen_at = ? WHERE host_id IN (?, ?)', [
      old,
      'old-eph',
      'old-perm',
    ]);
    db.run("UPDATE host SET last_seen_at = ? WHERE host_id IN ('recent-eph', 'server-node')", [
      recent,
    ]);

    const cutoff = '2026-01-02T00:00:00.000Z';
    expect(listEphemeralHostsToRemove(db, cutoff).map((host) => host.host_id)).toEqual([
      'never-eph',
      'old-eph',
    ]);
  });
});
