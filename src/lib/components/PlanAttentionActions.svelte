<script lang="ts">
  import { goto } from '$app/navigation';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { toast } from 'svelte-sonner';
  import {
    startUpdateDocs,
    startCreatePr,
    startPrStack,
    startMerge,
    startReview,
    finishPlanQuick,
  } from '#lib/remote/plan_actions.remote.js';
  import { refreshAll } from '$app/navigation';
  import type { PlanAttentionReason } from '#lib/utils/dashboard_attention.js';
  import { createActionPage } from '#lib/stores/action_page.svelte.js';
  import ActionHostControl from './ActionHostControl.svelte';
  import LaunchStatus from './LaunchStatus.svelte';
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
    developmentWorkflow: serverDevelopmentWorkflow = 'pr-based' as const,
    planProjectId,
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
    /** The project of the plan. `projectId` is that of the route, which can be `all`. */
    planProjectId: number;
  } = $props();

  const { host, launch } = createActionPage(() => ({ projectId: planProjectId, planUuid }), {
    providerActions: 'Review',
  });
  let developmentWorkflow = $derived(host.config?.developmentWorkflow ?? serverDevelopmentWorkflow);
  let hostBlocked = $derived(host.problem !== null);
  let configBlocked = $derived(host.configBlocker !== null);
  // Managed machines run only the review of these actions.
  let hostOnlyBlocked = $derived(hostBlocked || host.unsupportedReason !== null);
  let configOnlyBlocked = $derived(configBlocked || host.unsupportedReason !== null);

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

  async function launchPlanAction<T extends { status: string }>(
    label: string,
    request: (args: { planUuid: string; hostId?: string }) => Promise<T>,
    failure: string,
    args: () => { hostId?: string } = () => host.request
  ): Promise<void> {
    const result = await launch.run(label, () => request({ planUuid, ...args() }));
    if (result) await refreshAll();
    else if (launch.errorMessage) toast.error(`${failure}: ${launch.errorMessage}`);
  }

  async function handleMerge(event?: MouseEvent) {
    event?.preventDefault();
    event?.stopPropagation();
    if (startingMerge) return;
    startingMerge = true;
    try {
      await launchPlanAction('Merge', startMerge, 'Failed to start merge');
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
      await launchPlanAction('PR creation', startCreatePr, 'Failed to create PR');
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
      await launchPlanAction('PR split', startPrStack, 'Failed to start PR split');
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
      await launchPlanAction(
        'Review',
        startReview,
        'Failed to start review',
        () => host.providerRequest
      );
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
        await launchPlanAction('Update Docs', startUpdateDocs, 'Failed to update docs');
      } else {
        await finishPlanQuick({ planUuid });
        await refreshAll();
      }
    } catch (err) {
      toast.error(`Failed to finish plan: ${(err as Error).message}`);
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
          disabled: showMerge ? configOnlyBlocked : hostOnlyBlocked,
          colorClass:
            'bg-blue-600 text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600',
          starting: showMerge ? startingMerge : startingCreatePr,
        }}
        menuItems={[
          {
            label: 'Review',
            startingLabel: 'Starting Review…',
            onclick: handleReview,
            disabled: hostBlocked,
            colorClass: '',
            starting: startingReview,
          },
          {
            label: 'Finish',
            startingLabel: 'Starting…',
            onclick: handleFinish,
            disabled: canUpdateDocs ? configOnlyBlocked : configBlocked,
            colorClass: '',
            starting: startingFinish,
          },
        ]}
        disabled={starting || launch.blocked}
        size="xs"
      />
    {:else}
      <ActionButtonWithDropdown
        primary={{
          label: canUpdateDocs ? 'Update Docs' : 'Finish',
          startingLabel: 'Starting…',
          onclick: handleFinish,
          disabled: canUpdateDocs ? configOnlyBlocked : configBlocked,
          colorClass:
            'bg-green-600 text-white hover:bg-emerald-700 dark:bg-green-700 dark:hover:bg-emerald-600',
          starting: startingFinish,
        }}
        menuItems={[
          {
            label: 'Review',
            startingLabel: 'Starting Review…',
            onclick: handleReview,
            disabled: hostBlocked,
            colorClass: '',
            starting: startingReview,
          },
          ...(showMerge
            ? [
                {
                  label: 'Merge to Main',
                  startingLabel: 'Starting Merge…',
                  onclick: handleMerge,
                  disabled: configOnlyBlocked,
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
                  disabled: hostOnlyBlocked,
                  colorClass: '',
                  starting: startingPrStack,
                },
              ]
            : []),
        ]}
        disabled={starting || launch.blocked}
        size="xs"
      />
    {/if}
  {/if}
  {#if hasNeedsReview && !waitingForInputReason}
    <ActionHostControl {host} compact class="w-full justify-end" />
    <LaunchStatus {launch} {projectId} class="w-full text-xs" />
  {/if}
</div>
