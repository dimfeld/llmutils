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
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { buildRunnerReport } from '$tim/runner/report.js';

import {
  listLaunchHosts,
  PROJECT_NOT_ON_HOST,
  PROJECT_SETTING_UP,
  PROJECT_SETUP_FAILED,
} from './chat_launch_hosts.js';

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

describe('listLaunchHosts', () => {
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

    const { hosts } = listLaunchHosts(db, (hostId) => hostId === 'laptop');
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

    expect(
      listLaunchHosts(db, () => true, projectId).hosts.find((host) => host.hostId === 'laptop')
    ).toMatchObject({ projectAvailable: false, setupAvailable: true });
    setProjectHostLocation(db, {
      projectId,
      hostId: 'laptop',
      path: '/Users/me/app',
      state: 'ready',
    });
    const { hosts, preselected } = listLaunchHosts(db, () => true, projectId);
    expect(preselected).toEqual({ kind: 'host', hostId: 'server-node' });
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
    const server = listLaunchHosts(db, () => false, projectId).hosts[0];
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

    const hosts = listLaunchHosts(db, () => true, withDirectory).hosts;
    const byId = new Map(hosts.map((host) => [host.hostId, host]));
    expect(byId.get('server-node')).toMatchObject({ projectAvailable: true });
    // The runner did not report the project.
    expect(byId.get('laptop')).toMatchObject({ projectAvailable: false });

    const server = listLaunchHosts(db, () => true, withoutDirectory).hosts[0];
    expect(server).toMatchObject({
      projectAvailable: false,
      projectUnavailableReason: PROJECT_NOT_ON_HOST,
    });
  });

  test('without a registered server host, the server is still offered', () => {
    const emptyDb = openDatabase(':memory:');
    expect(listLaunchHosts(emptyDb, () => false)).toMatchObject({
      hosts: [expect.objectContaining({ hostId: null, kind: 'server', available: true })],
      policy: null,
      preselected: null,
    });
  });

  test('returns policy selection and blocks other hosts for a required policy', () => {
    const projectId = addPrimaryWorkspace(db, REPO, '/srv/app');
    addRunner(db, 'laptop', { connected: true });
    addRunner(db, 'desktop', { connected: true });
    setProjectHostLocation(db, { projectId, hostId: 'laptop', path: '/home/app', state: 'ready' });

    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'default', hostId: 'laptop' });
    expect(listLaunchHosts(db, () => true, projectId)).toMatchObject({
      preselected: { kind: 'host', hostId: 'laptop' },
      policy: { mode: 'default', hostId: 'laptop' },
    });

    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'required', hostId: 'laptop' });
    const options = listLaunchHosts(db, () => true, projectId);
    expect(options.preselected).toEqual({ kind: 'host', hostId: 'laptop' });
    expect(options.hosts.find((host) => host.hostId === 'desktop')).toMatchObject({
      projectAvailable: false,
      projectUnavailableReason: 'Project requires host laptop',
      setupAvailable: false,
    });
    expect(options.hosts.find((host) => host.hostId === 'laptop')?.projectAvailable).toBe(true);
  });

  test('gives the project data for a setup, and no setup on the server or an offline host', () => {
    const repository = getOrCreateProject(db, REPO, {
      origin: 'created',
      remoteUrl: 'https://github.com/acme/app.git',
    }).id;
    const directory = getOrCreateProject(db, 'local__notes', {
      origin: 'created',
      kind: 'directory',
    }).id;
    addRunner(db, 'laptop', { connected: true });
    addRunner(db, 'desktop', { connected: true });

    const options = listLaunchHosts(db, (hostId) => hostId === 'laptop', repository);
    expect(options.project).toEqual({
      projectId: repository,
      projectKind: 'repository',
      hasRemote: true,
    });
    expect(
      Object.fromEntries(options.hosts.map((host) => [host.hostId, host.setupAvailable]))
    ).toEqual({ 'server-node': false, laptop: true, desktop: false });
    expect(listLaunchHosts(db, () => true, directory).project).toEqual({
      projectId: directory,
      projectKind: 'directory',
      hasRemote: false,
    });
    expect(listLaunchHosts(db, () => true).project).toBeNull();
  });

  test('reports setup state and keeps a removed policy host as the preselection', () => {
    const projectId = addPrimaryWorkspace(db, REPO, '/srv/app');
    addRunner(db, 'laptop', { connected: true });
    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'default', hostId: 'removed-host' });
    setProjectHostLocation(db, {
      projectId,
      hostId: 'laptop',
      path: '/home/app',
      state: 'setting_up',
    });
    const settingUp = listLaunchHosts(db, () => true, projectId);
    expect(settingUp.hosts.find((host) => host.hostId === 'laptop')).toMatchObject({
      projectAvailable: false,
      projectUnavailableReason: PROJECT_SETTING_UP,
      locationState: 'setting_up',
      setupAvailable: false,
    });
    setProjectHostLocation(db, {
      projectId,
      hostId: 'laptop',
      path: '/home/app',
      state: 'failed',
      error: 'repository mismatch',
    });
    const options = listLaunchHosts(db, () => true, projectId);
    expect(options.preselected).toEqual({ kind: 'host', hostId: 'removed-host' });
    expect(options.hosts.find((host) => host.hostId === 'laptop')).toMatchObject({
      projectAvailable: false,
      projectUnavailableReason: PROJECT_SETUP_FAILED,
      locationState: 'failed',
      setupError: 'repository mismatch',
      setupAvailable: true,
    });
  });
});
