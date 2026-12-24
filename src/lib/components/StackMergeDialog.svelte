<script lang="ts">
  import GitMerge from '@lucide/svelte/icons/git-merge';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import type { StackMergeMethod } from '$common/github/stack_merge.js';
  import { getStackMergeInfo, updateStackMembership } from '#lib/remote/pr_stack_merge.remote.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import {
    MERGE_METHOD_LABELS,
    buildStackMergeModel,
    getDefaultTopPr,
    getStackMergeSelection,
    getStackMembershipOptions,
  } from '#lib/utils/pr_stack_merge.js';
  import {
    runStackAutoMergeInBackground,
    runStackMergeInBackground,
  } from '#lib/utils/run_stack_merge.js';

  let {
    projectId,
    prNumbers,
    buttonClass = '',
  }: {
    projectId: number;
    /** The PRs of the stack that tim shows, from the bottom up. */
    prNumbers: number[];
    buttonClass?: string;
  } = $props();

  let open = $state(false);
  let topPrNumber = $state<number | null>(null);
  let mergeMethod = $state<StackMergeMethod | null>(null);
  let membershipPath = $state<string | null>(null);
  let updatingMembership = $state(false);
  let membershipRefreshRequired = $state(false);
  let membershipError = $state<string | null>(null);

  // Load the live state from GitHub only while the dialog is open.
  let infoResource = $derived(open ? getStackMergeInfo({ projectId, prNumbers }) : null);
  let info = $derived(infoResource?.current ?? null);
  let loadError = $derived(
    infoResource?.error ? extractRemoteErrorMessage(infoResource.error) : null
  );
  let model = $derived(info ? buildStackMergeModel(info) : null);
  let singlePr = $derived(model ? model.rows.length === 1 : prNumbers.length === 1);
  let membershipOptions = $derived(info ? getStackMembershipOptions(info) : []);
  let membershipSelection = $derived(
    membershipOptions.find((option) => option.join() === membershipPath) ?? membershipOptions[0]
  );
  let actionsDisabled = $derived(updatingMembership || membershipRefreshRequired);
  let selection = $derived(model ? getStackMergeSelection(model, topPrNumber) : null);
  let topRow = $derived(model?.rows.find((row) => row.pr.number === topPrNumber) ?? null);
  let includedNumbers = $derived(selection?.included.map((row) => row.pr.number) ?? []);
  let autoMergeRow = $derived(
    model?.autoMergePrNumber != null
      ? (model.rows.find((row) => row.pr.number === model?.autoMergePrNumber) ?? null)
      : null
  );

  // Pick defaults when the data arrives, and keep the user's choice while it stays valid.
  $effect(() => {
    if (!model) return;
    const current = model.rows.find((row) => row.pr.number === topPrNumber);
    if (!current?.selectable) {
      topPrNumber = getDefaultTopPr(model);
    }
    if (!mergeMethod || !model.allowedMergeMethods.includes(mergeMethod)) {
      mergeMethod =
        model.defaultMergeMethod && model.allowedMergeMethods.includes(model.defaultMergeMethod)
          ? model.defaultMergeMethod
          : (model.allowedMergeMethods[0] ?? null);
    }
  });

  function handleOpenChange(isOpen: boolean): void {
    if (isOpen) {
      topPrNumber = null;
      membershipPath = null;
      membershipError = null;
      // Always show fresh data from GitHub.
      void refreshStack(getStackMergeInfo({ projectId, prNumbers }));
    }
  }

  async function refreshStack(resource = infoResource): Promise<void> {
    if (!resource) return;
    try {
      await resource.refresh();
      if (membershipRefreshRequired) {
        membershipRefreshRequired = false;
        membershipError = null;
        topPrNumber = null;
      }
    } catch {
      if (membershipRefreshRequired) {
        membershipError = 'GitHub updated the stack. Refresh to load its new membership.';
      }
    }
  }

  async function saveMembership(): Promise<void> {
    if (!model || !membershipSelection || actionsDisabled) return;
    updatingMembership = true;
    membershipError = null;
    try {
      await updateStackMembership({
        projectId,
        prNumbers,
        stackNumber: model.stackNumber,
        selectedPrNumbers: membershipSelection,
      });
      membershipRefreshRequired = true;
      membershipPath = null;
      await refreshStack();
    } catch (err) {
      membershipError = extractRemoteErrorMessage(err);
    } finally {
      updatingMembership = false;
    }
  }

  function prCountLabel(count: number): string {
    return `${count} PR${count === 1 ? '' : 's'}`;
  }

  function merge(): void {
    if (actionsDisabled || !model || !topRow || !selection || selection.mergeBlockers.length > 0)
      return;
    void runStackMergeInBackground({
      projectId,
      prNumber: topRow.pr.number,
      includedPrNumbers: includedNumbers,
      mergeMethod: model.usesMergeQueue ? null : mergeMethod,
      expectedHeadSha: topRow.pr.headRefOid,
      usesMergeQueue: model.usesMergeQueue,
    });
    open = false;
  }

  function enableAutoMerge(): void {
    if (
      actionsDisabled ||
      !model ||
      !topRow ||
      !selection ||
      selection.autoMergeBlockers.length > 0
    )
      return;
    void runStackAutoMergeInBackground({
      projectId,
      prNumber: topRow.pr.number,
      includedPrNumbers: includedNumbers,
      mergeMethod: model.usesMergeQueue ? null : mergeMethod,
      expectedHeadSha: topRow.pr.headRefOid,
      enabled: true,
    });
    open = false;
  }

  function disableAutoMerge(): void {
    if (actionsDisabled || !model || !autoMergeRow) return;
    const covered = model.rows
      .slice(0, model.rows.indexOf(autoMergeRow) + 1)
      .filter((row) => row.pr.state === 'OPEN')
      .map((row) => row.pr.number);
    void runStackAutoMergeInBackground({
      projectId,
      prNumber: autoMergeRow.pr.number,
      includedPrNumbers: covered,
      mergeMethod: null,
      expectedHeadSha: null,
      enabled: false,
    });
    open = false;
  }

  function stateLabel(state: string): string {
    return state === 'MERGED' ? 'Merged' : state === 'CLOSED' ? 'Closed' : 'Open';
  }
</script>

<Dialog.Root bind:open onOpenChange={handleOpenChange}>
  <Dialog.Trigger
    class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800 {buttonClass}"
    title={singlePr
      ? 'Merge this PR or turn on auto-merge'
      : 'Merge some or all of this stack, or turn on auto-merge'}
  >
    <GitMerge class="size-3" />
    Merge…
  </Dialog.Trigger>
  <Dialog.Content class="max-h-[90vh] gap-3 overflow-y-auto sm:max-w-3xl">
    <Dialog.Header>
      <Dialog.Title>{singlePr ? 'Merge PR' : 'Merge stack'}</Dialog.Title>
      <Dialog.Description>
        {#if model?.mode === 'native'}
          GitHub stack #{model.stackNumber} into <code>{model.baseRefName}</code>. A merge or
          auto-merge on a PR also covers every open PR below it, as one unit.
        {:else if model && singlePr}
          Merge this PR into <code>{model.baseRefName}</code>, or turn on auto-merge.
        {:else if model}
          tim found this stack from the PR branches. Only the bottom PR can merge into
          <code>{model.baseRefName}</code> until you create a GitHub stack.
        {:else}
          Loading the stack from GitHub...
        {/if}
      </Dialog.Description>
    </Dialog.Header>

    {#if membershipError}
      <p role="alert" class="text-xs text-red-600 dark:text-red-400">{membershipError}</p>
    {/if}

    {#if loadError}
      <div class="flex items-center gap-2 text-sm text-red-600 dark:text-red-400">
        <span class="min-w-0 flex-1">{loadError}</span>
        <button
          type="button"
          class="shrink-0 underline hover:no-underline"
          onclick={() => refreshStack()}
        >
          Retry
        </button>
      </div>
    {:else if !model}
      <p class="text-sm text-muted-foreground">Loading...</p>
    {:else}
      {#if model.prsOutsideNativeStack.length > 0}
        <p class="text-xs text-amber-700 dark:text-amber-400">
          tim shows {model.prsOutsideNativeStack.map((n) => `#${n}`).join(', ')} in this stack, but
          {model.prsOutsideNativeStack.length === 1 ? 'it is' : 'they are'} not in the GitHub stack.
          {#if membershipOptions.length === 0}
            GitHub can add PRs only above the current stack tip.
          {/if}
        </p>
      {/if}

      {#if membershipSelection}
        <div
          class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-2 py-1.5 text-xs"
        >
          {#if membershipOptions.length > 1}
            <label class="flex flex-wrap items-center gap-2">
              <span>{model.mode === 'native' ? 'PRs to add' : 'PRs in the new stack'}</span>
              <select
                class="rounded-md border border-border bg-background px-2 py-1"
                value={membershipSelection.join()}
                onchange={(event) => (membershipPath = event.currentTarget.value)}
                disabled={actionsDisabled}
              >
                {#each membershipOptions as option (option.join())}
                  <option value={option.join()}
                    >{option.map((number) => `#${number}`).join(' → ')}</option
                  >
                {/each}
              </select>
            </label>
          {:else}
            <span>{membershipSelection.map((number) => `#${number}`).join(' → ')}</span>
          {/if}
          <button
            type="button"
            class="rounded-md border border-border px-3 py-1.5 font-medium hover:bg-gray-100 disabled:opacity-50 dark:hover:bg-gray-800"
            disabled={actionsDisabled || infoResource?.loading}
            onclick={saveMembership}
          >
            {updatingMembership
              ? 'Updating stack…'
              : model.mode === 'native'
                ? 'Add to GitHub stack'
                : 'Create GitHub stack'}
          </button>
        </div>
      {/if}

      <fieldset class="space-y-1">
        <legend class="mb-1 flex w-full items-center justify-between text-xs text-muted-foreground">
          <span
            >{singlePr
              ? 'Select the PR to merge.'
              : 'Select the top PR to merge. The PRs below it are included.'}</span
          >
          <button
            type="button"
            class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
            onclick={() => refreshStack()}
            title="Load the stack from GitHub again"
          >
            <RefreshCw class="size-3 {infoResource?.loading ? 'animate-spin' : ''}" />
            Refresh
          </button>
        </legend>
        <!-- The top of the stack shows first, as on GitHub. -->
        {#each [...model.rows].reverse() as row (row.pr.number)}
          {@const included = includedNumbers.includes(row.pr.number)}
          <label
            class="flex items-start gap-2 rounded-md border px-2 py-1.5 text-sm {included
              ? 'border-primary/50 bg-primary/5'
              : 'border-border'} {row.selectable ? 'cursor-pointer' : 'opacity-70'}"
          >
            <input
              type="radio"
              name="stack-merge-top"
              class="mt-1"
              value={row.pr.number}
              checked={topPrNumber === row.pr.number}
              disabled={!row.selectable}
              onchange={() => (topPrNumber = row.pr.number)}
              aria-label="Merge up to PR #{row.pr.number}"
            />
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex min-w-0 items-baseline gap-1.5">
                <span class="shrink-0 text-xs text-muted-foreground">{row.position}.</span>
                <a
                  href={row.pr.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="min-w-0 truncate hover:underline"
                >
                  <span class="text-muted-foreground">#{row.pr.number}</span>
                  {row.pr.title}
                </a>
              </div>
              <div class="flex flex-wrap gap-1 text-[11px]">
                <span class="rounded bg-gray-100 px-1 dark:bg-gray-800">
                  {stateLabel(row.pr.state)}
                </span>
                {#if row.pr.state === 'OPEN'}
                  <span class="rounded bg-gray-100 px-1 dark:bg-gray-800">
                    {row.pr.headRefName} → {row.pr.baseRefName}
                  </span>
                  {#if row.pr.isInMergeQueue}
                    <span
                      class="rounded bg-purple-100 px-1 text-purple-800 dark:bg-purple-900/30 dark:text-purple-300"
                    >
                      In merge queue
                    </span>
                  {/if}
                  {#if row.pr.autoMerge}
                    <span
                      class="rounded bg-blue-100 px-1 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300"
                    >
                      Auto-merge on{row.pr.autoMerge.prNumber &&
                      row.pr.autoMerge.prNumber !== row.pr.number
                        ? ` (from #${row.pr.autoMerge.prNumber})`
                        : ''}
                    </span>
                  {/if}
                  {#each row.blockers as blocker (blocker)}
                    <span
                      class="rounded bg-red-100 px-1 text-red-800 dark:bg-red-900/30 dark:text-red-300"
                    >
                      {blocker}
                    </span>
                  {/each}
                  {#each row.warnings as warning (warning)}
                    <span
                      class="rounded bg-amber-100 px-1 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
                    >
                      {warning}
                    </span>
                  {/each}
                  {#if row.blockers.length === 0 && row.warnings.length === 0}
                    <span
                      class="rounded bg-green-100 px-1 text-green-800 dark:bg-green-900/30 dark:text-green-300"
                    >
                      Ready
                    </span>
                  {/if}
                {/if}
                {#if row.notSelectableReason && row.pr.state === 'OPEN'}
                  <span class="text-muted-foreground">{row.notSelectableReason}</span>
                {/if}
              </div>
            </div>
          </label>
        {/each}
      </fieldset>

      {#if !model.usesMergeQueue && model.allowedMergeMethods.length > 0}
        <label class="flex items-center gap-2 text-xs">
          <span class="text-muted-foreground">Merge method</span>
          <select
            class="rounded-md border border-border bg-background px-2 py-1 text-xs"
            bind:value={mergeMethod}
          >
            {#each model.allowedMergeMethods as method (method)}
              <option value={method}>{MERGE_METHOD_LABELS[method]}</option>
            {/each}
          </select>
        </label>
      {:else if model.usesMergeQueue}
        <p class="text-xs text-muted-foreground">
          This branch uses a merge queue. The queue settings choose the merge method.
        </p>
      {/if}

      {#if selection && selection.included.length > 0}
        <div class="space-y-1 text-xs">
          <p>
            Covers {selection.included.map((row) => `#${row.pr.number}`).join(', ')}.
          </p>
          {#if selection.mergeBlockers.length > 0}
            <p class="text-red-600 dark:text-red-400">
              Cannot merge now: {selection.mergeBlockers.join('; ')}
            </p>
          {/if}
          {#if selection.warnings.length > 0}
            <p class="text-amber-700 dark:text-amber-400">
              GitHub checks the rules when the merge runs. It can refuse the merge because of: {selection.warnings.join(
                '; '
              )}
            </p>
          {/if}
        </div>
      {/if}

      <Dialog.Footer class="flex-wrap gap-2">
        {#if autoMergeRow}
          <button
            type="button"
            class="mr-auto rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
            onclick={disableAutoMerge}
            disabled={actionsDisabled}
          >
            Turn off auto-merge (#{autoMergeRow.pr.number})
          </button>
        {/if}
        <button
          type="button"
          class="rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800"
          disabled={actionsDisabled || !selection || selection.autoMergeBlockers.length > 0}
          title={selection?.autoMergeBlockers.join('\n') || undefined}
          onclick={enableAutoMerge}
        >
          Turn on auto-merge for {prCountLabel(includedNumbers.length)}
        </button>
        <button
          type="button"
          class="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          disabled={actionsDisabled || !selection || selection.mergeBlockers.length > 0}
          onclick={merge}
        >
          {model.usesMergeQueue ? 'Add' : 'Merge'}
          {prCountLabel(includedNumbers.length)}{model.usesMergeQueue ? ' to merge queue' : ''}
        </button>
      </Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>
