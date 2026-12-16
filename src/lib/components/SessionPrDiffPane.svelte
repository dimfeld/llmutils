<script lang="ts">
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import X from '@lucide/svelte/icons/x';
  import { onMount } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { getPrDiffTarget } from '$lib/remote/pr_diff.remote.js';
  import { refreshSinglePrStatus } from '$lib/remote/pr_status.remote.js';
  import { getPrReviewThreads } from '$lib/remote/project_prs.remote.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { hasRelevantPrUpdate } from '$lib/utils/pr_update_events.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import PrDiffTab from './PrDiffTab.svelte';

  interface Props {
    prUrl: string;
    prNumber?: number;
    planUuid?: string;
    /** False while the pane is hidden or a different session window has the focus. */
    active: boolean;
    onClose: () => void;
  }

  let { prUrl, prNumber, planUuid, active, onClose }: Props = $props();

  const sessionManager = useSessionManager();

  let targetQuery = $derived(getPrDiffTarget({ prUrl }));
  let threadsQuery = $derived(getPrReviewThreads({ prUrl }));
  let target = $derived(targetQuery.current);
  let loadError = $derived(targetQuery.error ?? threadsQuery.error);
  let refreshing = $state(false);

  async function reload(): Promise<void> {
    await Promise.all([targetQuery.refresh(), threadsQuery.refresh()]);
  }

  async function refreshFromGitHub(): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    try {
      await refreshSinglePrStatus({ prUrl });
      await reload();
    } catch (err) {
      toast.error(`Failed to refresh the PR: ${extractRemoteErrorMessage(err)}`);
    } finally {
      refreshing = false;
    }
  }

  onMount(() =>
    sessionManager.onEvent((eventName, event) => {
      if (eventName === 'pr:updated' && hasRelevantPrUpdate(event, [target?.prUrl ?? prUrl])) {
        reload().catch(() => {
          // The queries show their own errors.
        });
      }
    })
  );

  const buttonClass =
    'rounded p-1 text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:opacity-50 dark:hover:bg-gray-800';
</script>

<section class="flex h-full min-h-0 flex-col px-3 pt-2 pb-3" aria-label="PR diff">
  <div class="mb-2 flex shrink-0 items-center gap-1">
    <h3 class="mr-auto text-sm font-medium text-foreground">
      PR{prNumber != null ? ` #${prNumber}` : ''} diff
    </h3>
    <button
      type="button"
      class={buttonClass}
      aria-label="Refresh PR from GitHub"
      title="Refresh PR from GitHub"
      disabled={refreshing}
      onclick={() => void refreshFromGitHub()}
    >
      <RefreshCw class={['size-4', refreshing && 'animate-spin']} />
    </button>
    <button
      type="button"
      class={buttonClass}
      aria-label="Close PR diff"
      title="Close PR diff"
      onclick={onClose}
    >
      <X class="size-4" />
    </button>
  </div>

  <div class="min-h-0 flex-1">
    {#if target?.headSha && threadsQuery.current}
      <PrDiffTab
        prUrl={target.prUrl}
        headSha={target.headSha}
        threads={threadsQuery.current}
        username={target.username}
        submitAsCommentOnly={target.isOwnPr}
        {planUuid}
        {active}
      />
    {:else if loadError}
      <p class="rounded-md bg-red-50 p-3 text-sm text-red-800 dark:bg-red-900/20 dark:text-red-300">
        {extractRemoteErrorMessage(loadError)}
      </p>
    {:else if target === undefined || (target?.headSha && !threadsQuery.current)}
      <p class="p-3 text-sm text-muted-foreground">Loading PR...</p>
    {:else}
      <p class="p-3 text-sm text-muted-foreground">
        The head commit of this PR is not known. Refresh the PR to see the diff.
      </p>
    {/if}
  </div>
</section>
