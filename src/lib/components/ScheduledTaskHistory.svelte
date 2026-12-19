<script lang="ts">
  import { getScheduledTaskRuns } from '$lib/remote/scheduled_tasks.remote.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { getScheduledTaskRunPath } from '$tim/scheduled_tasks/run_path.js';
  import ScheduledTaskRunStatus from './ScheduledTaskRunStatus.svelte';

  let { projectId, scheduledTaskId }: { projectId: number; scheduledTaskId: number } = $props();

  // The parent refreshes this query. A failed refresh must keep the list.
  let runs = $derived(getScheduledTaskRuns({ projectId, scheduledTaskId }));
</script>

{#if runs.current?.length === 0}
  <p class="text-xs text-muted-foreground">There was no run yet.</p>
{:else if runs.current}
  <ul class="flex flex-col gap-1 text-xs text-muted-foreground" aria-label="Run history">
    {#each runs.current as run (run.id)}
      <li class="min-w-0">
        <a class="underline" href={getScheduledTaskRunPath(projectId, run.id)}>Run {run.id}</a>
        <ScheduledTaskRunStatus {run} />
        {#if run.error}
          <span class="line-clamp-2 text-red-700 dark:text-red-400">{run.error}</span>
        {/if}
      </li>
    {/each}
  </ul>
{:else if runs.error}
  <p role="alert" class="text-xs text-red-700 dark:text-red-400">
    Could not load the run history: {extractRemoteErrorMessage(runs.error)}
  </p>
{:else}
  <p role="status" class="text-xs text-muted-foreground">Loading the run history...</p>
{/if}
