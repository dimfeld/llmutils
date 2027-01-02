<script lang="ts">
  let {
    projectId,
    active,
    agentsNeedAttention = false,
  }: {
    projectId: string;
    active: 'sessions' | 'agents';
    agentsNeedAttention?: boolean;
  } = $props();

  let tabs = $derived([
    {
      id: 'sessions',
      label: 'Sessions',
      href: `/projects/${projectId}/sessions`,
      title: 'Sessions (Alt+Shift+S)',
      dot: false,
    },
    {
      id: 'agents',
      label: 'Agents',
      href: `/projects/${projectId}/sessions/agents`,
      title: 'Overseer and project agents (Alt+Shift+G)',
      dot: agentsNeedAttention,
    },
  ]);
</script>

<nav class="flex items-center gap-1" aria-label="Sessions views">
  {#each tabs as tab (tab.id)}
    <a
      href={tab.href}
      class="relative rounded px-2 py-1 text-sm font-semibold transition-colors pointer-coarse:py-2 {tab.id ===
      active
        ? 'bg-muted text-foreground'
        : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'}"
      aria-current={tab.id === active ? 'page' : undefined}
      title={tab.title}
    >
      {tab.label}
      {#if tab.dot}
        <span class="absolute top-0.5 right-0 size-2 rounded-full bg-blue-500" aria-hidden="true"
        ></span>
        <span class="sr-only">(needs attention)</span>
      {/if}
    </a>
  {/each}
</nav>
