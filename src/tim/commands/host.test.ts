import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { runWithLogger } from '../../logging.js';
import { createRecordingAdapter } from '../../logging/test_helpers.js';
import { hashToken } from '../../common/token_hash.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import {
  createRunnerHost,
  ensureServerHost,
  findHostByTokenHash,
  getHost,
  ManagedHostError,
  recordHostConnected,
  recordHostError,
} from '../db/host.js';
import {
  createManagedMachine,
  getManagedMachine,
  linkManagedMachineHost,
  setManagedMachinePhase,
} from '../db/managed_machine.js';
import { guessRunnerServerUrl } from '../runner/config.js';
import {
  handleHostAddCommand,
  handleHostListCommand,
  handleHostRemoveCommand,
  handleHostRevokeCommand,
} from './host.js';

describe('tim host', () => {
  let tempDir: string;
  let configPath: string;
  const originalConfigHome = process.env.XDG_CONFIG_HOME;

  beforeEach(async () => {
    closeDatabaseForTesting();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-host-'));
    process.env.XDG_CONFIG_HOME = tempDir;
    configPath = path.join(tempDir, 'tim.yml');
    await fs.writeFile(configPath, 'headless:\n  listenAddress: 100.64.0.1\n');
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    if (originalConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalConfigHome;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function capture(callback: () => Promise<void>): Promise<string> {
    const { adapter, calls } = createRecordingAdapter();
    await runWithLogger(adapter, callback);
    return calls
      .filter((call) => call.method === 'log' || call.method === 'warn')
      .map((call) => call.args.join(' '))
      .join('\n');
  }

  test('add prints the host ID, the token once, and the configure command', async () => {
    const output = await capture(() =>
      handleHostAddCommand(
        'My Laptop',
        { hostId: 'laptop', serverUrl: 'ws://server.tailnet:8123' },
        { config: configPath }
      )
    );

    const token = output.match(/Token:\s+(timh_\S+)/)?.[1];
    expect(token).toBeDefined();
    expect(output).toContain('Host ID: laptop');
    expect(output).toContain(
      `tim runner configure --server ws://server.tailnet:8123 --host-id laptop --token ${token} --name 'My Laptop'`
    );
    expect(output).not.toContain('is a guess');

    const host = getHost(getDatabase(), 'laptop');
    expect(host).toMatchObject({ name: 'My Laptop', kind: 'runner', ephemeral: false });
    expect(host?.token_hash).toBe(hashToken(token!));
    expect(findHostByTokenHash(getDatabase(), hashToken(token!))?.host_id).toBe('laptop');
  });

  test('add guesses the server URL and supports ephemeral hosts with generated IDs', async () => {
    const output = await capture(() =>
      handleHostAddCommand('ci', { ephemeral: true }, { config: configPath })
    );

    expect(output).toContain('(ephemeral)');
    expect(output).toContain('--server ws://100.64.0.1:8123');
    expect(output).toContain('is a guess');
    const hostId = output.match(/Host ID: (\S+)/)?.[1];
    expect(getHost(getDatabase(), hostId!)?.ephemeral).toBe(true);
  });

  test('add rejects invalid and used host IDs', async () => {
    ensureServerHost(getDatabase(), {
      hostId: 'server-node',
      name: 'server',
      platform: 'linux',
      version: 'v1',
    });
    await expect(
      handleHostAddCommand('x', { hostId: 'Bad ID', serverUrl: 'ws://s:1' })
    ).rejects.toThrow('Invalid host ID');
    await expect(
      handleHostAddCommand('x', { hostId: 'server-node', serverUrl: 'ws://s:1' })
    ).rejects.toThrow('already in use');
  });

  test('list shows the state of each host without token hashes', async () => {
    const db = getDatabase();
    ensureServerHost(db, {
      hostId: 'server-node',
      name: 'server',
      platform: 'linux',
      version: 'v1',
    });
    await capture(() => handleHostAddCommand('new', { hostId: 'new', serverUrl: 'ws://s:1' }));
    await capture(() => handleHostAddCommand('old', { hostId: 'old', serverUrl: 'ws://s:1' }));
    await capture(() =>
      handleHostAddCommand('gone', { hostId: 'gone', serverUrl: 'ws://s:1', ephemeral: true })
    );
    recordHostConnected(db, 'old', { platform: 'darwin', version: 'v2', protocolVersion: 1 });
    recordHostError(db, 'gone', 'A revoked token was used');
    await capture(() => handleHostRevokeCommand('gone'));

    const output = await capture(() => handleHostListCommand());
    const line = (hostId: string): string =>
      output.split('\n').find((row) => row.includes(` ${hostId} `)) ?? '';
    expect(line('server-node')).toContain('server');
    expect(line('new')).toContain('never connected');
    expect(line('old')).toContain('registered');
    expect(line('old')).toContain('darwin');
    expect(line('gone')).toContain('revoked');
    expect(line('gone')).toContain('yes');
    expect(output).toContain('A revoked token was used');
    for (const host of ['new', 'old', 'gone']) {
      expect(output).not.toContain(getHost(db, host)!.token_hash!);
    }
  });

  test('revoke and remove a runner host, but not the server host', async () => {
    const db = getDatabase();
    ensureServerHost(db, {
      hostId: 'server-node',
      name: 'server',
      platform: 'linux',
      version: 'v1',
    });
    await capture(() =>
      handleHostAddCommand('laptop', { hostId: 'laptop', serverUrl: 'ws://s:1' })
    );

    expect(await capture(() => handleHostRevokeCommand('laptop'))).toContain('Revoked');
    expect(getHost(db, 'laptop')?.revoked_at).not.toBeNull();

    expect(await capture(() => handleHostRemoveCommand('laptop'))).toContain('Removed');
    expect(getHost(db, 'laptop')).toBeNull();

    await expect(handleHostRevokeCommand('server-node')).rejects.toThrow('cannot be revoked');
    await expect(handleHostRemoveCommand('server-node')).rejects.toThrow('cannot be removed');
    await expect(handleHostRevokeCommand('missing')).rejects.toThrow('Host not found');
    await expect(handleHostRemoveCommand('missing')).rejects.toThrow('Host not found');
  });

  test('a managed host can be revoked, but removed only after the machine is destroyed', async () => {
    const db = getDatabase();
    createRunnerHost(db, { name: 'Machine', hostId: 'machine' });
    const machine = createManagedMachine(db, {
      provider: 'sprites',
      resourceName: 'tim-1',
      ownerId: 'server-node',
      projectId: null,
    });
    linkManagedMachineHost(db, machine.id, 'machine');

    await expect(handleHostRemoveCommand('machine')).rejects.toThrow(ManagedHostError);
    expect(getHost(db, 'machine')).not.toBeNull();

    const output = await capture(() => handleHostRevokeCommand('machine'));
    expect(output).toContain('managed machine');
    expect(output).not.toContain('register it again');
    expect(getHost(db, 'machine')?.revoked_at).not.toBeNull();

    setManagedMachinePhase(db, machine.id, 'destroyed');
    await capture(() => handleHostRemoveCommand('machine'));
    expect(getHost(db, 'machine')).toBeNull();
    expect(getManagedMachine(db, machine.id)?.host_id).toBe('machine');
  });
});

describe('guessRunnerServerUrl', () => {
  test('uses a specific listen address, else the hostname, with the configured port', () => {
    expect(guessRunnerServerUrl({}, 'box', {})).toBe('ws://box:8123');
    expect(guessRunnerServerUrl({ headless: { listenAddress: '0.0.0.0' } }, 'box', {})).toBe(
      'ws://box:8123'
    );
    expect(
      guessRunnerServerUrl(
        { headless: { listenAddress: '100.64.0.1', url: 'ws://localhost:9000/tim-agent' } },
        'box',
        {}
      )
    ).toBe('ws://100.64.0.1:9000');
    expect(guessRunnerServerUrl({}, 'box', { TIM_WS_PORT: '9100' })).toBe('ws://box:9100');
    expect(guessRunnerServerUrl({ headless: { listenAddress: 'fd7a::1' } }, 'box', {})).toBe(
      'ws://[fd7a::1]:8123'
    );
  });
});
