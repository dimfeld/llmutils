<script lang="ts">
  import { Button } from '$lib/components/ui/button/index.js';
  import { startProof } from '$lib/remote/plan_actions.remote.js';
  import { getProofStatus } from '$lib/remote/proof_currency.remote.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import type { ProofResultSummary } from '$tim/proof/summary.js';
  import ProofSummaryLine from './ProofSummaryLine.svelte';

  let {
    planUuid,
    projectId,
    summary,
    prUrl,
    href,
    title,
    compact = false,
    canRunProof = true,
  }: {
    planUuid: string;
    projectId: number | string;
    summary: ProofResultSummary;
    /** Compare with the head of this PR. Without it, the newest open PR or the plan branch. */
    prUrl?: string;
    href?: string;
    title?: string;
    compact?: boolean;
    /** Shows "Run proof again" when the result is not current. */
    canRunProof?: boolean;
  } = $props();

  // The page summary has no manual checks and no currency. The query adds them.
  let statusQuery = $derived(getProofStatus({ planUuid, prUrl }));
  let shownSummary = $derived<ProofResultSummary>(statusQuery.current ?? summary);
  let currency = $derived(shownSummary.currency);
  let showRunAgain = $derived(
    canRunProof && currency !== undefined && currency.state !== 'current'
  );

  let starting = $state(false);
  let message = $state<{ text: string; error: boolean; connectionId?: string } | null>(null);

  async function runAgain(): Promise<void> {
    starting = true;
    message = null;
    try {
      const result = await startProof({ planUuid });
      message =
        result.status === 'already_running'
          ? {
              text: 'A session is already running for this plan.',
              error: false,
              connectionId: result.connectionId,
            }
          : { text: 'Proof started.', error: false };
    } catch (err) {
      message = { text: extractRemoteErrorMessage(err), error: true };
    } finally {
      starting = false;
    }
  }
</script>

<div class="space-y-1" data-testid="proof-currency-status">
  <ProofSummaryLine summary={shownSummary} {href} {title} {compact} />
  {#if showRunAgain}
    <div class="flex flex-wrap items-center gap-2">
      <Button
        variant="outline"
        size="xs"
        disabled={starting}
        onclick={() => void runAgain()}
        title={currency?.reason}
      >
        {starting ? 'Starting proof…' : 'Run proof again'}
      </Button>
      {#if message}
        <span
          class={[
            'text-xs',
            message.error ? 'text-red-700 dark:text-red-300' : 'text-muted-foreground',
          ]}
          role={message.error ? 'alert' : 'status'}
        >
          {message.text}
          {#if message.connectionId}
            <a
              class="text-blue-600 hover:underline dark:text-blue-400"
              href="/projects/{projectId}/sessions/{message.connectionId}">View session</a
            >
          {/if}
        </span>
      {/if}
    </div>
  {/if}
</div>
