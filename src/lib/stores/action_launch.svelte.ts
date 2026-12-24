// The state of the launches of one page: the open request, the wait for the session, and a launch
// with an unknown result, which blocks the actions until the user clears it.

import { onMount, untrack } from 'svelte';
import { refreshAll } from '$app/navigation';

import { getLaunchState } from '#lib/remote/launch_state.remote.js';
import { getManagedLaunchStatus } from '#lib/remote/managed_launches.remote.js';
import { useSessionManager } from '#lib/stores/session_state.svelte.js';
import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';

import { actionTargetKey, type ActionTarget } from './action_host.svelte.js';

/** After this time without a session, the user can try again. */
export const SESSION_WAIT_TIMEOUT_MS = 30_000;

export type LaunchPhase =
  | { kind: 'idle' }
  /** The request is open, or the start is confirmed and the session did not appear yet. */
  | { kind: 'pending'; label: string; hostName: string | null }
  | { kind: 'started'; label: string; hostName: string | null; connectionId: string }
  /** The process ended successfully during startup, so there is no session. */
  | { kind: 'finished'; label: string; hostName: string | null }
  /** A launch on a managed machine. Its status is read with `requestId`. */
  | { kind: 'managed'; label: string; requestId: string }
  | { kind: 'already_running'; message?: string; connectionId?: string }
  /** Only used when the server cannot give the launch state. */
  | { kind: 'unknown'; hostName: string; requestId: string; message: string }
  | { kind: 'error'; message: string };

/** A launch with no answer from its host. */
export interface UnknownLaunch {
  hostName: string | null;
  requestId: string;
  command: string | null;
  message: string;
}

/** The fields of the launch results that this class reads. */
interface LaunchResultFields {
  status: string;
  requestId?: string;
  hostName?: string;
  earlyExit?: boolean;
  connectionId?: string;
  message?: string;
}

export class ActionLaunch {
  readonly #getTarget: () => ActionTarget | null;
  readonly #getHostName: () => string | null;
  readonly #onFailure: () => void;
  readonly #sessionManager = useSessionManager();
  readonly #stopWaiting = new Set<() => void>();
  #key = $derived.by(() => actionTargetKey(this.#getTarget()));
  #phase = $derived.by((): LaunchPhase => {
    void this.#key;
    return { kind: 'idle' };
  });
  /** A list row reads the launch state only after its first launch. */
  #watching = $derived.by(() => {
    void this.#key;
    return this.#watchFromStart;
  });
  #stateQuery = $derived.by(() => {
    const target = this.#getTarget();
    if (!this.#watching || !target) return null;
    if (target.planUuid) return getLaunchState({ planUuid: target.planUuid });
    if (target.prNumber === undefined) return null;
    return getLaunchState({ projectId: target.projectId, prNumber: target.prNumber });
  });
  readonly #watchFromStart: boolean;
  #managedQuery = $derived(
    this.#phase.kind === 'managed'
      ? getManagedLaunchStatus({ requestId: this.#phase.requestId })
      : null
  );

  constructor(options: {
    target: () => ActionTarget | null;
    hostName: () => string | null;
    onFailure?: () => void;
    /** Show an unknown launch of the target when the page loads. */
    watch?: boolean;
  }) {
    this.#getTarget = options.target;
    this.#getHostName = options.hostName;
    this.#onFailure = options.onFailure ?? (() => {});
    this.#watchFromStart = options.watch ?? false;

    // Shows a managed launch that waits again, for example after a page load.
    $effect(() => {
      const conflict = this.conflict;
      if (!conflict?.managed || !conflict.requestId) return;
      if (untrack(() => this.#phase.kind) !== 'idle') return;
      this.#phase = {
        kind: 'managed',
        label: conflict.command ?? 'launch',
        requestId: conflict.requestId,
      };
    });

    onMount(() => {
      const unsubscribe = this.#sessionManager.onEvent?.((eventName) => {
        if (
          eventName === 'session:new' ||
          eventName === 'session:disconnect' ||
          eventName === 'host:updated' ||
          eventName === 'managed:updated'
        ) {
          void this.reload();
        }
      });
      return () => {
        unsubscribe?.();
        for (const stop of this.#stopWaiting) stop();
      };
    });
  }

  get phase(): LaunchPhase {
    return this.#phase;
  }

  /** What blocks the target now, from the server. Set only after the state loaded. */
  get conflict() {
    return this.#stateQuery?.current?.conflict ?? null;
  }

  get unknown(): UnknownLaunch | null {
    const conflict = this.conflict;
    if (conflict?.state === 'unknown' && conflict.requestId) {
      return { ...conflict, requestId: conflict.requestId };
    }
    const phase = this.#phase;
    return phase.kind === 'unknown' ? { ...phase, command: null } : null;
  }

  /** The error of the last launch, or null. */
  get errorMessage(): string | null {
    const phase = this.#phase;
    return phase.kind === 'error' || phase.kind === 'unknown' ? phase.message : null;
  }

  /** True when the managed launch of the page has ended, so that the work can start again. */
  get managedFinished(): boolean {
    const state = this.#managedQuery?.current?.state;
    return state === 'failed' || state === 'cancelled' || state === 'completed';
  }

  get busy(): boolean {
    return this.#phase.kind === 'pending';
  }

  /** True while no new launch of the target can start from this page. */
  get blocked(): boolean {
    return this.busy || this.unknown !== null;
  }

  async reload(): Promise<void> {
    await Promise.allSettled([this.#stateQuery?.refresh(), this.#managedQuery?.refresh()]);
  }

  /** The user cleared an unknown launch. This never starts a run. */
  async cleared(): Promise<void> {
    this.#phase = { kind: 'idle' };
    await this.reload();
  }

  /**
   * Send one launch request and follow it. Returns the result of the request, or null when nothing
   * was sent, the request failed, or the page shows a different target now.
   */
  async run<T extends { status: string }>(
    label: string,
    request: () => Promise<T>
  ): Promise<T | null> {
    if (this.blocked) return null;
    const key = this.#key;
    let hostName = this.#getHostName();
    this.#phase = { kind: 'pending', label, hostName };
    let result: T;
    try {
      result = await request();
    } catch (err) {
      this.#onFailure();
      if (key !== this.#key) return null;
      const message = extractRemoteErrorMessage(err);
      this.#phase = {
        kind: 'error',
        message: hostName && !message.includes(hostName) ? `Host ${hostName}: ${message}` : message,
      };
      return null;
    }
    if (key !== this.#key) return null;

    const fields: LaunchResultFields = result;
    hostName = fields.hostName ?? hostName;
    if (fields.status === 'started') {
      if (fields.earlyExit) {
        this.#phase = { kind: 'finished', label, hostName };
        await refreshAll();
      } else {
        this.#phase = { kind: 'pending', label, hostName };
        this.#awaitSession(fields.requestId, label, hostName);
      }
    } else if (fields.status === 'already_running') {
      this.#phase = {
        kind: 'already_running',
        message: fields.message,
        connectionId: fields.connectionId,
      };
      await this.#watchState();
    } else if (fields.status === 'unknown') {
      this.#onFailure();
      await this.#watchState();
      if (key !== this.#key) return null;
      const current = this.#stateQuery?.current;
      this.#phase =
        current && !this.#stateQuery?.error
          ? current.conflict?.state === 'unknown'
            ? { kind: 'idle' }
            : { kind: 'error', message: fields.message ?? 'The outcome of the launch is unknown.' }
          : {
              kind: 'unknown',
              hostName: hostName ?? 'unknown',
              requestId: fields.requestId!,
              message: fields.message ?? 'The outcome of the launch is unknown.',
            };
    } else if (fields.status === 'queued' && fields.requestId) {
      // No session timeout: the launch can wait for a long time.
      this.#phase = { kind: 'managed', label, requestId: fields.requestId };
      await this.#watchState();
    } else {
      // For example a plan in the queue of automatic execution, which is not a launch.
      this.#phase = { kind: 'idle' };
    }
    return result;
  }

  async #watchState(): Promise<void> {
    this.#watching = true;
    await this.reload();
  }

  #findSession(requestId: string): string | null {
    for (const session of this.#sessionManager.sessions.values()) {
      if (session.sessionInfo.launchRequestId === requestId) return session.connectionId;
    }
    return null;
  }

  #awaitSession(requestId: string | undefined, label: string, hostName: string | null): void {
    const pending = this.#phase;
    let unsubscribe: (() => void) | undefined;
    const stop = (): void => {
      clearTimeout(timer);
      unsubscribe?.();
      this.#stopWaiting.delete(stop);
    };
    const check = (): void => {
      // A different target, or a later launch.
      if (this.#phase !== pending) return stop();
      const connectionId = requestId ? this.#findSession(requestId) : null;
      if (!connectionId) return;
      stop();
      this.#phase = { kind: 'started', label, hostName, connectionId };
    };
    const timer = setTimeout(() => {
      stop();
      if (this.#phase !== pending) return;
      this.#phase = { kind: 'idle' };
      void this.#watchState();
      void refreshAll();
    }, SESSION_WAIT_TIMEOUT_MS);
    this.#stopWaiting.add(stop);
    unsubscribe = this.#sessionManager.onEvent?.(check);
    check();
  }
}
