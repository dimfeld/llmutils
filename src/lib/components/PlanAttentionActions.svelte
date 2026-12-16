<script lang="ts">
  import { goto } from '$app/navigation';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { toast } from 'svelte-sonner';
  import {
    startUpdateDocs,
    startCreatePr,
    startPrStack,
    startMerge,
    startReview,
    finishPlanQuick,
  } from '$lib/remote/plan_actions.remote.js';
  import { invalidateAll } from '$app/navigation';
  import type { PlanAttentionReason } from '$lib/utils/dashboard_attention.js';
  import ActionButtonWithDropdown from './ActionButtonWithDropdown.svelte';

  let {
    planUuid,
    reasons,
    reviewIssueCount,
    canUpdateDocs,
    hasPr,
    epic,
    projectId,
    depsFullyResolved = true,
    developmentWorkflow = 'pr-based' as const,
    inline = false,
  }: {
    planUuid: string;
    reasons: PlanAttentionReason[];
    reviewIssueCount: number;
    canUpdateDocs: boolean;
    hasPr: boolean;
    epic: boolean;
    projectId: string;
    depsFullyResolved?: boolean;
    developmentWorkflow?: 'pr-based' | 'trunk-based' | 'squash-rebase';
    waitingForInputReason?: string;
    inline?: boolean;
  } = $props();

  const reasonStyles = $derived({
    needs_attention: {
      label: 'Needs attention',
      classes: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300',
    },
    needs_review: depsFullyResolved
      ? {
          label: 'Needs review',
          classes: 'bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-300',
        }
      : {
          label: 'Stacked',
          classes: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400',
        },
    reviewed: {
      label: 'Reviewed',
      classes: 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900/30 dark:text-cyan-300',
    },
    agent_finished: {
      label: 'Agent finished',
      classes: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300',
    },
    waiting_for_input: {
      label: 'Waiting for input',
      classes: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
    },
  });

  let waitingForInputReason = $derived(reasons.find((r) => r.type === 'waiting_for_input'));
  let hasNeedsReview = $derived(reasons.some((r) => r.type === 'needs_review'));

  let startingFinish = $state(false);
  let startingCreatePr = $state(false);
  let startingPrStack = $state(false);
  let startingReview = $state(false);
  let startingMerge = $state(false);
  let starting = $derived(
    startingFinish || startingCreatePr || startingPrStack || startingReview || startingMerge
  );
  let showCreatePr = $derived(
    hasNeedsReview && !epic && !canUpdateDocs && !hasPr && developmentWorkflow === 'pr-based'
  );
  let showPrStack = $derived(
    hasNeedsReview && !epic && hasPr && developmentWorkflow === 'pr-based'
  );

  let showMerge = $derived(hasNeedsReview && !epic && developmentWorkflow === 'trunk-based');

  async function handleMerge(event?: MouseEvent) {
    event?.preventDefault();
    event?.stopPropagation();
    if (startingMerge) return;
    startingMerge = true;
    try {
      await startMerge({ planUuid });
      await invalidateAll();
    } catch (err) {
      toast.error(`Failed to start merge: ${(err as Error).message}`);
    } finally {
      startingMerge = false;
    }
  }

  async function handleCreatePr(event?: MouseEvent) {
    event?.preventDefault();
    event?.stopPropagation();
    if (startingCreatePr) return;
    startingCreatePr = true;
    try {
      await startCreatePr({ planUuid });
      await invalidateAll();
    } catch (err) {
      toast.error(`Failed to create PR: ${(err as Error).message}`);
    } finally {
      startingCreatePr = false;
    }
  }

  async function handlePrStack(event?: MouseEvent) {
    event?.preventDefault();
    event?.stopPropagation();
    if (startingPrStack) return;
    startingPrStack = true;
    try {
      await startPrStack({ planUuid });
      await invalidateAll();
    } catch (err) {
      toast.error(`Failed to start PR split: ${(err as Error).message}`);
    } finally {
      startingPrStack = false;
    }
  }

  async function handleReview(event?: MouseEvent) {
    event?.preventDefault();
    event?.stopPropagation();
    if (startingReview) return;
    startingReview = true;
    try {
      await startReview({ planUuid });
      await invalidateAll();
    } catch (err) {
      toast.error(`Failed to start review: ${(err as Error).message}`);
    } finally {
      startingReview = false;
    }
  }

  async function handleFinish(event?: MouseEvent) {
    event?.preventDefault();
    event?.stopPropagation();
    if (startingFinish) return;
    startingFinish = true;
    try {
      if (canUpdateDocs) {
        await startUpdateDocs({ planUuid });
      } else {
        await finishPlanQuick({ planUuid });
      }
      await invalidateAll();
    } catch (err) {
      toast.error(
        `${canUpdateDocs ? 'Failed to update docs' : 'Failed to finish plan'}: ${(err as Error).message}`
      );
    } finally {
      startingFinish = false;
    }
  }

  const sessionManager = useSessionManager();
  function navigateToSession(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (waitingForInputReason) {
      sessionManager.selectSession(waitingForInputReason.sessionId, projectId);
      void goto(`/projects/${projectId}/sessions`);
    }
  }
</script>

<div
  class={inline
    ? 'flex items-center gap-1.5'
    : 'flex w-full flex-wrap items-center justify-between gap-1.5'}
>
  <div class="flex flex-wrap items-center gap-1.5">
    {#each reasons as reason (reason.type === 'waiting_for_input' ? `${reason.type}-${reason.sessionId}` : reason.type)}
      {@const style = reasonStyles[reason.type]}
      {#if style}
        <span
          class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium {style.classes}"
        >
          {style.label}
        </span>
      {/if}
    {/each}
    {#if reviewIssueCount > 0}
      <span
        class="inline-flex items-center rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700 dark:bg-red-900/30 dark:text-red-300"
      >
        {reviewIssueCount}
        {reviewIssueCount === 1 ? 'issue' : 'issues'}
      </span>
    {/if}
  </div>
  {#if waitingForInputReason}
    <button
      type="button"
      class="shrink-0 rounded bg-amber-600 px-2 py-0.5 text-xs font-medium text-white transition-colors hover:bg-amber-700 dark:bg-amber-700 dark:hover:bg-amber-600"
      onclick={navigateToSession}
    >
      View Session
    </button>
  {:else if hasNeedsReview}
    {#if showCreatePr || (showMerge && !canUpdateDocs)}
      <ActionButtonWithDropdown
        primary={{
          label: showMerge ? 'Merge to Main' : 'Create PR',
          startingLabel: 'Starting…',
          onclick: showMerge ? handleMerge : handleCreatePr,
          colorClass:
            'bg-blue-600 text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600',
          starting: showMerge ? startingMerge : startingCreatePr,
        }}
        menuItems={[
          {
            label: 'Review',
            startingLabel: 'Starting Review…',
            onclick: handleReview,
            colorClass: '',
            starting: startingReview,
          },
          {
            label: 'Finish',
            startingLabel: 'Starting…',
            onclick: handleFinish,
            colorClass: '',
            starting: startingFinish,
          },
        ]}
        disabled={starting}
        size="xs"
      />
    {:else}
      <ActionButtonWithDropdown
        primary={{
          label: canUpdateDocs ? 'Update Docs' : 'Finish',
          startingLabel: 'Starting…',
          onclick: handleFinish,
          colorClass:
            'bg-green-600 text-white hover:bg-emerald-700 dark:bg-green-700 dark:hover:bg-emerald-600',
          starting: startingFinish,
        }}
        menuItems={[
          {
            label: 'Review',
            startingLabel: 'Starting Review…',
            onclick: handleReview,
            colorClass: '',
            starting: startingReview,
          },
          ...(showMerge
            ? [
                {
                  label: 'Merge to Main',
                  startingLabel: 'Starting Merge…',
                  onclick: handleMerge,
                  colorClass: '',
                  starting: startingMerge,
                },
              ]
            : []),
          ...(showPrStack
            ? [
                {
                  label: 'Split PR',
                  startingLabel: 'Starting PR split…',
                  onclick: handlePrStack,
                  colorClass: '',
                  starting: startingPrStack,
                },
              ]
            : []),
        ]}
        disabled={starting}
        size="xs"
      />
    {/if}
  {/if}
</div>
