<script lang="ts">
  import { formatProofCheckCounts } from '$tim/proof/outcome.js';
  import type { ProofSummary } from '$tim/proof/summary.js';
  import { formatRelativeTime } from '$lib/utils/time.js';
  import ProofResultLabel from './ProofResultLabel.svelte';

  let {
    summary,
    href,
    compact = false,
    title,
  }: {
    summary: ProofSummary;
    /** The proof page. Without it, the label is not a link. */
    href?: string;
    /** Only the label, for example in a list of linked plans. */
    compact?: boolean;
    title?: string;
  } = $props();
</script>

<span class="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
  <ProofResultLabel {summary} {href} {title} />
  {#if summary.kind !== 'old_artifacts'}
    <span
      class="text-xs text-muted-foreground"
      title={new Date(summary.createdAt).toLocaleString()}
      data-testid="proof-result-details"
    >
      {#if summary.kind === 'result' && !compact}
        {formatProofCheckCounts(summary.counts)} ·
      {/if}
      {formatRelativeTime(summary.createdAt)}
    </span>
  {/if}
</span>
{#if summary.kind === 'result' && summary.currency?.state === 'stale'}
  <p class="mt-1 text-xs text-amber-700 dark:text-amber-300" data-testid="proof-stale-files">
    Changed after proof: {summary.currency.changedFiles.join(', ')}
  </p>
{:else if summary.kind === 'result' && summary.currency?.state === 'unknown' && !compact}
  <p class="mt-1 text-xs text-muted-foreground" data-testid="proof-currency-reason">
    tim cannot tell if the result is current. {summary.currency.reason}
  </p>
{/if}
{#if summary.kind === 'result' && summary.currency?.baseMoved && !compact}
  <p class="mt-1 text-xs text-muted-foreground" data-testid="proof-base-moved">
    The base moved {summary.currency.baseMoved}
    {summary.currency.baseMoved === 1 ? 'commit' : 'commits'} after proof.
  </p>
{/if}
{#if summary.kind === 'result' && summary.failureSentence && !compact}
  <p class="mt-1 text-xs text-red-700 dark:text-red-300" data-testid="proof-failure-sentence">
    {summary.failureSentence}
  </p>
{/if}
