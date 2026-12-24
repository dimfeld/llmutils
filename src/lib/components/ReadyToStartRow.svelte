<script lang="ts">
  import { createActionPage } from '#lib/stores/action_page.svelte.js';
  import ActionHostControl from './ActionHostControl.svelte';
  import LaunchStatus from './LaunchStatus.svelte';
  import type { DashboardPlan } from '#lib/utils/dashboard_attention.js';
  import { startAgent } from '#lib/remote/plan_actions.remote.js';
  import StatusBadge from './StatusBadge.svelte';
  import PriorityBadge from './PriorityBadge.svelte';
  import OpenFollowUpsBadge from './OpenFollowUpsBadge.svelte';

  let {
    plan,
    projectId,
    projectName,
    selected = false,
  }: {
    plan: DashboardPlan;
    projectId: string;
    projectName?: string;
    selected?: boolean;
  } = $props();

  const { host, launch } = createActionPage(
    () => ({ projectId: plan.projectId, planUuid: plan.uuid }),
    { providerActions: 'Run Agent' }
  );

  async function handleRunAgent(event: MouseEvent) {
    event.stopPropagation();
    await launch.run('Agent', () => startAgent({ planUuid: plan.uuid, ...host.providerRequest }));
  }

  let planHref = $derived(`/projects/${projectId}/active/plan/${plan.uuid}`);
</script>

<div
  class="flex w-full flex-col rounded-md px-3 py-2 transition-colors hover:bg-gray-50 dark:hover:bg-gray-800 {selected
    ? 'bg-gray-100 dark:bg-gray-800'
    : ''}"
>
  <div class="flex w-full items-center gap-2">
    <a href={planHref} class="flex min-w-0 flex-1 items-center gap-2" data-sveltekit-preload-data>
      <span class="shrink-0 text-xs font-medium text-muted-foreground">#{plan.planId}</span>
      <span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
        {plan.title ?? 'Untitled'}
      </span>
    </a>
    {#if launch.phase.kind === 'already_running'}
      <span class="shrink-0 text-xs text-muted-foreground">Already running</span>
    {:else if launch.phase.kind === 'managed' && !launch.managedFinished}
      <span class="shrink-0 text-xs text-muted-foreground">Managed machine</span>
    {:else if launch.phase.kind === 'started' || launch.phase.kind === 'finished'}
      <span class="shrink-0 text-xs text-green-600 dark:text-green-400">Started</span>
    {:else}
      <button
        type="button"
        class={[
          'shrink-0 rounded px-2 py-0.5 text-xs font-medium text-white transition-colors disabled:opacity-50',
          launch.phase.kind === 'error'
            ? 'bg-red-600 hover:bg-red-700 dark:bg-red-700 dark:hover:bg-red-600'
            : 'bg-blue-600 hover:bg-blue-700 dark:bg-blue-700 dark:hover:bg-blue-600',
        ]}
        disabled={launch.blocked || host.problem !== null}
        onclick={handleRunAgent}
      >
        {launch.busy ? 'Starting...' : launch.phase.kind === 'error' ? 'Retry' : 'Run Agent'}
      </button>
    {/if}
  </div>
  <ActionHostControl {host} compact class="justify-end" />
  <LaunchStatus {launch} {projectId} class="text-xs" />
  <div class="mt-0.5 flex items-center gap-2 pl-7">
    {#if plan.status === 'pending' || plan.status === 'in_progress'}
      <StatusBadge status={plan.status} />
    {/if}
    <PriorityBadge priority={plan.priority} />
    <OpenFollowUpsBadge count={plan.taskCounts.total - plan.taskCounts.done} />
    {#if plan.reviewIssueCount > 0}
      <span
        class="inline-flex items-center rounded-full bg-red-100 px-1.5 py-0.5 text-xs leading-none font-medium text-red-700 dark:bg-red-900/30 dark:text-red-300"
      >
        {plan.reviewIssueCount}
        {plan.reviewIssueCount === 1 ? 'issue' : 'issues'}
      </span>
    {/if}
    {#if projectName}
      <span class="truncate text-xs text-muted-foreground">{projectName}</span>
    {/if}
  </div>
</div>
