<script lang="ts">
  import type { DashboardPlan } from '#lib/utils/dashboard_attention.js';
  import StatusBadge from './StatusBadge.svelte';
  import PriorityBadge from './PriorityBadge.svelte';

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

  let planHref = $derived(`/projects/${projectId}/active/plan/${plan.uuid}`);
</script>

<a
  href={planHref}
  class={[
    'flex w-full flex-col rounded-md px-3 py-2 transition-colors hover:bg-gray-50 dark:hover:bg-gray-800',
    selected && 'bg-gray-100 dark:bg-gray-800',
  ]}
  data-sveltekit-preload-data
>
  <div class="flex w-full min-w-0 items-center gap-2">
    <span class="shrink-0 text-xs font-medium text-muted-foreground">#{plan.planId}</span>
    <span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
      {plan.title ?? 'Untitled'}
    </span>
  </div>
  <div class="mt-0.5 flex items-center gap-2 pl-7">
    <StatusBadge status={plan.displayStatus} planStatus={plan.status} />
    <PriorityBadge priority={plan.priority} />
    {#if plan.taskCounts.total > 0}
      <span class="text-xs text-muted-foreground">
        {plan.taskCounts.done}/{plan.taskCounts.total}
      </span>
    {/if}
    {#if projectName}
      <span class="truncate text-xs text-muted-foreground">{projectName}</span>
    {/if}
  </div>
</a>
