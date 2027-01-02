<script lang="ts">
  import type { AgentEventSettings } from '$tim/agent_events.js';
  import { onMount, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';

  import AgentConversation from '#lib/components/AgentConversation.svelte';
  import PromptRenderer from '#lib/components/PromptRenderer.svelte';
  import RelatedWorkPanel from '#lib/components/RelatedWorkPanel.svelte';
  import {
    createAgentTaskConversation,
    decideAgentApproval,
    getAgentConversationView,
    getAgentInstructions,
    getAgentRelatedWork,
    markAgentConversationSeen,
    saveAgentInstructions,
    setOverseerEvents,
    sendAgentConversationMessage,
    setAgentConversationDefaults,
    startNewAgentConversation,
    type AgentConversationView,
  } from '#lib/remote/agent_conversations.remote.js';
  import { agentUnread } from '#lib/stores/agent_unread.svelte.js';
  import { projectUrl } from '#lib/stores/project.svelte.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { useUIState } from '#lib/stores/ui_state.svelte.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import type { AgentModelChoice } from '$tim/db/agent_conversation.js';

  /**
   * The conversations of one agent: of the overseer, or with `projectId` of a project. The parent
   * must key this component by project, so that no text or operation goes to another agent.
   */
  let {
    projectId,
    basePath = projectId === undefined ? '/overseer' : `/projects/${projectId}/agent`,
  }: {
    projectId?: number;
    /** The path of the page that shows the agent. Its conversation links stay on this path. */
    basePath?: string;
  } = $props();

  const MESSAGE_PAGE_SIZE = 100;
  // The component is keyed by project, so these cannot change.
  // svelte-ignore state_referenced_locally
  const target = projectId === undefined ? {} : { projectId };

  const sessionManager = useSessionManager();
  const uiState = useUIState();

  /** The conversation that the user opened. Without one, the main conversation shows. */
  let selectedId = $derived(page.url.searchParams.get('conversation') ?? undefined);
  let messageLimit = $derived.by(() => {
    void selectedId;
    return MESSAGE_PAGE_SIZE;
  });
  let viewQuery = $derived(
    getAgentConversationView({ ...target, conversationId: selectedId, messageLimit })
  );

  /** The server refuses the view of a project agent only when the agent is disabled. */
  let disabled = $derived(projectId !== undefined && viewQuery.error?.status === 409);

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

  // Only for the selected conversation. Each one has its own query, so a late answer for an
  // earlier conversation does not show.
  let workId = $derived(!unavailable && !disabled ? view?.id : undefined);
  let workQuery = $derived(
    workId ? getAgentRelatedWork({ ...target, conversationId: workId }) : undefined
  );
  let work = $derived(
    workQuery?.current?.conversationId === workId ? workQuery?.current : undefined
  );

  let unreadReports = $derived(
    agentUnread.reports.filter((report) => report.projectId === (projectId ?? null))
  );
  let unread = $derived({
    main: unreadReports.some((report) => report.kind === 'main'),
    ids: new Set(unreadReports.map((report) => report.conversationId)),
  });

  let pageVisible = $state(true);

  // A session notification is read when the user sees its conversation.
  $effect(() => {
    if (!pageVisible || unavailable || disabled || !view?.connectionId) return;
    const session = sessionManager.sessions.get(view.connectionId);
    if (session && sessionManager.hasSessionAttention(session)) {
      untrack(() => sessionManager.acknowledgeSessionAttention(session.connectionId));
    }
  });

  // The user reads a report when its history shows on a visible page. The server must know that,
  // and the data and the visibility change without an action of the user.
  $effect(() => {
    if (!pageVisible || unavailable || disabled || !view) return;
    const report = unreadReports.find((each) => each.conversationId === view.id);
    const seq = view.messages.at(-1)?.seq;
    if (!report || seq === undefined || seq < report.seq) return;
    const conversationId = view.id;
    // A command changes its own state when it starts, which must not run this effect again.
    untrack(() =>
      markAgentConversationSeen({ ...target, conversationId, seq }).catch((err) => {
        console.warn('Failed to mark the conversation as read:', err);
      })
    );
  });

  let activePrompt = $derived.by(() => {
    const session = view?.connectionId ? sessionManager.sessions.get(view.connectionId) : undefined;
    return session && !session.isReplaying ? session.activePrompts[0] : undefined;
  });

  /** The events that can change the related work, but not the conversation itself. */
  const WORK_EVENTS: ReadonlySet<string> = new Set([
    'session:new',
    'session:update',
    'session:disconnect',
    'session:message',
    'session:prompt',
    'session:prompt-cleared',
    'session:dismissed',
    'managed:updated',
    'host:updated',
  ]);

  async function refreshWork(): Promise<void> {
    try {
      await workQuery?.refresh();
    } catch {
      // As for the view.
    }
  }

  async function refresh(): Promise<void> {
    void refreshWork();
    try {
      await viewQuery.refresh();
    } catch {
      // The query keeps the last data and has the error, which the page shows.
    }
  }

  onMount(() => {
    pageVisible = document.visibilityState === 'visible';
    return sessionManager.onEvent((eventName, payload) => {
      // `session:list` arrives after each connection, so nothing is missed during a disconnect.
      if (eventName === 'agent-conversation:updated' || eventName === 'session:list') {
        void refresh();
      } else if (WORK_EVENTS.has(eventName)) {
        void refreshWork();
      } else if (eventName === 'session:activity') {
        // Activity is frequent. It changes the list only when an idle session starts to work.
        const { connectionId } = payload as { connectionId: string };
        const wasIdle = work?.entries.some(
          (entry) => entry.state === 'idle' && entry.connectionId === connectionId
        );
        if (wasIdle) void refreshWork();
      }
    });
  });

  function draftKey(conversationId: string): string {
    return `agent-conversation:${conversationId}`;
  }

  async function send(conversationId: string, content: string): Promise<void> {
    try {
      await sendAgentConversationMessage({ ...target, conversationId, content });
    } finally {
      void refresh();
    }
  }

  async function decideApproval(
    conversationId: string,
    approvalId: string,
    decision: 'approve' | 'reject'
  ): Promise<void> {
    try {
      await decideAgentApproval({ ...target, conversationId, approvalId, decision });
    } finally {
      // Also after an error, because a different page can have the decision already.
      await refresh();
    }
  }

  async function startNew(conversationId: string, choice?: AgentModelChoice): Promise<string> {
    const from = page.url.href;
    const isTask = view?.kind === 'task';
    const next = await startNewAgentConversation({ ...target, conversationId, choice });
    // Do not move a user who opened another conversation in the meantime.
    if (page.url.href === from && (isTask || selectedId)) {
      await openConversation(isTask ? next.conversationId : null);
    }
    await refresh();
    return next.conversationId;
  }

  async function createTask(choice?: AgentModelChoice): Promise<string> {
    const from = page.url.href;
    const { conversationId } = await createAgentTaskConversation({ ...target, choice });
    if (page.url.href === from) await openConversation(conversationId);
    return conversationId;
  }

  async function setDefaults(choice: AgentModelChoice): Promise<void> {
    const baseRevision = view?.settingRevision ?? undefined;
    try {
      await setAgentConversationDefaults(
        projectId === undefined ? choice : { ...choice, ...target, baseRevision }
      );
    } finally {
      // After a conflict, the next save needs the current revision.
      await refresh();
    }
  }

  async function setEvents(events: AgentEventSettings): Promise<void> {
    try {
      await setOverseerEvents(events);
    } finally {
      await refresh();
    }
  }

  async function loadInstructions(): Promise<string> {
    const query = getAgentInstructions(target);
    // The file can have changed since an earlier load.
    await query.refresh();
    return await query;
  }

  async function saveInstructions(content: string): Promise<void> {
    await saveAgentInstructions({ ...target, content });
  }

  async function openConversation(conversationId: string | null): Promise<void> {
    const query = conversationId ? `?conversation=${encodeURIComponent(conversationId)}` : '';
    await goto(`${basePath}${query}`, { reset: false });
  }
</script>

<svelte:document
  onvisibilitychange={() => (pageVisible = document.visibilityState === 'visible')}
/>

<svelte:head>
  <title>{projectId === undefined ? 'Overseer' : (view?.agentName ?? 'Agent')} - tim</title>
</svelte:head>

{#snippet prompt()}
  {#if activePrompt && view?.connectionId}
    {#key activePrompt.requestId}
      <PromptRenderer prompt={activePrompt} connectionId={view.connectionId} />
    {/key}
  {/if}
{/snippet}

<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  {#if disabled}
    <p class="p-4 text-sm text-muted-foreground">
      The agent of this project is disabled. You can enable it in the
      <a href="/projects/{projectId}/settings" class="text-primary underline">project settings</a>.
    </p>
  {:else if viewQuery.error}
    <p role="alert" class="shrink-0 px-4 py-2 text-sm text-red-700 dark:text-red-400">
      The conversation did not load: {extractRemoteErrorMessage(viewQuery.error)}
      {#if !view && selectedId}
        <a href={basePath} class="underline">Open the main conversation</a>
      {/if}
    </p>
  {/if}
  {#if view && !disabled}
    <div class="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
      <AgentConversation
        conversation={view}
        projectId={projectId ?? null}
        selectedId={selectedId ?? null}
        {unavailable}
        draft={uiState.getSessionState(draftKey(view.id)).messageDraft}
        onDraftChange={(id, messageDraft) =>
          uiState.setSessionState(draftKey(id), { messageDraft })}
        onSend={send}
        onDecideApproval={decideApproval}
        onStartNew={startNew}
        onCreateTask={createTask}
        onSetDefaults={setDefaults}
        onSetEvents={setEvents}
        onLoadInstructions={loadInstructions}
        onSaveInstructions={saveInstructions}
        onOpenConversation={(id) => void openConversation(id)}
        onShowEarlier={() => (messageLimit += MESSAGE_PAGE_SIZE)}
        sessionHref={view.connectionId
          ? projectUrl('all', `sessions/${encodeURIComponent(view.connectionId)}`)
          : null}
        prompt={activePrompt ? prompt : undefined}
        {unread}
      />
      <RelatedWorkPanel
        {work}
        error={workQuery?.error ? extractRemoteErrorMessage(workQuery.error) : null}
      />
    </div>
  {:else if !viewQuery.error}
    <p class="p-4 text-sm text-muted-foreground">Loading the conversation…</p>
  {/if}
</div>
