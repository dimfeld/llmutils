<script lang="ts">
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import UserRound from '@lucide/svelte/icons/user-round';
  import type { BoardflowPullRequestStatus } from '$common/boardflow/pull_request_status.js';
  import {
    checkRollupToSummaryStatus,
    reviewDecisionBadgeColor,
    reviewDecisionLabel,
    stateBadgeColor,
    stateLabel,
  } from '$lib/utils/pr_display.js';
  import PrConflictsBadge from './PrConflictsBadge.svelte';
  import PrStatusIndicator from './PrStatusIndicator.svelte';

  let { status }: { status: BoardflowPullRequestStatus } = $props();

  const BADGE_CLASS =
    'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-xs leading-none font-medium';

  let isOpen = $derived(status.state === 'open');
  let draft = $derived(isOpen && status.draft ? 1 : 0);
</script>

<span class="inline-flex flex-wrap items-center gap-1.5" data-testid="boardflow-pr-status">
  {#if isOpen && !status.draft}
    <PrStatusIndicator status={checkRollupToSummaryStatus(status.checkRollupState)} />
  {:else}
    <span class="{BADGE_CLASS} {stateBadgeColor(status.state, draft)}">
      {stateLabel(status.state, draft)}
    </span>
  {/if}
  {#if status.currentUserReview === 'approved'}
    <span class="{BADGE_CLASS} {reviewDecisionBadgeColor('APPROVED')}">You approved</span>
  {:else if status.currentUserReview === 'reviewed'}
    <span class="{BADGE_CLASS} {reviewDecisionBadgeColor(null)}">You reviewed</span>
  {/if}
  {#if status.approvedBy.length > 0}
    <span class="{BADGE_CLASS} {reviewDecisionBadgeColor('APPROVED')}">
      <CircleCheck class="size-3" aria-hidden="true" />
      Approved by {status.approvedBy.join(', ')}
    </span>
  {:else if isOpen && status.onlyReviewer}
    <span
      class="{BADGE_CLASS} bg-yellow-200 text-yellow-900 dark:bg-yellow-950/60 dark:text-yellow-200"
      title="No other person was asked to review this pull request, or reviewed it"
    >
      <UserRound class="size-3" aria-hidden="true" />
      You are the only reviewer
    </span>
  {/if}
  {#if isOpen && status.reviewDecision === 'CHANGES_REQUESTED'}
    <span class="{BADGE_CLASS} {reviewDecisionBadgeColor('CHANGES_REQUESTED')}">
      {reviewDecisionLabel('CHANGES_REQUESTED')}
    </span>
  {/if}
  {#if isOpen && status.pushedAfterReview}
    <span
      class="{BADGE_CLASS} bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-300"
    >
      New commits
    </span>
  {/if}
  {#if status.hasConflicts}
    <PrConflictsBadge />
  {/if}
</span>
