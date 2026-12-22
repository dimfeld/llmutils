<script lang="ts">
  import { resolve } from '$app/paths';
  import type { SessionData } from '$lib/types/session.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { findParentSession, listChildSessions } from '$lib/utils/session_nesting.js';
  import { sessionDisplayName } from '$lib/utils/session_window_title.js';

  let { session }: { session: SessionData } = $props();
  const sessionManager = useSessionManager();

  let parent = $derived(
    session.parentChatId ? findParentSession(session, sessionManager.sessions.values()) : null
  );
  let children = $derived(
    session.sessionInfo.projectChatId
      ? listChildSessions(session, sessionManager.sessions.values())
      : []
  );

  /** The target can be in another project than the current page. */
  function sessionLink(target: SessionData): string {
    return resolve(
      `/projects/${target.projectId ?? 'all'}/sessions/${encodeURIComponent(target.connectionId)}`
    );
  }

  function stateLabel(child: SessionData): string {
    if (child.status === 'host_offline') return 'Host offline';
    if (child.status !== 'active') return 'Ended';
    return child.activePrompts.length > 0 ? 'Needs input' : 'Active';
  }
</script>

{#if session.parentChatId}
  <div class="flex min-w-0 gap-1 text-xs text-muted-foreground" data-testid="session-parent">
    <span class="shrink-0">Started by</span>
    {#if parent}
      <a href={sessionLink(parent)} class="truncate hover:text-foreground hover:underline"
        >{sessionDisplayName(parent.sessionInfo)}</a
      >
    {:else}
      <span class="truncate">a session that is not in the list</span>
    {/if}
  </div>
{/if}
{#if children.length > 0}
  <div class="flex min-w-0 gap-1 text-xs text-muted-foreground">
    <span class="shrink-0">Started sessions:</span>
    <ul
      class="flex max-h-16 min-w-0 flex-wrap gap-x-3 overflow-y-auto"
      aria-label="Started sessions"
    >
      {#each children as child (child.connectionId)}
        <li class="flex max-w-full min-w-0 gap-1">
          <a href={sessionLink(child)} class="truncate hover:text-foreground hover:underline"
            >{sessionDisplayName(child.sessionInfo)}</a
          >
          <span
            class={[
              'shrink-0',
              stateLabel(child) === 'Needs input' && 'text-blue-700 dark:text-blue-400',
            ]}>({stateLabel(child)})</span
          >
        </li>
      {/each}
    </ul>
  </div>
{/if}
