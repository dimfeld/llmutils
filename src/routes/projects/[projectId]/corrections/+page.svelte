<script lang="ts">
  import { onMount } from 'svelte';
  import CorrectScheduleForm from '#lib/components/CorrectScheduleForm.svelte';
  import MarkdownContent from '#lib/components/MarkdownContent.svelte';
  import SessionChatButton from '#lib/components/SessionChatButton.svelte';
  import { getCorrectOverview, getCorrectReport, runCorrect } from '#lib/remote/correct.remote.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import type { PageProps } from './$types';

  const POLL_MS = 10_000;

  let { data }: PageProps = $props();
  let projectId = $derived(Number(data.projectId));

  let overview = $derived(await getCorrectOverview({ projectId }));
  let latestRun = $derived(overview.latestRun);
  let reportRunId = $derived(overview.reportRun?.id);
  let report = $derived(
    reportRunId === undefined ? null : await getCorrectReport({ projectId, runId: reportRunId })
  );
  let isActive = $derived(latestRun?.status === 'running');
  let starting = $state(false);
  let actionError = $state<string | null>(null);

  function refresh(): Promise<void> {
    return getCorrectOverview({ projectId }).refresh();
  }

  onMount(() => {
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  });

  async function handleRun(): Promise<void> {
    if (starting) return;
    starting = true;
    actionError = null;
    try {
      await runCorrect({ projectId });
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    }
    try {
      // After a failure also, because the run can have an error.
      await refresh();
    } catch (err) {
      actionError ??= extractRemoteErrorMessage(err);
    } finally {
      starting = false;
    }
  }

  function formatTime(iso: string): string {
    return new Date(iso).toLocaleString();
  }
</script>

<div class="flex h-full w-full min-w-0 flex-col gap-3 overflow-y-auto p-4">
  <section class="rounded-md border border-border" aria-label="Analysis runs">
    <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <h2 class="text-sm font-semibold text-foreground">Corrections</h2>
          {#if isActive}
            <span role="status" class="text-xs text-sky-700 dark:text-sky-400">Working...</span>
          {/if}
        </div>
        <p class="text-xs text-muted-foreground">
          Mistakes that repeat in the code reviews of this project, with a proposed prevention for
          each one.
        </p>
        <p class="text-xs text-muted-foreground">
          {#if latestRun}
            Last run: {latestRun.status}. Started {formatTime(latestRun.startedAt)}.
            {#if latestRun.finishedAt}
              Ended {formatTime(latestRun.finishedAt)}.
            {/if}
          {:else}
            There was no run yet.
          {/if}
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        {#if overview.reportRun && data.hasPrimaryWorkspace}
          <SessionChatButton
            target={{ projectId: data.projectId, correctReview: true }}
            chatExecutorOptions={data.chatExecutorOptions}
            variant="outline"
            buttonClass="h-auto px-2 py-1 text-xs"
            label="Review with agent"
            dialogTitle="Review the Report with an Agent"
          />
        {/if}
        <button
          type="button"
          onclick={handleRun}
          disabled={starting || isActive || !data.hasPrimaryWorkspace}
          class="rounded-md border border-border px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-gray-100 hover:text-foreground disabled:opacity-50 dark:hover:bg-gray-800"
        >
          {starting || isActive ? 'Running...' : 'Run now'}
        </button>
      </div>
    </div>
    {#if latestRun?.error}
      <p
        class="border-t border-border px-3 py-2 text-xs whitespace-pre-wrap text-red-700 dark:text-red-400"
      >
        {latestRun.error}
      </p>
    {/if}
    {#if actionError && actionError !== latestRun?.error}
      <p
        role="alert"
        class="border-t border-border px-3 py-2 text-xs whitespace-pre-wrap text-red-700 dark:text-red-400"
      >
        {actionError}
      </p>
    {/if}
    {#if !data.hasPrimaryWorkspace}
      <p class="border-t border-border px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
        This project has no primary workspace, so it cannot run the analysis here.
      </p>
    {/if}
    <div class="border-t border-border px-3 py-2">
      {#key projectId}
        <CorrectScheduleForm
          {projectId}
          refreshIntervalDays={overview.refreshIntervalDays}
          revision={overview.settingRevision}
          onsaved={() => void refresh()}
        />
      {/key}
    </div>
  </section>

  <section class="max-w-4xl" aria-label="Report">
    {#if overview.reportRun && report !== null}
      <p class="mb-2 text-xs text-muted-foreground">
        Report of the run from {formatTime(overview.reportRun.startedAt)}.
        {overview.reportRun.summary}
        {#if latestRun && latestRun.id !== overview.reportRun.id}
          The last run has no report{isActive ? ' yet' : ''}.
        {/if}
      </p>
      <!-- A proposal can have long lines in a code block. -->
      <MarkdownContent
        content={report}
        class="wrap-break-word [&_pre]:whitespace-pre-wrap [&_pre_code]:whitespace-pre-wrap"
        openExternalLinksInNewTab
      />
    {:else}
      <p class="text-sm text-muted-foreground">
        There is no report yet. Select "Run now" to analyze the review findings of the last 30 days.
      </p>
    {/if}
  </section>
</div>
