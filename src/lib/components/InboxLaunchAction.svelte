<script lang="ts">
  import { goto } from '$app/navigation';
  import {
    startCiFix,
    startFixPrThreads,
    startFixThreads,
    startPrCiFix,
    startPrRebase,
    startPrReviewGuide,
  } from '#lib/remote/review_thread_actions.remote.js';
  import { createActionPage } from '#lib/stores/action_page.svelte.js';
  import type { InboxActionDescriptor } from '#lib/server/inbox_enrichment.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import ActionHostControl from './ActionHostControl.svelte';
  import LaunchStatus from './LaunchStatus.svelte';

  /** The launch button of one inbox notification, with its host. */
  let {
    action,
    label,
    onstart,
  }: {
    action: InboxActionDescriptor;
    label: string;
    /** Called when the user starts the action, for example to mark the item as read. */
    onstart: () => void;
  } = $props();

  const ACTION_NAMES: Record<string, string> = {
    'review-guide': 'Review guide',
    'pr-fix': 'Fix',
    'ci-fix': 'CI fix',
    'pr-rebase': 'Conflict fix',
  };

  const { host, launch } = createActionPage(
    () =>
      action.projectId == null || action.prNumber == null
        ? null
        : { projectId: action.projectId, prNumber: action.prNumber, planUuid: action.planUuid },
    { providerActions: null }
  );
  let navigationError = $state<string | null>(null);

  function request(
    projectId: number,
    prNumber: number
  ): Promise<{ status: string; connectionId?: string }> {
    const pr = { projectId, prNumber, ...host.request };
    switch (action.type) {
      case 'review-guide':
        return startPrReviewGuide(pr);
      case 'pr-fix':
        return action.planUuid
          ? startFixThreads({ planUuid: action.planUuid, ...host.request })
          : startFixPrThreads(pr);
      case 'ci-fix':
        return action.planUuid
          ? startCiFix({ planUuid: action.planUuid, ...host.request })
          : startPrCiFix(pr);
      case 'pr-rebase':
        return startPrRebase(pr);
      default:
        throw new Error(`Unknown inbox action ${action.type}`);
    }
  }

  async function handleClick(event: MouseEvent): Promise<void> {
    event.stopPropagation();
    const { projectId, prNumber } = action;
    if (!action.type || projectId == null || prNumber == null) return;

    onstart();
    navigationError = null;
    const result = await launch.run(ACTION_NAMES[action.type] ?? label, () =>
      request(projectId, prNumber)
    );
    if (result?.status === 'already_running' && result.connectionId) {
      try {
        await goto(`/projects/${projectId}/sessions/${result.connectionId}`);
      } catch (err) {
        navigationError = extractRemoteErrorMessage(err);
      }
    }
  }

  let failed = $derived(launch.phase.kind === 'error' || navigationError !== null);
</script>

<ActionHostControl {host} compact />
<LaunchStatus
  {launch}
  projectId={action.projectId ?? 'all'}
  class="min-w-0 text-xs wrap-anywhere"
/>
{#if navigationError}
  <span class="min-w-0 text-xs wrap-anywhere text-red-600 dark:text-red-400" role="alert">
    {navigationError}
  </span>
{/if}
{#if !failed && launch.phase.kind === 'already_running'}
  <span class="shrink-0 text-xs text-muted-foreground">Already running</span>
{:else if !failed && (launch.phase.kind === 'started' || launch.phase.kind === 'finished')}
  <span class="shrink-0 text-xs text-green-600 dark:text-green-400">Started</span>
{:else}
  <button
    type="button"
    class={[
      'shrink-0 rounded px-2 py-0.5 text-xs font-medium text-white transition-colors disabled:opacity-50',
      failed
        ? 'bg-red-600 hover:bg-red-700 dark:bg-red-700 dark:hover:bg-red-600'
        : 'bg-blue-600 hover:bg-blue-700 dark:bg-blue-700 dark:hover:bg-blue-600',
    ]}
    disabled={launch.blocked || host.problem !== null}
    onclick={handleClick}
  >
    {launch.busy ? 'Starting...' : failed ? 'Retry' : label}
  </button>
{/if}
