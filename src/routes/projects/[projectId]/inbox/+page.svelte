<script lang="ts">
  import { onMount, onDestroy, untrack } from 'svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { toast } from 'svelte-sonner';
  import Check from '@lucide/svelte/icons/check';
  import { Popover, PopoverContent, PopoverTrigger } from '$lib/components/ui/popover/index.js';
  import {
    getInboxItems,
    markInboxItemsRead,
    markAllInboxItemsRead,
    type EnrichedInboxItem,
  } from '$lib/remote/inbox.remote.js';
  import {
    startPrReviewGuide,
    startFixPrThreads,
    startFixThreads,
    startPrCiFix,
    startPrRebase,
    startCiFix,
  } from '$lib/remote/review_thread_actions.remote.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { formatRelativeTime } from '$lib/utils/time.js';
  import {
    getKindBadge,
    getActionButtonConfig,
    getEventCountLabel,
    formatAbsoluteTime,
  } from './inbox_page_state.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { BOARDFLOW_INBOX_THREAD_PARAM } from '$lib/stores/boardflow_notifications.js';
  import BoardflowInboxSection from '$lib/components/BoardflowInboxSection.svelte';
  import ScheduledTaskInboxSection from '$lib/components/ScheduledTaskInboxSection.svelte';

  const sessionManager = useSessionManager();

  let projectId = $derived(page.params.projectId ?? 'all');
  let showReadNotifications = $state(false);
  // A notification about a Boardflow thread opens this page with `?thread=<id>`.
  let focusBoardflowThreadId = $derived.by(() => {
    const id = Number(page.url.searchParams.get(BOARDFLOW_INBOX_THREAD_PARAM));
    return Number.isInteger(id) && id > 0 ? id : null;
  });

  /** Remove the thread from the URL, so that a later notification for it works again. */
  function clearFocusedThread(): void {
    const url = new URL(page.url);
    url.searchParams.delete(BOARDFLOW_INBOX_THREAD_PARAM);
    void goto(url, { replaceState: true, noScroll: true, keepFocus: true });
  }

  let inboxQuery = $derived(
    getInboxItems({
      projectId,
      ...(showReadNotifications ? { includeRead: true } : {}),
    })
  );
  let data = $derived(inboxQuery.current);
  let queryLoading = $derived(inboxQuery.loading);
  let queryError = $derived(inboxQuery.error);
  let items = $derived(data?.items ?? []);
  let unreadCount = $derived(data?.unreadCount ?? 0);
  let totalCount = $derived(data?.totalCount ?? 0);
  let showLoading = $derived(queryLoading && !data && !queryError);

  $effect(() => {
    const query = inboxQuery;
    // A new query loads itself. Refresh cached results when this view selects them.
    untrack(() => {
      if (query.current != null) void query.refresh().catch(() => {});
    });
  });

  // Per-row launch state keyed by item id
  let launchingIds = new SvelteSet<number>();
  let launchedIds = new SvelteMap<number, 'started' | 'already_running'>();
  let launchErrors = new SvelteMap<number, string>();
  let launchTimeouts = new Map<number, ReturnType<typeof setTimeout>>();

  onMount(() => {
    const unsubscribe = sessionManager.onEvent((eventName) => {
      if (eventName === 'inbox:updated') {
        void refreshQuery();
      }
    });

    const pollInterval = setInterval(() => {
      void refreshQuery();
    }, 60_000);

    return () => {
      unsubscribe();
      clearInterval(pollInterval);
    };
  });

  onDestroy(() => {
    for (const timeout of launchTimeouts.values()) {
      clearTimeout(timeout);
    }
  });

  async function refreshQuery(): Promise<void> {
    try {
      await inboxQuery.refresh();
    } catch {
      // Silently ignore refresh errors
    }
  }

  function clearLaunchState(id: number): void {
    const timeout = launchTimeouts.get(id);
    if (timeout) {
      clearTimeout(timeout);
      launchTimeouts.delete(id);
    }
    launchingIds.delete(id);
    launchedIds.delete(id);
    launchErrors.delete(id);
  }

  function setLaunchTimeout(id: number): void {
    const timeout = setTimeout(() => {
      clearLaunchState(id);
    }, 30_000);
    launchTimeouts.set(id, timeout);
  }

  function markItemRead(id: number): void {
    markInboxItemsRead({ ids: [id] }).catch((error: unknown) => {
      toast.error(`Failed to mark item as read: ${extractRemoteErrorMessage(error)}`);
    });
  }

  async function handleViewClick(item: EnrichedInboxItem): Promise<void> {
    markItemRead(item.id);
    if (item.viewHref) {
      if (item.viewHref.external) {
        window.open(item.viewHref.href, '_blank', 'noopener,noreferrer');
      } else {
        await goto(item.viewHref.href);
      }
    }
  }

  async function handleActionClick(event: MouseEvent, item: EnrichedInboxItem): Promise<void> {
    event.stopPropagation();
    const action = item.action;
    if (!action.type || action.projectId == null || action.prNumber == null) return;

    if (launchingIds.has(item.id) || launchedIds.has(item.id)) return;

    clearLaunchState(item.id);
    launchingIds.add(item.id);
    markItemRead(item.id);

    try {
      let result: { status: 'started' | 'already_running'; connectionId?: string };

      switch (action.type) {
        case 'review-guide':
          result = await startPrReviewGuide({
            projectId: action.projectId,
            prNumber: action.prNumber,
          });
          break;
        case 'pr-fix':
          if (action.planUuid) {
            result = await startFixThreads({ planUuid: action.planUuid });
          } else {
            result = await startFixPrThreads({
              projectId: action.projectId,
              prNumber: action.prNumber,
            });
          }
          break;
        case 'ci-fix':
          if (action.planUuid) {
            result = await startCiFix({ planUuid: action.planUuid });
          } else {
            result = await startPrCiFix({
              projectId: action.projectId,
              prNumber: action.prNumber,
            });
          }
          break;
        case 'pr-rebase':
          result = await startPrRebase({
            projectId: action.projectId,
            prNumber: action.prNumber,
          });
          break;
        default:
          return;
      }

      launchedIds.set(item.id, result.status);
      setLaunchTimeout(item.id);

      if (result.status === 'already_running' && result.connectionId) {
        await goto(`/projects/${action.projectId}/sessions/${result.connectionId}`);
      }
    } catch (err) {
      // Supersede any launched status recorded above so a rejected navigation
      // (e.g. goto failing after an already_running result) doesn't leave the
      // guard at the top of this function blocking Retry until the 30s timeout.
      const timeout = launchTimeouts.get(item.id);
      if (timeout) {
        clearTimeout(timeout);
        launchTimeouts.delete(item.id);
      }
      launchedIds.delete(item.id);
      launchErrors.set(item.id, extractRemoteErrorMessage(err));
    } finally {
      launchingIds.delete(item.id);
    }
  }

  function handleMarkAllRead(): void {
    markAllInboxItemsRead({ projectId }).catch((error: unknown) => {
      toast.error(`Failed to mark all as read: ${extractRemoteErrorMessage(error)}`);
    });
  }

  function handleMarkRead(event: MouseEvent, id: number): void {
    event.stopPropagation();
    markItemRead(id);
  }
</script>

<div class="h-full overflow-y-auto">
  <div class="mx-auto max-w-6xl px-4 py-4 md:px-6 md:py-6">
    <div class="mb-5 flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
      <div>
        <h1 class="text-xl font-semibold text-foreground">Inbox</h1>
        <p class="mt-1 text-sm text-muted-foreground">
          Recent notifications from your pull requests and reviews
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <label class="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            class="size-4 rounded border-border accent-primary"
            bind:checked={showReadNotifications}
          />
          Show read notifications
        </label>
        <span class="text-sm text-muted-foreground tabular-nums">
          {unreadCount} unread · {totalCount} total
        </span>
        {#if unreadCount > 0}
          <button
            type="button"
            class="rounded-md border border-border px-3 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-muted"
            onclick={handleMarkAllRead}
          >
            Mark all read
          </button>
        {/if}
      </div>
    </div>

    <BoardflowInboxSection
      {projectId}
      focusThreadId={focusBoardflowThreadId}
      onFocused={clearFocusedThread}
    />

    {#key projectId}
      <ScheduledTaskInboxSection {projectId} />
    {/key}

    {#if showLoading}
      <div class="rounded-lg border border-dashed border-border px-6 py-10 text-center">
        <p class="text-sm text-muted-foreground">Loading inbox...</p>
      </div>
    {:else if queryError && !data}
      <div class="rounded-lg border border-dashed border-border px-6 py-10 text-center">
        <p class="text-sm text-red-600 dark:text-red-400">
          Failed to load inbox: {extractRemoteErrorMessage(queryError)}
        </p>
        <button
          type="button"
          class="mt-3 rounded-md border border-border px-3 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-muted"
          onclick={() => refreshQuery()}
        >
          Retry
        </button>
      </div>
    {:else}
      {#if queryError && data}
        <div
          class="mb-4 flex items-center justify-between rounded-lg border border-red-300 bg-red-50 px-4 py-3 dark:border-red-800 dark:bg-red-950/30"
          role="alert"
        >
          <p class="text-sm text-red-700 dark:text-red-300">
            Failed to refresh inbox: {extractRemoteErrorMessage(queryError)}
          </p>
          <button
            type="button"
            class="shrink-0 rounded-md border border-red-300 bg-white px-3 py-1 text-sm font-medium text-red-700 transition-colors hover:bg-red-50 dark:border-red-700 dark:bg-red-900/50 dark:text-red-300 dark:hover:bg-red-900"
            onclick={() => refreshQuery()}
          >
            Retry
          </button>
        </div>
      {/if}
      {#if items.length > 0}
        <div class="overflow-hidden rounded-lg border border-border">
          <!-- On small screens each row is a stacked block: type and time, notification, actions. -->
          <table class="w-full border-collapse text-sm max-lg:block">
            <thead
              class="bg-muted/50 text-xs tracking-wide text-muted-foreground uppercase max-lg:hidden"
            >
              <tr>
                <th class="px-4 py-2 text-left font-semibold">Type</th>
                <th class="px-4 py-2 text-left font-semibold">Notification</th>
                <th class="px-4 py-2 text-left font-semibold">Time</th>
                <th class="px-4 py-2 text-right font-semibold">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border max-lg:block">
              {#each items as item (item.id)}
                {@const badge = getKindBadge(item.kind)}
                {@const title = item.pr_title ?? item.pr_url ?? badge.label}
                {@const actionConfig = getActionButtonConfig(item)}
                {@const eventCount = getEventCountLabel(item)}
                {@const isUnread = !item.read_at}
                {@const isLaunching = launchingIds.has(item.id)}
                {@const launchStatus = launchedIds.get(item.id)}
                {@const hasLaunchError = launchErrors.has(item.id)}
                {@const launchError = launchErrors.get(item.id)}
                <tr
                  class={[
                    'transition-colors hover:bg-muted/40',
                    'max-lg:flex max-lg:flex-wrap max-lg:items-center max-lg:justify-between max-lg:gap-2 max-lg:px-4 max-lg:py-3',
                    isUnread ? 'bg-blue-50/50 dark:bg-blue-950/20' : '',
                  ]}
                >
                  <td class="max-lg:order-1 lg:px-4 lg:py-3">
                    <span
                      class={[
                        'inline-block rounded px-2 py-0.5 text-xs font-medium whitespace-nowrap',
                        badge.colorClasses,
                      ]}
                    >
                      {badge.label}
                    </span>
                  </td>

                  <td class="max-lg:order-3 max-lg:w-full lg:max-w-md lg:px-4 lg:py-3">
                    <div class="flex items-center gap-2">
                      {#if isUnread}
                        <span
                          class="size-2 shrink-0 rounded-full bg-blue-500 dark:bg-blue-400"
                          role="img"
                          aria-label="Unread"
                        ></span>
                      {/if}
                      <div class="min-w-0">
                        <span
                          class={[
                            'block truncate',
                            isUnread ? 'font-semibold text-foreground' : 'text-foreground',
                          ]}
                          {title}
                        >
                          {title}
                        </span>
                        <span class="mt-0.5 block truncate text-xs text-muted-foreground">
                          {[item.repo, item.actor].filter(Boolean).join(' · ')}
                          {#if eventCount}
                            <span class="ml-1">· {eventCount}</span>
                          {/if}
                          {#if item.summary}
                            <span class="ml-1">· {item.summary}</span>
                          {/if}
                        </span>
                      </div>
                    </div>
                  </td>

                  <td class="text-muted-foreground max-lg:order-2 lg:px-4 lg:py-3">
                    <Popover>
                      <PopoverTrigger
                        openOnHover
                        openDelay={150}
                        closeDelay={100}
                        class="cursor-default underline decoration-dotted underline-offset-2"
                      >
                        {formatRelativeTime(item.last_event_at)}
                      </PopoverTrigger>
                      <PopoverContent align="start" class="w-72 text-xs">
                        <dl class="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1">
                          <dt class="text-muted-foreground">First event</dt>
                          <dd class="text-foreground">
                            {formatAbsoluteTime(item.first_event_at)}
                          </dd>
                          <dt class="text-muted-foreground">Latest event</dt>
                          <dd class="text-foreground">
                            {formatAbsoluteTime(item.last_event_at)}
                          </dd>
                        </dl>
                      </PopoverContent>
                    </Popover>
                  </td>

                  <td class="max-lg:order-4 max-lg:w-full lg:px-4 lg:py-3">
                    <div class="flex items-center justify-end gap-2 max-lg:flex-wrap">
                      {#if item.viewHref}
                        {#if item.viewHref.external}
                          <a
                            href={item.viewHref.href}
                            target="_blank"
                            rel="noopener noreferrer"
                            class="text-sm font-medium text-primary hover:underline"
                            onclick={() => markItemRead(item.id)}
                          >
                            View ↗
                          </a>
                        {:else}
                          <button
                            type="button"
                            class="text-sm font-medium text-primary hover:underline"
                            onclick={() => handleViewClick(item)}
                          >
                            View
                          </button>
                        {/if}
                      {/if}

                      {#if actionConfig}
                        {#if actionConfig.type === 'external-link'}
                          {#if !item.viewHref?.external}
                            <a
                              href={item.pr_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              class="text-sm font-medium text-primary hover:underline"
                              onclick={() => markItemRead(item.id)}
                            >
                              {actionConfig.label} ↗
                            </a>
                          {/if}
                        {:else if actionConfig.type === 'launch'}
                          {#if hasLaunchError}
                            <span
                              class="min-w-0 text-xs wrap-anywhere text-red-600 lg:shrink-0 dark:text-red-400"
                              role="alert"
                            >
                              {launchError}
                            </span>
                            <button
                              type="button"
                              class="shrink-0 rounded bg-red-600 px-2 py-0.5 text-xs font-medium text-white transition-colors hover:bg-red-700 dark:bg-red-700 dark:hover:bg-red-600"
                              onclick={(e) => handleActionClick(e, item)}
                            >
                              Retry
                            </button>
                          {:else if launchStatus === 'already_running'}
                            <span class="shrink-0 text-xs text-muted-foreground">
                              Already running
                            </span>
                          {:else if launchStatus === 'started'}
                            <span class="shrink-0 text-xs text-green-600 dark:text-green-400">
                              Started
                            </span>
                          {:else}
                            <button
                              type="button"
                              class="shrink-0 rounded bg-blue-600 px-2 py-0.5 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-700 dark:hover:bg-blue-600"
                              disabled={isLaunching}
                              onclick={(e) => handleActionClick(e, item)}
                            >
                              {isLaunching ? 'Starting...' : actionConfig.label}
                            </button>
                          {/if}
                        {/if}
                      {/if}

                      <button
                        type="button"
                        class="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        onclick={(e) => handleMarkRead(e, item.id)}
                        aria-label="Mark notification as read"
                        title="Mark as read"
                      >
                        <Check class="size-4" />
                      </button>
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <div class="rounded-lg border border-dashed border-border px-6 py-10 text-center">
          <p class="text-sm text-muted-foreground">No inbox notifications.</p>
        </div>
      {/if}
    {/if}
  </div>
</div>
