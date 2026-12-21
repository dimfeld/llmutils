<script lang="ts">
  import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down';
  import Eye from '@lucide/svelte/icons/eye';
  import Plus from '@lucide/svelte/icons/plus';
  import { page } from '$app/state';
  import * as Sheet from '$lib/components/ui/sheet/index.js';
  import type { ProjectWithMetadata } from '$lib/server/db_queries.js';
  import {
    getContrastTextColor,
    getProjectAbbreviation,
    getProjectColor,
    getSidebarOrderedProjects,
    projectUrl,
  } from '$lib/stores/project.svelte.js';
  import { isProjectOnlyTab, tabForProjectKind } from '$lib/utils/tab_navigation.js';

  let {
    projects,
    selectedProjectId,
  }: {
    projects: ProjectWithMetadata[];
    selectedProjectId: string;
  } = $props();

  interface Entry {
    id: string;
    name: string;
    abbreviation: string;
    color: string;
    href: string;
  }

  let open = $state(false);
  let newProjectSelected = $derived(page.url.pathname === '/projects/new');
  let currentTab = $derived(
    newProjectSelected ? 'sessions' : (page.url.pathname.split('/')[3] ?? 'sessions')
  );

  function projectEntry(project: ProjectWithMetadata): Entry {
    const name = project.displayName;
    return {
      id: String(project.id),
      name,
      abbreviation: project.abbreviation?.trim() || getProjectAbbreviation(name),
      color: project.color || getProjectColor(name),
      href: projectUrl(project.id, tabForProjectKind(currentTab, project.kind)),
    };
  }

  let allProjects: Entry = $derived({
    id: 'all',
    name: 'All projects',
    abbreviation: 'ALL',
    color: '#64748b',
    href: projectUrl('all', isProjectOnlyTab(currentTab) ? 'sessions' : currentTab),
  });
  let entries = $derived([allProjects, ...getSidebarOrderedProjects(projects).map(projectEntry)]);
  // A project that is hidden from the list can still be the selected one.
  let selectedProject = $derived(projects.find(({ id }) => String(id) === selectedProjectId));
  const newProjectEntry: Entry = {
    id: 'new',
    name: 'New project',
    abbreviation: '+',
    color: '#64748b',
    href: '/projects/new',
  };
  let selected = $derived(
    newProjectSelected
      ? newProjectEntry
      : selectedProject
        ? projectEntry(selectedProject)
        : allProjects
  );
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
        {@const current = !newProjectSelected && entry.id === selectedProjectId}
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
      href={projectUrl('all', 'settings/projects')}
      class="flex h-12 shrink-0 items-center gap-3 rounded-lg px-3 text-base text-muted-foreground"
      onclick={() => (open = false)}
    >
      <Eye class="mx-1.5 size-5" aria-hidden="true" />
      Show and hide projects
    </a>
    <a
      href="/projects/new"
      class={[
        'flex h-12 shrink-0 items-center gap-3 rounded-lg px-3 text-base',
        newProjectSelected ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground',
      ]}
      aria-current={newProjectSelected ? 'page' : undefined}
      onclick={() => (open = false)}
    >
      <Plus class="mx-1.5 size-5" aria-hidden="true" />
      New project
    </a>
  </Sheet.Content>
</Sheet.Root>
