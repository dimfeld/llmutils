<script lang="ts">
  import { onMount } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Switch } from '#lib/components/ui/switch/index.js';
  import {
    deleteScheduledTask,
    getScheduledTaskRuns,
    getScheduledTasks,
    runScheduledTask,
    toggleScheduledTask,
    type ScheduledTaskSummary,
  } from '#lib/remote/scheduled_tasks.remote.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import { formatTimeInZone } from '#lib/utils/scheduled_task_display.js';
  import { getScheduledTaskRunPath } from '$tim/scheduled_tasks/run_path.js';
  import ScheduledTaskForm from './ScheduledTaskForm.svelte';
  import ScheduledTaskHistory from './ScheduledTaskHistory.svelte';
  import ScheduledTaskRunStatus from './ScheduledTaskRunStatus.svelte';

  const POLL_MS = 10_000;

  let { projectId }: { projectId: number } = $props();

  // Not `await`: a poll that fails would then remove the form and the text in it.
  let overview = $derived(getScheduledTasks({ projectId }));
  let activeRun = $derived(overview.current?.activeRun ?? null);
  let runnerHost = $derived(overview.current?.runnerHost ?? null);
  let policyProblem = $derived(overview.current?.policyProblem ?? null);
  /** When the runner host cannot start a run, the server gives the reason. */
  let canRun = $derived(
    !policyProblem && (runnerHost !== null || (overview.current?.hasPrimaryWorkspace ?? false))
  );

  /** The open form. Its scheduled task is null for a new one. */
  let form = $state.raw<{ scheduledTask: ScheduledTaskSummary | null } | null>(null);
  let deleting = $state.raw<ScheduledTaskSummary | null>(null);
  let openHistories = new SvelteSet<number>();
  let busyId = $state<number | null>(null);
  let actionError = $state.raw<{ scheduledTaskId: number; message: string } | null>(null);

  /** Refresh each query that this page shows. The queries keep their errors. */
  async function refresh(): Promise<void> {
    await Promise.allSettled([
      getScheduledTasks({ projectId }).refresh(),
      ...[...openHistories].map((scheduledTaskId) =>
        getScheduledTaskRuns({ projectId, scheduledTaskId }).refresh()
      ),
    ]);
  }

  onMount(() => {
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  });

  async function act(scheduledTaskId: number, action: () => Promise<unknown>): Promise<void> {
    if (busyId !== null) return;
    busyId = scheduledTaskId;
    actionError = null;
    try {
      await action();
    } catch (err) {
      actionError = { scheduledTaskId, message: extractRemoteErrorMessage(err) };
    }
    // After a failure also, because a start that fails makes a failed run.
    await refresh();
    busyId = null;
  }

  async function confirmDelete(): Promise<void> {
    if (!deleting) return;
    const { id: scheduledTaskId } = deleting;
    deleting = null;
    await act(scheduledTaskId, async () => {
      await deleteScheduledTask({ projectId, scheduledTaskId });
      openHistories.delete(scheduledTaskId);
    });
  }

  function toggleHistory(scheduledTaskId: number): void {
    if (!openHistories.delete(scheduledTaskId)) openHistories.add(scheduledTaskId);
  }

  function closeForm(): void {
    form = null;
  }

  function countProposals(count: number): string {
    return count === 1 ? '1 pending proposal' : `${count} pending proposals`;
  }
</script>

<div class="flex h-full w-full min-w-0 flex-col gap-3 overflow-y-auto p-4">
  <div class="flex flex-wrap items-start justify-between gap-2">
    <div class="min-w-0">
      <h2 class="text-sm font-semibold text-foreground">Scheduled tasks</h2>
      <p class="text-xs text-muted-foreground">
        An agent does this work on the trunk branch at the scheduled times, and the result goes to
        the inbox. They start only while this web server is active.
        {#if runnerHost !== null}
          This project runs on host {runnerHost}.
        {/if}
      </p>
    </div>
    <Button size="sm" disabled={form !== null} onclick={() => (form = { scheduledTask: null })}>
      New scheduled task
    </Button>
  </div>

  {#if overview.current && !canRun}
    <p class="rounded-md border border-border px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
      {policyProblem ??
        'This project has no primary workspace, so it cannot run scheduled tasks here.'}
    </p>
  {/if}
  {#if overview.error}
    <div
      role="alert"
      class="flex flex-wrap items-center gap-2 text-xs text-red-700 dark:text-red-400"
    >
      Could not load the scheduled tasks: {extractRemoteErrorMessage(overview.error)}
      <Button variant="outline" size="xs" onclick={() => void refresh()}>Try again</Button>
    </div>
  {/if}

  {#if form}
    <ScheduledTaskForm
      {projectId}
      scheduledTask={form.scheduledTask}
      hasBoardflow={overview.current?.hasBoardflow ?? false}
      oncancel={closeForm}
      onsaved={() => {
        closeForm();
        void refresh();
      }}
    />
  {/if}

  {#if overview.current?.scheduledTasks.length === 0}
    <p class="text-sm text-muted-foreground">
      There are no scheduled tasks. Select "New scheduled task" to make the first one.
    </p>
  {:else if overview.current}
    <ul class="flex flex-col gap-3" aria-label="Scheduled tasks">
      {#each overview.current.scheduledTasks as task (task.id)}
        {@const isActive = activeRun?.scheduledTaskId === task.id}
        {@const isEditing = form?.scheduledTask?.id === task.id}
        <li class="flex flex-col gap-2 rounded-md border border-border px-3 py-2">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div class="min-w-0 text-xs text-muted-foreground">
              <h3 class="text-sm font-medium wrap-break-word text-foreground">{task.name}</h3>
              <p><code>{task.cron}</code> ({task.timezone})</p>
              <p>
                {#if !task.enabled}
                  Off.
                {:else if task.nextRunAt}
                  Next time: {formatTimeInZone(task.nextRunAt, task.timezone)}
                {:else}
                  The next time could not be calculated. Change the schedule.
                {/if}
              </p>
              <p>
                {#if task.lastRun}
                  Last run: <ScheduledTaskRunStatus run={task.lastRun} />
                {:else}
                  There was no run yet.
                {/if}
              </p>
              {#if task.pendingProposalCount > 0}
                <p>{countProposals(task.pendingProposalCount)}</p>
              {/if}
              {#if isActive && activeRun}
                <a class="underline" href={getScheduledTaskRunPath(projectId, activeRun.id)}>
                  Open the active run
                </a>
              {/if}
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <Switch
                aria-label="{task.name} is on"
                disabled={busyId !== null}
                bind:checked={
                  () => task.enabled,
                  (enabled) =>
                    void act(task.id, () =>
                      toggleScheduledTask({ projectId, scheduledTaskId: task.id, enabled })
                    )
                }
              />
              <Button
                variant="outline"
                size="xs"
                disabled={busyId !== null || activeRun !== null || !canRun}
                title={activeRun && !isActive
                  ? 'A different scheduled task is running in this project'
                  : undefined}
                onclick={() =>
                  act(task.id, () => runScheduledTask({ projectId, scheduledTaskId: task.id }))}
              >
                {isActive ? 'Running...' : 'Run now'}
              </Button>
              <Button
                variant="outline"
                size="xs"
                aria-label="Edit {task.name}"
                disabled={form !== null}
                onclick={() => (form = { scheduledTask: task })}
              >
                Edit
              </Button>
              <Button
                variant="outline"
                size="xs"
                aria-label="Delete {task.name}"
                disabled={busyId !== null || isEditing}
                onclick={() => (deleting = task)}
              >
                Delete
              </Button>
              <Button
                variant="outline"
                size="xs"
                aria-label="Run history of {task.name}"
                aria-expanded={openHistories.has(task.id)}
                onclick={() => toggleHistory(task.id)}
              >
                History
              </Button>
            </div>
          </div>
          {#if task.lastRun?.error}
            <p class="line-clamp-3 text-xs whitespace-pre-wrap text-red-700 dark:text-red-400">
              {task.lastRun.error}
            </p>
          {/if}
          {#if actionError?.scheduledTaskId === task.id && actionError.message !== task.lastRun?.error}
            <p role="alert" class="text-xs whitespace-pre-wrap text-red-700 dark:text-red-400">
              {actionError.message}
            </p>
          {/if}
          {#if openHistories.has(task.id)}
            <div class="border-t border-border pt-2">
              <ScheduledTaskHistory {projectId} scheduledTaskId={task.id} />
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {:else if !overview.error}
    <p role="status" class="text-sm text-muted-foreground">Loading the scheduled tasks...</p>
  {/if}
</div>

<Dialog.Root bind:open={() => deleting !== null, (open) => !open && (deleting = null)}>
  <Dialog.Content>
    {#if deleting}
      <Dialog.Header>
        <Dialog.Title>Delete {deleting.name}?</Dialog.Title>
        <Dialog.Description>
          This also deletes its run history
          {#if deleting.pendingProposalCount > 0}
            and {countProposals(deleting.pendingProposalCount)} that you did not decide on
          {/if}. You cannot undo this.
        </Dialog.Description>
      </Dialog.Header>
      <Dialog.Footer>
        <Button variant="outline" onclick={() => (deleting = null)}>Cancel</Button>
        <Button variant="destructive" onclick={confirmDelete}>Delete</Button>
      </Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>
