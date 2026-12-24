<script lang="ts">
  import ManagedLaunchStatus from './ManagedLaunchStatus.svelte';
  import type { ScheduledTaskProposalResult } from '$tim/db/scheduled_task.js';

  /** What an applied proposal made. A link to a different site opens in a new tab. */
  let { result }: { result: ScheduledTaskProposalResult } = $props();

  // A chat can wait for a managed machine. The link holds its chat ID.
  let chatId = $derived(result.href?.match(/\/sessions\/chat\/([0-9a-f-]{36})$/)?.[1]);
</script>

{#if result.href?.startsWith('/')}
  <a class="underline" href={result.href}>{result.label}</a>
{:else if result.href}
  <a class="underline" href={result.href} target="_blank" rel="noopener noreferrer">
    {result.label}
  </a>
{:else}
  {result.label}
{/if}

{#if chatId}
  <ManagedLaunchStatus requestId={chatId} optional class="text-xs" />
{/if}
