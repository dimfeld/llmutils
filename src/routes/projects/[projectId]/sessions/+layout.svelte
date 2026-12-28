<script lang="ts">
  import { page } from '$app/state';
  import SessionList from '#lib/components/SessionList.svelte';
  import CollapsibleItemSidebar from '#lib/components/CollapsibleItemSidebar.svelte';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import type { Snippet } from 'svelte';
  import { isClearInactiveSessionsShortcut } from '#lib/utils/keyboard_shortcuts.js';
  import { isSessionDismissable } from '#lib/utils/session_status.js';

  let { children }: { children: Snippet } = $props();

  const sessionManager = useSessionManager();
  let status = $derived(sessionManager.connectionStatus);
  let selectedId = $derived(page.params.connectionId ?? null);
  let detailActive = $derived(page.route.id !== '/projects/[projectId]/sessions');
  let projectId = $derived(page.params.projectId);
  let hasInactiveSessions = $derived(
    [...sessionManager.sessions.values()].some((s) => isSessionDismissable(s.status))
  );

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || !isClearInactiveSessionsShortcut(event)) return;
    // Always stop the key, so that Option+C never types "ç" on this page.
    event.preventDefault();
    if (hasInactiveSessions) {
      void sessionManager.dismissInactiveSessions();
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<!-- Left pane: session list; right pane: session detail or empty state -->
<CollapsibleItemSidebar
  label="Sessions"
  class="overflow-y-auto"
  {detailActive}
  detailClass="overflow-hidden"
  showBackBar={false}
>
  <div
    class="sticky top-0 z-10 flex min-h-11 items-center justify-between border-b border-border bg-background px-3 py-1.5"
  >
    <div class="flex items-center gap-2">
      <h3 class="text-sm font-semibold text-foreground">Sessions</h3>
      <button
        class="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground pointer-coarse:py-2"
        onclick={() => (sessionManager.showOverseerSessions = !sessionManager.showOverseerSessions)}
        aria-pressed={sessionManager.showOverseerSessions}
      >
        {sessionManager.showOverseerSessions ? 'Hide Overseer' : 'Show Overseer'}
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
    </div>
    {#if status === 'reconnecting'}
      <span class="text-xs text-amber-500">Reconnecting...</span>
    {:else if status === 'disconnected'}
      <span class="text-xs text-red-500">Disconnected</span>
    {/if}
  </div>
  <SessionList
    groups={sessionManager.sessionGroups}
    selectedSessionId={selectedId}
    sessionHref={(connectionId) =>
      `/projects/${projectId}/sessions/${encodeURIComponent(connectionId)}`}
  />
  {#snippet detail()}
    {@render children()}
  {/snippet}
</CollapsibleItemSidebar>
