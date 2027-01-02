<script lang="ts">
  import type { AgentEventSettings } from '$tim/agent_events.js';
  import { tick, untrack, type Snippet } from 'svelte';
  import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';

  import type { AgentConversationView } from '#lib/remote/agent_conversations.remote.js';
  import type { AgentConversationState } from '#lib/types/agent_conversation.js';
  import type { AgentEventAttribution, AgentModelChoice } from '$tim/db/agent_conversation.js';
  import { agentAlertsEnabled, setAgentAlertsEnabled } from '#lib/stores/agent_notifications.js';
  import { agentModelKey, agentModelLabel } from '#lib/utils/agent_model_choice.js';
  import { formatMessageTimestamp } from '#lib/utils/message_formatting.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import { AgentInstructionsDraft } from './agent_instructions_draft.svelte.js';
  import AgentApprovalCard from './AgentApprovalCard.svelte';
  import AgentEventToggles from './AgentEventToggles.svelte';
  import AgentInstructionsEditor from './AgentInstructionsEditor.svelte';
  import AgentModelSelect from './AgentModelSelect.svelte';
  import MarkdownContent from './MarkdownContent.svelte';
  import MessageBox from './MessageBox.svelte';
  import * as Popover from './ui/popover/index.js';

  /**
   * The selector, the history, and the message box of the conversations of an agent. The parent
   * loads the data and does the operations. An operation that fails must reject.
   *
   * Keep it mounted while the user switches conversations. It holds the pending operations and
   * errors of each conversation.
   */
  let {
    conversation,
    projectId = null,
    selectedId = null,
    unavailable = null,
    draft,
    onDraftChange,
    onSend,
    onDecideApproval,
    onStartNew,
    onCreateTask,
    onSetDefaults,
    onSetEvents,
    onLoadInstructions,
    onSaveInstructions,
    onOpenConversation,
    onShowEarlier,
    sessionHref = null,
    prompt,
    unread = { main: false, ids: new Set() },
  }: {
    conversation: AgentConversationView;
    /** The project of a project agent. Null for the overseer, which has none. */
    projectId?: number | null;
    /** The conversation that the user selected. Null selects the main conversation. */
    selectedId?: string | null;
    /** Set when `conversation` is not the selected one, which then shows no history or input. */
    unavailable?: 'loading' | 'failed' | null;
    /** The unsent text of the message box. */
    draft: string;
    onDraftChange: (conversationId: string, draft: string) => void;
    onSend: (conversationId: string, content: string) => Promise<void>;
    /** The decision of the user about an approval card of the conversation. */
    onDecideApproval: (
      conversationId: string,
      approvalId: string,
      decision: 'approve' | 'reject'
    ) => Promise<void>;
    /**
     * Replaces a failed conversation. Without a choice, the replacement keeps the agent and model.
     * Resolves with the ID of the replacement.
     */
    onStartNew: (conversationId: string, choice?: AgentModelChoice) => Promise<string>;
    /**
     * Creates and opens a task conversation, without a choice with the defaults. Resolves with its
     * ID.
     */
    onCreateTask: (choice?: AgentModelChoice) => Promise<string>;
    /** Saves the agent and model of new conversations. */
    onSetDefaults: (choice: AgentModelChoice) => Promise<void>;
    /** Saves the events that the overseer reports. */
    onSetEvents: (events: AgentEventSettings) => Promise<void>;
    /** The instructions of the user for the agent. */
    onLoadInstructions: () => Promise<string>;
    onSaveInstructions: (content: string) => Promise<void>;
    /** Null opens the main conversation. */
    onOpenConversation: (conversationId: string | null) => void;
    onShowEarlier: () => void;
    /** The page of the live session, or null. */
    sessionHref?: string | null;
    /** The open prompt of the live session, to answer it here. */
    prompt?: Snippet;
    /** The conversations of this agent with an unread report. */
    unread?: { main: boolean; ids: ReadonlySet<string> };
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

  const REPORT_LABELS: Record<AgentEventAttribution['kind'], string> = {
    needs_input: 'Session needs input',
    turn_ended: 'Session ended a turn',
    finished: 'Session finished',
    failed: 'Session failed',
    cancelled: 'Work cancelled',
    ended: 'Session ended',
    update: 'Project update',
  };

  let conversationId = $derived(conversation.id);
  let latestMessageSeq = $derived(conversation.messages.at(-1)?.seq);
  let lastSeenMessageSeq = $state<number>();
  let followLatest = $derived.by((): boolean => {
    void conversationId;
    return true;
  });
  let scrollContainer: HTMLDivElement | undefined = $state();
  // A different conversation has its own draft, also when the text of the two is the same.
  let content = $derived.by(() => {
    void conversationId;
    return draft;
  });
  /** The value of the selector. The main conversation has the empty value. */
  let selection = $derived.by((): string => {
    if (unavailable) return selectedId ?? '';
    return conversation.kind === 'main' && !conversation.archived ? '' : conversation.id;
  });
  let title = $derived.by((): string => {
    if (!unavailable) return conversation.title;
    if (!selectedId) return conversation.agentName;
    const selected = [...conversation.tasks, ...conversation.earlierConversations].find(
      (other) => other.id === selectedId
    );
    return selected?.title ?? 'Conversation';
  });
  // By conversation ID, because an operation can end after the user opened another conversation.
  const sending = new SvelteSet<string>();
  const sendErrors = new SvelteMap<string, string>();
  // By approval ID.
  const deciding = new SvelteSet<string>();
  const decisionErrors = new SvelteMap<string, string>();
  const startingNew = new SvelteSet<string>();
  const startErrors = new SvelteMap<string, string>();
  let creating = $state(false);
  let createError = $derived.by((): string | null => {
    void selection;
    return null;
  });
  let sendError = $derived(sendErrors.get(conversationId));
  let optionsOpen = $state(false);
  // Read again each time the panel opens.
  let alertsEnabled = $derived.by(() => {
    void optionsOpen;
    return agentAlertsEnabled();
  });
  // Outside the panel, which unmounts when it closes, so that unsaved edits stay.
  const instructions = new AgentInstructionsDraft();
  let savingDefaults = $state(false);
  // By key, so that a reload of the data with the same default keeps the selection.
  let defaultKey = $derived(agentModelKey(conversation.defaults));
  /** The selection of the options panel. */
  let pickedKey = $derived(defaultKey);
  let picked = $derived(
    conversation.modelOptions.find((choice) => agentModelKey(choice) === pickedKey) ??
      conversation.defaults
  );
  /** The agents and models that the user selected for replacements of failed conversations. */
  const replacementChoices = new SvelteMap<string, AgentModelChoice>();
  let replacementChoice = $derived(replacementChoices.get(conversationId) ?? conversation.choice);
  let messageBox: MessageBox | undefined = $state();
  /** A new conversation whose message box gets the focus when it shows. */
  let focusId: string | null = null;

  function originLabel(source: AgentConversationView['messages'][number]['source']): string {
    switch (source) {
      case 'user':
        return 'You';
      case 'agent':
        return conversation.agentName;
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

  function handleScroll(event: Event & { currentTarget: HTMLDivElement }): void {
    const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
    const atBottom = scrollHeight - scrollTop - clientHeight < 50;
    if (followLatest && !atBottom) lastSeenMessageSeq = latestMessageSeq;
    followLatest = atBottom;
  }

  function scrollToLatest(): void {
    followLatest = true;
    if (scrollContainer) scrollContainer.scrollTop = scrollContainer.scrollHeight;
  }

  // Follow the newest message even when it replaces an older message of the same height.
  $effect(() => {
    void latestMessageSeq;
    const node = scrollContainer;
    if (node && untrack(() => followLatest)) node.scrollTop = node.scrollHeight;
  });

  function observeTranscriptSize(node: HTMLDivElement): () => void {
    const observer = new ResizeObserver(() => {
      if (followLatest) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }

  function updateDraft(value: string): void {
    sendErrors.delete(conversationId);
    content = value;
    onDraftChange(conversationId, value);
  }

  async function send(): Promise<void> {
    const id = conversationId;
    sending.add(id);
    sendErrors.delete(id);
    try {
      await onSend(id, content);
      onDraftChange(id, '');
      if (conversationId === id) {
        content = '';
        if (!unavailable) scrollToLatest();
      }
    } catch (err) {
      sendErrors.set(id, extractRemoteErrorMessage(err));
    } finally {
      sending.delete(id);
    }
  }

  async function decide(approvalId: string, decision: 'approve' | 'reject'): Promise<void> {
    if (deciding.has(approvalId)) return;
    deciding.add(approvalId);
    decisionErrors.delete(approvalId);
    try {
      await onDecideApproval(conversationId, approvalId, decision);
    } catch (err) {
      decisionErrors.set(approvalId, extractRemoteErrorMessage(err));
    } finally {
      deciding.delete(approvalId);
    }
  }

  function focusNewConversation(node: HTMLElement): void {
    if (focusId !== conversationId) return;
    focusId = null;
    node.querySelector('textarea')?.focus();
  }

  /** The message box of a new conversation can show now, or later after it loads. */
  async function focusWhenShown(id: string): Promise<void> {
    focusId = id;
    await tick();
    if (focusId === id && conversationId === id && !unavailable) {
      focusId = null;
      messageBox?.focus();
    }
  }

  async function startNew(): Promise<void> {
    const id = conversationId;
    startingNew.add(id);
    startErrors.delete(id);
    try {
      await focusWhenShown(await onStartNew(id, replacementChoices.get(id)));
    } catch (err) {
      startErrors.set(id, extractRemoteErrorMessage(err));
    } finally {
      startingNew.delete(id);
    }
  }

  async function createTask(choice?: AgentModelChoice): Promise<void> {
    if (creating) return;
    creating = true;
    createError = null;
    optionsOpen = false;
    try {
      await focusWhenShown(await onCreateTask(choice));
    } catch (err) {
      createError = `A new conversation was not created: ${extractRemoteErrorMessage(err)}`;
    } finally {
      creating = false;
    }
  }

  let savingEvents = $state(false);
  let eventsError = $state<string | null>(null);

  async function saveEvents(events: AgentEventSettings): Promise<void> {
    savingEvents = true;
    eventsError = null;
    try {
      await onSetEvents(events);
    } catch (err) {
      eventsError = `The events were not saved: ${extractRemoteErrorMessage(err)}`;
    } finally {
      savingEvents = false;
    }
  }

  async function saveDefaults(choice: AgentModelChoice): Promise<void> {
    savingDefaults = true;
    createError = null;
    try {
      await onSetDefaults(choice);
      optionsOpen = false;
    } catch (err) {
      optionsOpen = false;
      createError = `The default was not saved: ${extractRemoteErrorMessage(err)}`;
    } finally {
      savingDefaults = false;
    }
  }
</script>

<section class="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={title}>
  <div
    class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2"
  >
    <h1 class="min-w-0 truncate text-base font-semibold text-foreground">{title}</h1>
    <div class="text-sm text-muted-foreground" aria-live="polite" data-testid="conversation-state">
      {#if !unavailable && !conversation.archived}
        <span class="inline-flex items-center gap-1.5">
          <span class={['size-2 rounded-full', STATE_DOTS[conversation.state]]} aria-hidden="true"
          ></span>
          {STATE_LABELS[conversation.state]}
        </span>
      {/if}
    </div>
    {#if !unavailable}
      <span class="min-w-0 truncate text-xs text-muted-foreground" data-testid="conversation-model">
        {agentModelLabel(conversation.choice)}
      </span>
    {/if}
    {#if sessionHref && !unavailable && !conversation.archived}
      <a href={sessionHref} class="text-sm text-primary underline-offset-2 hover:underline">
        Open session
      </a>
    {/if}
    <div class="ml-auto flex max-w-full min-w-0 items-center gap-2">
      <select
        class="max-w-64 min-w-0 rounded-md border border-input bg-background px-2 py-1 text-sm"
        aria-label="Conversation"
        value={selection}
        onchange={(e) => onOpenConversation(e.currentTarget.value || null)}
      >
        <option value=""
          >{unread.main ? '● ' : ''}Main conversation{conversation.mainNeedsApproval
            ? ' (needs approval)'
            : ''}{unread.main ? ' (unread)' : ''}</option
        >
        {#if conversation.tasks.length > 0}
          <optgroup label="Tasks">
            {#each conversation.tasks as task (task.id)}
              <option value={task.id}
                >{unread.ids.has(task.id) ? '● ' : ''}{task.title}{task.needsApproval
                  ? ' (needs approval)'
                  : ''}{unread.ids.has(task.id) ? ' (unread)' : ''}</option
              >
            {/each}
          </optgroup>
        {/if}
        {#if conversation.earlierConversations.length > 0}
          <optgroup label="Archived">
            {#each conversation.earlierConversations as earlier (earlier.id)}
              <option value={earlier.id}>
                {earlier.kind === 'main' ? 'Main' : earlier.title}, archived {new Date(
                  earlier.archivedAt
                ).toLocaleString()}
              </option>
            {/each}
          </optgroup>
        {/if}
      </select>
      <button
        type="button"
        class="shrink-0 rounded-md border border-border px-2 py-1 text-sm hover:bg-muted disabled:opacity-50"
        disabled={creating}
        onclick={() => void createTask()}
      >
        New conversation
      </button>
      <Popover.Root bind:open={optionsOpen}>
        <Popover.Trigger
          class="shrink-0 rounded-md border border-border p-1.5 hover:bg-muted"
          aria-label="Agent, model, and instructions"
        >
          <SlidersHorizontalIcon class="size-4" aria-hidden="true" />
        </Popover.Trigger>
        <Popover.Content
          align="end"
          class="max-h-(--bits-popover-content-available-height) w-96 max-w-[calc(100vw-2rem)] overflow-y-auto"
        >
          <p class="text-muted-foreground">
            Default: {agentModelLabel(conversation.defaults)}
          </p>
          <AgentModelSelect
            options={conversation.modelOptions}
            value={picked}
            onchange={(choice) => (pickedKey = agentModelKey(choice))}
          />
          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              class="rounded-md border border-border px-2 py-1 hover:bg-muted disabled:opacity-50"
              disabled={creating}
              onclick={() => void createTask(picked)}
            >
              Create conversation
            </button>
            <button
              type="button"
              class="rounded-md border border-border px-2 py-1 hover:bg-muted disabled:opacity-50"
              disabled={savingDefaults || agentModelKey(picked) === defaultKey}
              onclick={() => void saveDefaults(picked)}
            >
              Save as default
            </button>
          </div>
          <label class="flex items-center gap-2 border-t border-border pt-2">
            <input
              type="checkbox"
              checked={alertsEnabled}
              onchange={(event) => {
                alertsEnabled = event.currentTarget.checked;
                setAgentAlertsEnabled(alertsEnabled);
              }}
            />
            Browser alerts for agent reports (this browser)
          </label>
          <AgentInstructionsEditor
            draft={instructions}
            onLoad={onLoadInstructions}
            onSave={onSaveInstructions}
          />
          {#if conversation.eventSettings}
            <fieldset class="space-y-2 border-t border-border pt-2">
              <legend class="font-medium">Events</legend>
              <p class="text-muted-foreground">
                The main conversation of the overseer gets a report for each selected event, of
                projects without an enabled project agent.
              </p>
              <AgentEventToggles
                idPrefix="overseer-event"
                value={conversation.eventSettings}
                disabled={savingEvents}
                onchange={(events) => void saveEvents(events)}
              />
              {#if eventsError}
                <p role="alert" class="text-red-700 dark:text-red-400">{eventsError}</p>
              {/if}
            </fieldset>
          {/if}
        </Popover.Content>
      </Popover.Root>
    </div>
  </div>
  {#if createError}
    <p role="alert" class="shrink-0 px-4 py-2 text-sm text-red-700 dark:text-red-400">
      {createError}
    </p>
  {/if}

  {#if unavailable}
    <p class="min-h-0 flex-1 p-4 text-sm text-muted-foreground">
      {unavailable === 'loading'
        ? 'Loading the conversation…'
        : 'This conversation is not available. Select a different one.'}
    </p>
  {:else}
    <div class="relative flex min-h-0 flex-1 flex-col">
      {#key conversation.id}
        <!-- The focus lets a keyboard user scroll the history. -->
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div
          class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
          tabindex="0"
          role="region"
          aria-label="Messages"
          bind:this={scrollContainer}
          style:overflow-anchor={followLatest ? 'none' : undefined}
          onscroll={handleScroll}
          {@attach observeTranscriptSize}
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
                  {#if message.source === 'event'}
                    <details class="group/event w-full min-w-0 text-sm text-muted-foreground">
                      <summary
                        class="flex min-w-0 cursor-pointer items-center gap-2 overflow-hidden text-xs hover:text-foreground"
                      >
                        <ChevronRight
                          class="size-3.5 shrink-0 transition-transform group-open/event:rotate-90"
                          aria-hidden="true"
                        />
                        <span class="shrink-0 font-medium text-foreground">
                          {message.attribution
                            ? `tim: ${REPORT_LABELS[message.attribution.kind]}`
                            : originLabel(message.source)}
                        </span>
                        <time class="shrink-0 tabular-nums" datetime={message.createdAt}>
                          {formatMessageTimestamp(message.createdAt)}
                        </time>
                        <span class="min-w-0 truncate"
                          >{message.content.replace(/\s+/g, ' ').trim()}</span
                        >
                      </summary>
                      <div class="mt-1 border-l-2 border-border pl-3 whitespace-pre-wrap">
                        {message.content}
                      </div>
                      {#if message.attribution?.sessionHref || message.attribution?.work}
                        <div class="mt-1 flex gap-2 pl-3 text-xs">
                          {#if message.attribution?.sessionHref}
                            <a
                              href={message.attribution.sessionHref}
                              class="text-primary underline-offset-2 hover:underline"
                              >Open session</a
                            >
                          {/if}
                          {#if message.attribution?.work}
                            <a
                              href={message.attribution.work.href}
                              class="text-primary underline-offset-2 hover:underline"
                              >{message.attribution.work.label}</a
                            >
                          {/if}
                        </div>
                      {/if}
                    </details>
                  {:else}
                    <div class="mb-0.5 flex gap-2 text-xs">
                      <span class="font-medium text-foreground">
                        {message.attribution
                          ? `tim: ${REPORT_LABELS[message.attribution.kind]}`
                          : originLabel(message.source)}
                      </span>
                      <time class="text-muted-foreground tabular-nums" datetime={message.createdAt}>
                        {formatMessageTimestamp(message.createdAt)}
                      </time>
                      {#if message.attribution?.sessionHref}
                        <a
                          href={message.attribution.sessionHref}
                          class="text-primary underline-offset-2 hover:underline"
                        >
                          Open session
                        </a>
                      {/if}
                      {#if message.attribution?.work}
                        <a
                          href={message.attribution.work.href}
                          class="text-primary underline-offset-2 hover:underline"
                        >
                          {message.attribution.work.label}
                        </a>
                      {/if}
                    </div>
                    {#if message.source === 'agent'}
                      <div class="w-full min-w-0 text-[0.9375rem] leading-relaxed">
                        <MarkdownContent
                          content={message.content}
                          class="chat-markdown"
                          openExternalLinksInNewTab
                          planLinkProjectId={projectId}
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
                  {/if}
                </li>
              {/each}
            </ol>
          </div>
        </div>
      {/key}
      {#if !followLatest && latestMessageSeq !== undefined}
        <button
          type="button"
          class="absolute bottom-3 left-1/2 flex h-9 -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-popover px-3 text-xs font-medium text-popover-foreground shadow-md hover:bg-muted pointer-coarse:h-11 pointer-coarse:px-4"
          onclick={scrollToLatest}
        >
          <ArrowDownIcon class="size-4" aria-hidden="true" />
          {latestMessageSeq !== lastSeenMessageSeq ? 'New messages' : 'Jump to latest'}
        </button>
      {/if}
    </div>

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
          Return to the main conversation
        </button>
      </div>
    {:else}
      {#if conversation.approvals.length > 0}
        <div
          class="max-h-[50%] shrink-0 overflow-y-auto border-t border-border bg-muted/40"
          role="region"
          aria-label="Approvals"
        >
          <div class="mx-auto flex w-full max-w-4xl flex-col gap-3 px-4 py-3">
            {#each conversation.approvals as approval (approval.id)}
              <AgentApprovalCard
                {approval}
                deciding={deciding.has(approval.id)}
                error={decisionErrors.get(approval.id) ?? null}
                onDecide={(decision) => void decide(approval.id, decision)}
              />
            {/each}
          </div>
        </div>
      {/if}
      {#if prompt}
        <div
          class="max-h-[50%] shrink-0 overflow-y-auto border-t border-border bg-muted/40"
          role="region"
          aria-label="Agent prompt"
        >
          {@render prompt()}
        </div>
      {:else if conversation.state === 'waiting' && sessionHref && !conversation.approvals.some((approval) => approval.state === 'pending')}
        <p class="shrink-0 border-t border-border px-4 py-2 text-sm">
          The agent waits for your answer. <a href={sessionHref} class="text-primary underline"
            >Answer on the session page</a
          >.
        </p>
      {/if}

      <div
        class="mx-auto w-full max-w-4xl shrink-0 px-3 pt-2 pb-[calc(0.75rem+var(--safe-bottom))]"
      >
        {#if conversation.state === 'failed'}
          <div
            class="mb-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm [overflow-wrap:anywhere]"
          >
            <div role="alert" class="max-h-32 overflow-y-auto text-red-700 dark:text-red-400">
              {conversation.lastError ?? 'The agent process did not stop and gets no more input.'}
            </div>
            <div class="mt-2 flex flex-wrap items-center gap-2">
              <AgentModelSelect
                label="Agent and model of the new conversation"
                options={conversation.modelOptions}
                value={replacementChoice}
                disabled={startingNew.has(conversationId)}
                onchange={(choice) => replacementChoices.set(conversationId, choice)}
              />
              <button
                type="button"
                class="prompt-button border border-border bg-background hover:bg-muted"
                disabled={startingNew.has(conversationId) || sending.has(conversationId)}
                onclick={() => void startNew()}
              >
                Start new conversation
              </button>
              <span class="text-muted-foreground">You can also send a message to try again.</span>
            </div>
          </div>
        {/if}
        {#if startErrors.has(conversationId)}
          <p role="alert" class="mb-1.5 px-1 text-sm text-red-700 dark:text-red-400">
            A new conversation did not start: {startErrors.get(conversationId)}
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
        <div {@attach focusNewConversation}>
          <MessageBox
            bind:this={messageBox}
            value={content}
            label="Message to {conversation.agentName}"
            sending={sending.has(conversationId)}
            disabled={conversation.state === 'starting' || startingNew.has(conversationId)}
            oninput={updateDraft}
            onsend={() => void send()}
          />
        </div>
      </div>
    {/if}
  {/if}
</section>
