<script lang="ts">
  import type { ProofSummary } from '$tim/proof/summary.js';
  import { PROOF_OVERALL_LABELS } from '$tim/proof/outcome.js';

  let {
    summary,
    href,
    title,
  }: {
    summary: ProofSummary;
    /** With a link, the label opens the proof page. */
    href?: string;
    title?: string;
  } = $props();

  // One color for each overall state.
  const RESULT_CLASSES = {
    failed: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300',
    not_verified: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
    passed_with_gaps: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
    passed: 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300',
    accepted_by_hand: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300',
  } as const;
  const NEUTRAL_CLASSES = 'border border-border bg-transparent text-muted-foreground';

  const CURRENCY_TEXT = {
    current: 'current',
    stale: 'stale',
    unknown: 'currency unknown',
  } as const;

  let failuresDismissed = $derived(summary.kind === 'result' && summary.allFailuresDismissed);
  let text = $derived(
    summary.kind === 'result'
      ? [
          `Proof: ${failuresDismissed ? 'Failures dismissed' : PROOF_OVERALL_LABELS[summary.overall]}`,
          summary.manualChecks > 0 ? `${summary.manualChecks} by hand` : undefined,
          summary.currency ? CURRENCY_TEXT[summary.currency.state] : undefined,
        ]
          .filter(Boolean)
          .join(' · ')
      : summary.kind === 'unreadable'
        ? 'Proof: Result not readable'
        : 'Proof: No structured result'
  );
  let colorClass = $derived(
    summary.kind === 'result'
      ? RESULT_CLASSES[failuresDismissed ? 'passed_with_gaps' : summary.overall]
      : NEUTRAL_CLASSES
  );
  let classes = $derived([
    'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium',
    colorClass,
    href && 'hover:underline',
    // A stale result keeps the color of its result, with a dashed outline.
    summary.kind === 'result' &&
      summary.currency?.state === 'stale' &&
      'border border-dashed border-current',
  ]);
</script>

{#if href}
  <a {href} class={classes} {title} data-testid="proof-result-label">{text}</a>
{:else}
  <span class={classes} data-testid="proof-result-label">{text}</span>
{/if}
