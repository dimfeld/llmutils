<script lang="ts">
  import { onMount } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { toast } from 'svelte-sonner';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
  import type { PrFixMode } from '$tim/commands/pr_fix_items.js';
  import ActiveSessionLink from '$lib/components/ActiveSessionLink.svelte';
  import PrDecisionsSection from '$lib/components/PrDecisionsSection.svelte';
  import PrMergedBadge from '$lib/components/PrMergedBadge.svelte';
  import ShepherdBotActivity from '$lib/components/ShepherdBotActivity.svelte';
  import ShepherdBotPanel from '$lib/components/ShepherdBotPanel.svelte';
  import ShepherdPrRow from '$lib/components/ShepherdPrRow.svelte';
  import StackMergeDialog from '$lib/components/StackMergeDialog.svelte';
  import { removePrStackFromShepherdBot } from '$lib/remote/pr_shepherd.remote.js';
  import { startFixPrThreads } from '$lib/remote/review_thread_actions.remote.js';
  import { findActiveStackSession } from '$lib/utils/pr_decide_target.js';
  import { getShepherdPrs, refreshProjectPrs } from '$lib/remote/project_prs.remote.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { isPrFixSessionChange } from '$lib/utils/pr_fix_events.js';
  import { shouldRefreshProjectPrs } from '$lib/utils/pr_update_events.js';
  import { buildShepherdList, groupPrsByMergedDay } from '$lib/utils/pr_shepherd.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import type { ShepherdOpenPr } from '$lib/remote/project_prs.remote.js';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const sessionManager = useSessionManager();

  let projectId = $derived(data.projectId);
  let isAllProjects = $derived(projectId === 'all');
  let prData = $derived(await getShepherdPrs({ projectId }));
  let shepherdList = $derived(buildShepherdList(prData.authored));
  let mergedDays = $derived(groupPrsByMergedDay(prData.recentlyMerged));
  let mergedCount = $derived(mergedDays.reduce((count, day) => count + day.prs.length, 0));
  let watchedCount = $derived(
    shepherdList.groups.reduce(
      (count, group) => count + group.filter((entry) => entry.pr.shepherd).length,
      0
    )
  );
  let projectNamesById = $derived.by(() => {
    if (!isAllProjects) return {} as Record<number, string>;
    const map: Record<number, string> = {};
    for (const project of data.projects) {
      map[project.id] = project.displayName;
    }
    return map;
  });

  let refreshing = $state(false);
  let refreshError = $state<string | null>(null);
  let removingStackUrl = $state<string | null>(null);

  const startingStacks = new SvelteSet<string>();

  async function handleFixStack(rootPr: ShepherdOpenPr, mode: PrFixMode): Promise<void> {
    const prUrl = rootPr.status.pr_url;
    if (startingStacks.has(prUrl)) return;
    startingStacks.add(prUrl);
    try {
      const result = await startFixPrThreads({
        projectId: rootPr.projectId,
        prNumber: rootPr.status.pr_number,
        stack: true,
        mode,
      });
      if (result.status === 'started') {
        toast.success(`Started an ${mode} stack review fix`);
      } else {
        toast.info('A session is already running in this stack');
      }
    } catch (err) {
      toast.error(extractRemoteErrorMessage(err));
    } finally {
      startingStacks.delete(prUrl);
    }
  }

  async function handleRemoveStackFromBot(rootPr: ShepherdOpenPr): Promise<void> {
    if (removingStackUrl) return;
    removingStackUrl = rootPr.status.pr_url;
    refreshError = null;
    try {
      await removePrStackFromShepherdBot({
        projectId: rootPr.projectId,
        prNumber: rootPr.status.pr_number,
      });
    } catch (err) {
      refreshError = extractRemoteErrorMessage(err);
    } finally {
      removingStackUrl = null;
    }
  }

  async function handleRefresh(): Promise<void> {
    refreshing = true;
    refreshError = null;
    try {
      const result = await refreshProjectPrs({ projectId });
      refreshError = result.error ?? null;
      await getShepherdPrs({ projectId }).refresh();
    } catch (err) {
      refreshError = extractRemoteErrorMessage(err);
    } finally {
      refreshing = false;
    }
  }

  onMount(() => {
    return sessionManager.onEvent((eventName, event) => {
      // A fix session changes the number of open decisions of a prepared draft.
      if (
        (eventName === 'pr:updated' && shouldRefreshProjectPrs(event, projectId)) ||
        isPrFixSessionChange(eventName, event)
      ) {
        getShepherdPrs({ projectId }).refresh();
      }
    });
  });
</script>

<div class="h-full overflow-y-auto">
  <!--
    Large screens show two columns below the header: the bot panel, the bot activity and the PR
    lists on the left, and the decisions on the right. On small screens, the decisions come first.
  -->
  <div
    class="mx-auto max-w-5xl px-4 py-4 md:px-6 lg:grid lg:max-w-7xl lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)] lg:items-start lg:gap-x-4"
  >
    <div class="space-y-2 lg:col-span-2">
      <div class="flex items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-semibold text-foreground">PR Shepherd</h1>
          <p class="text-xs text-muted-foreground">
            {watchedCount} watched PR{watchedCount === 1 ? '' : 's'}. Your PRs are added when they
            become ready for review. Drafts are added when their preparation starts.
          </p>
        </div>
        <button
          type="button"
          onclick={handleRefresh}
          disabled={refreshing}
          class="rounded px-2 py-1 text-xs text-muted-foreground hover:bg-gray-100 hover:text-foreground disabled:opacity-50 dark:hover:bg-gray-800"
        >
          {refreshing ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      {#if refreshError}
        <p class="text-xs text-amber-600 dark:text-amber-400">{refreshError}</p>
      {/if}
    </div>

    <aside class="mt-4 lg:col-start-2 lg:row-start-2">
      <PrDecisionsSection
        {projectId}
        {projectNamesById}
        emptyMessage="No review items need your decision."
      />
    </aside>

    <div class="mt-4 space-y-4 lg:col-start-1 lg:row-start-2">
      {#if !isAllProjects}
        <ShepherdBotPanel projectId={Number(projectId)} />
        <ShepherdBotActivity projectId={Number(projectId)} />
      {/if}

      {#if shepherdList.groups.length === 0}
        <div
          class="rounded-md border border-dashed border-border p-6 text-center text-sm text-muted-foreground"
        >
          No PRs are in the shepherd list. Add one with "Watch" below or from the PR page.
        </div>
      {:else}
        <div class="space-y-3">
          {#each shepherdList.groups as group (group[0].pr.status.pr_url)}
            <section class="rounded-md border border-border">
              {#if group.length > 1}
                <div
                  class="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5"
                >
                  <h2
                    class="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase"
                  >
                    Stack · {group.length} PRs
                  </h2>
                  <div class="flex items-center gap-1">
                    {#if data.tokenConfigured}
                      {@const busy = findActiveStackSession(
                        { stackPrUrls: group.map(({ pr }) => pr.status.pr_url) },
                        (url, commands) => sessionManager.hasActiveSessionForPr(url, commands)
                      )}
                      {#if busy?.connectionId}
                        <ActiveSessionLink
                          projectId={String(group[0].pr.projectId)}
                          connectionId={busy.connectionId}
                          class="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
                        />
                      {:else if group.some( ({ pr }) => pr.evaluation.attention.some(({ kind }) => kind === 'unresolved_threads' || kind === 'changes_requested') )}
                        {@const starting = startingStacks.has(group[0].pr.status.pr_url)}
                        <DropdownMenu.Root>
                          <DropdownMenu.Trigger disabled={starting || !!busy}>
                            {#snippet child({ props })}
                              <button
                                {...props}
                                type="button"
                                class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-gray-100 hover:text-foreground disabled:opacity-50 dark:hover:bg-gray-800"
                                title={busy
                                  ? 'A session is running in this stack'
                                  : 'Fix review feedback across the stack'}
                              >
                                {starting ? 'Starting…' : 'Fix stack'}
                                <ChevronDown class="size-3" />
                              </button>
                            {/snippet}
                          </DropdownMenu.Trigger>
                          <DropdownMenu.Content align="end" sideOffset={4}>
                            <DropdownMenu.Item
                              onclick={() => handleFixStack(group[0].pr, 'interactive')}
                            >
                              Interactive
                            </DropdownMenu.Item>
                            <DropdownMenu.Item
                              onclick={() => handleFixStack(group[0].pr, 'unattended')}
                            >
                              Unattended
                            </DropdownMenu.Item>
                          </DropdownMenu.Content>
                        </DropdownMenu.Root>
                      {/if}
                      <StackMergeDialog
                        projectId={group[0].pr.projectId}
                        prNumbers={group.map((entry) => entry.pr.status.pr_number)}
                      />
                    {/if}
                    {#if group.some((entry) => entry.pr.shepherd?.botEnabled)}
                      <button
                        type="button"
                        onclick={() => handleRemoveStackFromBot(group[0].pr)}
                        disabled={removingStackUrl !== null}
                        class="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-gray-100 hover:text-foreground disabled:opacity-50 dark:hover:bg-gray-800"
                      >
                        {removingStackUrl === group[0].pr.status.pr_url
                          ? 'Removing...'
                          : 'Remove Stack from Bot'}
                      </button>
                    {/if}
                  </div>
                </div>
              {/if}
              <ul class="divide-y divide-border">
                {#each group as entry (entry.pr.status.pr_url)}
                  <ShepherdPrRow
                    pr={entry.pr}
                    depth={entry.depth}
                    projectName={isAllProjects
                      ? (projectNamesById[entry.pr.projectId] ?? null)
                      : null}
                    prFixExecutorOptions={data.prFixExecutorOptions}
                    inStack={group.length > 1}
                  />
                {/each}
              </ul>
            </section>
          {/each}
        </div>
      {/if}

      {#if shepherdList.unwatched.length > 0}
        <details class="rounded-md border border-border">
          <summary
            class="cursor-pointer px-3 py-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
          >
            Your other open PRs ({shepherdList.unwatched.length})
          </summary>
          <ul class="divide-y divide-border border-t border-border">
            {#each shepherdList.unwatched as pr (pr.status.pr_url)}
              <ShepherdPrRow
                {pr}
                projectName={isAllProjects ? (projectNamesById[pr.projectId] ?? null) : null}
                prFixExecutorOptions={data.prFixExecutorOptions}
              />
            {/each}
          </ul>
        </details>
      {/if}

      {#if mergedCount > 0}
        <details class="rounded-md border border-border">
          <summary
            class="cursor-pointer px-3 py-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
          >
            Recently merged ({mergedCount})
          </summary>
          <div class="border-t border-border">
            {#each mergedDays as day (day.key)}
              <section>
                <h2
                  class="border-b border-border bg-gray-50 px-3 py-1 text-[11px] font-semibold text-muted-foreground dark:bg-gray-900/40"
                >
                  {day.label}
                </h2>
                <ul class="divide-y divide-border border-b border-border last:border-b-0">
                  {#each day.prs as pr (pr.status.pr_url)}
                    <li class="flex min-w-0 items-center gap-2 px-3 py-2">
                      {#if pr.status.merged_at}
                        <PrMergedBadge mergedAt={pr.status.merged_at} compact />
                      {/if}
                      <a
                        href="/projects/{pr.projectId}/prs/{pr.status.pr_number}"
                        class="min-w-0 flex-1 truncate text-sm text-foreground hover:underline"
                      >
                        <span class="text-muted-foreground">#{pr.status.pr_number}</span>
                        {pr.status.title ?? 'Untitled'}
                      </a>
                      {#if isAllProjects && projectNamesById[pr.projectId]}
                        <span class="shrink-0 text-xs text-muted-foreground">
                          {projectNamesById[pr.projectId]}
                        </span>
                      {/if}
                      <a
                        href={pr.status.pr_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="shrink-0 rounded-md border border-border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
                        aria-label={`View PR #${pr.status.pr_number} in GitHub`}
                      >
                        View in GitHub
                      </a>
                    </li>
                  {/each}
                </ul>
              </section>
            {/each}
          </div>
        </details>
      {/if}
    </div>
  </div>
</div>
