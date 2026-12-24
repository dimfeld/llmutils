<script lang="ts">
  import type { ActionHost } from '#lib/stores/action_host.svelte.js';
  import type { ChatLaunchHost } from '#lib/types/chat_launch.js';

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
  let showSelect = $derived(
    options !== undefined &&
      (options.hosts.length > 1 || (options.policy !== null && options.policy.mode !== 'any'))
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
          disabled={host.requiredHostId !== null}
          value={host.selectedHostId ?? ''}
          onchange={(event) => host.choose(event.currentTarget.value || null)}
        >
          {#if !host.selectedHost}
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
        </select>
      </label>
    {/if}
    {#if host.requiredHostId !== null && !compact}
      <span class="text-muted-foreground">
        This project requires host {host.hostName ?? host.requiredHostId}.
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
  </div>
{/if}
