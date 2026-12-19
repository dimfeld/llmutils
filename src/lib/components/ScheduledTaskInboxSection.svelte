<script lang="ts">
  import { onMount } from 'svelte';
  import { Button } from '$lib/components/ui/button/index.js';
  import {
    getScheduledTaskProposals,
    type ScheduledTaskProposalView,
  } from '$lib/remote/scheduled_tasks.remote.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { formatTime } from '$lib/utils/scheduled_task_display.js';
  import { getProposalTitle } from '$tim/scheduled_tasks/proposals.js';
  import { getScheduledTaskRunPath } from '$tim/scheduled_tasks/run_path.js';
  import MarkdownContent from './MarkdownContent.svelte';
  import ScheduledTaskProposalCard from './ScheduledTaskProposalCard.svelte';
  import ScheduledTaskProposalResult from './ScheduledTaskProposalResult.svelte';
  import ScheduledTaskResultCommand from './ScheduledTaskResultCommand.svelte';

  const POLL_MS = 60_000;

  /** The proposals of scheduled tasks that wait for a decision. Shows nothing when there are none. */
  let { projectId }: { projectId: string } = $props();

  const sessionManager = useSessionManager();

  // Not `await`: a refresh that fails must keep the editors and their text.
  let query = $derived(getScheduledTaskProposals({ projectId }));
  let groups = $derived(query.current ?? []);
  /** What the user decided during this visit, newest first. These proposals leave the list. */
  let decided = $state.raw<{ proposal: ScheduledTaskProposalView; message: string }[]>([]);

  function refresh(): void {
    // The query keeps the error.
    query.refresh().catch(() => {});
  }

  onMount(() => {
    const unsubscribe = sessionManager.onEvent((eventName) => {
      if (eventName === 'inbox:updated') refresh();
    });
    const timer = setInterval(refresh, POLL_MS);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  });

  function handleSettled(proposal: ScheduledTaskProposalView, message: string | null): void {
    if (message !== null) {
      decided = [
        { proposal, message },
        ...decided.filter((item) => item.proposal.id !== proposal.id),
      ];
    }
    refresh();
  }
</script>

{#if query.error}
  <div
    role="alert"
    class="mb-4 flex flex-wrap items-center gap-2 text-sm text-red-700 dark:text-red-400"
  >
    Could not load the proposals of scheduled tasks: {extractRemoteErrorMessage(query.error)}
    <Button variant="outline" size="xs" onclick={refresh}>Try again</Button>
  </div>
{:else if !query.current}
  <p role="status" class="mb-4 text-sm text-muted-foreground">
    Loading the proposals of scheduled tasks...
  </p>
{/if}

{#if groups.length > 0 || decided.length > 0}
  <section class="mb-6 flex flex-col gap-4" aria-labelledby="scheduled-task-proposals">
    <h2 id="scheduled-task-proposals" class="text-sm font-semibold text-foreground">
      Proposals of scheduled tasks
    </h2>

    {#if decided.length > 0}
      <ul class="flex flex-col gap-1 text-sm" aria-label="Decided proposals">
        {#each decided as { proposal, message } (proposal.id)}
          <li class="wrap-break-word">
            {getProposalTitle(proposal.type, proposal.payload)}:
            <span class="text-muted-foreground">{message}</span>
            {#if proposal.result}
              <ScheduledTaskProposalResult result={proposal.result} />
            {/if}
            {#if proposal.error}
              <p role="alert" class="text-xs whitespace-pre-wrap text-red-700 dark:text-red-400">
                {proposal.error}
              </p>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#each groups as group (group.runId)}
      <section
        class="flex flex-col gap-3 rounded-lg border border-border p-4"
        aria-label={group.scheduledTaskName}
      >
        <div>
          <h3 class="text-sm font-medium wrap-break-word text-foreground">
            {group.scheduledTaskName}
          </h3>
          <p class="text-xs text-muted-foreground">
            {#if projectId === 'all'}{group.projectName} ·{/if}
            <a class="underline" href={getScheduledTaskRunPath(group.projectId, group.runId)}>
              Run {group.runId}
            </a>
            · {formatTime(group.startedAt)}
          </p>
        </div>
        {#if group.summary}
          <div class="max-h-60 overflow-y-auto">
            <MarkdownContent
              content={group.summary}
              class="text-sm wrap-break-word"
              openExternalLinksInNewTab
            />
          </div>
        {/if}
        <!-- An automatic command needs the user only after a failure. -->
        {#if group.resultCommand && (group.resultCommand.mode === 'manual' || group.resultCommand.state === 'failed')}
          <div class="flex flex-col gap-1" role="group" aria-label="Result command">
            <ScheduledTaskResultCommand
              projectId={group.projectId}
              runId={group.runId}
              command={group.resultCommand}
              onstarted={refresh}
            />
          </div>
        {/if}
        {#each group.proposals as proposal (proposal.id)}
          <ScheduledTaskProposalCard {proposal} onsettled={handleSettled} />
        {/each}
      </section>
    {/each}
  </section>
{/if}
