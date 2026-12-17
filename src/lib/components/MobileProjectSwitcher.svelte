<script lang="ts">
  import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down';
  import Eye from '@lucide/svelte/icons/eye';
  import { page } from '$app/state';
  import * as Sheet from '$lib/components/ui/sheet/index.js';
  import type { ProjectWithMetadata } from '$lib/server/db_queries.js';
  import {
    getContrastTextColor,
    getProjectAbbreviation,
    getProjectColor,
    getSidebarOrderedProjects,
    projectDisplayName,
    projectUrl,
  } from '$lib/stores/project.svelte.js';

  let {
    projects,
    selectedProjectId,
    currentUsername,
  }: {
    projects: ProjectWithMetadata[];
    selectedProjectId: string;
    currentUsername: string;
  } = $props();

  interface Entry {
    id: string;
    name: string;
    abbreviation: string;
    color: string;
    href: string;
  }

  let open = $state(false);
  let currentTab = $derived(page.url.pathname.split('/')[3] ?? 'sessions');

  function projectEntry(project: ProjectWithMetadata): Entry {
    const name = projectDisplayName(project.repository_id, currentUsername);
    return {
      id: String(project.id),
      name,
      abbreviation: project.abbreviation?.trim() || getProjectAbbreviation(name),
      color: project.color || getProjectColor(name),
      href: projectUrl(project.id, currentTab),
    };
  }

  let allProjects: Entry = $derived({
    id: 'all',
    name: 'All projects',
    abbreviation: 'ALL',
    color: '#64748b',
    // These two tabs are only for one project.
    href: projectUrl(
      'all',
      currentTab === 'settings' || currentTab === 'triage' ? 'sessions' : currentTab
    ),
  });
  let entries = $derived([allProjects, ...getSidebarOrderedProjects(projects).map(projectEntry)]);
  // A project that is hidden from the list can still be the selected one.
  let selectedProject = $derived(projects.find(({ id }) => String(id) === selectedProjectId));
  let selected = $derived(selectedProject ? projectEntry(selectedProject) : allProjects);
</script>

{#snippet avatar(entry: Entry)}
  <span
    class="flex size-8 shrink-0 items-center justify-center rounded-lg text-[11px] font-bold"
    style:background-color={entry.color}
    style:color={getContrastTextColor(entry.color)}
    aria-hidden="true">{entry.abbreviation}</span
  >
{/snippet}

<Sheet.Root bind:open>
  <Sheet.Trigger
    class="flex min-w-0 items-center gap-2 rounded-lg p-1 text-left md:hidden"
    aria-label={`Project: ${selected.name}. Change project`}
  >
    {@render avatar(selected)}
    <span class="truncate text-base font-semibold text-foreground">{selected.name}</span>
    <ChevronsUpDown class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  </Sheet.Trigger>
  <Sheet.Content
    side="bottom"
    class="max-h-[80dvh] gap-2 rounded-t-2xl p-3 pb-[calc(0.75rem+var(--safe-bottom))]"
  >
    <Sheet.Title class="px-2 pt-1 text-sm font-semibold">Projects</Sheet.Title>
    <nav aria-label="Project navigation" class="flex min-h-0 flex-col overflow-y-auto">
      {#each entries as entry (entry.id)}
        {@const current = entry.id === selectedProjectId}
        <a
          href={entry.href}
          class={[
            'flex min-h-12 shrink-0 items-center gap-3 rounded-lg px-3 text-base',
            current && 'bg-muted font-medium',
          ]}
          aria-current={current ? 'page' : undefined}
          onclick={() => (open = false)}
        >
          {@render avatar(entry)}
          <span class="truncate">{entry.name}</span>
        </a>
      {/each}
    </nav>
    <a
      href={projectUrl('all', 'settings')}
      class="flex h-12 shrink-0 items-center gap-3 rounded-lg px-3 text-base text-muted-foreground"
      onclick={() => (open = false)}
    >
      <Eye class="mx-1.5 size-5" aria-hidden="true" />
      Show and hide projects
    </a>
  </Sheet.Content>
</Sheet.Root>
