<script lang="ts">
  import { page } from '$app/state';
  import { findAgentUnread } from '#lib/stores/agent_unread.svelte.js';
  import { projectUrl } from '#lib/stores/project.svelte.js';
  import { tabsForProject } from '#lib/utils/tab_navigation.js';
  import type { ProjectKind } from '$tim/db/project.js';

  let {
    projectId,
    projectKind = null,
    agentEnabled = false,
    showSessionsAttentionDot = false,
    showInboxDot = false,
  }: {
    projectId: string;
    projectKind?: ProjectKind | null;
    agentEnabled?: boolean;
    showSessionsAttentionDot?: boolean;
    showInboxDot?: boolean;
  } = $props();

  let tabs = $derived(tabsForProject(projectId, projectKind, agentEnabled));

  let pathname = $derived(page.url.pathname);
  // The all-projects view has no agent.
  let agentUnreadReport = $derived(
    projectId === 'all' ? undefined : findAgentUnread(Number(projectId))
  );

  function isActive(slug: string): boolean {
    const parts = pathname.split('/');
    return parts[3] === slug; // /projects/{id}/{tab}
  }
</script>

<nav class="flex items-center gap-1 whitespace-nowrap" aria-label="Main navigation">
  {#each tabs as tab (tab.slug)}
    {@const active = isActive(tab.slug)}
    <a
      href={tab.slug === 'agent' && agentUnreadReport
        ? agentUnreadReport.href
        : projectUrl(projectId, tab.slug)}
      class="shrink-0 rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors {active
        ? 'bg-muted text-foreground'
        : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'}"
      aria-current={active ? 'page' : undefined}
      title={tab.label}
    >
      <span class="relative inline-flex items-start">
        {tab.label}
        {#if (tab.slug === 'sessions' && showSessionsAttentionDot) || (tab.slug === 'inbox' && showInboxDot) || (tab.slug === 'agent' && agentUnreadReport)}
          <span class="absolute -top-1 -right-2 h-2 w-2 rounded-full bg-blue-400" aria-hidden="true"
          ></span>
        {/if}
      </span>
    </a>
  {/each}
</nav>
