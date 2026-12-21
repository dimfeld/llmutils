<script lang="ts">
  import { onMount } from 'svelte';
  import MarkdownContent from '$lib/components/MarkdownContent.svelte';
  import ScheduledTaskDataView from '$lib/components/ScheduledTaskDataView.svelte';
  import ScheduledTaskProposalCard from '$lib/components/ScheduledTaskProposalCard.svelte';
  import ScheduledTaskResultCommand from '$lib/components/ScheduledTaskResultCommand.svelte';
  import ScheduledTaskRunStatus from '$lib/components/ScheduledTaskRunStatus.svelte';
  import { Button } from '$lib/components/ui/button/index.js';
  import { getScheduledTaskRunDetail } from '$lib/remote/scheduled_tasks.remote.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { formatTime } from '$lib/utils/scheduled_task_display.js';
  import { getScheduledTaskRunPath } from '$tim/scheduled_tasks/run_path.js';
  import type { PageProps } from './$types';

  const POLL_MS = 5_000;

  let { params }: PageProps = $props();
  let projectId = $derived(Number(params.projectId));
  // No run has the ID 0, so a link with a bad ID shows "Run not found".
  let runId = $derived(/^\d+$/.test(params.runId) ? Number(params.runId) : 0);

  const sessionManager = useSessionManager();

  // Not `await`: a poll that fails must keep the page.
  let query = $derived(getScheduledTaskRunDetail({ projectId, runId }));
  let run = $derived(query.current);
  let sessionId = $derived.by(() => {
    const path = getScheduledTaskRunPath(projectId, runId);
    for (const session of sessionManager.sessions.values()) {
      if (session.status === 'active' && session.sessionInfo.returnTo === path) {
        return session.connectionId;
      }
    }
    return null;
  });

  function refresh(): void {
    // The query keeps the error.
    query.refresh().catch(() => {});
  }

  onMount(() => {
    const timer = setInterval(() => {
      if (run?.status === 'running' || run?.resultCommand?.state === 'running') refresh();
    }, POLL_MS);
    // A different page or tab can decide on a proposal.
    const unsubscribe = sessionManager.onEvent((eventName) => {
      if (eventName === 'inbox:updated') refresh();
    });
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  });
</script>

<div class="flex h-full w-full min-w-0 flex-col gap-4 overflow-y-auto p-4">
  <a class="text-xs text-muted-foreground underline" href="/projects/{projectId}/scheduled">
    All scheduled tasks
  </a>

  {#if query.error}
    <div
      role="alert"
      class="flex flex-wrap items-center gap-2 text-xs text-red-700 dark:text-red-400"
    >
      Could not load the run: {extractRemoteErrorMessage(query.error)}
      <Button variant="outline" size="xs" onclick={refresh}>Try again</Button>
    </div>
  {/if}

  {#if run}
    <header>
      <h2 class="text-lg font-semibold wrap-break-word text-foreground">{run.scheduledTaskName}</h2>
      <p class="text-xs text-muted-foreground">
        Run {run.id}: <ScheduledTaskRunStatus {run} />
      </p>
      {#if run.hostName !== null}
        <p class="text-xs text-muted-foreground">Host: {run.hostName}</p>
      {/if}
      {#if sessionId}
        <a
          class="text-xs underline"
          href="/projects/{projectId}/sessions/{encodeURIComponent(sessionId)}"
        >
          Open the active session
        </a>
      {/if}
    </header>

    {#if run.error}
      <section aria-label="Error">
        <h3 class="text-sm font-semibold text-foreground">Error</h3>
        <p class="text-sm wrap-break-word whitespace-pre-wrap text-red-700 dark:text-red-400">
          {run.error}
        </p>
      </section>
    {/if}

    {#if run.status === 'running'}
      <p role="status" class="text-sm text-muted-foreground">
        The agent is working. The result shows here when the run ends.
      </p>
    {/if}

    {#if run.summary}
      <section class="max-w-4xl" aria-label="Summary">
        <h3 class="text-sm font-semibold text-foreground">Summary</h3>
        {#if run.nothingToReport}
          <p class="text-xs text-muted-foreground">The agent found nothing new to report.</p>
        {/if}
        <MarkdownContent content={run.summary} class="wrap-break-word" openExternalLinksInNewTab />
      </section>
    {/if}

    {#if run.proposals.length > 0}
      <section class="flex max-w-4xl flex-col gap-3" aria-label="Proposals">
        <h3 class="text-sm font-semibold text-foreground">Proposals</h3>
        {#each run.proposals as proposal (proposal.id)}
          <ScheduledTaskProposalCard {proposal} onsettled={refresh} />
        {/each}
      </section>
    {/if}

    {#if run.data !== null}
      <section class="min-w-0" aria-label="Data">
        <h3 class="mb-1 text-sm font-semibold text-foreground">Data</h3>
        <ScheduledTaskDataView value={run.data} />
      </section>
    {/if}

    {#if run.resultCommand && run.status === 'completed'}
      <section class="flex max-w-4xl flex-col gap-2" aria-label="Result command">
        <h3 class="text-sm font-semibold text-foreground">Result command</h3>
        {#if run.resultCommand.unavailableReason === null}
          <p class="text-xs text-muted-foreground">
            {run.resultCommand.mode === 'automatic'
              ? 'This command starts automatically after the run.'
              : 'This command starts only when you select the button.'}
            {#if run.resultCommand.startedAt}
              Last start: {formatTime(run.resultCommand.startedAt)}.
            {/if}
          </p>
        {/if}
        <ScheduledTaskResultCommand
          {projectId}
          {runId}
          command={run.resultCommand}
          onstarted={refresh}
        />
        {#if run.resultCommand.output}
          <pre
            class="max-h-96 overflow-auto rounded-md border border-border p-2 text-xs whitespace-pre-wrap"
            aria-label="End of the output">{run.resultCommand.output}</pre>
        {/if}
      </section>
    {/if}
  {:else if run === null}
    <div>
      <h2 class="text-sm font-semibold text-foreground">Run not found</h2>
      <p class="text-sm text-muted-foreground">
        This project does not have this run. tim deletes old runs after 90 days, and it deletes the
        runs of a scheduled task together with that scheduled task.
      </p>
    </div>
  {:else if !query.error}
    <p role="status" class="text-sm text-muted-foreground">Loading the run...</p>
  {/if}
</div>
