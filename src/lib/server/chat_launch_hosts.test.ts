import type { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import {
  createRunnerHost,
  ensureServerHost,
  recordHostConnected,
  recordHostReport,
  revokeHost,
} from '$tim/db/host.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { buildRunnerReport } from '$tim/runner/report.js';

import { listChatLaunchHosts, PROJECT_NOT_ON_HOST } from './chat_launch_hosts.js';

const REPO = 'github.com__acme__app';

function addPrimaryWorkspace(db: Database, repositoryId: string, workspacePath: string): number {
  const project = getOrCreateProject(db, repositoryId, { origin: 'created' });
  recordWorkspace(db, {
    projectId: project.id,
    taskId: 'primary',
    workspacePath,
    workspaceType: 'primary',
  });
  return project.id;
}

function addRunner(db: Database, hostId: string, options: { connected?: boolean } = {}): void {
  createRunnerHost(db, { name: hostId, hostId });
  if (options.connected) {
    recordHostConnected(db, hostId, { platform: 'darwin', version: 'v1', protocolVersion: 1 });
  }
}

describe('listChatLaunchHosts', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
    ensureServerHost(db, {
      hostId: 'server-node',
      name: 'server',
      platform: 'linux',
      version: 'v1',
    });
  });

  test('lists the server first and marks hosts that are not online with the reason', () => {
    addRunner(db, 'offline-host', { connected: true });
    addRunner(db, 'new-host');
    addRunner(db, 'revoked-host', { connected: true });
    revokeHost(db, 'revoked-host');
    addRunner(db, 'laptop', { connected: true });

    const hosts = listChatLaunchHosts(db, (hostId) => hostId === 'laptop');
    expect(hosts[0]).toMatchObject({ hostId: 'server-node', kind: 'server', available: true });
    const byId = new Map(hosts.map((host) => [host.hostId, host]));
    expect(byId.get('laptop')).toMatchObject({ available: true });
    expect(byId.get('laptop')?.unavailableReason).toBeUndefined();
    expect(byId.get('offline-host')).toMatchObject({
      available: false,
      unavailableReason: 'Offline',
      projectAvailable: false,
    });
    expect(byId.get('new-host')).toMatchObject({
      available: false,
      unavailableReason: 'Never connected',
    });
    expect(byId.get('revoked-host')).toMatchObject({
      available: false,
      unavailableReason: 'Revoked',
    });
  });

  test('a project chat needs a primary workspace of the project on the host', () => {
    const projectId = addPrimaryWorkspace(db, REPO, '/srv/app');
    addRunner(db, 'laptop', { connected: true });
    addRunner(db, 'desktop', { connected: true });

    const laptopDb = openDatabase(':memory:');
    addPrimaryWorkspace(laptopDb, REPO, '/Users/me/app');
    recordHostReport(db, 'laptop', buildRunnerReport(laptopDb));
    const desktopDb = openDatabase(':memory:');
    addPrimaryWorkspace(desktopDb, 'github.com__acme__other', '/home/me/other');
    recordHostReport(db, 'desktop', buildRunnerReport(desktopDb));

    const hosts = listChatLaunchHosts(db, () => true, projectId);
    const byId = new Map(hosts.map((host) => [host.hostId, host]));
    expect(byId.get('server-node')).toMatchObject({ available: true, projectAvailable: true });
    expect(byId.get('laptop')).toMatchObject({ available: true, projectAvailable: true });
    expect(byId.get('desktop')).toMatchObject({
      available: true,
      projectAvailable: false,
      projectUnavailableReason: PROJECT_NOT_ON_HOST,
    });
  });

  test('the server cannot start a project chat without a primary workspace', () => {
    const projectId = getOrCreateProject(db, REPO, { origin: 'created' }).id;
    const [server] = listChatLaunchHosts(db, () => false, projectId);
    expect(server).toMatchObject({
      available: true,
      projectAvailable: false,
      projectUnavailableReason: PROJECT_NOT_ON_HOST,
    });
  });

  test('a directory project chat needs its directory as the primary workspace on the server', () => {
    const withDirectory = getOrCreateProject(db, 'local__notes', {
      origin: 'created',
      kind: 'directory',
    }).id;
    recordWorkspace(db, {
      projectId: withDirectory,
      taskId: 'primary',
      workspacePath: '/srv/notes',
      workspaceType: 'primary',
    });
    const withoutDirectory = getOrCreateProject(db, 'local__other', {
      origin: 'created',
      kind: 'directory',
    }).id;
    addRunner(db, 'laptop', { connected: true });

    const hosts = listChatLaunchHosts(db, () => true, withDirectory);
    const byId = new Map(hosts.map((host) => [host.hostId, host]));
    expect(byId.get('server-node')).toMatchObject({ projectAvailable: true });
    // The runner did not report the project.
    expect(byId.get('laptop')).toMatchObject({ projectAvailable: false });

    const [server] = listChatLaunchHosts(db, () => true, withoutDirectory);
    expect(server).toMatchObject({
      projectAvailable: false,
      projectUnavailableReason: PROJECT_NOT_ON_HOST,
    });
  });

  test('without a registered server host, the server is still offered', () => {
    const emptyDb = openDatabase(':memory:');
    expect(listChatLaunchHosts(emptyDb, () => false)).toEqual([
      expect.objectContaining({ hostId: null, kind: 'server', available: true }),
    ]);
  });
});
