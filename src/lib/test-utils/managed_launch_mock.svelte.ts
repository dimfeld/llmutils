// A test double of `#lib/remote/managed_launches.remote.js` for browser tests. The answers are
// reactive, so a test can change them while a component shows.

import { vi } from 'vitest';
import { SvelteMap } from 'svelte/reactivity';

import type { ManagedLaunchView, ManagedMachineView, ManagedOverview } from '#lib/types/managed.js';

export function mockLaunchView(overrides: Partial<ManagedLaunchView> = {}): ManagedLaunchView {
  return {
    requestId: 'r1',
    kind: 'plan',
    projectId: 123,
    projectName: 'demo',
    planUuid: 'plan-1',
    planNumber: 1,
    planTitle: 'A plan',
    action: 'agent',
    chatTitle: null,
    prNumber: null,
    state: 'queued',
    position: 1,
    lastStep: null,
    error: null,
    jobStatus: null,
    delivery: {
      status: 'pending',
      publication: { status: 'pending', error: null },
      results: { status: 'pending', error: null },
      reportedAt: null,
    },
    machinePhase: null,
    sessionId: null,
    createdAt: '2026-03-18T10:00:00.000Z',
    finishedAt: null,
    canCancel: true,
    canRetryDelivery: false,
    checkingDelivery: false,
    advice: null,
    ...overrides,
  };
}

export function mockMachineView(overrides: Partial<ManagedMachineView> = {}): ManagedMachineView {
  return {
    machineId: 'm1',
    hostId: 'h1',
    hostName: 'tim-machine-1',
    projectId: 123,
    projectName: 'demo',
    phase: 'online',
    situation: 'working',
    severity: 'normal',
    stateText: 'Working',
    connected: true,
    revoked: false,
    connectionText: 'Connected',
    latestLaunch: null,
    deadline: null,
    error: null,
    advice: null,
    canRetryCleanup: false,
    canRevoke: true,
    hasUndeliveredWork: false,
    ...overrides,
  };
}

const emptyOverview: ManagedOverview = {
  serviceRunning: true,
  activeMachines: 0,
  maxActiveMachines: 3,
  queue: [],
  machines: [],
  failures: [],
};

class ManagedLaunchMock {
  readonly views = new SvelteMap<string, ManagedLaunchView>();
  overview = $state.raw<ManagedOverview>(emptyOverview);

  reset(): void {
    this.views.clear();
    this.overview = emptyOverview;
  }
}

export const managedLaunchMock = new ManagedLaunchMock();

export const getManagedLaunchStatus = vi.fn((args: { requestId: string }) => ({
  get current() {
    return managedLaunchMock.views.get(args.requestId) ?? null;
  },
  error: undefined,
  refresh: vi.fn(async () => {}),
}));

export const getManagedMachines = vi.fn(() =>
  Object.assign(
    { ...managedLaunchMock.overview },
    { refresh: vi.fn(async () => {}), current: managedLaunchMock.overview }
  )
);

export const cancelManagedLaunch = vi.fn(async (_args: { requestId: string }) => {});
export const retryManagedDelivery = vi.fn(async (_args: { requestId: string }) => {});
export const retryManagedCleanup = vi.fn(async (_args: { machineId: string }) => {});
