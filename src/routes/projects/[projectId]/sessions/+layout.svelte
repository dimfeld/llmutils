<script lang="ts">
  import { page } from '$app/state';
  import SessionList from '#lib/components/SessionList.svelte';
  import AgentList from '#lib/components/AgentList.svelte';
  import SessionsSubtabs from '#lib/components/SessionsSubtabs.svelte';
  import CollapsibleItemSidebar from '#lib/components/CollapsibleItemSidebar.svelte';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { agentUnread } from '#lib/stores/agent_unread.svelte.js';
  import { findAgentSessions, listAgents } from '#lib/utils/agent_list.js';
  import type { LayoutProps } from './$types';
  import { isClearInactiveSessionsShortcut } from '#lib/utils/keyboard_shortcuts.js';
  import { isSessionDismissable } from '#lib/utils/session_status.js';

  let { data, children }: LayoutProps = $props();

  const sessionManager = useSessionManager();
  let status = $derived(sessionManager.connectionStatus);
  let selectedId = $derived(page.params.connectionId ?? null);
  let agentsView = $derived(
    page.route.id?.startsWith('/projects/[projectId]/sessions/agents') ?? false
  );
  let detailActive = $derived(
    page.route.id !== '/projects/[projectId]/sessions' &&
      page.route.id !== '/projects/[projectId]/sessions/agents'
  );
  let projectId = $derived(page.params.projectId!);
  let agents = $derived(listAgents(data.projects));
  let agentsNeedAttention = $derived(
    agents.some(
      (agent) =>
        agentUnread.reports.some((report) => report.projectId === agent.projectId) ||
        findAgentSessions(sessionManager.sessions.values(), agent.projectId).some((session) =>
          sessionManager.hasSessionAttention(session)
        )
    )
  );
  let hasInactiveSessions = $derived(
    [...sessionManager.sessions.values()].some((s) => isSessionDismissable(s.status))
  );

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (agentsView || event.defaultPrevented || !isClearInactiveSessionsShortcut(event)) return;
    // Always stop the key, so that Option+C never types "ç" on this page.
    event.preventDefault();
    if (hasInactiveSessions) {
      void sessionManager.dismissInactiveSessions();
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<!-- Left pane: session or agent list; right pane: detail or empty state -->
<CollapsibleItemSidebar
  label={agentsView ? 'Agents' : 'Sessions'}
  class="overflow-y-auto"
  {detailActive}
  detailClass={agentsView ? 'flex flex-col overflow-hidden' : 'overflow-hidden'}
  showBackBar={agentsView}
>
  <div
    class="sticky top-0 z-10 flex min-h-11 items-center justify-between border-b border-border bg-background px-3 py-1.5"
  >
    <div class="flex items-center gap-2">
      <SessionsSubtabs
        {projectId}
        active={agentsView ? 'agents' : 'sessions'}
        {agentsNeedAttention}
      />
      {#if !agentsView}
        <button
          class="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground pointer-coarse:py-2"
          onclick={() => (sessionManager.showAgentSessions = !sessionManager.showAgentSessions)}
          aria-pressed={sessionManager.showAgentSessions}
        >
          {sessionManager.showAgentSessions ? 'Hide Agents' : 'Show Agents'}
        </button>
        {#if hasInactiveSessions}
          <button
            class="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground pointer-coarse:py-2"
            onclick={() => sessionManager.dismissInactiveSessions()}
            title="Clear inactive sessions (Alt/Option+C)"
          >
            Clear Inactive
          </button>
        {/if}
      {/if}
    </div>
    {#if status === 'reconnecting'}
      <span class="text-xs text-amber-500">Reconnecting...</span>
    {:else if status === 'disconnected'}
      <span class="text-xs text-red-500">Disconnected</span>
    {/if}
  </div>
  {#if agentsView}
    <AgentList {agents} selectedKey={page.params.agent ?? null} routeProjectId={projectId} />
  {:else}
    <SessionList
      groups={sessionManager.sessionGroups}
      selectedSessionId={selectedId}
      sessionHref={(connectionId) =>
        `/projects/${sessionManager.sessions.get(connectionId)?.projectId ?? projectId}/sessions/${encodeURIComponent(connectionId)}`}
    />
  {/if}
  {#snippet detail()}
    {@render children()}
  {/snippet}
</CollapsibleItemSidebar>
