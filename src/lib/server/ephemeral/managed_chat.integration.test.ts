/**
 * Managed project chats from the request to the session, with the fake provider, a fake machine,
 * and real preparation steps, `tim runner`, `tim chat`, and session relay.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { type RunnerTestServer, waitUntil } from '#lib/test-utils/runner_connection.js';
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
import type { FakeOrigin, ManagedGuest } from './managed_guest.test-helpers.js';
import { getManagedChatStatus, type ManagedLaunchService } from './managed_launch_service.js';
import {
  createManagedServiceFixture,
  listGuestPids,
  type ManagedServiceFixture,
} from './managed_service_fixture.test-helpers.js';

const CLAUDE_FIXTURE = path.resolve(
  'src/tim/executors/claude_code/test-fixtures/stream-json-claude-fixture.mjs'
);
const PR_URL = 'https://github.com/owner/repo/pull/7';

let fixture: ManagedServiceFixture;
let guest: ManagedGuest;
let server: RunnerTestServer;
let origin: FakeOrigin;
let tailscaleDir: string;
let service: ManagedLaunchService;
let config: TimConfig;

/** Waits for a delivery report of a completed chat. */
async function waitForDelivery(chatId: string): Promise<void> {
  for (let i = 0; i < 600 && status(chatId).deliveryStatus === 'pending'; i++) {
    await service.tick();
    await Bun.sleep(200);
  }
  expect(status(chatId).deliveryStatus).not.toBe('pending');
}

const script = (body: string): Record<string, string> => ({
  '.tim/config/tim.yml': 'managedMachineSetupScript: setup.sh\n',
  'setup.sh': body,
});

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

/** The `tim runner` processes of the machine. */
async function countRunners(): Promise<number> {
  const commands = await Promise.all(
    (await listGuestPids(guest)).map((pid) =>
      fs.readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')
    )
  );
  return commands.filter((command) => command.endsWith('tim.ts\0runner\0')).length;
}

/** The text of the session, which has the prompts and the answers of the fake agent. */
const transcript = (chatId: string): string => JSON.stringify(sessionOf(chatId)?.messages ?? []);

describe.skipIf(process.platform !== 'linux')('managed project chats', { timeout: 180_000 }, () => {
  beforeEach(async () => {
    fixture = await createManagedServiceFixture({ claude: `bun '${CLAUDE_FIXTURE}'` });
    ({ guest, server, origin, service, config, tailscaleDir } = fixture);
    await origin.push(script('true\n'));
  });

  afterEach(async () => {
    await fixture.stop();
  });

  test('a trunk chat waits for input, and the next chat reuses its machine after its delivery', async () => {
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
    expect(getManagedLaunch(guest.db, chatId)!.last_step).toBe('session_started');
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

    // Another contributor pushes to the trunk during the first session.
    await origin.push({ 'upstream.txt': 'From another contributor.\n' });
    expect(server.manager.endSession(sessionOf(chatId)!.connectionId)).toBe(true);
    await waitForState(chatId, 'completed');
    expect(status(chatId).lastError).toBeNull();

    // The chat changed nothing and has no job.
    await waitForDelivery(chatId);
    expect(status(chatId)).toMatchObject({
      publication: { status: 'not_required' },
      results: { status: 'delivered' },
    });
    const first = status(chatId);

    // The complete preparation runs again on the same machine.
    await waitForState(waiting.chatId, 'running');
    await waitUntil(() => sessionOf(waiting.chatId) !== undefined, 60_000);
    expect(machineOf(waiting.chatId)).toMatchObject({ id: machine.id, idle_deadline_at: null });
    expect(listManagedMachines(guest.db)).toHaveLength(2);
    const workspace = sessionOf(waiting.chatId)!.sessionInfo.workspacePath!;
    await fs.access(path.join(workspace, 'upstream.txt'));
    expect(status(waiting.chatId).deliveryStatus).toBe('pending');

    server.manager.endSession(sessionOf(waiting.chatId)!.connectionId);
    await waitForState(waiting.chatId, 'completed');
    await waitForDelivery(waiting.chatId);
    expect(status(waiting.chatId)).toMatchObject({
      publication: { status: 'not_required' },
      results: { status: 'delivered' },
      machinePhase: 'idle',
    });
    expect(status(chatId)).toMatchObject({
      publication: first.publication,
      results: first.results,
    });
  });

  test('a machine with undelivered work sleeps, and a user check recovers it', async () => {
    const { chatId } = await start({ initialPrompt: 'Edit' });
    await waitForState(chatId, 'running');
    await waitUntil(() => transcript(chatId).includes('fixture-'), 60_000);
    const workspace = sessionOf(chatId)!.sessionInfo.workspacePath!;
    await fs.writeFile(path.join(workspace, 'left-over.txt'), 'edit\n');
    // A trunk chat publishes nothing, so the change stays on the machine.
    server.manager.endSession(sessionOf(chatId)!.connectionId);
    await waitForState(chatId, 'completed');
    await waitForDelivery(chatId);
    expect(status(chatId)).toMatchObject({
      deliveryStatus: 'failed',
      machinePhase: 'needs_attention',
    });

    // The recovery period ends. The provider cannot keep the processes.
    guest.sprites.suspendStatus = 'cold';
    fixture.clock.offset = 6 * 60_000;
    await service.tick();
    const machine = machineOf(chatId);
    expect(machine).toMatchObject({ phase: 'hibernated', deletion_deadline_at: null });
    for (const pid of await listGuestPids(guest)) process.kill(pid, 'SIGKILL');
    await waitUntil(() => !server.hub.isOnline(machine.host_id!), 60_000);
    // Tailscale removed the ephemeral node of the machine.
    await fs.rm(path.join(tailscaleDir, 'status.json'));
    const joins = async (): Promise<number> =>
      (await fs.readFile(path.join(tailscaleDir, 'up-args'), 'utf8')).trim().split('\n').length;
    expect(await joins()).toBe(1);

    await fs.rm(path.join(workspace, 'left-over.txt'));
    service.retryDelivery(chatId);
    await waitUntil(() => status(chatId).deliveryStatus === 'delivered', 90_000);
    expect(machineOf(chatId)).toMatchObject({ id: machine.id, phase: 'idle' });
    expect(server.hub.isOnline(machine.host_id!)).toBe(true);
    expect(await joins()).toBe(2);
    expect(await countRunners()).toBe(1);
    // The same host, and no second launch.
    expect(listManagedMachines(guest.db)).toHaveLength(2);
    expect(status(chatId).state).toBe('completed');
  });

  test('a trunk chat that leaves changes keeps its machine until the work is safe', async () => {
    const { chatId } = await start({ initialPrompt: 'Edit' });
    await waitForState(chatId, 'running');
    await waitUntil(() => transcript(chatId).includes('fixture-'), 60_000);
    const workspace = sessionOf(chatId)!.sessionInfo.workspacePath!;
    await $`git checkout -b side`.cwd(workspace).quiet();
    await fs.writeFile(path.join(workspace, 'left-over.txt'), 'edit\n');
    server.manager.endSession(sessionOf(chatId)!.connectionId);
    await waitForState(chatId, 'completed');

    await waitForDelivery(chatId);
    expect(status(chatId)).toMatchObject({
      deliveryStatus: 'failed',
      publication: { status: 'failed', error: expect.stringContaining(workspace) },
      results: { status: 'delivered' },
      machinePhase: 'needs_attention',
    });
    const machine = machineOf(chatId);
    await expect(guest.adapter.deleteMachine(machine.id)).rejects.toThrow('undelivered work');
    expect((await $`git status --porcelain`.cwd(workspace).text()).trim()).toBe('?? left-over.txt');

    // The user removes the change, and asks for a new check.
    await fs.rm(path.join(workspace, 'left-over.txt'));
    service.retryDelivery(chatId);
    await waitUntil(() => status(chatId).deliveryStatus !== 'failed', 60_000);
    expect(status(chatId)).toMatchObject({
      publication: { status: 'not_required' },
      machinePhase: 'idle',
    });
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
    // The step stays after the failure, also when the machine is destroyed.
    expect(getManagedLaunch(guest.db, chatId)!.last_step).toBe('runner_connected');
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
    expect(getManagedLaunch(guest.db, chatId)!.last_step).toBe('runner_installed');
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
    // The broken machine sleeps with its error, so no later launch gets it.
    expect(machineOf(chatId)).toMatchObject({
      id: machine.id,
      phase: 'hibernated',
      deletion_deadline_at: expect.any(String),
      last_error: expect.stringContaining('tailnet'),
    });
    expect(guest.sprites.sprites.has(machine.resource_name)).toBe(true);
  });
});
