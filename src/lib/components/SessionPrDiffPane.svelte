<script lang="ts">
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import X from '@lucide/svelte/icons/x';
  import { onMount } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { getPrDiffTarget, getPrStackDiffTarget } from '#lib/remote/pr_diff.remote.js';
  import { refreshSinglePrStatus } from '#lib/remote/pr_status.remote.js';
  import { getPrReviewThreads } from '#lib/remote/project_prs.remote.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { hasRelevantPrUpdate } from '#lib/utils/pr_update_events.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import PrDiffTab from './PrDiffTab.svelte';
  import PrStackDiffTab from './PrStackDiffTab.svelte';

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

  const STACK = 'stack';

  let stackQuery = $derived(getPrStackDiffTarget({ prUrl }));
  let stackPrs = $derived(stackQuery.current ?? null);
  let isStack = $derived(stackPrs != null && stackPrs.length > 1);
  /** The whole stack, or the URL of one PR in it. */
  let selection = $state(STACK);
  let showStack = $derived(
    isStack && (selection === STACK || !stackPrs!.some((pr) => pr.prUrl === selection))
  );
  let singlePrUrl = $derived(isStack && !showStack ? selection : prUrl);
  let singlePrNumber = $derived(
    stackPrs?.find((pr) => pr.prUrl === singlePrUrl)?.prNumber ?? prNumber
  );
  let stackBottom = $derived(stackPrs?.[0] ?? null);
  let stackTip = $derived(stackPrs?.at(-1) ?? null);

  // Wait for the stack, so that a stacked PR does not show its own diff first. The stack view does
  // not use these queries.
  let stackKnown = $derived(stackQuery.current !== undefined || stackQuery.error != null);
  let loadSinglePr = $derived(stackKnown && !showStack);
  let targetQuery = $derived(loadSinglePr ? getPrDiffTarget({ prUrl: singlePrUrl }) : null);
  let threadsQuery = $derived(loadSinglePr ? getPrReviewThreads({ prUrl: singlePrUrl }) : null);
  let target = $derived(targetQuery?.current);
  let loadError = $derived(stackQuery.error ?? targetQuery?.error ?? threadsQuery?.error);
  let refreshing = $state(false);

  async function reload(): Promise<void> {
    await Promise.all([stackQuery.refresh(), targetQuery?.refresh(), threadsQuery?.refresh()]);
  }

  async function refreshFromGitHub(): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    try {
      const urls = showStack && stackPrs ? stackPrs.map((pr) => pr.prUrl) : [singlePrUrl];
      await Promise.all(urls.map((url) => refreshSinglePrStatus({ prUrl: url })));
      await reload();
    } catch (err) {
      toast.error(`Failed to refresh the PR: ${extractRemoteErrorMessage(err)}`);
    } finally {
      refreshing = false;
    }
  }

  onMount(() =>
    sessionManager.onEvent((eventName, event) => {
      const urls = [prUrl, ...(stackPrs?.map((pr) => pr.prUrl) ?? [])];
      if (target?.prUrl) urls.push(target.prUrl);
      if (eventName === 'pr:updated' && hasRelevantPrUpdate(event, urls)) {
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
      {#if showStack}
        Stack diff
      {:else}
        PR{singlePrNumber != null ? ` #${singlePrNumber}` : ''} diff
      {/if}
    </h3>
    {#if isStack && stackPrs}
      <select
        class="h-7 max-w-64 min-w-0 truncate rounded border border-border bg-background px-1.5 text-xs"
        aria-label="Diff to show"
        value={showStack ? STACK : selection}
        onchange={(event) => (selection = event.currentTarget.value)}
      >
        <option value={STACK}>Whole stack ({stackPrs.length} PRs)</option>
        {#each stackPrs as pr (pr.prUrl)}
          <option value={pr.prUrl}>
            #{pr.prNumber}{pr.title ? ` ${pr.title}` : ''}
          </option>
        {/each}
      </select>
    {/if}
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
    {#if showStack && stackBottom && stackTip}
      {#if stackTip.headSha}
        {#key `${stackBottom.prUrl} ${stackTip.prUrl}`}
          <PrStackDiffTab
            bottomPrUrl={stackBottom.prUrl}
            tipPrUrl={stackTip.prUrl}
            headSha={stackTip.headSha}
            {active}
          />
        {/key}
      {:else}
        <p class="p-3 text-sm text-muted-foreground">
          The head commit of PR #{stackTip.prNumber} is not known. Refresh the PRs to see the diff.
        </p>
      {/if}
    {:else if target?.headSha && threadsQuery?.current}
      {#key target.prUrl}
        <PrDiffTab
          prUrl={target.prUrl}
          headSha={target.headSha}
          threads={threadsQuery.current}
          username={target.username}
          submitAsCommentOnly={target.isOwnPr}
          {planUuid}
          {active}
        />
      {/key}
    {:else if loadError}
      <p class="rounded-md bg-red-50 p-3 text-sm text-red-800 dark:bg-red-900/20 dark:text-red-300">
        {extractRemoteErrorMessage(loadError)}
      </p>
    {:else if !stackKnown || target === undefined || (target?.headSha && !threadsQuery?.current)}
      <p class="p-3 text-sm text-muted-foreground">Loading PR...</p>
    {:else}
      <p class="p-3 text-sm text-muted-foreground">
        The head commit of this PR is not known. Refresh the PR to see the diff.
      </p>
    {/if}
  </div>
</section>
