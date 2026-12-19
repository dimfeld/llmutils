<script lang="ts">
  import type { ScheduledTaskRunSummary } from '$lib/remote/scheduled_tasks.remote.js';
  import {
    formatTime,
    RUN_REASON_LABELS,
    RUN_STATUS_DISPLAY,
  } from '$lib/utils/scheduled_task_display.js';

  /** The status, the reason, and the times of a run, in one line. */
  let { run }: { run: ScheduledTaskRunSummary } = $props();
  let status = $derived(RUN_STATUS_DISPLAY[run.status]);
</script>

<span class={['font-medium', status.class]}>{status.label}</span>, {RUN_REASON_LABELS[run.reason]}.
Started {formatTime(run.startedAt)}.
{#if run.finishedAt}
  Ended {formatTime(run.finishedAt)}.
{/if}
