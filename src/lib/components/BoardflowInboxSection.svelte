<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { toast } from 'svelte-sonner';
  import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
  import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
  import {
    acknowledgeBoardflowInboxItems,
    getBoardflowInbox,
    getBoardflowInboxChatOptions,
    markBoardflowInboxPrepSeen,
    markBoardflowInboxSeen,
    prepareBoardflowInboxThread,
    recordBoardflowInboxChat,
    refreshBoardflowInbox,
    reopenBoardflowInboxItems,
    sendBoardflowInboxReply,
    snoozeBoardflowInbox,
    type BoardflowInboxThreadView,
  } from '$lib/remote/boardflow_inbox.remote.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { formatRelativeTime } from '$lib/utils/time.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { buildBoardflowInboxChatPrompt } from '$lib/utils/boardflow_inbox_chat.js';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
  import { Textarea } from '$lib/components/ui/textarea/index.js';
  import BoardflowPullRequestStatusBadges from './BoardflowPullRequestStatusBadges.svelte';
  import MarkdownContent from './MarkdownContent.svelte';
  import SessionChatButton from './SessionChatButton.svelte';
  import TriageStartDialog from './TriageStartDialog.svelte';
  import { BoardflowReplyDrafts } from './boardflow_inbox_drafts.svelte.js';
  import {
    BOARDFLOW_INBOX_GROUP_LABELS,
    BOARDFLOW_INBOX_GROUPS,
    BOARDFLOW_KIND_CLASSES,
    BOARDFLOW_KIND_LABELS,
    describeBoardflowInboxItem,
    describeBoardflowReplyTarget,
    formatBoardflowIssueStatus,
    formatBoardflowSnoozeTime,
    getBoardflowSnoozeOptions,
    describeBoardflowPrepStatus,
    hasNewBoardflowPreparation,
    isLongBoardflowMessage,
    stableBoardflowInboxGroup,
    toBoardflowPreparation,
    type BoardflowInboxGroup,
    type BoardflowPreparation,
  } from './boardflow_inbox_view.js';

  let {
    projectId,
    focusThreadId = null,
    onFocused = undefined,
  }: {
    projectId: string;
    /** A thread to scroll to and highlight, for example from a notification. */
    focusThreadId?: number | null;
    /** Called after the section handled `focusThreadId`. */
    onFocused?: () => void;
  } = $props();

  const UNDO_TOAST_MS = 10_000;

  const sessionManager = useSessionManager();

  let inboxQuery = $derived(getBoardflowInbox({ projectId }));
  let data = $derived(inboxQuery.current);
  let threads = $derived(data?.threads ?? []);
  let chatOptionsQuery = $derived(
    data?.visible && data.handlingProjectId
      ? getBoardflowInboxChatOptions({ handlingProjectId: data.handlingProjectId })
      : null
  );
  let chatOptions = $derived(chatOptionsQuery?.current);

  /** Threads that had unseen items when they first appeared on this page. */
  let highlighted = new SvelteSet<number>();
  /** What the user typed for each thread. It stays after a reload. */
  const drafts = new BoardflowReplyDrafts(typeof window === 'undefined' ? null : localStorage);
  /** What the user wants in the next draft of each thread. */
  let instructions = new SvelteMap<number, string>();
  /** The part of the inbox that shows each thread during this visit. */
  let shownGroups = new SvelteMap<number, BoardflowInboxGroup>();
  /** The collapsed part is open. */
  let updatesOpen = $state(false);
  let snoozedOpen = $state(false);
  /** The thread that the user jumped to. */
  let focusedId = $state<number | null>(null);
  let acknowledgingAll = $state(false);
  /**
   * The agent results that each thread shows. A thread starts with the results that it has when
   * it first appears. Later results wait until the user loads them, so that the text and the
   * layout do not change while the user types.
   */
  let loadedPreparations = new SvelteMap<number, BoardflowPreparation>();
  /** Threads where the user loaded a suggested reply, but had already typed their own. */
  let offeredSuggestions = new SvelteSet<number>();
  let busy = new SvelteSet<number>();
  /** Items whose full message text is shown. */
  let expandedItems = new SvelteSet<number>();
  let refreshing = $state(false);
  /** The issue thread that the start dialog shows. */
  let startThread = $state.raw<BoardflowInboxThreadView | null>(null);
  let startItem = $derived(
    startThread?.issueIdentifier
      ? {
          source: 'boardflow' as const,
          itemKey: startThread.issueIdentifier,
          title: startThread.title,
          url: startThread.url,
        }
      : null
  );

  let groups = $derived(
    BOARDFLOW_INBOX_GROUPS.map((group) => ({
      group,
      threads: threads.filter(
        (thread) => stableBoardflowInboxGroup(thread, shownGroups.get(thread.id)) === group
      ),
    })).filter((entry) => entry.threads.length > 0)
  );
  let finishedPreparations = $derived(threads.filter((thread) => thread.prepUnseen));
  let snoozed = $derived(data?.snoozed ?? []);

  $effect(() => {
    if (!data?.visible || data.unseenCount === 0) return;
    const { threads } = data;
    // A remote command reads and writes its own pending count, which would start this effect again.
    untrack(() => {
      for (const thread of threads) {
        if (thread.unseen) highlighted.add(thread.id);
      }
      if (document.visibilityState === 'visible') {
        markBoardflowInboxSeen({}).catch(() => {
          // The dot stays until the next try.
        });
      }
    });
  });

  $effect(() => {
    if (!data?.visible) return;
    const current = data.threads;
    const snoozedIds = data.snoozed.map((thread) => thread.id);
    untrack(() => {
      const ids = new Set(current.map((thread) => thread.id));
      drafts.keepOnly(new Set([...ids, ...snoozedIds]));
      for (const id of shownGroups.keys()) {
        if (!ids.has(id)) shownGroups.delete(id);
      }
      for (const id of loadedPreparations.keys()) {
        if (!ids.has(id)) loadedPreparations.delete(id);
      }
      for (const thread of current) {
        shownGroups.set(thread.id, stableBoardflowInboxGroup(thread, shownGroups.get(thread.id)));
        // Without a summary, the server has no results for the open messages. Then results on the
        // page are for messages that were handled.
        const outdated =
          thread.summary === null && loadedPreparations.get(thread.id)?.summary != null;
        if (!loadedPreparations.has(thread.id) || outdated) {
          loadedPreparations.set(thread.id, toBoardflowPreparation(thread));
        }
      }
    });
  });

  let visible = $derived(data?.visible === true);

  // Refresh on inbox events and on a timer, but only when this view shows the inbox.
  $effect(() => {
    if (!visible) return;
    const currentQuery = inboxQuery;
    const refresh = (): void => void currentQuery.refresh().catch(() => {});
    const unsubscribe = sessionManager.onEvent((eventName) => {
      if (eventName === 'inbox:updated' || eventName === 'pr:updated') refresh();
    });
    const interval = setInterval(refresh, 60_000);
    return () => {
      unsubscribe();
      clearInterval(interval);
    };
  });

  $effect(() => {
    if (focusThreadId === null || !data?.visible) return;
    const thread = data.threads.find((candidate) => candidate.id === focusThreadId);
    untrack(() => {
      if (thread) void showThread(thread);
      else toast.info('This thread is no longer in the inbox');
      onFocused?.();
    });
  });

  /** Scroll to a thread, show the new agent results, and mark them as seen. */
  async function showThread(thread: BoardflowInboxThreadView): Promise<void> {
    focusedId = thread.id;
    if (stableBoardflowInboxGroup(thread, shownGroups.get(thread.id)) === 'update') {
      updatesOpen = true;
    }
    loadPreparation(thread);
    await tick();
    document
      .getElementById(`boardflow-thread-${thread.id}`)
      ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  function markPreparationSeen(thread: BoardflowInboxThreadView): void {
    if (!thread.prepUnseen) return;
    markBoardflowInboxPrepSeen({ threadId: thread.id }).catch(() => {
      // The banner stays until the next try.
    });
  }

  function preparationFor(thread: BoardflowInboxThreadView): BoardflowPreparation {
    // The results apply to messages only. See `hasMessages`.
    if (!thread.hasMessages) return toBoardflowPreparation(thread);
    return loadedPreparations.get(thread.id) ?? toBoardflowPreparation(thread);
  }

  function draftFor(thread: BoardflowInboxThreadView): string {
    return drafts.text(thread.id) ?? preparationFor(thread).draftReply ?? '';
  }

  /** Show the new agent results. Text that the user typed stays in the reply field. */
  function loadPreparation(thread: BoardflowInboxThreadView): void {
    const typed = drafts.text(thread.id);
    const keepTyped = !!typed?.trim() && typed !== preparationFor(thread).draftReply;
    if (!keepTyped) drafts.clearText(thread.id);
    if (keepTyped && thread.draftReply) offeredSuggestions.add(thread.id);
    else offeredSuggestions.delete(thread.id);
    loadedPreparations.set(thread.id, toBoardflowPreparation(thread));
    markPreparationSeen(thread);
  }

  function replaceWithSuggestion(thread: BoardflowInboxThreadView): void {
    drafts.clearText(thread.id);
    offeredSuggestions.delete(thread.id);
  }

  /** True when the reply field shows the agent's suggestion and the user did not change it. */
  function showsSuggestion(thread: BoardflowInboxThreadView): boolean {
    return drafts.text(thread.id) === undefined && draftFor(thread) !== '';
  }

  /** The reply field that the current mouse click moves the focus to. */
  let clickFocusTarget: HTMLTextAreaElement | null = null;

  function handleReplyMouseDown(element: HTMLTextAreaElement): void {
    clickFocusTarget = document.activeElement === element ? null : element;
  }

  /**
   * A mouse click puts the cursor at the click position after the focus event, which removes
   * the selection. Select again, unless the user dragged to select a part of the text.
   */
  function handleReplyClick(thread: BoardflowInboxThreadView, element: HTMLTextAreaElement): void {
    const focusedByClick = clickFocusTarget === element;
    clickFocusTarget = null;
    if (
      focusedByClick &&
      showsSuggestion(thread) &&
      element.selectionStart === element.selectionEnd
    ) {
      element.select();
    }
  }

  function prepareLabel(thread: BoardflowInboxThreadView): string {
    const preparation = preparationFor(thread);
    if (thread.prepStatus === 'ready' || preparation.summary || preparation.draftReply) {
      return 'Prepare again';
    }
    return thread.prepStatus === 'failed' ? 'Try again' : 'Prepare a draft reply';
  }

  /**
   * Store the text, and keep the reply target that the user saw when they started to edit. A
   * refresh can add a newer message, and the reply cannot answer a message that the user did not
   * see.
   */
  function handleReplyInput(thread: BoardflowInboxThreadView, text: string): void {
    const target = drafts.target(thread.id) ?? replyTargetFor(thread);
    drafts.set(thread.id, { text, ...(target ? { target } : {}) });
  }

  /** The selected reply target, or the default when the selection is no longer a target. */
  function replyTargetFor(thread: BoardflowInboxThreadView): string | undefined {
    const selected = drafts.target(thread.id);
    if (selected && thread.replyTargetMessageIds.includes(selected)) return selected;
    return thread.replyTargetMessageIds[0];
  }

  function chatSessionHref(thread: BoardflowInboxThreadView): string | null {
    if (!thread.chatId || !data?.handlingProjectId) return null;
    for (const session of sessionManager.sessions.values()) {
      if (session.sessionInfo.projectChatId === thread.chatId) {
        return `/projects/${data.handlingProjectId}/sessions/${encodeURIComponent(session.connectionId)}`;
      }
    }
    return null;
  }

  async function runAction(
    thread: BoardflowInboxThreadView,
    action: string,
    fn: () => Promise<unknown>
  ): Promise<void> {
    if (busy.has(thread.id)) return;
    busy.add(thread.id);
    try {
      await fn();
    } catch (error) {
      toast.error(`Failed to ${action}: ${extractRemoteErrorMessage(error)}`);
    } finally {
      busy.delete(thread.id);
    }
  }

  function handleSend(thread: BoardflowInboxThreadView): void {
    const body = draftFor(thread).trim();
    if (!body) {
      toast.error('The reply is empty');
      return;
    }
    if (!confirm(`Post this reply to "${thread.title}" in Boardflow?`)) return;
    void runAction(thread, 'send the reply', async () => {
      const { acknowledgeError } = await sendBoardflowInboxReply({
        threadId: thread.id,
        body,
        // Always send the message and the items that the user saw. The server does not choose,
        // because a message that came in later cannot be one that the user answers.
        replyToMessageId: replyTargetFor(thread),
        itemIds: thread.items.map((item) => item.id),
      });
      drafts.delete(thread.id);
      offeredSuggestions.delete(thread.id);
      if (acknowledgeError) {
        toast.warning(
          `The reply is posted, but tim could not acknowledge the thread: ${acknowledgeError}. Select Ack to try again.`
        );
      } else {
        toast.success('Reply posted to Boardflow');
      }
    });
  }

  /** Acknowledge the items that the page shows, and offer an undo. */
  async function acknowledge(
    acknowledged: BoardflowInboxThreadView[],
    message: string
  ): Promise<void> {
    const savedDrafts = acknowledged.flatMap((thread) => {
      const draft = drafts.get(thread.id);
      return draft ? [{ id: thread.id, draft }] : [];
    });
    const { itemIds } = await acknowledgeBoardflowInboxItems({
      itemIds: acknowledged.flatMap((thread) => thread.items.map((item) => item.id)),
    });
    for (const { id } of savedDrafts) drafts.delete(id);
    if (itemIds.length === 0) return;
    toast.success(message, {
      duration: UNDO_TOAST_MS,
      action: {
        label: 'Undo',
        onClick: () => {
          reopenBoardflowInboxItems({ itemIds })
            .then(() => {
              for (const { id, draft } of savedDrafts) drafts.set(id, draft);
            })
            .catch((error: unknown) => {
              toast.error(`Failed to undo: ${extractRemoteErrorMessage(error)}`);
            });
        },
      },
    });
  }

  function handleAcknowledge(thread: BoardflowInboxThreadView): void {
    void runAction(thread, 'acknowledge the thread', () =>
      acknowledge([thread], `Acknowledged "${thread.title}"`)
    );
  }

  async function handleAcknowledgeAll(all: BoardflowInboxThreadView[]): Promise<void> {
    const count = all.length === 1 ? '1 thread' : `${all.length} threads`;
    const unsent = all.filter((thread) => drafts.text(thread.id)?.trim()).length;
    const warning =
      unsent > 0 ? ` You typed a reply in ${unsent} of them and did not send it.` : '';
    if (!confirm(`Acknowledge ${count} in Boardflow?${warning}`)) return;
    acknowledgingAll = true;
    try {
      await acknowledge(all, `Acknowledged ${count}`);
    } catch (error) {
      toast.error(`Failed to acknowledge: ${extractRemoteErrorMessage(error)}`);
    } finally {
      acknowledgingAll = false;
    }
  }

  function handleSnooze(thread: BoardflowInboxThreadView, until: Date | null): void {
    void runAction(thread, until ? 'snooze the thread' : 'end the snooze', async () => {
      await snoozeBoardflowInbox({ threadId: thread.id, until: until?.toISOString() ?? null });
      if (!until) return;
      toast.success(`Snoozed until ${formatBoardflowSnoozeTime(until.toISOString())}`, {
        duration: UNDO_TOAST_MS,
        action: { label: 'Undo', onClick: () => handleSnooze(thread, null) },
      });
    });
  }

  function handlePrepare(thread: BoardflowInboxThreadView): void {
    const text = instructions.get(thread.id)?.trim();
    void runAction(thread, 'start the preparation', async () => {
      await prepareBoardflowInboxThread({
        threadId: thread.id,
        ...(text ? { instructions: text } : {}),
      });
      instructions.delete(thread.id);
    });
  }

  function handleChatStarted(thread: BoardflowInboxThreadView, chatId: string): void {
    recordBoardflowInboxChat({ threadId: thread.id, chatId }).catch((error: unknown) => {
      toast.error(`Failed to link the chat: ${extractRemoteErrorMessage(error)}`);
    });
  }

  async function handleRefresh(): Promise<void> {
    refreshing = true;
    try {
      await refreshBoardflowInbox({});
    } catch (error) {
      toast.error(`Failed to refresh the Boardflow inbox: ${extractRemoteErrorMessage(error)}`);
    } finally {
      refreshing = false;
    }
  }

  function chatThread(thread: BoardflowInboxThreadView) {
    return {
      title: thread.title,
      url: thread.url,
      threadId: thread.threadId,
      issueIdentifier: thread.issueIdentifier,
      summary: thread.summary,
      question: thread.question,
      draftReply: drafts.text(thread.id) ?? thread.draftReply,
      contextNotes: thread.contextNotes,
      pullRequest: thread.pullRequest,
    };
  }
</script>

{#snippet threadCard(thread: BoardflowInboxThreadView)}
  {@const isBusy = busy.has(thread.id)}
  {@const prepText = describeBoardflowPrepStatus(thread)}
  {@const preparation = preparationFor(thread)}
  {@const chatHref = chatSessionHref(thread)}
  <li
    class={[
      'rounded-lg border border-border p-4',
      highlighted.has(thread.id) ? 'bg-blue-50/50 dark:bg-blue-950/20' : '',
      focusedId === thread.id ? 'ring-2 ring-blue-500 dark:ring-blue-400' : '',
    ]}
    id="boardflow-thread-{thread.id}"
    data-testid="boardflow-thread"
  >
    <div class="flex flex-wrap items-start justify-between gap-2">
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-2">
          <span
            class={['rounded px-2 py-0.5 text-xs font-medium', BOARDFLOW_KIND_CLASSES[thread.kind]]}
          >
            {BOARDFLOW_KIND_LABELS[thread.kind]}
          </span>
          {#if thread.issueIdentifier}
            <span class="text-xs text-muted-foreground">
              {thread.issueIdentifier}{thread.issueStatus
                ? ` · ${formatBoardflowIssueStatus(thread.issueStatus)}`
                : ''}
            </span>
          {/if}
          {#if thread.pullRequest}
            <a
              href={thread.pullRequest.githubUrl}
              target="_blank"
              rel="noopener noreferrer"
              class="text-xs text-muted-foreground hover:underline"
              title="Open the pull request on GitHub"
            >
              {thread.pullRequest.repository}#{thread.pullRequest.number}
            </a>
          {/if}
          {#if thread.pullRequest?.status}
            <BoardflowPullRequestStatusBadges status={thread.pullRequest.status} />
          {/if}
          {#if thread.prepUnseen && thread.prepStatus === 'ready'}
            <span
              class="rounded-full bg-blue-600 px-2 py-0.5 text-xs font-medium text-white dark:bg-blue-700"
            >
              Draft ready
            </span>
          {/if}
          {#if thread.boardProjectName}
            <span class="text-xs text-muted-foreground">{thread.boardProjectName}</span>
          {/if}
          <span class="text-xs text-muted-foreground">
            {formatRelativeTime(thread.lastEventAt)}
          </span>
        </div>
        <a
          href={thread.url}
          target="_blank"
          rel="noopener noreferrer"
          class="mt-1 block truncate font-semibold text-foreground hover:underline"
          title={thread.title}
        >
          {thread.title}
        </a>
      </div>
      <div class="flex shrink-0 flex-wrap items-center gap-2">
        <a
          href={thread.url}
          target="_blank"
          rel="noopener noreferrer"
          class="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
        >
          <ExternalLinkIcon class="size-3" aria-hidden="true" />
          {thread.pullRequest ? 'Review in Boardflow' : 'Open in Boardflow'}
        </a>
        {#if thread.pullRequest?.href}
          <a
            href={thread.pullRequest.href}
            class="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
            title="Open the tim page of the pull request"
          >
            Open PR page
          </a>
        {/if}
        {#if chatHref}
          <a
            href={chatHref}
            class="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
          >
            Open chat
          </a>
        {/if}
        {#if thread.linkedPlan && data?.handlingProjectId}
          <a
            href="/projects/{data.handlingProjectId}/plans/{thread.linkedPlan.uuid}"
            class="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
            title={thread.linkedPlan.title ?? undefined}
          >
            Plan {thread.linkedPlan.planId}
          </a>
        {:else if thread.issueIdentifier && data?.handlingProjectId}
          <button
            type="button"
            class="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50"
            disabled={isBusy}
            onclick={() => (startThread = thread)}
            title="Import the issue as a tim plan and start work on it"
          >
            Start...
          </button>
        {/if}
        {#if data?.handlingProjectId}
          <SessionChatButton
            target={{
              projectId: String(data.handlingProjectId),
              trunkChat: true,
            }}
            chatExecutorOptions={chatOptions?.chatExecutorOptions}
            chatPrompts={chatOptions?.chatPrompts}
            variant="outline"
            buttonClass="h-auto px-2 py-1 text-xs"
            label="Discuss..."
            dialogTitle={`Discuss "${thread.title}" with an agent`}
            buildInitialPrompt={(request) =>
              buildBoardflowInboxChatPrompt(chatThread(thread), request)}
            onTrunkChatStarted={(chatId) => handleChatStarted(thread, chatId)}
          />
        {/if}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger disabled={isBusy}>
            {#snippet child({ props })}
              <button
                {...props}
                type="button"
                class="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50"
                title="Hide this thread until later, or until something new happens in it"
              >
                Snooze
              </button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" sideOffset={4}>
            {#each getBoardflowSnoozeOptions(new Date()) as option (option.label)}
              <DropdownMenu.Item
                class="cursor-pointer"
                onclick={() => handleSnooze(thread, option.until)}
              >
                {option.label}
              </DropdownMenu.Item>
            {/each}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
        <button
          type="button"
          class="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50"
          disabled={isBusy || acknowledgingAll}
          onclick={() => handleAcknowledge(thread)}
          title="Acknowledge the items of this thread in Boardflow"
        >
          Ack
        </button>
      </div>
    </div>

    <ul class="mt-2 space-y-1">
      {#each thread.items as item (item.id)}
        <li class="text-sm">
          <a
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            class="text-muted-foreground hover:underline"
          >
            {describeBoardflowInboxItem(item)} · {formatRelativeTime(item.createdAt)}
          </a>
          {#if item.messageBody}
            {@const long = isLongBoardflowMessage(item.messageBody)}
            {@const expanded = expandedItems.has(item.id)}
            {#if expanded || !long}
              <div
                class="mt-1 rounded-md border border-border bg-muted/30 px-3 py-2 text-foreground/90"
                data-testid="boardflow-item-message"
              >
                <MarkdownContent content={item.messageBody} openExternalLinksInNewTab />
              </div>
            {:else}
              <p
                class="mt-0.5 line-clamp-3 whitespace-pre-wrap text-foreground/80"
                data-testid="boardflow-item-message"
              >
                {item.messageBody}
              </p>
            {/if}
            {#if long}
              <button
                type="button"
                class="mt-0.5 text-xs text-primary hover:underline"
                onclick={() =>
                  expanded ? expandedItems.delete(item.id) : expandedItems.add(item.id)}
              >
                {expanded ? 'Show less' : 'Show full message'}
              </button>
            {/if}
          {:else if item.excerpt}
            <p class="mt-0.5 line-clamp-2 text-foreground/80">{item.excerpt}</p>
          {/if}
        </li>
      {/each}
    </ul>

    {#if prepText}
      <p
        class={[
          'mt-3 text-sm',
          thread.prepStatus === 'failed'
            ? 'text-red-600 dark:text-red-400'
            : 'text-muted-foreground',
        ]}
      >
        {prepText}
      </p>
    {/if}

    {#if hasNewBoardflowPreparation(thread, preparation)}
      <div class="mt-3 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        The agent is done.
        <button
          type="button"
          class="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50"
          disabled={isBusy}
          onclick={() => loadPreparation(thread)}
        >
          {thread.draftReply ? 'Load context and suggested reply' : 'Load context'}
        </button>
      </div>
    {/if}

    {#if preparation.summary}
      <div class="mt-3 space-y-2 border-t border-border pt-3 text-sm">
        {#if thread.hasNewerMessages}
          <p class="text-xs text-amber-700 dark:text-amber-300">
            New messages came in after the agent made this draft.
          </p>
        {/if}
        <p class="whitespace-pre-wrap text-foreground">{preparation.summary}</p>
        {#if preparation.question}
          <p
            class="rounded-md bg-amber-50 px-3 py-2 whitespace-pre-wrap text-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
          >
            {preparation.question}
          </p>
        {/if}
        {#if preparation.contextNotes}
          <details class="text-muted-foreground">
            <summary class="cursor-pointer text-xs">Context from the repository</summary>
            <p class="mt-1 whitespace-pre-wrap">{preparation.contextNotes}</p>
          </details>
        {/if}
        {#if preparation.needsReply === false && !preparation.draftReply}
          <p class="text-xs text-muted-foreground">The agent thinks no reply is needed.</p>
        {/if}
      </div>
    {/if}

    {#if thread.threadId && thread.hasMessages}
      <div class="mt-3">
        <label class="text-xs font-medium text-muted-foreground" for="reply-{thread.id}">
          Reply
        </label>
        {#if thread.replyTargetMessageIds.length > 1}
          <div class="mt-1 flex items-center gap-2">
            <label class="text-xs text-muted-foreground" for="reply-target-{thread.id}">
              In reply to
            </label>
            <select
              id="reply-target-{thread.id}"
              class="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
              value={replyTargetFor(thread)}
              onchange={(event) => drafts.update(thread.id, { target: event.currentTarget.value })}
              disabled={isBusy}
              data-testid="boardflow-reply-target"
            >
              {#each thread.replyTargetMessageIds as messageId (messageId)}
                <option value={messageId}>
                  {describeBoardflowReplyTarget(thread, messageId)}
                </option>
              {/each}
            </select>
          </div>
        {/if}
        {#if offeredSuggestions.has(thread.id) && preparation.draftReply}
          <div
            class="mt-1 rounded-md border border-border bg-muted/30 px-3 py-2 text-sm"
            data-testid="boardflow-suggested-reply"
          >
            <p class="text-xs font-medium text-muted-foreground">Suggested reply</p>
            <p class="mt-1 whitespace-pre-wrap text-foreground">{preparation.draftReply}</p>
            <button
              type="button"
              class="mt-1 text-xs text-primary hover:underline disabled:opacity-50"
              disabled={isBusy}
              onclick={() => replaceWithSuggestion(thread)}
            >
              Replace my text with this reply
            </button>
          </div>
        {/if}
        <Textarea
          id="reply-{thread.id}"
          class="mt-1"
          value={draftFor(thread)}
          oninput={(event) => handleReplyInput(thread, event.currentTarget.value)}
          onfocus={(event) => {
            if (showsSuggestion(thread)) event.currentTarget.select();
          }}
          onmousedown={(event) => handleReplyMouseDown(event.currentTarget)}
          onclick={(event) => handleReplyClick(thread, event.currentTarget)}
          disabled={isBusy}
        />
        <div class="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="rounded bg-blue-600 px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-700 dark:hover:bg-blue-600"
            disabled={isBusy || !draftFor(thread).trim()}
            onclick={() => handleSend(thread)}
          >
            {isBusy ? 'Working...' : 'Send reply'}
          </button>
          {#if thread.prepStatus !== 'running' && thread.prepStatus !== 'pending'}
            <form
              class="flex min-w-0 flex-1 items-center gap-2"
              onsubmit={(event) => {
                event.preventDefault();
                handlePrepare(thread);
              }}
            >
              <button
                type="submit"
                class="shrink-0 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50"
                disabled={isBusy}
              >
                {prepareLabel(thread)}
              </button>
              <input
                type="text"
                class="min-w-40 flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground"
                aria-label="Instructions for the draft"
                placeholder="Optional instructions, such as: say no, but offer next week"
                maxlength="4000"
                value={instructions.get(thread.id) ?? ''}
                oninput={(event) => instructions.set(thread.id, event.currentTarget.value)}
                disabled={isBusy}
              />
            </form>
          {/if}
        </div>
      </div>
    {/if}

    {#if thread.replyUrl}
      <p class="mt-2 text-xs text-muted-foreground">
        Last reply from tim:
        <a
          href={thread.replyUrl}
          target="_blank"
          rel="noopener noreferrer"
          class="text-primary hover:underline"
        >
          view
        </a>
      </p>
    {/if}
  </li>
{/snippet}

{#if data?.visible}
  <section class="mb-8" aria-labelledby="boardflow-inbox-heading">
    <div class="mb-3 flex items-end justify-between gap-4">
      <div>
        <h2 id="boardflow-inbox-heading" class="text-lg font-semibold text-foreground">
          Boardflow
        </h2>
        <p class="mt-0.5 text-xs text-muted-foreground">
          {threads.length} open {threads.length === 1 ? 'thread' : 'threads'}
          {#if data.lastPollAt}
            · checked {formatRelativeTime(data.lastPollAt)}
          {/if}
        </p>
      </div>
      <div class="flex items-center gap-2">
        {#if threads.length > 0}
          <button
            type="button"
            class="rounded-md border border-border px-3 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            disabled={acknowledgingAll}
            onclick={() => handleAcknowledgeAll(threads)}
            title="Acknowledge all threads in Boardflow, except the snoozed ones"
          >
            Ack All
          </button>
        {/if}
        <button
          type="button"
          class="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          disabled={refreshing}
          onclick={handleRefresh}
        >
          <RefreshCwIcon
            class={['size-3.5', refreshing ? 'animate-spin' : '']}
            aria-hidden="true"
          />
          Refresh
        </button>
      </div>
    </div>

    {#if data.lastError}
      <div
        class="mb-3 rounded-lg border border-red-300 bg-red-50 px-4 py-2 text-sm text-red-700 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300"
        role="alert"
      >
        Could not read the Boardflow inbox: {data.lastError}
      </div>
    {/if}

    {#if finishedPreparations.length > 0}
      <div
        class="mb-3 rounded-lg border border-blue-300 bg-blue-50 px-4 py-2 text-sm text-blue-900 dark:border-blue-800 dark:bg-blue-950/30 dark:text-blue-200"
        data-testid="boardflow-finished-preparations"
      >
        <p class="font-medium">The agent is done with:</p>
        <ul class="mt-1 space-y-0.5">
          {#each finishedPreparations as thread (thread.id)}
            <li>
              <button
                type="button"
                class="text-left underline hover:no-underline"
                onclick={() => showThread(thread)}
              >
                {thread.title}
              </button>
              {#if thread.prepStatus === 'failed'}(failed){/if}
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    {#if threads.length === 0}
      <div class="rounded-lg border border-dashed border-border px-6 py-6 text-center">
        <p class="text-sm text-muted-foreground">No open Boardflow items.</p>
      </div>
    {:else}
      <div class="space-y-5">
        {#each groups as { group, threads: groupThreads } (group)}
          {@const open = group !== 'update' || updatesOpen}
          <section aria-label={BOARDFLOW_INBOX_GROUP_LABELS[group]}>
            <div class="mb-2 flex items-center justify-between gap-4">
              <h3 class="text-sm font-semibold text-muted-foreground">
                {#if group === 'update'}
                  <button
                    type="button"
                    class="flex items-center gap-1 hover:text-foreground"
                    aria-expanded={updatesOpen}
                    onclick={() => (updatesOpen = !updatesOpen)}
                  >
                    {#if updatesOpen}
                      <ChevronDownIcon class="size-4" aria-hidden="true" />
                    {:else}
                      <ChevronRightIcon class="size-4" aria-hidden="true" />
                    {/if}
                    {BOARDFLOW_INBOX_GROUP_LABELS[group]} ({groupThreads.length})
                  </button>
                {:else}
                  {BOARDFLOW_INBOX_GROUP_LABELS[group]} ({groupThreads.length})
                {/if}
              </h3>
              {#if group === 'update'}
                <button
                  type="button"
                  class="text-xs text-primary hover:underline disabled:opacity-50"
                  disabled={acknowledgingAll}
                  onclick={() => handleAcknowledgeAll(groupThreads)}
                >
                  Ack all updates
                </button>
              {/if}
            </div>
            {#if open}
              <ul class="space-y-3">
                {#each groupThreads as thread (thread.id)}
                  {@render threadCard(thread)}
                {/each}
              </ul>
            {/if}
          </section>
        {/each}
      </div>
    {/if}

    {#if snoozed.length > 0}
      <div class="mt-4 text-sm">
        <button
          type="button"
          class="flex items-center gap-1 text-muted-foreground hover:text-foreground"
          aria-expanded={snoozedOpen}
          onclick={() => (snoozedOpen = !snoozedOpen)}
        >
          {#if snoozedOpen}
            <ChevronDownIcon class="size-4" aria-hidden="true" />
          {:else}
            <ChevronRightIcon class="size-4" aria-hidden="true" />
          {/if}
          Snoozed ({snoozed.length})
        </button>
        {#if snoozedOpen}
          <ul class="mt-2 space-y-1">
            {#each snoozed as thread (thread.id)}
              <li
                class="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2"
              >
                <a
                  href={thread.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="min-w-0 truncate text-foreground hover:underline"
                >
                  {thread.title}
                </a>
                <span class="flex shrink-0 items-center gap-3 text-xs text-muted-foreground">
                  {#if thread.snoozedUntil}
                    until {formatBoardflowSnoozeTime(thread.snoozedUntil)}
                  {/if}
                  <button
                    type="button"
                    class="text-primary hover:underline disabled:opacity-50"
                    disabled={busy.has(thread.id)}
                    onclick={() => handleSnooze(thread, null)}
                  >
                    Show now
                  </button>
                </span>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
  </section>

  {#if data.handlingProjectId}
    <TriageStartDialog
      projectId={data.handlingProjectId}
      item={startItem}
      onclose={() => (startThread = null)}
      onstarted={() => {
        startThread = null;
        void inboxQuery.refresh().catch(() => {});
      }}
    />
  {/if}
{/if}
