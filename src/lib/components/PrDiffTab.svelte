<script lang="ts">
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import { untrack } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { getPrDiff, getPrDraftReviews } from '$lib/remote/pr_diff.remote.js';
  import { refreshSinglePrStatus } from '$lib/remote/pr_status.remote.js';
  import { getPrReviewThreads } from '$lib/remote/project_prs.remote.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import type { PrReviewThreadDetail } from '$tim/db/pr_status.js';
  import PrDiffView from './PrDiffView.svelte';

  interface Props {
    prUrl: string;
    headSha: string;
    threads: PrReviewThreadDetail[];
    username?: string | null;
    submitAsCommentOnly?: boolean;
    planUuid?: string;
    active: boolean;
    focusThreadId?: string | null;
  }

  let { prUrl, headSha, ...viewProps }: Props = $props();

  // Keep the diff that the user reads when new commits arrive. The user loads the new diff.
  let shownSha = $state(untrack(() => headSha));
  let diffQuery = $derived(getPrDiff({ prUrl, headSha: shownSha }));

  let draftsQuery = $derived(getPrDraftReviews({ prUrl }));
  let draftComments = $derived(
    draftsQuery.current?.find((draft) => draft.headSha === shownSha)?.comments ?? []
  );
  // Line numbers of a comment are only correct on the version where the user wrote it.
  let draftsOnOtherVersions = $derived(
    draftsQuery.current?.filter((draft) => draft.headSha !== shownSha) ?? []
  );

  async function refreshAfterSubmit(): Promise<void> {
    // Load the sent comments as threads first, so that they do not disappear for a moment.
    try {
      await refreshSinglePrStatus({ prUrl });
      await getPrReviewThreads({ prUrl }).refresh();
    } catch (err) {
      toast.error(
        `The review was sent, but the PR did not refresh: ${extractRemoteErrorMessage(err)}`
      );
    }
    await draftsQuery.refresh();
  }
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

  {#each draftsOnOtherVersions as draft (draft.reviewId)}
    <div
      class="mb-2 flex shrink-0 items-center gap-2 rounded-md bg-blue-50 px-3 py-1.5 text-sm text-blue-800 dark:bg-blue-900/20 dark:text-blue-300"
    >
      <span>
        You have {draft.comments.length} unsent comment{draft.comments.length === 1 ? '' : 's'} on commit
        <span class="font-mono">{draft.headSha.slice(0, 7)}</span>.
      </span>
      <button
        type="button"
        class="rounded border border-current px-2 py-0.5 text-xs font-medium hover:opacity-80"
        onclick={() => (shownSha = draft.headSha)}
      >
        Show that version
      </button>
    </div>
  {/each}

  {#if diffQuery.current}
    {#key diffQuery.current.headSha}
      <PrDiffView
        diff={diffQuery.current}
        {prUrl}
        {draftComments}
        currentHeadSha={headSha}
        onDraftsChanged={() => draftsQuery.refresh()}
        onReviewSubmitted={() => void refreshAfterSubmit()}
        {...viewProps}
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
