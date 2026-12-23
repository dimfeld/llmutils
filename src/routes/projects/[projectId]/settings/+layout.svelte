<script lang="ts">
  import type { Snippet } from 'svelte';
  import { page } from '$app/state';
  import {
    activeSettingsTab,
    settingsTabsForProject,
    settingsTabUrl,
  } from '#lib/utils/settings_tabs.js';
  import type { LayoutData } from './$types';

  let { data, children }: { data: LayoutData; children: Snippet } = $props();

  let tabs = $derived(settingsTabsForProject(data.projectId));
  let active = $derived(activeSettingsTab(page.url.pathname));
</script>

<div class="flex h-full min-h-0 flex-col">
  <nav
    class="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-6 py-2"
    aria-label="Settings sections"
  >
    {#each tabs as tab (tab.slug)}
      {@const isActive = tab.slug === active}
      <a
        href={settingsTabUrl(data.projectId, tab.slug)}
        class={[
          'shrink-0 rounded-md px-2.5 py-1 text-sm font-medium transition-colors',
          isActive
            ? 'bg-muted text-foreground'
            : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
        ]}
        aria-current={isActive ? 'page' : undefined}
      >
        {tab.label}
      </a>
    {/each}
  </nav>
  <div class="min-h-0 flex-1">
    {@render children()}
  </div>
</div>
