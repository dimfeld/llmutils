<script lang="ts">
  import UserPlus from '@lucide/svelte/icons/user-plus';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import X from '@lucide/svelte/icons/x';
  import { toast } from 'svelte-sonner';
  import * as Command from '#lib/components/ui/command/index.js';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import { Checkbox } from '#lib/components/ui/checkbox/index.js';
  import {
    getAssignableReviewersForRepo,
    getRecentReviewersForRepo,
    togglePrDraftStatus,
  } from '#lib/remote/pr_status.remote.js';
  import { getProjectPrs } from '#lib/remote/project_prs.remote.js';
  import { REVIEW_LABEL_NAME } from '$common/github/review_command.js';
  import { buildReviewerCandidates } from '#lib/utils/reviewer_candidates.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import { normalizeGitHubUsername } from '$common/github/username.js';
  import { planPrReviewActions, type PrReviewActionTarget } from '#lib/utils/pr_review_actions.js';
  import { runPrReviewActionsInBackground } from '#lib/utils/run_pr_review_actions.js';

  let {
    target,
    stackTargets = [],
    projectId,
    buttonClass = '',
  }: {
    /** The PR that the menu is for. */
    target: PrReviewActionTarget;
    /** Other open PRs in the same stack. The user can apply the same actions to them. */
    stackTargets?: PrReviewActionTarget[];
    /** The project whose PR list is refreshed after the actions complete. */
    projectId?: string;
    buttonClass?: string;
  } = $props();

  let owner = $derived(target.owner);
  let repo = $derived(target.repo);

  let open = $state(false);
  let search = $state('');
  let selected = $state<string[]>([]);
  let selectedStackUrls = $state<string[]>([]);
  let markReady = $state(false);
  let requestTimReview = $state(false);

  let chosenStackTargets = $derived(
    stackTargets.filter((stackTarget) => selectedStackUrls.includes(stackTarget.prUrl))
  );
  let allTargets = $derived([target, ...chosenStackTargets]);

  let showMarkReady = $derived(allTargets.some((t) => t.draft && t.canToggleDraft));
  let showConvertToDraft = $derived(!target.draft && target.canToggleDraft);
  let allHaveTimReviewLabel = $derived(allTargets.every((t) => t.hasTimReviewLabel));

  // Load the lists only while the popover is open.
  let recentResource = $derived(open ? getRecentReviewersForRepo({ owner, repo }) : null);
  let allResource = $derived(open ? getAssignableReviewersForRepo({ owner, repo }) : null);

  let candidates = $derived(
    buildReviewerCandidates({
      recent: recentResource?.current ?? [],
      all: allResource?.current ?? null,
      exclude: target.exclude,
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

  let plans = $derived(
    planPrReviewActions(allTargets, {
      markReady: showMarkReady && markReady,
      reviewers: selected,
      timReview: requestTimReview,
    })
  );
  let doMarkReady = $derived(plans.some((plan) => plan.markReady));
  let doTimReview = $derived(plans.some((plan) => plan.timReview));
  let doReviewers = $derived(plans.some((plan) => plan.reviewers.length > 0));
  let hasActions = $derived(plans.length > 0);

  let submitLabel = $derived.by(() => {
    const parts: string[] = [];
    if (doMarkReady) {
      parts.push('Mark ready');
    }
    if (doReviewers) {
      parts.push(`Request ${selected.length} reviewer${selected.length === 1 ? '' : 's'}`);
    }
    if (doTimReview) {
      parts.push(parts.length > 0 ? 'tim review' : 'Request tim review');
    }
    if (parts.length === 0) {
      return 'Select an action';
    }
    const label = parts.join(' + ');
    return plans.length > 1 ? `${label} on ${plans.length} PRs` : label;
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
  }

  function toggleStackTarget(prUrl: string, checked: boolean): void {
    selectedStackUrls = checked
      ? [...selectedStackUrls.filter((url) => url !== prUrl), prUrl]
      : selectedStackUrls.filter((url) => url !== prUrl);
  }

  function toggleAllStackTargets(): void {
    selectedStackUrls =
      selectedStackUrls.length === stackTargets.length ? [] : stackTargets.map((t) => t.prUrl);
  }

  function resetForm(): void {
    search = '';
    selected = [];
    selectedStackUrls = [];
    // A draft PR usually needs to be ready before reviewers look at it.
    markReady = target.draft && target.canToggleDraft;
    requestTimReview = false;
  }

  function handleOpenChange(_isOpen: boolean): void {
    resetForm();
  }

  function submit(): void {
    if (!hasActions) {
      return;
    }

    // Do not wait for GitHub. The requests run in the background and report in toasts, so the
    // user can go to the next PR at once.
    void runPrReviewActionsInBackground(plans, { projectId });
    open = false;
    resetForm();
  }

  function convertToDraft(): void {
    const { prNumber, prUrl } = target;
    open = false;
    resetForm();

    const toastId = toast.loading(`Converting PR #${prNumber} to draft...`);
    togglePrDraftStatus({ owner, repo, prNumber, prUrl, draft: true }).then(
      () => {
        toast.success(`PR #${prNumber} is now a draft`, { id: toastId });
        if (projectId) {
          void getProjectPrs({ projectId })
            .refresh()
            .catch(() => {});
        }
      },
      (err: unknown) => {
        toast.error(`Failed to convert PR #${prNumber} to draft`, {
          id: toastId,
          description: extractRemoteErrorMessage(err),
        });
      }
    );
  }
</script>

{#snippet reviewerItem(login: string)}
  <Command.Item
    value={login}
    onSelect={() => toggle(login)}
    data-checked={isSelected(login)}
    aria-selected={isSelected(login)}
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
          <Checkbox bind:checked={markReady} aria-label="Mark ready for review" />
          <span>Mark ready for review</span>
        </label>
      {/if}
      <label
        class="flex items-center gap-2"
        title={allHaveTimReviewLabel
          ? `The ${REVIEW_LABEL_NAME} label is on this PR. tim removes it after it posts the review.`
          : `Add the ${REVIEW_LABEL_NAME} label to request an automatic tim review`}
      >
        <Checkbox
          checked={allHaveTimReviewLabel || requestTimReview}
          onCheckedChange={(value) => (requestTimReview = value)}
          disabled={allHaveTimReviewLabel}
          aria-label="Request tim review"
        />
        <span class={allHaveTimReviewLabel ? 'text-muted-foreground' : ''}>
          {allHaveTimReviewLabel ? 'tim review requested' : 'Request tim review'}
        </span>
      </label>
    </div>
    {#if stackTargets.length > 0}
      <div class="space-y-1 border-b border-border p-2 text-xs">
        <div class="flex items-center justify-between gap-2">
          <span class="font-medium text-muted-foreground">Also apply to stack PRs</span>
          <button
            type="button"
            class="text-muted-foreground underline hover:text-foreground hover:no-underline"
            onclick={toggleAllStackTargets}
          >
            {selectedStackUrls.length === stackTargets.length ? 'None' : 'All'}
          </button>
        </div>
        {#each stackTargets as stackTarget (stackTarget.prUrl)}
          <label class="flex min-w-0 items-center gap-2" title={stackTarget.title ?? undefined}>
            <Checkbox
              checked={selectedStackUrls.includes(stackTarget.prUrl)}
              onCheckedChange={(value) => toggleStackTarget(stackTarget.prUrl, value)}
              aria-label="Also apply to PR #{stackTarget.prNumber}"
            />
            <span class="min-w-0 flex-1 truncate">
              #{stackTarget.prNumber}
              {stackTarget.title ?? 'Untitled'}
            </span>
            {#if stackTarget.draft}
              <span class="shrink-0 text-muted-foreground">draft</span>
            {/if}
          </label>
        {/each}
      </div>
    {/if}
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
                onclick={() => toggle(login)}
              >
                <X class="size-3" />
              </button>
            </span>
          {/each}
        </div>
      {/if}
      <button
        type="button"
        class="w-full rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        disabled={!hasActions}
        onclick={submit}
      >
        {submitLabel}
      </button>
      {#if showConvertToDraft}
        <button
          type="button"
          class="w-full rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800"
          onclick={convertToDraft}
        >
          Convert to draft
        </button>
      {/if}
    </div>
  </Popover.Content>
</Popover.Root>
