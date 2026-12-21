<script lang="ts" module>
  import type { ResultCommandState } from '$tim/db/scheduled_task.js';

  const STATE_DISPLAY: Record<ResultCommandState, { label: string; class: string }> = {
    not_started: { label: 'Not started', class: 'text-muted-foreground' },
    running: { label: 'Running', class: 'text-sky-700 dark:text-sky-400' },
    succeeded: { label: 'Succeeded', class: 'text-green-700 dark:text-green-400' },
    failed: { label: 'Failed', class: 'text-red-700 dark:text-red-400' },
  };
</script>

<script lang="ts">
  import { Button } from '$lib/components/ui/button/index.js';
  import {
    runScheduledTaskResultCommand,
    type ScheduledTaskResultCommandView,
  } from '$lib/remote/scheduled_tasks.remote.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';

  /** The state of the result command of a completed run, with the button that starts it. */
  let {
    projectId,
    runId,
    command,
    onstarted,
  }: {
    projectId: number;
    runId: number;
    command: ScheduledTaskResultCommandView;
    /** Called after each try, also when the command did not start. */
    onstarted: () => void;
  } = $props();

  let starting = $state(false);
  let startError = $state<string | null>(null);
  let display = $derived(STATE_DISPLAY[command.state]);

  async function start(): Promise<void> {
    if (starting) return;
    if (
      command.state === 'succeeded' &&
      !confirm('The command already succeeded for this run. Run it again?')
    ) {
      return;
    }
    starting = true;
    startError = null;
    try {
      await runScheduledTaskResultCommand({ projectId, runId });
    } catch (err) {
      startError = extractRemoteErrorMessage(err);
    } finally {
      starting = false;
      onstarted();
    }
  }
</script>

<div class="flex flex-wrap items-center gap-2 text-xs">
  {#if command.unavailableReason === null}
    <Button
      variant="outline"
      size="xs"
      disabled={starting || command.state === 'running'}
      onclick={start}
    >
      {command.state === 'not_started' ? 'Run command' : 'Run command again'}
    </Button>
  {/if}
  <span role="status" class={display.class}>
    {display.label}{command.exitCode === null ? '' : ` (exit code ${command.exitCode})`}
  </span>
  <code class="min-w-0 break-all text-muted-foreground">{command.command}</code>
</div>
{#if command.unavailableReason !== null}
  <p class="text-xs text-muted-foreground">{command.unavailableReason}</p>
{/if}
{#if startError ?? command.error}
  <p role="alert" class="text-xs whitespace-pre-wrap text-red-700 dark:text-red-400">
    {startError ?? command.error}
  </p>
{/if}
