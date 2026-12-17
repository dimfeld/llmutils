<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import { getProofChanges } from '$lib/remote/proof_currency.remote.js';
  import { buildReviewFileTree } from '$lib/utils/review_file_tree.js';
  import { ReviewFileIndex } from '$lib/utils/review_guide_files.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import DiffStyleToggle from '../DiffStyleToggle.svelte';
  import ReviewGuideFilesView from '../ReviewGuideFilesView.svelte';

  let {
    planUuid,
    prUrl,
    open = $bindable(false),
  }: {
    planUuid: string;
    prUrl: string;
    /** The section loads the diff only when it is open. */
    open?: boolean;
  } = $props();

  let changesQuery = $derived(open ? getProofChanges({ planUuid, prUrl }) : null);
  let changes = $derived(changesQuery?.current);
  let diffFiles = $derived(changes?.status === 'diff' ? changes.files : []);
  let fileIndex = $derived(new ReviewFileIndex(diffFiles));
  let fileTree = $derived(buildReviewFileTree(diffFiles.map((file) => file.path)));
  let diffStyle = $state<'unified' | 'split'>('unified');
  const viewedFiles = new SvelteSet<string>();

  function setViewed(path: string, viewed: boolean): void {
    if (viewed) viewedFiles.add(path);
    else viewedFiles.delete(path);
  }
</script>

<details class="rounded-md border border-border" bind:open data-testid="proof-changes-section">
  <summary class="cursor-pointer px-3 py-1.5 text-sm font-medium text-foreground">
    Changes since proof
  </summary>
  <div class="space-y-2 border-t border-border p-3 text-sm">
    {#if !changesQuery}
      <!-- Closed. -->
    {:else if changesQuery.error}
      <p class="text-red-700 dark:text-red-300" role="alert">
        {extractRemoteErrorMessage(changesQuery.error)}
      </p>
    {:else if !changes}
      <p class="text-muted-foreground">Loading the changes…</p>
    {:else if changes.status === 'unavailable'}
      <p class="text-muted-foreground" data-testid="proof-changes-unavailable">{changes.reason}</p>
    {:else if changes.status === 'files'}
      <p class="text-muted-foreground" data-testid="proof-changes-files-reason">{changes.reason}</p>
      {#if changes.changedFiles.length > 0}
        <ul class="list-disc pl-5 font-mono text-xs" data-testid="proof-changes-files">
          {#each changes.changedFiles as file (file)}
            <li>{file}</li>
          {/each}
        </ul>
      {:else}
        <p class="text-muted-foreground">No relevant file changed after proof.</p>
      {/if}
    {:else}
      {#if changes.conflict}
        <p
          class="rounded-md bg-amber-50 px-3 py-2 text-amber-800 dark:bg-amber-900/20 dark:text-amber-300"
          data-testid="proof-changes-conflict"
        >
          The base changed the same lines as the code that proof checked. The old side of the diff
          has conflict markers in these places.
        </p>
      {/if}
      {#if changes.files.length === 0}
        <p class="text-muted-foreground" data-testid="proof-changes-empty">
          No code changed after proof. Changes that come only from the base are not shown.
        </p>
      {:else}
        <p class="text-xs text-muted-foreground">
          Changes that come only from the base are not shown.
        </p>
        {#if changes.ignoredFiles.length > 0}
          <p class="text-xs text-muted-foreground" data-testid="proof-changes-ignored">
            These files do not make the result stale, because they are documentation or test files: {changes.ignoredFiles.join(
              ', '
            )}
          </p>
        {/if}
        <div class="flex justify-end">
          <DiffStyleToggle bind:diffStyle />
        </div>
        <ReviewGuideFilesView
          files={fileIndex.changed}
          groups={fileTree}
          {viewedFiles}
          {diffStyle}
          onToggleViewed={setViewed}
        />
      {/if}
    {/if}
  </div>
</details>
