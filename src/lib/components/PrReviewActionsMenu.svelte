<script lang="ts" module>
  export interface PrReviewActionsResult {
    markedReady: boolean;
    reviewers: string[];
    timReviewRequested: boolean;
    convertedToDraft: boolean;
  }
</script>

<script lang="ts">
  import UserPlus from '@lucide/svelte/icons/user-plus';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import X from '@lucide/svelte/icons/x';
  import * as Command from '$lib/components/ui/command/index.js';
  import * as Popover from '$lib/components/ui/popover/index.js';
  import { Checkbox } from '$lib/components/ui/checkbox/index.js';
  import {
    getAssignableReviewersForRepo,
    getRecentReviewersForRepo,
    requestPrReviewers,
    requestTimReviewLabel,
    togglePrDraftStatus,
  } from '$lib/remote/pr_status.remote.js';
  import { REVIEW_LABEL_NAME } from '$common/github/review_command.js';
  import { buildReviewerCandidates } from '$lib/utils/reviewer_candidates.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { normalizeGitHubUsername } from '$common/github/username.js';

  let {
    owner,
    repo,
    prNumber,
    prUrl,
    exclude,
    draft = false,
    canToggleDraft = false,
    hasTimReviewLabel = false,
    onDone,
    buttonClass = '',
  }: {
    owner: string;
    repo: string;
    prNumber: number;
    prUrl: string;
    /** Logins that cannot be requested, such as the PR author and current reviewers. */
    exclude: string[];
    /** True when the PR is a draft. */
    draft?: boolean;
    /** True when the current user can change the draft state of the PR. */
    canToggleDraft?: boolean;
    /** True when the tim review label is already on the PR. */
    hasTimReviewLabel?: boolean;
    /** Called after the selected actions complete. */
    onDone?: (result: PrReviewActionsResult) => void;
    buttonClass?: string;
  } = $props();

  const prTarget = $derived({ owner, repo, prNumber, prUrl });

  let open = $state(false);
  let search = $state('');
  let selected = $state<string[]>([]);
  let markReady = $state(false);
  let requestTimReview = $state(false);
  let submitting = $state(false);
  let convertingToDraft = $state(false);
  let submitError = $state<string | null>(null);

  let showMarkReady = $derived(draft && canToggleDraft);
  let showConvertToDraft = $derived(!draft && canToggleDraft);

  // Load the lists only while the popover is open.
  let recentResource = $derived(open ? getRecentReviewersForRepo({ owner, repo }) : null);
  let allResource = $derived(open ? getAssignableReviewersForRepo({ owner, repo }) : null);

  let candidates = $derived(
    buildReviewerCandidates({
      recent: recentResource?.current ?? [],
      all: allResource?.current ?? null,
      exclude,
      search,
    })
  );
  let selectedSet = $derived(new Set(selected.map((login) => normalizeGitHubUsername(login))));
  let allLoading = $derived(allResource?.loading ?? false);
  let allError = $derived(allResource?.error ? extractRemoteErrorMessage(allResource.error) : null);
  let recentError = $derived(
    recentResource?.error ? extractRemoteErrorMessage(recentResource.error) : null
  );
  let nothingToShow = $derived(
    candidates.recent.length === 0 && candidates.others.length === 0 && !candidates.typedLogin
  );

  let doMarkReady = $derived(showMarkReady && markReady);
  let doTimReview = $derived(!hasTimReviewLabel && requestTimReview);
  let hasActions = $derived(doMarkReady || doTimReview || selected.length > 0);
  let busy = $derived(submitting || convertingToDraft);

  let submitLabel = $derived.by(() => {
    const parts: string[] = [];
    if (doMarkReady) {
      parts.push('Mark ready');
    }
    if (selected.length > 0) {
      parts.push(`Request ${selected.length} reviewer${selected.length === 1 ? '' : 's'}`);
    }
    if (doTimReview) {
      parts.push(parts.length > 0 ? 'tim review' : 'Request tim review');
    }
    return parts.length > 0 ? parts.join(' + ') : 'Select an action';
  });

  function isSelected(login: string): boolean {
    return selectedSet.has(normalizeGitHubUsername(login));
  }

  function toggle(login: string): void {
    const normalized = normalizeGitHubUsername(login);
    if (selectedSet.has(normalized)) {
      selected = selected.filter((item) => normalizeGitHubUsername(item) !== normalized);
    } else {
      selected = [...selected, login];
    }
    submitError = null;
  }

  function resetForm(): void {
    search = '';
    selected = [];
    // A draft PR usually needs to be ready before reviewers look at it.
    markReady = draft && canToggleDraft;
    requestTimReview = false;
    submitError = null;
  }

  function handleOpenChange(_isOpen: boolean): void {
    if (!busy) {
      resetForm();
    }
  }

  async function submit(): Promise<void> {
    if (!hasActions || busy) {
      return;
    }

    submitting = true;
    submitError = null;
    const result: PrReviewActionsResult = {
      markedReady: false,
      reviewers: [],
      timReviewRequested: false,
      convertedToDraft: false,
    };
    try {
      // Mark the PR ready first, so that reviewers get a PR that is ready to review.
      if (doMarkReady) {
        await togglePrDraftStatus({ ...prTarget, draft: false });
        result.markedReady = true;
        markReady = false;
      }
      if (selected.length > 0) {
        const reviewers = [...selected];
        await requestPrReviewers({ ...prTarget, reviewers });
        result.reviewers = reviewers;
        selected = [];
      }
      if (doTimReview) {
        await requestTimReviewLabel(prTarget);
        result.timReviewRequested = true;
        requestTimReview = false;
      }
      open = false;
      resetForm();
      onDone?.(result);
    } catch (err) {
      // Completed steps are cleared from the form, so a retry runs only the steps that failed.
      submitError = extractRemoteErrorMessage(err);
    } finally {
      submitting = false;
    }
  }

  async function convertToDraft(): Promise<void> {
    if (busy) {
      return;
    }

    convertingToDraft = true;
    submitError = null;
    try {
      await togglePrDraftStatus({ ...prTarget, draft: true });
      open = false;
      resetForm();
      onDone?.({
        markedReady: false,
        reviewers: [],
        timReviewRequested: false,
        convertedToDraft: true,
      });
    } catch (err) {
      submitError = extractRemoteErrorMessage(err);
    } finally {
      convertingToDraft = false;
    }
  }
</script>

{#snippet reviewerItem(login: string)}
  <Command.Item
    value={login}
    onSelect={() => toggle(login)}
    data-checked={isSelected(login)}
    aria-selected={isSelected(login)}
    disabled={busy}
  >
    <span class="min-w-0 flex-1 truncate">{login}</span>
  </Command.Item>
{/snippet}

<Popover.Root bind:open onOpenChange={handleOpenChange}>
  <Popover.Trigger
    class="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800 {buttonClass}"
    title="Mark the PR ready, request reviewers, or request a tim review"
  >
    <UserPlus class="size-3.5" />
    Review
    <ChevronDown class="size-3" />
  </Popover.Trigger>
  <Popover.Content class="w-72 p-0" align="start">
    <div class="space-y-2 border-b border-border p-2 text-xs">
      {#if showMarkReady}
        <label class="flex items-center gap-2">
          <Checkbox bind:checked={markReady} disabled={busy} aria-label="Mark ready for review" />
          <span>Mark ready for review</span>
        </label>
      {/if}
      <label
        class="flex items-center gap-2"
        title={hasTimReviewLabel
          ? `The ${REVIEW_LABEL_NAME} label is on this PR. tim removes it after it posts the review.`
          : `Add the ${REVIEW_LABEL_NAME} label to request an automatic tim review`}
      >
        <Checkbox
          checked={hasTimReviewLabel || requestTimReview}
          onCheckedChange={(value) => (requestTimReview = value)}
          disabled={busy || hasTimReviewLabel}
          aria-label="Request tim review"
        />
        <span class={hasTimReviewLabel ? 'text-muted-foreground' : ''}>
          {hasTimReviewLabel ? 'tim review requested' : 'Request tim review'}
        </span>
      </label>
    </div>
    <Command.Root shouldFilter={false} class="rounded-none!">
      <Command.Input placeholder="Search people..." bind:value={search} />
      <Command.List class="max-h-64">
        {#if recentError}
          <div class="px-2 py-1.5 text-xs text-red-600 dark:text-red-400">{recentError}</div>
        {/if}
        {#if candidates.typedLogin}
          <Command.Group heading="Username">
            {@render reviewerItem(candidates.typedLogin)}
          </Command.Group>
        {/if}
        {#if candidates.recent.length > 0}
          <Command.Group heading="Recent reviewers">
            {#each candidates.recent as login (login)}
              {@render reviewerItem(login)}
            {/each}
          </Command.Group>
        {/if}
        {#if candidates.others.length > 0}
          <Command.Group heading="Everyone">
            {#each candidates.others as login (login)}
              {@render reviewerItem(login)}
            {/each}
          </Command.Group>
        {/if}
        {#if allLoading}
          <div class="px-2 py-1.5 text-xs text-muted-foreground">Loading people...</div>
        {:else if allError}
          <div class="flex items-center gap-2 px-2 py-1.5 text-xs text-red-600 dark:text-red-400">
            <span class="min-w-0 flex-1">{allError}</span>
            <button
              type="button"
              class="shrink-0 underline hover:no-underline"
              onclick={() => allResource?.refresh()}
            >
              Retry
            </button>
          </div>
        {:else if nothingToShow}
          <div class="px-2 py-4 text-center text-xs text-muted-foreground">
            {search.trim() ? 'No people match your search.' : 'No people found.'}
          </div>
        {/if}
      </Command.List>
    </Command.Root>
    <div class="space-y-2 border-t border-border p-2">
      {#if selected.length > 0}
        <div class="flex flex-wrap gap-1">
          {#each selected as login (login)}
            <span
              class="inline-flex items-center gap-1 rounded-md border border-border bg-accent/50 px-1.5 py-0.5 text-xs"
            >
              {login}
              <button
                type="button"
                class="text-muted-foreground hover:text-foreground"
                aria-label="Remove {login}"
                disabled={busy}
                onclick={() => toggle(login)}
              >
                <X class="size-3" />
              </button>
            </span>
          {/each}
        </div>
      {/if}
      {#if submitError}
        <p class="text-xs text-red-600 dark:text-red-400">{submitError}</p>
      {/if}
      <button
        type="button"
        class="w-full rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        disabled={!hasActions || busy}
        onclick={submit}
      >
        {submitting ? 'Working...' : submitLabel}
      </button>
      {#if showConvertToDraft}
        <button
          type="button"
          class="w-full rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800"
          disabled={busy}
          onclick={convertToDraft}
        >
          {convertingToDraft ? 'Converting...' : 'Convert to draft'}
        </button>
      {/if}
    </div>
  </Popover.Content>
</Popover.Root>
