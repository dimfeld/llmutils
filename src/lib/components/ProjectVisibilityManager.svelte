<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { updateProjectSetting } from '$lib/remote/project_settings.remote.js';
  import type { ProjectSidebarVisibility, ProjectWithMetadata } from '$lib/server/db_queries.js';
  import {
    getContrastTextColor,
    getProjectAbbreviation,
    getProjectColor,
    isProjectShownInSidebar,
    projectDisplayName,
    projectUrl,
  } from '$lib/stores/project.svelte.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import SidebarVisibilityControl from './SidebarVisibilityControl.svelte';

  let {
    projects,
    currentUsername,
    revisions,
  }: {
    projects: ProjectWithMetadata[];
    currentUsername: string;
    /** `sidebarVisibility` setting revision by project ID; a missing entry means revision 0. */
    revisions: Record<string, number>;
  } = $props();

  let savingProjectId: number | null = $state(null);
  let errorMessage: string | null = $state(null);

  function displayName(project: ProjectWithMetadata): string {
    return projectDisplayName(project.repository_id, currentUsername);
  }

  let sortedProjects = $derived(
    [...projects].sort((a, b) => displayName(a).localeCompare(displayName(b)))
  );

  async function setVisibility(
    project: ProjectWithMetadata,
    visibility: ProjectSidebarVisibility
  ): Promise<void> {
    savingProjectId = project.id;
    errorMessage = null;
    try {
      await updateProjectSetting({
        projectId: project.id,
        setting: 'sidebarVisibility',
        // An empty string clears the setting, which means automatic.
        value: visibility === 'auto' ? '' : visibility,
        baseRevision: revisions[String(project.id)] ?? 0,
      });
      await invalidateAll();
    } catch (err) {
      errorMessage = `Could not update ${displayName(project)}: ${extractRemoteErrorMessage(err)}`;
    } finally {
      savingProjectId = null;
    }
  }
</script>

<div class="h-full overflow-y-auto p-6">
  <div class="mb-6">
    <h1 class="text-xl font-semibold text-foreground">Show and Hide Projects</h1>
    <p class="mt-1 text-sm text-muted-foreground">
      Choose which projects show in the sidebar. Automatic shows a project when it has at least one
      plan.
    </p>
  </div>

  {#if errorMessage}
    <p class="mb-4 text-sm text-red-600 dark:text-red-400" role="alert">{errorMessage}</p>
  {/if}

  {#if sortedProjects.length === 0}
    <p class="text-sm text-muted-foreground">There are no projects.</p>
  {:else}
    <ul class="divide-y divide-border rounded-lg border border-border">
      {#each sortedProjects as project (project.id)}
        {@const name = displayName(project)}
        {@const color = project.color || getProjectColor(name)}
        {@const shown = isProjectShownInSidebar(project)}
        <li class="flex flex-wrap items-center gap-3 px-4 py-3">
          <span
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-bold {shown
              ? ''
              : 'opacity-40'}"
            style="background-color: {color}; color: {getContrastTextColor(color)};"
            aria-hidden="true"
          >
            {project.abbreviation?.trim() || getProjectAbbreviation(name)}
          </span>
          <div class="min-w-0 flex-1">
            <a
              href={projectUrl(project.id, 'settings')}
              class="block truncate text-sm font-medium text-foreground hover:underline"
              title="Open the settings for {name}"
            >
              {name}
            </a>
            <p class="text-xs text-muted-foreground">
              {project.planCount}
              {project.planCount === 1 ? 'plan' : 'plans'} ·
              {shown ? 'Shown in the sidebar' : 'Hidden from the sidebar'}
            </p>
          </div>
          <SidebarVisibilityControl
            label="Sidebar visibility for {name}"
            value={project.sidebarVisibility}
            disabled={savingProjectId !== null}
            onchange={(visibility) => setVisibility(project, visibility)}
          />
        </li>
      {/each}
    </ul>
  {/if}
</div>
