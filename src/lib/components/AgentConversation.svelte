<script lang="ts">
  import { tick, type Snippet } from 'svelte';

  import type { AgentConversationView } from '#lib/remote/agent_conversations.remote.js';
  import type { AgentConversationState } from '#lib/types/agent_conversation.js';
  import { formatMessageTimestamp } from '#lib/utils/message_formatting.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import MarkdownContent from './MarkdownContent.svelte';
  import MessageBox from './MessageBox.svelte';

  /**
   * The history and the message box of one agent conversation. The parent loads the data and does
   * the operations. An operation that fails must reject.
   */
  let {
    conversation,
    draft,
    onDraftChange,
    onSend,
    onStartNew,
    onOpenConversation,
    onShowEarlier,
    sessionHref = null,
    prompt,
  }: {
    conversation: AgentConversationView;
    /** The unsent text of the message box. */
    draft: string;
    onDraftChange: (conversationId: string, draft: string) => void;
    onSend: (conversationId: string, content: string) => Promise<void>;
    /** Resolves when `conversation` is the new conversation. */
    onStartNew: (conversationId: string) => Promise<void>;
    /** Null opens the current conversation. */
    onOpenConversation: (conversationId: string | null) => void;
    onShowEarlier: () => void;
    /** The page of the live session, or null. */
    sessionHref?: string | null;
    /** The open prompt of the live session, to answer it here. */
    prompt?: Snippet;
  } = $props();

  const STATE_LABELS: Record<AgentConversationState, string> = {
    starting: 'Starting',
    working: 'Working',
    waiting: 'Waiting for you',
    idle: 'Idle',
    asleep: 'Asleep',
    failed: 'Failed',
  };

  const STATE_DOTS: Record<AgentConversationState, string> = {
    starting: 'bg-amber-500 animate-pulse',
    working: 'bg-blue-500 animate-pulse',
    waiting: 'bg-violet-500',
    idle: 'bg-green-500',
    asleep: 'bg-muted-foreground/50',
    failed: 'bg-red-500',
  };

  let conversationId = $derived(conversation.id);
  let content = $derived(draft);
  let sending = $state(false);
  let startingNew = $state(false);
  // A different conversation starts without the errors of the earlier one.
  let sendError = $derived.by((): string | null => {
    void conversationId;
    return null;
  });
  let startError = $derived.by((): string | null => {
    void conversationId;
    return null;
  });
  let messageBox: MessageBox | undefined = $state();

  function originLabel(source: AgentConversationView['messages'][number]['source']): string {
    switch (source) {
      case 'user':
        return 'You';
      case 'agent':
        return conversation.title;
      case 'event':
        return 'Event';
      case 'delegated':
        return 'Delegated request';
      case 'approval':
        return 'Approval';
      default:
        return source satisfies never;
    }
  }

  /** Follow new messages only while the user is at the bottom. */
  function keepAtBottom(node: HTMLDivElement): () => void {
    let atBottom = true;
    const onScroll = (): void => {
      atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 50;
    };
    const observer = new ResizeObserver(() => {
      if (atBottom) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    node.addEventListener('scroll', onScroll);
    return () => {
      observer.disconnect();
      node.removeEventListener('scroll', onScroll);
    };
  }

  function updateDraft(value: string): void {
    sendError = null;
    content = value;
    onDraftChange(conversationId, value);
  }

  async function send(): Promise<void> {
    const id = conversationId;
    sending = true;
    sendError = null;
    try {
      await onSend(id, content);
      content = '';
      onDraftChange(id, '');
    } catch (err) {
      sendError = extractRemoteErrorMessage(err);
    } finally {
      sending = false;
    }
  }

  async function startNew(): Promise<void> {
    startingNew = true;
    startError = null;
    try {
      await onStartNew(conversationId);
      await tick();
      messageBox?.focus();
    } catch (err) {
      startError = extractRemoteErrorMessage(err);
    } finally {
      startingNew = false;
    }
  }
</script>

<section class="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={conversation.title}>
  <div
    class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2"
  >
    <h1 class="text-base font-semibold text-foreground">{conversation.title}</h1>
    <div class="text-sm text-muted-foreground" aria-live="polite" data-testid="conversation-state">
      {#if !conversation.archived}
        <span class="inline-flex items-center gap-1.5">
          <span class={['size-2 rounded-full', STATE_DOTS[conversation.state]]} aria-hidden="true"
          ></span>
          {STATE_LABELS[conversation.state]}
        </span>
      {/if}
    </div>
    {#if sessionHref && !conversation.archived}
      <a href={sessionHref} class="text-sm text-primary underline-offset-2 hover:underline">
        Open session
      </a>
    {/if}
    {#if conversation.earlierConversations.length > 0}
      <select
        class="ml-auto max-w-full min-w-0 rounded-md border border-input bg-background px-2 py-1 text-sm"
        aria-label="Conversation"
        value={conversation.archived ? conversation.id : ''}
        onchange={(e) => onOpenConversation(e.currentTarget.value || null)}
      >
        <option value="">Current conversation</option>
        {#each conversation.earlierConversations as earlier (earlier.id)}
          <option value={earlier.id}>
            Archived {new Date(earlier.archivedAt).toLocaleString()}
          </option>
        {/each}
      </select>
    {/if}
  </div>

  {#key conversation.id}
    <!-- The focus lets a keyboard user scroll the history. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
      tabindex="0"
      role="region"
      aria-label="Messages"
      {@attach keepAtBottom}
    >
      <div class="mx-auto w-full max-w-4xl px-4 py-4">
        {#if conversation.hasEarlier}
          <div class="mb-3 flex justify-center">
            <button
              type="button"
              class="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
              onclick={onShowEarlier}
            >
              Show earlier messages
            </button>
          </div>
        {/if}
        {#if conversation.messages.length === 0}
          <p class="py-8 text-center text-sm text-muted-foreground">
            No messages yet. Send a message to start the conversation.
          </p>
        {/if}
        <ol class="flex flex-col gap-3">
          {#each conversation.messages as message (message.seq)}
            <li
              class={[
                'flex min-w-0 flex-col [overflow-wrap:anywhere]',
                message.source === 'user' && 'items-end',
              ]}
              data-source={message.source}
            >
              <div class="mb-0.5 flex gap-2 text-xs">
                <span class="font-medium text-foreground">{originLabel(message.source)}</span>
                <time class="text-muted-foreground tabular-nums" datetime={message.createdAt}>
                  {formatMessageTimestamp(message.createdAt)}
                </time>
              </div>
              {#if message.source === 'agent'}
                <div class="w-full min-w-0 text-[0.9375rem] leading-relaxed">
                  <MarkdownContent
                    content={message.content}
                    class="chat-markdown"
                    openExternalLinksInNewTab
                  />
                </div>
              {:else if message.source === 'user'}
                <div
                  class="max-w-[min(85%,42rem)] min-w-0 rounded-2xl rounded-tr-md bg-primary/10 px-4 py-2.5 text-[0.9375rem] leading-relaxed whitespace-pre-wrap dark:bg-primary/35"
                >
                  {message.content}
                </div>
              {:else}
                <div
                  class="w-full min-w-0 border-l-2 border-border pl-3 text-sm whitespace-pre-wrap text-muted-foreground"
                >
                  {message.content}
                </div>
              {/if}
            </li>
          {/each}
        </ol>
      </div>
    </div>
  {/key}

  {#if conversation.archived}
    <div
      class="flex shrink-0 flex-wrap items-center justify-center gap-3 border-t border-border px-4 pt-3 pb-[calc(0.75rem+var(--safe-bottom))] text-sm text-muted-foreground"
    >
      <span>This conversation is archived. It is read-only.</span>
      <button
        type="button"
        class="prompt-button border border-border hover:bg-muted"
        onclick={() => onOpenConversation(null)}
      >
        Return to the current conversation
      </button>
    </div>
  {:else}
    {#if prompt}
      <div
        class="max-h-[50%] shrink-0 overflow-y-auto border-t border-border bg-muted/40"
        role="region"
        aria-label="Agent prompt"
      >
        {@render prompt()}
      </div>
    {:else if conversation.state === 'waiting' && sessionHref}
      <p class="shrink-0 border-t border-border px-4 py-2 text-sm">
        The agent waits for your answer. <a href={sessionHref} class="text-primary underline"
          >Answer on the session page</a
        >.
      </p>
    {/if}

    <div class="mx-auto w-full max-w-4xl shrink-0 px-3 pt-2 pb-[calc(0.75rem+var(--safe-bottom))]">
      {#if conversation.state === 'failed'}
        <div
          class="mb-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm [overflow-wrap:anywhere]"
        >
          <div role="alert" class="max-h-32 overflow-y-auto text-red-700 dark:text-red-400">
            {conversation.lastError ?? 'The agent process did not stop and gets no more input.'}
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="prompt-button border border-border bg-background hover:bg-muted"
              disabled={startingNew || sending}
              onclick={() => void startNew()}
            >
              Start new conversation
            </button>
            <span class="text-muted-foreground">You can also send a message to try again.</span>
          </div>
        </div>
      {/if}
      {#if startError}
        <p role="alert" class="mb-1.5 px-1 text-sm text-red-700 dark:text-red-400">
          A new conversation did not start: {startError}
        </p>
      {/if}
      <!-- The failure alert above can show the same error already. -->
      {#if sendError && !(conversation.state === 'failed' && conversation.lastError?.includes(sendError))}
        <p
          role="alert"
          class="mb-1.5 px-1 text-sm [overflow-wrap:anywhere] text-red-700 dark:text-red-400"
        >
          The message was not sent: {sendError} Your text is still here.
        </p>
      {/if}
      <MessageBox
        bind:this={messageBox}
        value={content}
        label="Message to {conversation.title}"
        {sending}
        disabled={conversation.state === 'starting' || startingNew}
        oninput={updateDraft}
        onsend={() => void send()}
      />
    </div>
  {/if}
</section>
