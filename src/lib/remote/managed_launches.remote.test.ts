import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ManagedLaunchService } from '#lib/server/ephemeral/managed_launch_service.js';
import { invokeCommand } from '#lib/test-utils/invoke_command.js';
import { openDatabase } from '$tim/db/database.js';
import { getLaunchedChat } from '$tim/db/launched_chat.js';
import {
  assignManagedLaunch,
  createManagedMachine,
  enqueueManagedLaunch,
  getManagedLaunch,
  setManagedMachinePhase,
} from '$tim/db/managed_machine.js';
import { getOrCreateProject } from '$tim/db/project.js';

let currentDb: Database;
let service: ManagedLaunchService | null;
const childEnded = vi.fn();
const emitManagedUpdated = vi.fn();

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ db: currentDb, config: {} }),
}));

vi.mock('#lib/server/session_context.js', () => ({
  getRunnerHub: () => null,
  getSessionManager: () => ({ emitManagedUpdated }),
  getChildSessionNotices: () => ({ childEnded }),
  getManagedLaunchService: () => service,
}));

import {
  cancelManagedLaunch,
  retryManagedCleanup,
  retryManagedDelivery,
} from './managed_launches.remote.js';

let projectId: number;

beforeEach(() => {
  vi.clearAllMocks();
  currentDb = openDatabase(':memory:');
  projectId = getOrCreateProject(currentDb, 'example.test__o__a', { origin: 'created' }).id;
  service = null;
});

afterEach(() => currentDb.close(false));

function enqueue(parentChatId?: string): string {
  const requestId = crypto.randomUUID();
  enqueueManagedLaunch(currentDb, {
    requestId,
    provider: 'sprites',
    projectId,
    target: { kind: 'project_chat' },
    request: parentChatId ? { parentChatId } : {},
  });
  return requestId;
}

describe('managed launch commands', () => {
  test('cancels a queued child chat without the service, and tells its parent', async () => {
    const parentChatId = crypto.randomUUID();
    const requestId = enqueue(parentChatId);

    await invokeCommand(cancelManagedLaunch, { requestId });

    expect(getManagedLaunch(currentDb, requestId)!.state).toBe('cancelled');
    expect(getLaunchedChat(currentDb, requestId)).toMatchObject({
      parent_chat_id: parentChatId,
      ended_at: expect.any(String),
    });
    expect(childEnded).toHaveBeenCalledWith(parentChatId);
    expect(emitManagedUpdated).toHaveBeenCalled();
  });

  test('a cancel that loses the race with an assignment changes nothing', async () => {
    const requestId = enqueue();
    const machine = createManagedMachine(currentDb, {
      provider: 'sprites',
      resourceName: 'machine',
      ownerId: 'server',
      projectId,
    });
    assignManagedLaunch(currentDb, requestId, machine.id);

    await expect(invokeCommand(cancelManagedLaunch, { requestId })).rejects.toMatchObject({
      status: 409,
      body: { message: 'The launch does not wait in the queue now, so it cannot be cancelled.' },
    });
    expect(getManagedLaunch(currentDb, requestId)!.state).toBe('assigned');
    await expect(
      invokeCommand(cancelManagedLaunch, { requestId: crypto.randomUUID() })
    ).rejects.toMatchObject({ status: 404 });
  });

  test('the retry commands check the rules on the server', async () => {
    const requestId = enqueue();
    await expect(invokeCommand(retryManagedDelivery, { requestId })).rejects.toMatchObject({
      status: 400,
    });

    const retryDelivery = vi.fn();
    const retryCleanup = vi.fn(async () => {
      throw new Error('internal detail');
    });
    service = {
      retryDelivery,
      retryCleanup,
      isCheckingDelivery: () => false,
    } as unknown as ManagedLaunchService;
    await expect(invokeCommand(retryManagedDelivery, { requestId })).rejects.toMatchObject({
      status: 409,
    });
    expect(retryDelivery).not.toHaveBeenCalled();

    const machine = createManagedMachine(currentDb, {
      provider: 'sprites',
      resourceName: 'machine',
      ownerId: 'server',
      projectId,
    });
    setManagedMachinePhase(currentDb, machine.id, 'destroying');
    await expect(
      invokeCommand(retryManagedCleanup, { machineId: machine.id })
    ).rejects.toMatchObject({
      status: 409,
      body: { message: 'tim cannot delete this machine now.' },
    });
  });
});
