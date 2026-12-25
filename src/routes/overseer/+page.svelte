<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';

  import AgentConversation from '#lib/components/AgentConversation.svelte';
  import PromptRenderer from '#lib/components/PromptRenderer.svelte';
  import {
    createAgentTaskConversation,
    getAgentConversationView,
    getAgentInstructions,
    saveAgentInstructions,
    sendAgentConversationMessage,
    setAgentConversationDefaults,
    startNewAgentConversation,
    type AgentConversationView,
  } from '#lib/remote/agent_conversations.remote.js';
  import { projectUrl } from '#lib/stores/project.svelte.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { useUIState } from '#lib/stores/ui_state.svelte.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import type { AgentModelChoice } from '$tim/db/agent_conversation.js';

  const MESSAGE_PAGE_SIZE = 100;

  const sessionManager = useSessionManager();
  const uiState = useUIState();

  /** The conversation that the user opened. Without one, the main conversation shows. */
  let selectedId = $derived(page.url.searchParams.get('conversation') ?? undefined);
  let messageLimit = $derived.by(() => {
    void selectedId;
    return MESSAGE_PAGE_SIZE;
  });
  let viewQuery = $derived(getAgentConversationView({ conversationId: selectedId, messageLimit }));

  // Keep the history while a query with a different limit or conversation loads, or fails.
  let lastView: AgentConversationView | undefined;
  let view = $derived.by(() => {
    lastView = viewQuery.current ?? lastView;
    return lastView;
  });

  // The last data can be of the conversation that the user left. It must get no input.
  let unavailable = $derived.by((): 'loading' | 'failed' | null => {
    const loaded = selectedId
      ? view?.id === selectedId
      : view?.kind === 'main' && view.archived === false;
    if (loaded) return null;
    return viewQuery.error ? 'failed' : 'loading';
  });

  let activePrompt = $derived.by(() => {
    const session = view?.connectionId ? sessionManager.sessions.get(view.connectionId) : undefined;
    return session && !session.isReplaying ? session.activePrompts[0] : undefined;
  });

  async function refresh(): Promise<void> {
    try {
      await viewQuery.refresh();
    } catch {
      // The query keeps the last data and has the error, which the page shows.
    }
  }

  onMount(() =>
    sessionManager.onEvent((eventName) => {
      // `session:list` arrives after each connection, so nothing is missed during a disconnect.
      if (eventName === 'agent-conversation:updated' || eventName === 'session:list') {
        void refresh();
      }
    })
  );

  function draftKey(conversationId: string): string {
    return `agent-conversation:${conversationId}`;
  }

  async function send(conversationId: string, content: string): Promise<void> {
    try {
      await sendAgentConversationMessage({ conversationId, content });
    } finally {
      void refresh();
    }
  }

  async function startNew(conversationId: string, choice?: AgentModelChoice): Promise<string> {
    const from = page.url.href;
    const isTask = view?.kind === 'task';
    const next = await startNewAgentConversation({ conversationId, choice });
    // Do not move a user who opened another conversation in the meantime.
    if (page.url.href === from && (isTask || selectedId)) {
      await openConversation(isTask ? next.conversationId : null);
    }
    await refresh();
    return next.conversationId;
  }

  async function createTask(choice?: AgentModelChoice): Promise<string> {
    const from = page.url.href;
    const { conversationId } = await createAgentTaskConversation({ choice });
    if (page.url.href === from) await openConversation(conversationId);
    return conversationId;
  }

  async function setDefaults(choice: AgentModelChoice): Promise<void> {
    await setAgentConversationDefaults(choice);
    await refresh();
  }

  async function loadInstructions(): Promise<string> {
    const query = getAgentInstructions();
    // The file can have changed since an earlier load.
    await query.refresh();
    return await query;
  }

  async function saveInstructions(content: string): Promise<void> {
    await saveAgentInstructions({ content });
  }

  async function openConversation(conversationId: string | null): Promise<void> {
    const query = conversationId ? `?conversation=${encodeURIComponent(conversationId)}` : '';
    await goto(`/overseer${query}`, { reset: false });
  }
</script>

<svelte:head><title>Overseer - tim</title></svelte:head>

{#snippet prompt()}
  {#if activePrompt && view?.connectionId}
    {#key activePrompt.requestId}
      <PromptRenderer prompt={activePrompt} connectionId={view.connectionId} />
    {/key}
  {/if}
{/snippet}

<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  {#if viewQuery.error}
    <p role="alert" class="shrink-0 px-4 py-2 text-sm text-red-700 dark:text-red-400">
      The conversation did not load: {extractRemoteErrorMessage(viewQuery.error)}
      {#if !view && selectedId}
        <a href="/overseer" class="underline">Open the main conversation</a>
      {/if}
    </p>
  {/if}
  {#if view}
    <AgentConversation
      conversation={view}
      selectedId={selectedId ?? null}
      {unavailable}
      draft={uiState.getSessionState(draftKey(view.id)).messageDraft}
      onDraftChange={(id, messageDraft) => uiState.setSessionState(draftKey(id), { messageDraft })}
      onSend={send}
      onStartNew={startNew}
      onCreateTask={createTask}
      onSetDefaults={setDefaults}
      onLoadInstructions={loadInstructions}
      onSaveInstructions={saveInstructions}
      onOpenConversation={(id) => void openConversation(id)}
      onShowEarlier={() => (messageLimit += MESSAGE_PAGE_SIZE)}
      sessionHref={view.connectionId
        ? projectUrl('all', `sessions/${encodeURIComponent(view.connectionId)}`)
        : null}
      prompt={activePrompt ? prompt : undefined}
    />
  {:else if !viewQuery.error}
    <p class="p-4 text-sm text-muted-foreground">Loading the conversation…</p>
  {/if}
</div>
