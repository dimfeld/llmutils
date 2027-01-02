<script lang="ts">
  import { goto } from '$app/navigation';
  import { agentUnread, findAgentUnread } from '#lib/stores/agent_unread.svelte.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { agentSubtabHref, findAgentSessions, type AgentListItem } from '#lib/utils/agent_list.js';
  import {
    isListNavEvent,
    isMatchingListNavEvent,
    getAdjacentItem,
    getAdjacentMatchingItem,
    scrollListItemIntoView,
  } from '#lib/utils/keyboard_nav.js';

  let {
    agents,
    selectedKey,
    routeProjectId,
  }: {
    agents: AgentListItem[];
    selectedKey: string | null;
    /** The project context of the page. The links of the agents keep it. */
    routeProjectId: string;
  } = $props();

  const sessionManager = useSessionManager();

  let rows = $derived(
    agents.map((agent) => {
      const sessions = findAgentSessions(sessionManager.sessions.values(), agent.projectId);
      const unread = agentUnread.reports.length > 0 ? findAgentUnread(agent.projectId) : undefined;
      return {
        ...agent,
        href: agentSubtabHref(routeProjectId, agent.key, unread),
        needsAttention:
          unread !== undefined ||
          sessions.some((session) => sessionManager.hasSessionAttention(session)),
        statusDot: sessions.some((session) => session.status === 'active')
          ? { class: 'bg-green-400', label: 'Active' }
          : sessions.length > 0
            ? { class: 'bg-amber-400', label: 'Host offline' }
            : null,
      };
    })
  );

  function handleKeydown(event: KeyboardEvent): void {
    const keys = rows.map((row) => row.key);
    let nextKey: string | null;
    const attentionDirection = isMatchingListNavEvent(event);
    if (attentionDirection) {
      event.preventDefault();
      nextKey = getAdjacentMatchingItem(keys, selectedKey, attentionDirection, (key) =>
        rows.some((row) => row.key === key && row.needsAttention)
      );
    } else {
      const direction = isListNavEvent(event);
      if (!direction) return;
      event.preventDefault();
      // An agent without a live session also has a page, so no agent is skipped.
      nextKey = getAdjacentItem(keys, selectedKey, direction);
    }

    const next = rows.find((row) => row.key === nextKey);
    if (!next) return;

    void goto(next.href).then(() => scrollListItemIntoView(next.key));
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<ul class="flex flex-col gap-0.5 p-2">
  {#each rows as row (row.key)}
    <li>
      <a
        href={row.href}
        data-list-item-id={row.key}
        aria-current={row.key === selectedKey ? 'page' : undefined}
        class="flex items-center gap-2 rounded-lg px-3 py-2.5 transition-colors
          {row.key === selectedKey ? 'bg-muted' : 'hover:bg-muted/50'}"
      >
        {#if row.statusDot}
          <span
            class="h-2 w-2 shrink-0 rounded-full {row.statusDot.class}"
            role="img"
            aria-label={row.statusDot.label}
            title={row.statusDot.label}
          ></span>
        {:else}
          <span class="h-2 w-2 shrink-0" aria-hidden="true"></span>
        {/if}
        <span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{row.name}</span>
        {#if row.needsAttention}
          <span
            class="h-2 w-2 shrink-0 rounded-full bg-blue-500"
            role="img"
            aria-label="Needs attention"
            title="Needs attention"
          ></span>
        {/if}
      </a>
    </li>
  {/each}
</ul>
