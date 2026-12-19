<script lang="ts">
  import type { ScheduledTaskProposalResult } from '$tim/db/scheduled_task.js';

  /** What an applied proposal made. A link to a different site opens in a new tab. */
  let { result }: { result: ScheduledTaskProposalResult } = $props();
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
