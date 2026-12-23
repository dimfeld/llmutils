<script lang="ts">
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import { untrack } from 'svelte';
  import { getPrStackDiff } from '#lib/remote/pr_diff.remote.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import PrDiffView from './PrDiffView.svelte';

  interface Props {
    bottomPrUrl: string;
    tipPrUrl: string;
    /** The newest head commit of the tip PR. */
    headSha: string;
    active: boolean;
  }

  let { bottomPrUrl, tipPrUrl, headSha, active }: Props = $props();

  // Keep the diff that the user reads when new commits arrive. The user loads the new diff.
  let shownSha = $state(untrack(() => headSha));
  let diffQuery = $derived(getPrStackDiff({ bottomPrUrl, tipPrUrl, headSha: shownSha }));
</script>

<div class="flex h-full min-h-0 flex-col">
  {#if shownSha !== headSha}
    <div
      class="mb-2 flex shrink-0 items-center gap-2 rounded-md bg-amber-50 px-3 py-1.5 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-300"
    >
      <AlertTriangle class="size-4 shrink-0" />
      New commits are available.
      <button
        type="button"
        class="rounded border border-current px-2 py-0.5 text-xs font-medium hover:opacity-80"
        onclick={() => (shownSha = headSha)}
      >
        Load new diff
      </button>
    </div>
  {/if}

  {#if diffQuery.current}
    {#key diffQuery.current.headSha}
      <PrDiffView
        diff={diffQuery.current}
        prUrl={tipPrUrl}
        threads={[]}
        currentHeadSha={headSha}
        {active}
        readOnly
      />
    {/key}
  {:else if diffQuery.error}
    <div class="rounded-md bg-red-50 p-3 text-sm text-red-800 dark:bg-red-900/20 dark:text-red-300">
      <p>{extractRemoteErrorMessage(diffQuery.error)}</p>
      <button
        type="button"
        class="mt-2 rounded border border-current px-2 py-0.5 text-xs font-medium hover:opacity-80"
        onclick={() => void diffQuery.refresh()}
      >
        Try again
      </button>
    </div>
  {:else}
    <p class="p-3 text-sm text-muted-foreground">Loading diff...</p>
  {/if}
</div>
