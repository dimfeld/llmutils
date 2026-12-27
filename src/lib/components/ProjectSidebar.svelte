<script lang="ts">
  import { page } from '$app/state';
  import type { ProjectWithMetadata } from '#lib/server/db_queries.js';
  import * as Tooltip from '#lib/components/ui/tooltip/index.js';
  import EyeIcon from '@lucide/svelte/icons/eye';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import {
    getContrastTextColor,
    getProjectAbbreviation,
    getProjectColor,
    getSidebarOrderedProjects,
    projectUrl,
  } from '#lib/stores/project.svelte.js';
  import { findAgentUnread } from '#lib/stores/agent_unread.svelte.js';
  import { isProjectOnlyTab, tabForProjectKind } from '#lib/utils/tab_navigation.js';

  let {
    projects,
    selectedProjectId,
  }: {
    projects: ProjectWithMetadata[];
    selectedProjectId: string;
  } = $props();

  let pathParts = $derived(page.url.pathname.split('/'));
  let newProjectSelected = $derived(page.url.pathname === '/projects/new');
  // The New Project page has no tab, so the project links open the Sessions tab.
  let currentTab = $derived(newProjectSelected ? 'sessions' : (pathParts[3] ?? 'plans'));

  let allProjectsTab = $derived(isProjectOnlyTab(currentTab) ? 'sessions' : currentTab);
  let manageProjectsSelected = $derived(
    selectedProjectId === 'all' && currentTab === 'settings' && pathParts[4] === 'projects'
  );
  let orderedProjects = $derived(getSidebarOrderedProjects(projects));
  let featuredProjects = $derived(orderedProjects.filter((p) => p.featured));
  let unfeaturedProjects = $derived(orderedProjects.filter((p) => !p.featured));
  function getDisplayName(project: ProjectWithMetadata): string {
    return project.displayName;
  }

  function getAbbrev(project: ProjectWithMetadata): string {
    const custom = project.abbreviation?.trim();
    return custom || getProjectAbbreviation(getDisplayName(project));
  }

  function getColor(project: ProjectWithMetadata): string {
    return project.color || getProjectColor(getDisplayName(project));
  }
</script>

{#snippet avatarButton(props: {
  href: string;
  abbrev: string;
  color: string;
  isSelected: boolean;
  title: string;
  projectId?: number;
})}
  {@const unread = props.projectId === undefined ? undefined : findAgentUnread(props.projectId)}
  <div class="relative flex shrink-0">
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props: triggerProps })}
          <a
            {...triggerProps}
            href={props.href}
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-xs font-bold shadow-xs transition-all {props.isSelected
              ? 'ring-2 ring-blue-500 ring-offset-1 ring-offset-background'
              : 'hover:opacity-80'}"
            style="background-color: {props.color}; color: {getContrastTextColor(props.color)};"
            aria-label={props.title}
            aria-current={props.isSelected ? 'page' : undefined}
          >
            {props.abbrev}
          </a>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content side="right" sideOffset={8}>{props.title}</Tooltip.Content>
    </Tooltip.Root>
    {#if unread}
      <!-- A sibling of the avatar link, because links cannot nest. -->
      <a
        href={unread.href}
        class="absolute -top-1 -right-1 size-3 rounded-full border-2 border-background bg-blue-500"
        aria-label="Unread report of {unread.agentName}"
        title="Unread report of {unread.agentName}"
      ></a>
    {/if}
  </div>
{/snippet}

<Tooltip.Provider delayDuration={500}>
  <aside
    class="flex w-12 shrink-0 flex-col items-center border-r border-border bg-background py-2 max-md:hidden"
  >
    <nav
      class="flex w-full flex-1 flex-col items-center gap-1.5 overflow-y-auto pt-1"
      aria-label="Project navigation"
    >
      {@render avatarButton({
        href: projectUrl('all', allProjectsTab),
        abbrev: 'ALL',
        color: '#64748b',
        isSelected: selectedProjectId === 'all',
        title: 'All Projects',
      })}

      {#each featuredProjects as project (project.id)}
        {@render avatarButton({
          href: projectUrl(project.id, tabForProjectKind(currentTab, project.kind)),
          abbrev: getAbbrev(project),
          color: getColor(project),
          isSelected: selectedProjectId === String(project.id),
          title: getDisplayName(project),
          projectId: project.id,
        })}
      {/each}

      {#if unfeaturedProjects.length > 0}
        <div class="my-1 w-6 border-t border-border"></div>
        {#each unfeaturedProjects as project (project.id)}
          {@render avatarButton({
            href: projectUrl(project.id, tabForProjectKind(currentTab, project.kind)),
            abbrev: getAbbrev(project),
            color: getColor(project),
            isSelected: selectedProjectId === String(project.id),
            title: getDisplayName(project),
            projectId: project.id,
          })}
        {/each}
      {/if}
    </nav>
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props: triggerProps })}
          <a
            {...triggerProps}
            href={projectUrl('all', 'settings/projects')}
            class="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground {manageProjectsSelected
              ? 'bg-muted text-foreground'
              : ''}"
            aria-label="Show and hide projects"
            aria-current={manageProjectsSelected ? 'page' : undefined}
          >
            <EyeIcon class="h-4 w-4" />
          </a>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content side="right" sideOffset={8}>Show and hide projects</Tooltip.Content>
    </Tooltip.Root>
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props: triggerProps })}
          <a
            {...triggerProps}
            href="/projects/new"
            class="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground {newProjectSelected
              ? 'bg-muted text-foreground'
              : ''}"
            aria-label="New project"
            aria-current={newProjectSelected ? 'page' : undefined}
          >
            <PlusIcon class="h-4 w-4" />
          </a>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content side="right" sideOffset={8}>New project</Tooltip.Content>
    </Tooltip.Root>
  </aside>
</Tooltip.Provider>
