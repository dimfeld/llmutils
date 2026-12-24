// The host on which the actions of one page start: one choice for each page, shared by all actions
// of that page. The choice is not stored. It resets when the page shows a different target.

import { getActionHostOptions } from '#lib/remote/launch_state.remote.js';
import type { ChatLaunchHost } from '#lib/types/chat_launch.js';
import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';

/** What the actions of a page work on. Without a plan and a PR, the target is the project. */
export interface ActionTarget {
  projectId: number;
  planUuid?: string;
  prNumber?: number;
}

export function actionTargetKey(target: ActionTarget | null): string {
  return target ? `${target.projectId}:${target.planUuid ?? ''}:${target.prNumber ?? ''}` : '';
}

export class ActionHost {
  readonly #getTarget: () => ActionTarget | null;
  #key = $derived.by(() => actionTargetKey(this.#getTarget()));
  #projectId = $derived.by(() => this.#getTarget()?.projectId ?? null);
  /** The explicit choice. Null means the project policy. */
  #choice = $derived.by((): string | null => {
    void this.#key;
    return null;
  });
  // The query of the project policy also gives the hosts, so the selector stays while the settings
  // of a different host load. A query answers only for its own arguments, so a late answer for an
  // earlier choice or project is never used.
  #policyQuery = $derived(
    this.#projectId === null ? null : getActionHostOptions({ projectId: this.#projectId })
  );
  #selectedQuery = $derived(
    this.#projectId === null || this.#choice === null
      ? this.#policyQuery
      : getActionHostOptions({ projectId: this.#projectId, hostId: this.#choice })
  );

  constructor(getTarget: () => ActionTarget | null) {
    this.#getTarget = getTarget;
  }

  get options() {
    return this.#policyQuery?.current;
  }

  get hosts(): ChatLaunchHost[] {
    return this.options?.hosts ?? [];
  }

  /** The host that the project policy requires, or null. */
  get requiredHostId(): string | null {
    const policy = this.options?.policy;
    return policy?.mode === 'required' ? policy.hostId : null;
  }

  get selectedHostId(): string | null {
    return this.requiredHostId ?? this.#choice ?? this.options?.preselectedHostId ?? null;
  }

  get selectedHost(): ChatLaunchHost | null {
    return this.hosts.find((host) => host.hostId === this.selectedHostId) ?? null;
  }

  get hostName(): string | null {
    return this.selectedHost?.name ?? null;
  }

  /** Why no action can start on the selected host. Never changes to a different host. */
  get problem(): string | null {
    if (!this.options) return null;
    const host = this.selectedHost;
    if (!host) {
      return this.selectedHostId
        ? `Host ${this.selectedHostId} does not exist.`
        : 'No host is available.';
    }
    if (host.projectAvailable) return null;
    if (host.available && host.locationState === 'setting_up') {
      return `The project is being set up on host ${host.name}.`;
    }
    const reason = [host.unavailableReason ?? host.projectUnavailableReason, host.setupError]
      .filter(Boolean)
      .join(': ');
    return `Host ${host.name} cannot be used: ${reason || 'Not available'}`;
  }

  /** The action settings of the selected host, or null while they load or after a failure. */
  get config() {
    return this.#selectedQuery?.current?.config ?? null;
  }

  get configLoading(): boolean {
    const query = this.#selectedQuery;
    return query !== null && query.current === undefined && !query.error;
  }

  get configError(): string | null {
    const query = this.#selectedQuery;
    if (query?.error) return extractRemoteErrorMessage(query.error);
    return query?.current?.error ?? null;
  }

  /** Why an action that depends on the settings of the host cannot start now. */
  get configBlocker(): string | null {
    if (this.problem) return this.problem;
    if (this.#selectedQuery === null || this.config) return null;
    const name = this.hostName ? ` of host ${this.hostName}` : '';
    if (this.configLoading) return `Loading the settings${name}…`;
    return `Could not load the settings${name}: ${this.configError}`;
  }

  /** True when the server is the only choice, so the page does not need to show a host. */
  get quiet(): boolean {
    const options = this.options;
    if (!options) return false;
    return (
      options.hosts.length <= 1 &&
      (!options.policy || options.policy.mode === 'any') &&
      !this.problem
    );
  }

  /** The `hostId` argument of a launch. Empty when the project policy selects the host. */
  get request(): { hostId?: string } {
    const hostId = this.requiredHostId === null ? this.#choice : null;
    return hostId === null ? {} : { hostId };
  }

  choose(hostId: string | null): void {
    this.#choice = hostId;
  }

  /** Read the hosts and settings again. */
  async refresh(): Promise<void> {
    const policyQuery = this.#policyQuery;
    const selectedQuery = this.#selectedQuery;
    await Promise.allSettled([
      policyQuery?.refresh(),
      selectedQuery === policyQuery ? undefined : selectedQuery?.refresh(),
    ]);
  }
}
