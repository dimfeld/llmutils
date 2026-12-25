// The Hosts page: the area of managed machines, and the unchanged cards of ordinary hosts.

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { revokeHost } from '#lib/remote/hosts.remote.js';
import {
  managedLaunchMock,
  mockLaunchView,
  mockMachineView,
  retryManagedCleanup,
  retryManagedDelivery,
} from '#lib/test-utils/managed_launch_mock.svelte.js';
import type { HostView } from '#lib/types/host.js';
import HostsPage from './+page.svelte';

let hosts: HostView[] = [];

vi.mock(
  '#lib/remote/managed_launches.remote.js',
  () => import('#lib/test-utils/managed_launch_mock.svelte.js')
);
vi.mock('#lib/remote/hosts.remote.js', () => ({
  listHostsWithStatus: vi.fn(() => Object.assign([...hosts], { refresh: vi.fn(async () => {}) })),
  addHost: vi.fn(),
  createHostToken: vi.fn(),
  removeHost: vi.fn(),
  revokeHost: vi.fn(),
}));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ sessions: new Map(), onEvent: () => () => {} }),
}));
vi.mock('$app/navigation', () => ({ afterNavigate: vi.fn(), goto: vi.fn(), refreshAll: vi.fn() }));

function host(name: string, overrides: Partial<HostView> = {}): HostView {
  return {
    hostId: name,
    name,
    kind: 'runner',
    state: 'online',
    ephemeral: false,
    managed: false,
    platform: 'linux',
    version: '1',
    protocolVersion: 1,
    lastSeenAt: null,
    lastConnectedAt: null,
    lastError: null,
    lastErrorAt: null,
    createdAt: '2026-03-18T10:00:00.000Z',
    reportAt: null,
    report: null,
    ...overrides,
  };
}

const machine = (name: string) => page.getByRole('article', { name: `Machine ${name}` });

beforeEach(() => {
  vi.clearAllMocks();
  managedLaunchMock.reset();
  hosts = [host('laptop'), host('tim-machine-1', { managed: true })];
});

describe('the Hosts page', () => {
  test('shows no managed area without managed work, and ordinary hosts as before', async () => {
    hosts = [host('laptop')];
    render(HostsPage);
    const card = page.getByRole('article', { name: 'Host laptop' });
    await expect.element(card.getByRole('button', { name: 'Revoke' })).toBeVisible();
    await expect.element(card.getByRole('button', { name: 'Remove' })).toBeVisible();
    await expect
      .element(page.getByRole('heading', { name: 'Managed machines' }))
      .not.toBeInTheDocument();
  });

  test('shows a managed host one time, and normal sleep without a warning', async () => {
    managedLaunchMock.overview = {
      ...managedLaunchMock.overview,
      activeMachines: 0,
      machines: [
        mockMachineView({
          phase: 'hibernated',
          situation: 'asleep',
          stateText: 'Asleep. All work is delivered.',
          connected: false,
          connectionText: 'Not connected (normal while the machine sleeps)',
          deadline: { kind: 'deletion', at: '2030-01-01T00:00:00.000Z' },
        }),
      ],
    };
    render(HostsPage);
    await expect.element(page.getByText('0 of 3 active')).toBeVisible();
    await expect
      .element(machine('tim-machine-1').getByText('Asleep. All work is delivered.'))
      .toHaveAttribute('data-severity', 'normal');
    await expect
      .element(page.getByRole('article', { name: 'Host tim-machine-1' }))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  });

  test('shows the queue, errors, recovery actions, and the stopped service', async () => {
    managedLaunchMock.overview = {
      ...managedLaunchMock.overview,
      serviceRunning: false,
      activeMachines: 2,
      queue: [mockLaunchView({ requestId: 'q1' })],
      machines: [
        mockMachineView({
          phase: 'finishing',
          situation: 'delivery_failed',
          severity: 'error',
          stateText: 'Delivery failed',
          hasUndeliveredWork: true,
          latestLaunch: mockLaunchView({
            state: 'completed',
            position: null,
            canCancel: false,
            canRetryDelivery: true,
            delivery: {
              status: 'failed',
              publication: { status: 'failed', error: 'push rejected' },
              results: { status: 'delivered', error: null },
              reportedAt: '2026-03-18T10:00:00.000Z',
            },
          }),
        }),
        mockMachineView({
          machineId: 'm2',
          hostName: 'tim-machine-2',
          phase: 'destroying',
          situation: 'cleanup_pending',
          severity: 'warning',
          stateText: 'Cleanup pending',
          error: 'The server could not delete the machine yet.',
          canRetryCleanup: true,
        }),
      ],
      failures: [
        mockLaunchView({
          requestId: 'f1',
          state: 'failed',
          position: null,
          canCancel: false,
          error: 'The setup script failed',
        }),
      ],
    };
    render(HostsPage);
    await expect.element(page.getByText(/tim does not check or clean up/)).toBeVisible();
    await expect.element(page.getByText(/Position 1 in the queue/)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Cancel launch' })).toBeVisible();
    await expect.element(page.getByText('Publication: push rejected')).toBeVisible();
    await expect.element(page.getByText('The setup script failed')).toBeVisible();

    await machine('tim-machine-1').getByRole('button', { name: 'Retry delivery' }).click();
    expect(retryManagedDelivery).toHaveBeenCalledWith({ requestId: 'r1' });
    await machine('tim-machine-2').getByRole('button', { name: 'Retry cleanup' }).click();
    expect(retryManagedCleanup).toHaveBeenCalledWith({ machineId: 'm2' });

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await machine('tim-machine-1').getByRole('button', { name: 'Revoke' }).click();
    expect(confirm.mock.calls[0][0]).toContain('has work that is not delivered');
    expect(revokeHost).toHaveBeenCalledWith({ hostId: 'h1' });
  });

  test('keeps ordinary and manual ephemeral hosts next to managed machines', async () => {
    hosts = [
      host('laptop'),
      host('old-vm', { ephemeral: true }),
      host('tim-machine-1', { managed: true, ephemeral: true }),
      host('tim-machine-2', { managed: true, ephemeral: true }),
    ];
    managedLaunchMock.overview = {
      ...managedLaunchMock.overview,
      machines: [
        mockMachineView({
          phase: 'hibernated',
          situation: 'asleep',
          stateText: 'Asleep. All work is delivered.',
          connected: false,
        }),
        mockMachineView({
          machineId: 'm2',
          hostName: 'tim-machine-2',
          phase: 'finishing',
          situation: 'delivery_failed',
          severity: 'error',
          stateText: 'Delivery failed',
          latestLaunch: mockLaunchView({
            state: 'completed',
            position: null,
            canCancel: false,
            canRetryDelivery: true,
            delivery: {
              status: 'failed',
              publication: { status: 'failed', error: 'push rejected' },
              results: { status: 'delivered', error: null },
              reportedAt: null,
            },
          }),
        }),
      ],
    };
    render(HostsPage);
    for (const name of ['laptop', 'old-vm']) {
      const card = page.getByRole('article', { name: `Host ${name}` });
      await expect.element(card.getByRole('button', { name: 'Revoke' })).toBeVisible();
      await expect.element(card.getByRole('button', { name: 'Remove' })).toBeVisible();
    }
    await expect
      .element(machine('tim-machine-1').getByText('Asleep. All work is delivered.'))
      .toHaveAttribute('data-severity', 'normal');
    await expect.element(machine('tim-machine-1').getByRole('alert')).not.toBeInTheDocument();
    const failed = machine('tim-machine-2');
    await expect.element(failed.getByText('Publication: push rejected')).toBeVisible();
    await expect.element(failed.getByRole('button', { name: 'Retry delivery' })).toBeVisible();
  });
});
