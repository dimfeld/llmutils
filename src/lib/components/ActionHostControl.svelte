<script lang="ts">
  import type { ActionHost } from '#lib/stores/action_host.svelte.js';
  import type { ChatLaunchHost } from '#lib/types/chat_launch.js';
  import { providerOptionValue } from '#lib/utils/launch_target.js';
  import { describeProviderCost, describeProviderCostShort } from '#lib/utils/managed_display.js';

  let {
    host,
    compact = false,
    class: className = '',
  }: {
    host: ActionHost;
    /** A small form for a list row. */
    compact?: boolean;
    class?: string;
  } = $props();

  let options = $derived(host.options);
  let policyProvider = $derived(host.policyProvider);
  // Without an action for providers, only the provider of the policy shows, as the present choice.
  let providers = $derived(
    host.providerActions !== null
      ? (options?.providers ?? [])
      : policyProvider
        ? [policyProvider]
        : []
  );
  let selectedProvider = $derived(host.selectedProvider);
  let showSelect = $derived(
    options !== undefined &&
      (options.hosts.length > 1 ||
        providers.length > 0 ||
        (options.policy !== null && options.policy.mode !== 'any'))
  );
  let selectedValue = $derived(
    host.selectedProvider
      ? providerOptionValue(host.selectedProvider.provider)
      : (host.selectedHostId ?? '')
  );
  // A failure of the settings that is not the problem of the host itself.
  let configFailed = $derived(
    !host.problem && !host.configLoading && host.config === null && host.configError !== null
  );

  function reason(entry: ChatLaunchHost): string | undefined {
    if (entry.projectAvailable) return undefined;
    return entry.unavailableReason ?? entry.projectUnavailableReason;
  }
</script>

{#if !host.quiet && (options || host.configError || host.configLoading)}
  <div
    class={[
      'flex flex-wrap items-center gap-x-2 gap-y-1',
      compact ? 'text-xs' : 'text-sm',
      className,
    ]}
  >
    {#if showSelect && options}
      <label class="flex items-center gap-1.5 text-muted-foreground">
        <span class={compact ? 'sr-only' : ''}>Host</span>
        <select
          aria-label="Host"
          class={[
            'max-w-64 min-w-0 rounded-md border border-input bg-background text-foreground disabled:cursor-not-allowed disabled:opacity-70',
            compact ? 'h-6 px-1 text-xs' : 'h-8 px-2 text-sm',
          ]}
          disabled={host.required}
          value={selectedValue}
          onchange={(event) => {
            const value = event.currentTarget.value;
            // No choice means the target of the policy.
            const isPolicyProvider =
              policyProvider && value === providerOptionValue(policyProvider.provider);
            host.choose(isPolicyProvider ? null : value || null);
          }}
        >
          {#if !host.selectedHost && !selectedProvider}
            <!-- Without this option, the select shows a host that is not selected. -->
            <option value={host.selectedHostId ?? ''} disabled>
              {host.selectedHostId ? `${host.selectedHostId} — Does not exist` : 'Choose a host'}
            </option>
          {/if}
          {#each options.hosts as entry (entry.hostId)}
            {@const why = reason(entry)}
            <option value={entry.hostId ?? ''} disabled={!entry.projectAvailable}>
              {entry.name}{entry.kind === 'server' ? ' (server)' : ''}{why ? ` — ${why}` : ''}
            </option>
          {/each}
          {#if providers.length > 0}
            <optgroup label="Managed machines">
              {#each providers as choice (choice.provider)}
                <option
                  value={providerOptionValue(choice.provider)}
                  disabled={!choice.projectAvailable}
                >
                  {choice.label}{choice.unavailableReason ? ` — ${choice.unavailableReason}` : ''}
                </option>
              {/each}
            </optgroup>
          {/if}
        </select>
      </label>
    {/if}
    {#if host.required && !compact}
      <span class="text-muted-foreground">
        {#if host.requiredHostId !== null}
          This project requires host {host.hostName ?? host.requiredHostId}.
        {:else}
          This project requires {host.hostName}.
        {/if}
      </span>
    {/if}
    {#if host.problem}
      <span role="alert" class="break-words text-red-600 dark:text-red-400">{host.problem}</span>
    {:else if host.configLoading}
      <span role="status" class="text-muted-foreground">{host.configBlocker}</span>
    {:else if configFailed}
      <span role="alert" class="break-words text-red-600 dark:text-red-400">
        {host.configBlocker}
      </span>
      <button
        type="button"
        class="underline hover:no-underline"
        onclick={() => void host.refresh()}
      >
        Retry
      </button>
    {/if}
    {#if selectedProvider && host.providerActions !== null}
      <p
        class="w-full text-right text-muted-foreground"
        title={describeProviderCost(selectedProvider)}
      >
        {compact
          ? describeProviderCostShort(selectedProvider)
          : describeProviderCost(selectedProvider)}
      </p>
      <p class="w-full text-right text-muted-foreground">
        On a managed machine, only {host.providerActions} can start.
      </p>
    {/if}
  </div>
{/if}
