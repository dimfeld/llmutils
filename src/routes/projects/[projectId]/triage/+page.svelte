<script lang="ts">
  import { onMount } from 'svelte';
  import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import SessionChatButton from '$lib/components/SessionChatButton.svelte';
  import TriageSettingsPanel from '$lib/components/TriageSettingsPanel.svelte';
  import TriageStartDialog from '$lib/components/TriageStartDialog.svelte';
  import {
    getTriageBotOverview,
    ignoreTriageItem,
    runTriageBot,
    deferTriageItem,
    undeferTriageItem,
    unignoreTriageItem,
    type TriageCandidateSummary,
    type TriageDeferredSummary,
  } from '$lib/remote/triage_bot.remote.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { buildTriageItemChatPrompt } from '$lib/utils/triage_item_chat.js';
  import type { PageProps } from './$types';

  const POLL_MS = 10_000;

  let { data }: PageProps = $props();
  let projectId = $derived(Number(data.projectId));

  let overview = $derived(await getTriageBotOverview({ projectId }));
  let refreshing = $state(false);
  let actionError = $state<string | null>(null);
  type TriageItemSummary = TriageCandidateSummary | TriageDeferredSummary;
  let startItem = $state<TriageItemSummary | null>(null);
  let showSettings = $state(false);

  let noSources = $derived(!Object.values(overview.setting.sources).some(Boolean));

  onMount(() => {
    const timer = setInterval(() => {
      void getTriageBotOverview({ projectId }).refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  });

  async function handleRefresh(): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    actionError = null;
    try {
      await runTriageBot({ projectId });
      await getTriageBotOverview({ projectId }).refresh();
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    } finally {
      refreshing = false;
    }
  }

  async function handleDefer(item: TriageItemSummary): Promise<void> {
    const note = prompt(
      `Defer "${item.title}"? It stays at the bottom of this page until you start it or ignore it.\n\nOptional note:`
    );
    if (note === null) return;
    actionError = null;
    try {
      await deferTriageItem({
        projectId,
        source: item.source,
        itemKey: item.itemKey,
        url: item.url,
        title: item.title,
        note,
      });
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    }
  }

  async function handleUndefer(item: TriageItemSummary): Promise<void> {
    actionError = null;
    try {
      await undeferTriageItem({ projectId, source: item.source, itemKey: item.itemKey });
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    }
  }

  async function handleIgnore(
    candidate: TriageCandidateSummary | TriageDeferredSummary
  ): Promise<void> {
    const note = prompt(
      `Ignore "${candidate.title}" for the triage bot? This does not change the issue.\n\nOptional note for the bot (why):`
    );
    if (note === null) return;
    actionError = null;
    try {
      await ignoreTriageItem({
        projectId,
        source: candidate.source,
        itemKey: candidate.itemKey,
        url: candidate.url,
        title: candidate.title,
        note,
      });
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    }
  }

  async function handleUnignore(source: TriageCandidateSummary['source'], itemKey: string) {
    actionError = null;
    try {
      await unignoreTriageItem({ projectId, source, itemKey });
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    }
  }

  /** The page of a tim plan item. Its item key is the plan UUID. */
  function planHref(item: { source: string; itemKey: string }): string | null {
    return item.source === 'tim'
      ? `/projects/${data.projectId}/plans/${encodeURIComponent(item.itemKey)}`
      : null;
  }

  function formatTime(iso: string | null): string {
    if (!iso) return '';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
  }

  function detailText(details: Record<string, unknown>, key: string): string | null {
    const value = details[key];
    return typeof value === 'string' && value ? value : null;
  }

  function detailList(details: Record<string, unknown>, key: string): string[] {
    const value = details[key];
    return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
  }

  const sourceBadges = {
    tim: 'bg-violet-100 text-violet-800 dark:bg-violet-900/30 dark:text-violet-300',
    github: 'bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-200',
    linear: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/30 dark:text-indigo-300',
    boardflow: 'bg-teal-100 text-teal-800 dark:bg-teal-900/30 dark:text-teal-300',
  };
  const sourceNames = { tim: 'Plan', github: 'GitHub', linear: 'Linear', boardflow: 'Boardflow' };
</script>

{#snippet itemRow(item: TriageCandidateSummary | TriageDeferredSummary, deferred: boolean)}
  {@const labels = detailList(item.details, 'labels')}
  {@const assignees = detailList(item.details, 'assignees')}
  {@const planLink = planHref(item)}
  <li class="rounded-md border border-border px-3 py-2">
    <div class="flex flex-wrap items-start justify-between gap-2">
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-2">
          <span class="rounded px-1.5 py-0.5 text-[11px] font-medium {sourceBadges[item.source]}">
            {sourceNames[item.source]}
          </span>
          <span class="font-mono text-xs text-muted-foreground">
            {detailText(item.details, 'label') ?? item.itemKey}
          </span>
          {#if planLink}
            <a href={planLink} class="text-sm font-medium text-foreground hover:underline">
              {item.title}
            </a>
          {:else if item.url}
            <a
              href={item.url}
              target="_blank"
              rel="noreferrer"
              class="text-sm font-medium text-foreground hover:underline"
            >
              {item.title}
            </a>
          {:else}
            <span class="text-sm font-medium text-foreground">{item.title}</span>
          {/if}
          {#if item.details.assignedToMe === true}
            <span
              class="rounded-full bg-green-100 px-2 py-0.5 text-[11px] text-green-800 dark:bg-green-900/30 dark:text-green-300"
            >
              Assigned to you
            </span>
          {/if}
        </div>
        {#if item.reason}
          <p class="mt-1 text-xs text-foreground">{item.reason}</p>
        {/if}
        {#if 'note' in item && item.note}
          <p class="mt-1 text-xs text-muted-foreground">Note: {item.note}</p>
        {/if}
        <p class="mt-1 text-[11px] text-muted-foreground">
          {#if detailText(item.details, 'createdAt')}
            Created {formatTime(detailText(item.details, 'createdAt'))}
          {/if}
          {#if detailText(item.details, 'priority')}
            · Priority {detailText(item.details, 'priority')}
          {/if}
          {#if assignees.length > 0}
            · {assignees.join(', ')}
          {/if}
          {#if labels.length > 0}
            · {labels.join(', ')}
          {/if}
        </p>
      </div>
      <div class="flex gap-2">
        <button
          type="button"
          onclick={() => (startItem = item)}
          class="rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground"
        >
          Start...
        </button>
        {#if planLink}
          <a
            href={planLink}
            class="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            <FileTextIcon class="size-3" aria-hidden="true" />
            Open plan
          </a>
        {:else if item.url}
          <a
            href={item.url}
            target="_blank"
            rel="noreferrer"
            class="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            <ExternalLinkIcon class="size-3" aria-hidden="true" />
            Open in {sourceNames[item.source]}
          </a>
        {/if}
        {#if data.hasPrimaryWorkspace}
          <SessionChatButton
            target={{ projectId: data.projectId, projectChat: true, trunk: true }}
            chatExecutorOptions={data.chatExecutorOptions}
            chatPrompts={data.chatPrompts}
            variant="outline"
            buttonClass="h-auto px-2 py-1 text-xs"
            label="Ask agent..."
            dialogTitle={`Ask an agent about ${detailText(item.details, 'label') ?? item.title}`}
            buildInitialPrompt={(request) => buildTriageItemChatPrompt(item, request)}
          />
        {/if}
        {#if deferred}
          <button
            type="button"
            onclick={() => handleUndefer(item)}
            title="Let the bot recommend this item again"
            class="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
          >
            Undefer
          </button>
        {:else}
          <button
            type="button"
            onclick={() => handleDefer(item)}
            title="Keep this item at the bottom of the page for later"
            class="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
          >
            Defer
          </button>
        {/if}
        <button
          type="button"
          onclick={() => handleIgnore(item)}
          class="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
        >
          Ignore
        </button>
      </div>
    </div>
  </li>
{/snippet}

<div class="flex h-full flex-col gap-3 overflow-y-auto p-4">
  <section class="rounded-md border border-border" aria-label="Triage bot">
    <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <h2 class="text-sm font-semibold text-foreground">Triage Bot</h2>
          {#if overview.activeRun}
            <span class="text-xs text-sky-700 dark:text-sky-400">Working...</span>
          {/if}
        </div>
        <p class="text-xs text-muted-foreground">
          {#if overview.latestRun}
            Last run {formatTime(overview.latestRun.startedAt)} ({overview.latestRun.status}).
          {:else}
            The bot has not run yet.
          {/if}
          {#if overview.setting.refreshIntervalHours}
            Runs every {overview.setting.refreshIntervalHours} hours.
          {/if}
        </p>
      </div>
      <div class="flex gap-2">
        <button
          type="button"
          onclick={() => (showSettings = !showSettings)}
          class="rounded-md border border-border px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
        >
          {showSettings ? 'Hide Settings' : 'Settings'}
        </button>
        <button
          type="button"
          onclick={handleRefresh}
          disabled={refreshing || overview.activeRun !== null || noSources}
          class="rounded-md border border-border px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-gray-100 hover:text-foreground disabled:opacity-50 dark:hover:bg-gray-800"
        >
          {refreshing || overview.activeRun ? 'Running...' : 'Find Work'}
        </button>
      </div>
    </div>
    {#if overview.latestRun?.summary}
      <p class="border-t border-border px-3 py-2 text-xs whitespace-pre-wrap text-foreground">
        {overview.latestRun.summary}
      </p>
    {/if}
    {#if overview.latestRun?.error}
      <p class="border-t border-border px-3 py-2 text-xs text-red-700 dark:text-red-400">
        {overview.latestRun.error}
      </p>
    {/if}
    {#if noSources}
      <p class="border-t border-border px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
        Turn on at least one source in the settings.
      </p>
    {/if}
    {#if actionError}
      <p class="border-t border-border px-3 py-2 text-xs text-red-700 dark:text-red-400">
        {actionError}
      </p>
    {/if}
  </section>

  {#if showSettings}
    <TriageSettingsPanel
      {projectId}
      setting={overview.setting}
      revision={overview.settingRevision}
      onsaved={() => void getTriageBotOverview({ projectId }).refresh()}
    />
  {/if}

  <section aria-label="Recommended work">
    <h3 class="mb-2 text-sm font-semibold text-foreground">Recommended</h3>
    {#if overview.candidates.length === 0}
      <p class="text-sm text-muted-foreground">
        No recommendations. Click "Find Work" to run the bot.
      </p>
    {:else}
      <ol class="flex flex-col gap-2">
        {#each overview.candidates as candidate (`${candidate.source}:${candidate.itemKey}`)}
          {@render itemRow(candidate, false)}
        {/each}
      </ol>
    {/if}
  </section>

  {#if overview.deferred.length > 0}
    <details class="rounded-md border border-border" open>
      <summary
        class="cursor-pointer px-3 py-1.5 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
      >
        Deferred ({overview.deferred.length})
      </summary>
      <ol class="flex flex-col gap-2 border-t border-border p-2">
        {#each overview.deferred as item (`${item.source}:${item.itemKey}`)}
          {@render itemRow(item, true)}
        {/each}
      </ol>
    </details>
  {/if}

  {#if overview.ignored.length > 0}
    <details class="rounded-md border border-border">
      <summary
        class="cursor-pointer px-3 py-1.5 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
      >
        Ignored by the bot ({overview.ignored.length})
      </summary>
      <ul class="flex flex-col divide-y divide-border border-t border-border">
        {#each overview.ignored as item (`${item.source}:${item.itemKey}`)}
          <li class="flex items-center justify-between gap-2 px-3 py-1.5 text-xs">
            <div class="min-w-0">
              <span class="text-muted-foreground">{sourceNames[item.source]}</span>
              {#if planHref(item)}
                <a href={planHref(item)} class="hover:underline">
                  {item.title ?? item.itemKey}
                </a>
              {:else if item.url}
                <a href={item.url} target="_blank" rel="noreferrer" class="hover:underline">
                  {item.title ?? item.itemKey}
                </a>
              {:else}
                {item.title ?? item.itemKey}
              {/if}
              {#if item.note}
                <span class="text-muted-foreground">— {item.note}</span>
              {/if}
            </div>
            <button
              type="button"
              onclick={() => handleUnignore(item.source, item.itemKey)}
              class="rounded-md border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
            >
              Unignore
            </button>
          </li>
        {/each}
      </ul>
    </details>
  {/if}
</div>

<TriageStartDialog
  {projectId}
  item={startItem}
  onclose={() => (startItem = null)}
  onstarted={() => {
    startItem = null;
  }}
/>
