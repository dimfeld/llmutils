// The host on which the actions of one page start: one choice for each page, shared by all actions
// of that page. The choice is not stored. It resets when the page shows a different target.

import { getActionHostOptions } from '#lib/remote/launch_state.remote.js';
import type { ChatLaunchHost, ChatLaunchProvider } from '#lib/types/chat_launch.js';
import { parseProviderOptionValue } from '#lib/utils/launch_target.js';
import type { ManagedMachineProvider } from '$tim/configSchema.js';
import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';

/** What the actions of a page work on. Without a plan and a PR, the target is the project. */
export interface ActionTarget {
  projectId: number;
  planUuid?: string;
  prNumber?: number;
}

function toTarget(choice: string): { hostId: string } | { provider: ManagedMachineProvider } {
  const provider = parseProviderOptionValue(choice);
  return provider ? { provider } : { hostId: choice };
}

export function actionTargetKey(target: ActionTarget | null): string {
  return target ? `${target.projectId}:${target.planUuid ?? ''}:${target.prNumber ?? ''}` : '';
}

/** The actions of a plan page that a managed machine can run. */
const PLAN_PROVIDER_ACTIONS = 'Generate, Run Agent, Review, and Generate Proof';

export class ActionHost {
  /**
   * The names of the actions of the page that a managed machine can run, or null when the page has
   * none. Then the page does not offer providers.
   */
  readonly providerActions: string | null;
  #getTarget: () => ActionTarget | null = () => null;
  #key = $derived.by(() => actionTargetKey(this.#getTarget()));
  #projectId = $derived.by(() => this.#getTarget()?.projectId ?? null);
  /** The explicit choice: a host ID or a provider option value. Null means the project policy. */
  #choice = $derived.by((): string | null => {
    void this.#key;
    return null;
  });
  // The query of the project policy also gives the hosts, so the selector stays while the settings
  // of a different host load. A query answers only for its own arguments, so a late answer for an
  // earlier choice or project is never used.
  #policyQuery = $derived(
    this.#projectId === null
      ? null
      : getActionHostOptions({
          projectId: this.#projectId,
          planUuid: this.#getTarget()?.planUuid,
        })
  );
  #selectedQuery = $derived(
    this.#projectId === null || this.#choice === null || this.required
      ? this.#policyQuery
      : getActionHostOptions({
          projectId: this.#projectId,
          planUuid: this.#getTarget()?.planUuid,
          ...toTarget(this.#choice),
        })
  );

  constructor(
    getTarget: () => ActionTarget | null,
    providerActions: string | null = PLAN_PROVIDER_ACTIONS
  ) {
    this.#getTarget = getTarget;
    this.providerActions = providerActions;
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
    return policy?.mode === 'required' && 'hostId' in policy ? policy.hostId : null;
  }

  /** The target required by policy, not the plan's saved host or page choice. */
  get requiredHostName(): string | null {
    if (!this.required) return null;
    if (this.requiredHostId !== null) {
      return (
        this.hosts.find((host) => host.hostId === this.requiredHostId)?.name ?? this.requiredHostId
      );
    }
    return this.policyProvider?.label ?? this.hostName;
  }

  /** True when the project policy permits only one target. */
  get required(): boolean {
    return this.options?.policy?.mode === 'required';
  }

  /** The provider that the project policy preselects, or null. */
  get policyProvider(): ChatLaunchProvider | null {
    const preselected = this.options?.preselected;
    return preselected?.kind === 'provider' ? this.#findProvider(preselected.provider) : null;
  }

  /** The managed machine provider where the actions go, or null when a host is selected. */
  get selectedProvider(): ChatLaunchProvider | null {
    if (this.required) {
      return this.options?.preselected?.kind === 'host' ? null : this.policyProvider;
    }
    if (this.#choice === null) {
      const preselected = this.options?.preselected;
      return preselected?.kind === 'provider' ? this.#findProvider(preselected.provider) : null;
    }
    const provider = parseProviderOptionValue(this.#choice);
    return provider ? this.#findProvider(provider) : null;
  }

  #findProvider(provider: ManagedMachineProvider): ChatLaunchProvider | null {
    return this.options?.providers.find((choice) => choice.provider === provider) ?? null;
  }

  get selectedHostId(): string | null {
    if (this.selectedProvider) return null;
    const preselected = this.options?.preselected;
    if (this.required) {
      return preselected?.kind === 'host' ? preselected.hostId : this.requiredHostId;
    }
    return (
      this.#choice ?? (preselected?.kind === 'host' ? preselected.hostId : this.requiredHostId)
    );
  }

  get selectedHost(): ChatLaunchHost | null {
    if (this.selectedProvider) return null;
    return this.hosts.find((host) => host.hostId === this.selectedHostId) ?? null;
  }

  get hostName(): string | null {
    return this.selectedProvider?.label ?? this.selectedHost?.name ?? null;
  }

  /** Where the actions run, for a note. Null when the page does not need to say it. */
  get runsOnNote(): string | undefined {
    if (this.quiet || !this.hostName) return undefined;
    return this.selectedProvider
      ? `Runs on a managed machine of ${this.hostName}.`
      : `Runs on host ${this.hostName}.`;
  }

  /** Why no action can start on the selected target. Never changes to a different target. */
  get problem(): string | null {
    if (!this.options) return null;
    const provider = this.selectedProvider;
    if (provider) {
      if (this.providerActions === null) {
        const next = this.required ? '' : ' Choose a host.';
        return `These actions cannot run on a managed machine of ${provider.label}.${next}`;
      }
      return provider.projectAvailable
        ? null
        : `${provider.label} cannot be used: ${provider.unavailableReason ?? 'Not available'}`;
    }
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

  /** Why an action that managed machines do not support cannot start, or null. */
  get unsupportedReason(): string | null {
    if (!this.selectedProvider) return null;
    const next = this.required ? '' : ' Choose a host for it.';
    return `Managed machines cannot run this action.${next}`;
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
    // A provider has no settings without a server checkout. The machine decides.
    if (this.selectedProvider && !this.configLoading && !this.configError) return null;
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
      !this.selectedProvider &&
      (this.providerActions === null || options.providers.length === 0) &&
      (!options.policy || options.policy.mode === 'any') &&
      !this.problem
    );
  }

  /**
   * The `hostId` argument of an action that only a host can run. Empty when the project policy
   * selects the target.
   *
   * Throws when a managed machine provider is the target, so that no caller can drop the provider and
   * start on a different target. Read it only where the launch shows the error, not during render.
   */
  get request(): { hostId?: string } {
    const choice = this.required ? null : this.#choice;
    const providerChosen = choice !== null && parseProviderOptionValue(choice) !== null;
    if (providerChosen || this.selectedProvider) {
      throw new Error(this.unsupportedReason ?? 'Managed machines cannot run this action.');
    }
    return choice === null ? {} : { hostId: choice };
  }

  /** The target arguments of an action that a managed machine can run too. */
  get providerRequest(): { hostId?: string; provider?: ManagedMachineProvider } {
    const choice = this.required ? null : this.#choice;
    return choice === null ? {} : toTarget(choice);
  }

  /** A host ID or a provider option value. Null is the target of the policy. */
  choose(value: string | null): void {
    this.#choice = value;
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
