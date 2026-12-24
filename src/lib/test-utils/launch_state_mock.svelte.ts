// A test double of `#lib/remote/launch_state.remote.js` for browser tests. Use it with
// `vi.mock('#lib/remote/launch_state.remote.js', () => import('#lib/test-utils/launch_state_mock.svelte.js'))`.
// The answers are reactive, so a test can change them while a component shows.

import { vi } from 'vitest';
import { SvelteMap } from 'svelte/reactivity';

import type { LaunchConflict } from '#lib/server/launch_lock.js';
import type { ChatLaunchHost, ChatLaunchHostOptions } from '#lib/types/chat_launch.js';
import type { ActionConfig } from '$tim/launch/action_config.js';

export function mockHost(hostId: string, overrides: Partial<ChatLaunchHost> = {}): ChatLaunchHost {
  return {
    hostId,
    name: hostId,
    kind: 'runner',
    available: true,
    projectAvailable: true,
    setupAvailable: false,
    ...overrides,
  };
}

interface HostAnswer {
  /** Undefined while the settings load. */
  config?: Partial<ActionConfig> | null;
  loading?: boolean;
  error?: string | null;
}

const serverOnly: ChatLaunchHostOptions = {
  hosts: [mockHost('server', { name: 'Server', kind: 'server' })],
  policy: { mode: 'any' },
  providers: [],
  preselected: { kind: 'host', hostId: 'server' },
  project: null,
};

class LaunchStateMock {
  options = $state.raw<ChatLaunchHostOptions>(serverOnly);
  /** By host ID. A host without an entry has no settings that replace the values of the page. */
  readonly answers = new SvelteMap<string, HostAnswer>();
  /** By plan UUID, or by `<projectId>:<prNumber>`. */
  readonly conflicts = new SvelteMap<string, LaunchConflict>();

  reset(): void {
    this.options = serverOnly;
    this.answers.clear();
    this.conflicts.clear();
  }
}

export const launchStateMock = new LaunchStateMock();

export const getActionHostOptions = vi.fn(
  (args: { projectId: number; hostId?: string | null }) => ({
    get current() {
      const options = launchStateMock.options;
      const { preselected } = options;
      const selectedHostId =
        args.hostId ?? (preselected?.kind === 'host' ? preselected.hostId : null);
      const answer = launchStateMock.answers.get(selectedHostId ?? '') ?? {};
      if (answer.loading) return undefined;
      return {
        ...options,
        selectedHostId,
        config: answer.config === undefined ? (answer.error ? null : {}) : answer.config,
        error: answer.error ?? null,
      };
    },
    error: undefined,
    refresh: vi.fn(async () => {}),
  })
);

export const getLaunchState = vi.fn(
  (target: { planUuid: string } | { projectId: number; prNumber: number }) => ({
    get current() {
      const key = 'planUuid' in target ? target.planUuid : `${target.projectId}:${target.prNumber}`;
      return { conflict: launchStateMock.conflicts.get(key) ?? null, reservations: [] };
    },
    error: undefined,
    refresh: vi.fn(async () => {}),
  })
);

export const clearUncertainLaunch = vi.fn(async (_args: { requestId: string }) => ({
  cleared: true as const,
}));
