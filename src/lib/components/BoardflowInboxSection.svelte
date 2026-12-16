<script lang="ts">
  import { untrack } from 'svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { toast } from 'svelte-sonner';
  import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
  import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
  import {
    dismissBoardflowInboxThread,
    getBoardflowInbox,
    getBoardflowInboxChatOptions,
    markBoardflowInboxSeen,
    prepareBoardflowInboxThread,
    refreshBoardflowInbox,
    sendBoardflowInboxReply,
    type BoardflowInboxThreadView,
  } from '$lib/remote/boardflow_inbox.remote.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { formatRelativeTime } from '$lib/utils/time.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { buildBoardflowInboxChatPrompt } from '$lib/utils/boardflow_inbox_chat.js';
  import { Textarea } from '$lib/components/ui/textarea/index.js';
  import MarkdownContent from './MarkdownContent.svelte';
  import SessionChatButton from './SessionChatButton.svelte';
  import TriageStartDialog from './TriageStartDialog.svelte';
  import {
    BOARDFLOW_KIND_CLASSES,
    BOARDFLOW_KIND_LABELS,
    describeBoardflowInboxItem,
    describeBoardflowReplyTarget,
    formatBoardflowIssueStatus,
    describeBoardflowPrepStatus,
    hasNewBoardflowPreparation,
    isLongBoardflowMessage,
    toBoardflowPreparation,
    type BoardflowPreparation,
  } from './boardflow_inbox_view.js';

  let { projectId }: { projectId: string } = $props();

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
  /** The reply text of each thread, after the user changed it. */
  let drafts = new SvelteMap<number, string>();
  /** The message that the reply of each thread answers, after the user changed it. */
  let replyTargets = new SvelteMap<number, string>();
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

  $effect(() => {
    if (!data?.visible || data.unseenCount === 0) return;
    for (const thread of data.threads) {
      if (thread.unseen) highlighted.add(thread.id);
    }
    if (document.visibilityState === 'visible') {
      markBoardflowInboxSeen({}).catch(() => {
        // The dot stays until the next try.
      });
    }
  });

  $effect(() => {
    if (!data?.visible) return;
    const current = data.threads;
    untrack(() => {
      const ids = new Set(current.map((thread) => thread.id));
      for (const id of loadedPreparations.keys()) {
        if (!ids.has(id)) loadedPreparations.delete(id);
      }
      for (const thread of current) {
        if (!loadedPreparations.has(thread.id)) {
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
      if (eventName === 'inbox:updated') refresh();
    });
    const interval = setInterval(refresh, 60_000);
    return () => {
      unsubscribe();
      clearInterval(interval);
    };
  });

  function preparationFor(thread: BoardflowInboxThreadView): BoardflowPreparation {
    // The results apply to messages only. See `hasMessages`.
    if (!thread.hasMessages) return toBoardflowPreparation(thread);
    return loadedPreparations.get(thread.id) ?? toBoardflowPreparation(thread);
  }

  function draftFor(thread: BoardflowInboxThreadView): string {
    return drafts.get(thread.id) ?? preparationFor(thread).draftReply ?? '';
  }

  /** Show the new agent results. Text that the user typed stays in the reply field. */
  function loadPreparation(thread: BoardflowInboxThreadView): void {
    const typed = drafts.get(thread.id);
    const keepTyped = !!typed?.trim() && typed !== preparationFor(thread).draftReply;
    if (!keepTyped) drafts.delete(thread.id);
    if (keepTyped && thread.draftReply) offeredSuggestions.add(thread.id);
    else offeredSuggestions.delete(thread.id);
    loadedPreparations.set(thread.id, toBoardflowPreparation(thread));
  }

  function replaceWithSuggestion(thread: BoardflowInboxThreadView): void {
    drafts.delete(thread.id);
    offeredSuggestions.delete(thread.id);
  }

  /** True when the reply field shows the agent's suggestion and the user did not change it. */
  function showsSuggestion(thread: BoardflowInboxThreadView): boolean {
    return !drafts.has(thread.id) && draftFor(thread) !== '';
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
   * Keep the reply target that the user saw when they started to edit. A refresh can add a
   * newer message, and the reply cannot answer a message that the user did not see.
   */
  function pinReplyTarget(thread: BoardflowInboxThreadView): void {
    const target = replyTargetFor(thread);
    if (!replyTargets.has(thread.id) && target) replyTargets.set(thread.id, target);
  }

  /** The selected reply target, or the default when the selection is no longer a target. */
  function replyTargetFor(thread: BoardflowInboxThreadView): string | undefined {
    const selected = replyTargets.get(thread.id);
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
      await sendBoardflowInboxReply({
        threadId: thread.id,
        body,
        // Always send the message that the user saw. The server does not choose one, because
        // a message that came in later cannot be the one the user answers.
        replyToMessageId: replyTargetFor(thread),
      });
      drafts.delete(thread.id);
      replyTargets.delete(thread.id);
      offeredSuggestions.delete(thread.id);
      toast.success('Reply posted to Boardflow');
    });
  }

  function handleDismiss(thread: BoardflowInboxThreadView): void {
    void runAction(thread, 'dismiss the thread', () =>
      dismissBoardflowInboxThread({ threadId: thread.id })
    );
  }

  function handlePrepare(thread: BoardflowInboxThreadView): void {
    void runAction(thread, 'start the preparation', () =>
      prepareBoardflowInboxThread({ threadId: thread.id })
    );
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
      draftReply: drafts.get(thread.id) ?? thread.draftReply,
      contextNotes: thread.contextNotes,
      pullRequest: thread.pullRequest,
    };
  }
</script>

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
      <button
        type="button"
        class="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
        disabled={refreshing}
        onclick={handleRefresh}
      >
        <RefreshCwIcon class={['size-3.5', refreshing ? 'animate-spin' : '']} aria-hidden="true" />
        Refresh
      </button>
    </div>

    {#if data.lastError}
      <div
        class="mb-3 rounded-lg border border-red-300 bg-red-50 px-4 py-2 text-sm text-red-700 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300"
        role="alert"
      >
        Could not read the Boardflow inbox: {data.lastError}
      </div>
    {/if}

    {#if threads.length === 0}
      <div class="rounded-lg border border-dashed border-border px-6 py-6 text-center">
        <p class="text-sm text-muted-foreground">No open Boardflow items.</p>
      </div>
    {:else}
      <ul class="space-y-3">
        {#each threads as thread (thread.id)}
          {@const isBusy = busy.has(thread.id)}
          {@const prepText = describeBoardflowPrepStatus(thread)}
          {@const preparation = preparationFor(thread)}
          {@const chatHref = chatSessionHref(thread)}
          <li
            class={[
              'rounded-lg border border-border p-4',
              highlighted.has(thread.id) ? 'bg-blue-50/50 dark:bg-blue-950/20' : '',
            ]}
            data-testid="boardflow-thread"
          >
            <div class="flex flex-wrap items-start justify-between gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span
                    class={[
                      'rounded px-2 py-0.5 text-xs font-medium',
                      BOARDFLOW_KIND_CLASSES[thread.kind],
                    ]}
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
                {#if thread.linkedPlan && data.handlingProjectId}
                  <a
                    href="/projects/{data.handlingProjectId}/plans/{thread.linkedPlan.uuid}"
                    class="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                    title={thread.linkedPlan.title ?? undefined}
                  >
                    Plan {thread.linkedPlan.planId}
                  </a>
                {:else if thread.issueIdentifier && data.handlingProjectId}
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
                {#if data.handlingProjectId}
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
                  />
                {/if}
                <button
                  type="button"
                  class="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50"
                  disabled={isBusy}
                  onclick={() => handleDismiss(thread)}
                  title="Acknowledge the items of this thread in Boardflow"
                >
                  Dismiss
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
                      onchange={(event) => replyTargets.set(thread.id, event.currentTarget.value)}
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
                  oninput={(event) => {
                    drafts.set(thread.id, event.currentTarget.value);
                    pinReplyTarget(thread);
                  }}
                  onfocus={(event) => {
                    if (showsSuggestion(thread)) event.currentTarget.select();
                  }}
                  onmousedown={(event) => handleReplyMouseDown(event.currentTarget)}
                  onclick={(event) => handleReplyClick(thread, event.currentTarget)}
                  disabled={isBusy}
                />
                <div class="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    class="rounded bg-blue-600 px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-700 dark:hover:bg-blue-600"
                    disabled={isBusy || !draftFor(thread).trim()}
                    onclick={() => handleSend(thread)}
                  >
                    {isBusy ? 'Working...' : 'Send reply'}
                  </button>
                  {#if thread.prepStatus !== 'running' && thread.prepStatus !== 'pending'}
                    <button
                      type="button"
                      class="text-xs text-primary hover:underline disabled:opacity-50"
                      disabled={isBusy}
                      onclick={() => handlePrepare(thread)}
                    >
                      {prepareLabel(thread)}
                    </button>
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
        {/each}
      </ul>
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
