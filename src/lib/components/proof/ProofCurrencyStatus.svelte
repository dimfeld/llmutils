<script lang="ts">
  import { Button } from '#lib/components/ui/button/index.js';
  import { startProof } from '#lib/remote/plan_actions.remote.js';
  import { getProofStatus } from '#lib/remote/proof_currency.remote.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import type { ProofResultSummary } from '$tim/proof/summary.js';
  import { useActionPage } from '#lib/stores/action_page.svelte.js';
  import ActionHostControl from '../ActionHostControl.svelte';
  import LaunchStatus from '../LaunchStatus.svelte';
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

  const { host, launch, owned } = useActionPage(
    () => ({ projectId: Number(projectId), planUuid }),
    { providerActions: 'Generate Proof' }
  );

  // The page summary has no manual checks and no currency. The query adds them.
  let statusQuery = $derived(getProofStatus({ planUuid, prUrl }));
  let shownSummary = $derived<ProofResultSummary>(statusQuery.current ?? summary);
  let currency = $derived(shownSummary.currency);
  let showRunAgain = $derived(
    canRunProof && currency !== undefined && currency.state !== 'current'
  );

  let starting = $state(false);

  async function runAgain(): Promise<void> {
    starting = true;
    try {
      await launch.run('Proof', () => startProof({ planUuid, ...host.providerRequest }));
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
        disabled={starting || launch.blocked || host.configBlocker !== null}
        onclick={() => void runAgain()}
        title={host.configBlocker ?? currency?.reason}
      >
        {starting ? 'Starting proof…' : 'Run proof again'}
      </Button>
      {#if owned}
        <ActionHostControl {host} compact />
        <LaunchStatus {launch} {projectId} class="text-xs" />
      {/if}
    </div>
  {/if}
</div>
