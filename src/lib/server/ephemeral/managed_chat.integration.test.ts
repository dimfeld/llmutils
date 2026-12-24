/**
 * Managed project chats from the request to the session, with the fake provider, a fake machine,
 * and real preparation steps, `tim runner`, `tim chat`, and session relay.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { RunnerTestServer, waitUntil } from '#lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { getHost } from '$tim/db/host.js';
import { getLaunchedChat } from '$tim/db/launched_chat.js';
import {
  assignManagedLaunch,
  enqueueManagedLaunch,
  getManagedLaunch,
  getManagedMachine,
  listManagedMachines,
  setManagedMachinePhase,
  updateManagedLaunch,
} from '$tim/db/managed_machine.js';

import { launchChat, type LaunchChatRequest, type LaunchChatResult } from '../chat_launch.js';
import type { SessionData } from '../session_manager.js';
import {
  createFakeOrigin,
  createManagedGuest,
  FAKE_TAILNET_TAG,
  FAKE_TAILSCALE,
  FAKE_TAILSCALED,
  writeExecutable,
  type FakeOrigin,
  type ManagedGuest,
} from './managed_guest.test-helpers.js';
import { getManagedChatStatus, ManagedLaunchService } from './managed_launch_service.js';

const REVISION = 'a'.repeat(40);
const TIM_SOURCE = path.resolve('src/tim/tim.ts');
const CLAUDE_FIXTURE = path.resolve(
  'src/tim/executors/claude_code/test-fixtures/stream-json-claude-fixture.mjs'
);
const PR_URL = 'https://github.com/owner/repo/pull/7';

let guest: ManagedGuest;
let server: RunnerTestServer;
let origin: FakeOrigin;
let tailscaleApi: ReturnType<typeof Bun.serve>;
let tailscaleDir: string;
let service: ManagedLaunchService;
let config: TimConfig;

const script = (body: string): Record<string, string> => ({
  '.tim/config/tim.yml': 'managedMachineSetupScript: setup.sh\n',
  'setup.sh': body,
});

function startService(): void {
  service = new ManagedLaunchService(
    {
      db: guest.db,
      config,
      hub: server.hub,
      client: server.client,
      manager: server.manager,
      preparation: {
        installRunner: async () => ({
          revision: REVISION,
          platform: { os: 'linux', cpu: 'x64' },
          executablePath: guest.executable,
          built: false,
        }),
        enrollment: {
          tailscaleApi: { baseUrl: `http://localhost:${tailscaleApi.port}` },
          tailnet: {
            binDir: guest.binDir,
            stateDir: path.join(guest.directory, 'ts-state'),
            socketPath: path.join(guest.directory, 'tailscaled.sock'),
            tunPath: '/dev/null',
            onlineTimeoutMs: 200,
            pollIntervalMs: 20,
          },
          connectTimeoutMs: 30_000,
          probeTimeoutMs: 2_000,
        },
        tools: { binDir: guest.binDir },
      },
      // The tests call `tick()` themselves.
      tickIntervalMs: 60 * 60_000,
      exitCheckDelayMs: 100,
    },
    guest.adapter,
    'server'
  );
  service.start();
}

const start = (request: Partial<LaunchChatRequest> = {}): Promise<LaunchChatResult> =>
  launchChat(
    { provider: 'sprites', projectId: guest.projectId, executor: 'claude', ...request },
    {
      db: guest.db,
      config,
      hub: server.hub,
      remoteLaunchClient: server.client,
      managedLaunches: service,
    }
  );

const status = (chatId: string) => getManagedChatStatus(guest.db, chatId)!;
const machineOf = (chatId: string) =>
  getManagedMachine(guest.db, getManagedLaunch(guest.db, chatId)!.machine_id!)!;

async function waitForState(chatId: string, state: string): Promise<void> {
  try {
    await waitUntil(() => status(chatId).state === state, 90_000);
  } catch {
    throw new Error(`Expected ${state}: ${JSON.stringify(status(chatId))}`);
  }
}

function sessionOf(chatId: string): Readonly<SessionData> | undefined {
  return [...server.manager.getStoredSessions()].find(
    (session) => session.sessionInfo.projectChatId === chatId && session.status === 'active'
  );
}

/** The text of the session, which has the prompts and the answers of the fake agent. */
const transcript = (chatId: string): string => JSON.stringify(sessionOf(chatId)?.messages ?? []);

/** The processes of the fake machine: those with its home directory. */
async function guestPids(): Promise<number[]> {
  const pids: number[] = [];
  for (const entry of await fs.readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const environ = await fs.readFile(`/proc/${entry}/environ`, 'utf8').catch(() => '');
    if (environ.split('\0').includes(`HOME=${guest.home}`)) pids.push(Number(entry));
  }
  return pids;
}

describe.skipIf(process.platform !== 'linux')('managed project chats', { timeout: 180_000 }, () => {
  beforeEach(async () => {
    vi.stubEnv('TEST_CLAUDE_TOKEN', 'claude-oauth-secret');
    vi.stubEnv('TEST_NPM_TOKEN', 'npm-secret-value');
    guest = await createManagedGuest(
      'example.test__owner__repo',
      'git@example.test:owner/repo.git'
    );
    // The queue makes its own machines.
    setManagedMachinePhase(guest.db, guest.machineId, 'destroyed');
    await guest.installFakeTools();
    await guest.link('mknod');

    tailscaleDir = path.join(guest.directory, 'tailscale');
    await fs.mkdir(tailscaleDir);
    guest.sprites.defaultEnv = { ...guest.env, FAKE_TS_DIR: tailscaleDir };
    await writeExecutable(path.join(guest.binDir, 'tailscale'), FAKE_TAILSCALE);
    await writeExecutable(path.join(guest.binDir, 'tailscaled'), FAKE_TAILSCALED);
    await writeExecutable(
      guest.executable,
      `#!/bin/sh\nexec '${Bun.which('bun')}' --define '__TIM_BUILD_REVISION__="${REVISION}"' run '${TIM_SOURCE}' "$@"\n`
    );
    await writeExecutable(
      path.join(guest.home, '.local/bin/claude'),
      `#!/bin/sh\nif [ "$1 $2" = "auth status" ]; then exit 0; fi\nexec bun '${CLAUDE_FIXTURE}' "$@"\n`
    );
    origin = await createFakeOrigin(guest);
    await origin.push(script('true\n'));

    tailscaleApi = Bun.serve({
      port: 0,
      fetch: (request) =>
        Response.json(
          new URL(request.url).pathname.endsWith('/oauth/token')
            ? { access_token: 'ts-access-token' }
            : { id: 'key', key: 'tskey-auth-test-secret' }
        ),
    });
    server = new RunnerTestServer(guest.db, {
      onSessionSync: () => service.handleSessionSync(),
      onUnclaimedResult: (hostId, requestId, result) =>
        service.applyRemoteResult(hostId, requestId, result),
    });
    const clientSecret = path.join(guest.directory, 'client-secret');
    await fs.writeFile(clientSecret, 'ts-client-secret\n');
    config = {
      managedMachines: {
        provider: 'sprites',
        providers: { sprites: { maxActiveMachines: 1 } },
        runnerUrl: server.url,
        tailscale: {
          clientId: 'client-id',
          clientSecret: { file: clientSecret },
          tag: FAKE_TAILNET_TAG,
        },
        agents: { claudeCode: { oauthToken: { env: 'TEST_CLAUDE_TOKEN' } } },
        environment: { NPM_TOKEN: { env: 'TEST_NPM_TOKEN' } },
      },
    } as TimConfig;
    startService();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    service.stop();
    for (const pid of await guestPids()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It already ended.
      }
    }
    server.stop();
    await tailscaleApi.stop(true);
    await guest.stop();
  });

  test('a trunk chat waits for input, keeps its machine, and ends with its process', async () => {
    const parentChatId = crypto.randomUUID();
    const result = await start({
      initialPrompt: 'First question',
      title: 'Managed trunk',
      model: 'sonnet',
      origin: { parentChatId },
    });
    expect(result).toEqual({ status: 'queued', chatId: result.chatId, hostId: null });
    const { chatId } = result;
    expect(getLaunchedChat(guest.db, chatId)).toBeNull();

    await waitForState(chatId, 'running');
    await waitUntil(() => transcript(chatId).includes('fixture-'), 60_000);
    const machine = machineOf(chatId);
    expect(machine.phase).toBe('online');
    expect(getLaunchedChat(guest.db, chatId)).toMatchObject({
      host_id: machine.host_id,
      parent_chat_id: parentChatId,
      project_id: guest.projectId,
      title: 'Managed trunk',
    });
    const session = sessionOf(chatId)!;
    expect(session.hostId).toBe(machine.host_id);
    expect(session.projectId).toBe(guest.projectId);
    expect(session.sessionInfo).toMatchObject({
      projectChatId: chatId,
      launchRequestId: chatId,
      chatKind: 'trunk',
      customTitle: 'Managed trunk',
    });
    expect(transcript(chatId)).toContain('First question');
    expect(transcript(chatId)).toContain('runs in a workspace on the trunk branch');
    await waitUntil(() => status(chatId).sessionId === session.connectionId);

    // A repeated request does not start a second chat.
    await start({
      chatId,
      initialPrompt: 'First question',
      title: 'Managed trunk',
      model: 'sonnet',
      origin: { parentChatId },
    });
    expect(listManagedMachines(guest.db)).toHaveLength(2);

    // The user pauses. The lease is renewed, and the machine stays reserved.
    const lease = guest.sprites.leases.get(machine.resource_name)!;
    await Bun.sleep(20);
    await service.tick();
    expect(guest.sprites.leases.get(machine.resource_name)!).toBeGreaterThan(lease);
    const waiting = await start({ initialPrompt: 'Other chat' });
    expect(status(waiting.chatId)).toMatchObject({ state: 'queued', position: 1 });
    expect(status(chatId)).toMatchObject({ state: 'running' });

    // A lost connection is not an exit.
    server.hub.stop();
    server.hub.start();
    await service.tick();
    expect(status(chatId).state).toBe('running');
    await waitUntil(() => sessionOf(chatId) !== undefined, 30_000);

    // Input reaches the same process, and its answer is shown.
    expect(server.manager.sendUserInput(sessionOf(chatId)!.connectionId, 'Second question')).toBe(
      true
    );
    await waitUntil(() => /fixture-[^"]*:Second question/.test(transcript(chatId)), 30_000);

    expect(server.manager.endSession(sessionOf(chatId)!.connectionId)).toBe(true);
    await waitForState(chatId, 'completed');
    expect(status(chatId)).toMatchObject({
      deliveryStatus: 'pending',
      machinePhase: 'finishing',
      lastError: null,
    });
    // Without a delivery, the machine is not reused.
    await service.tick();
    expect(status(waiting.chatId).state).toBe('queued');
  });

  test('a pull request chat runs on the branch and is shown for the pull request', async () => {
    await origin.push({ 'feature.txt': 'feature\n' }, 'feature');
    const { chatId } = await start({
      initialPrompt: 'What changed?',
      pullRequest: { number: 7, headBranch: 'feature', url: PR_URL, title: 'Add a feature' },
    });

    await waitForState(chatId, 'running');
    await waitUntil(() => transcript(chatId).includes('fixture-'), 60_000);
    const session = sessionOf(chatId)!;
    expect(session.sessionInfo).toMatchObject({
      projectChatId: chatId,
      launchRequestId: chatId,
      linkedPrUrl: PR_URL,
      linkedPrNumber: 7,
      linkedPrTitle: 'Add a feature',
      hidePlanDetails: true,
    });
    expect(transcript(chatId)).toContain(`This chat is about pull request ${PR_URL}`);
    await fs.access(path.join(session.sessionInfo.workspacePath!, 'feature.txt'));
  });

  test('a failed setup script removes the new machine and its token', async () => {
    await origin.push(script('echo "token $NPM_TOKEN"\nexit 7\n'));
    const { chatId } = await start({ initialPrompt: 'Hello' });

    await waitForState(chatId, 'failed');
    await waitUntil(() => status(chatId).machinePhase === 'destroyed', 30_000);
    const { lastError } = status(chatId);
    expect(lastError).toContain('The setup script failed with exit code 7');
    expect(lastError).not.toContain('npm-secret-value');
    const machine = machineOf(chatId);
    expect(guest.sprites.sprites.has(machine.resource_name)).toBe(false);
    expect(getHost(guest.db, machine.host_id!)!.revoked_at).not.toBeNull();
    expect(server.hub.isOnline(machine.host_id!)).toBe(false);
    expect(getLaunchedChat(guest.db, chatId)).toBeNull();
    expect(server.manager.getSessionSnapshot().sessions).toEqual([]);

    // The slot is free again.
    await origin.push(script('true\n'));
    const next = await start();
    await waitForState(next.chatId, 'running');
  });

  test('a failed tailnet join removes the machine, and a failed deletion is retried', async () => {
    await fs.writeFile(path.join(tailscaleDir, 'refuse-up'), '');
    const del = guest.sprites.requests.length;
    guest.sprites.answerNext = { kind: 'DELETE /', status: 403, body: 'provider secret text' };
    const { chatId } = await start();

    await waitForState(chatId, 'failed');
    await waitUntil(() => machineOf(chatId).last_error?.includes('tries again') === true, 30_000);
    expect(status(chatId).lastError).toContain('could not join the tailnet');
    expect(status(chatId).lastError).not.toContain('tskey-auth-test-secret');
    expect(machineOf(chatId).phase).toBe('destroying');
    expect(machineOf(chatId).last_error).not.toContain('provider secret text');
    expect(guest.sprites.requests.slice(del).some(({ method }) => method === 'DELETE')).toBe(true);

    await service.tick();
    expect(machineOf(chatId).phase).toBe('destroyed');
    expect(guest.sprites.sprites.has(machineOf(chatId).resource_name)).toBe(false);
  });

  test('keeps a machine that had an earlier launch', async () => {
    const earlier = crypto.randomUUID();
    const machine = guest.adapter.registerMachine(guest.projectId);
    await guest.adapter.createMachine(machine.id);
    enqueueManagedLaunch(guest.db, {
      requestId: earlier,
      provider: 'sprites',
      projectId: guest.projectId,
      target: { kind: 'project_chat' },
      request: {},
    });
    assignManagedLaunch(guest.db, earlier, machine.id);
    updateManagedLaunch(guest.db, earlier, { state: 'completed', deliveryStatus: 'delivered' });
    setManagedMachinePhase(guest.db, machine.id, 'idle', {
      idleDeadlineAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await fs.writeFile(path.join(tailscaleDir, 'refuse-up'), '');

    const { chatId } = await start();
    await waitForState(chatId, 'failed');
    await service.tick();
    expect(machineOf(chatId)).toMatchObject({ id: machine.id, phase: 'needs_attention' });
    expect(guest.sprites.sprites.has(machine.resource_name)).toBe(true);
  });
});
