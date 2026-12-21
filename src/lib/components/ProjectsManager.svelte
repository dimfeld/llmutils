<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { Button } from '$lib/components/ui/button/index.js';
  import { updateProjectSetting } from '$lib/remote/project_settings.remote.js';
  import { adoptProject, unarchiveProject } from '$lib/remote/projects.remote.js';
  import type { ProjectSidebarVisibility, ProjectWithMetadata } from '$lib/server/db_queries.js';
  import {
    getContrastTextColor,
    getProjectAbbreviation,
    getProjectColor,
    groupProjectsForManagement,
    isProjectShownInSidebar,
    projectUrl,
  } from '$lib/stores/project.svelte.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import ProjectDeleteDialog from './ProjectDeleteDialog.svelte';
  import SidebarVisibilityControl from './SidebarVisibilityControl.svelte';

  let {
    projects,
    revisions,
  }: {
    projects: ProjectWithMetadata[];
    /** `sidebarVisibility` setting revision by project ID; a missing entry means revision 0. */
    revisions: Record<string, number>;
  } = $props();

  let groups = $derived(groupProjectsForManagement(projects));

  let pendingProjectId: number | null = $state(null);
  let errorMessage: string | null = $state(null);

  let deleteTarget: ProjectWithMetadata | null = $state(null);
  let deleteOpen = $state(false);

  async function runAction(
    project: ProjectWithMetadata,
    action: () => Promise<unknown>
  ): Promise<void> {
    pendingProjectId = project.id;
    errorMessage = null;
    try {
      await action();
      await invalidateAll();
    } catch (err) {
      errorMessage = `Could not update ${project.displayName}: ${extractRemoteErrorMessage(err)}`;
    } finally {
      pendingProjectId = null;
    }
  }

  function setVisibility(project: ProjectWithMetadata, visibility: ProjectSidebarVisibility) {
    return runAction(project, () =>
      updateProjectSetting({
        projectId: project.id,
        setting: 'sidebarVisibility',
        // An empty string clears the setting, which means automatic.
        value: visibility === 'auto' ? '' : visibility,
        baseRevision: revisions[String(project.id)] ?? 0,
      })
    );
  }

  function startDelete(project: ProjectWithMetadata): void {
    errorMessage = null;
    deleteTarget = project;
    deleteOpen = true;
  }
</script>

{#snippet projectSummary(project: ProjectWithMetadata, detail: string)}
  {@const color = project.color || getProjectColor(project.displayName)}
  <span
    class={[
      'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-bold',
      !isProjectShownInSidebar(project) && 'opacity-40',
    ]}
    style:background-color={color}
    style:color={getContrastTextColor(color)}
    aria-hidden="true"
  >
    {project.abbreviation?.trim() || getProjectAbbreviation(project.displayName)}
  </span>
  <div class="min-w-0 flex-1">
    <a
      href={projectUrl(project.id, 'settings')}
      class="block truncate text-sm font-medium text-foreground hover:underline"
      title="Open the settings for {project.displayName}"
    >
      {project.displayName}
    </a>
    <p class="text-xs text-muted-foreground">
      {project.planCount}
      {project.planCount === 1 ? 'plan' : 'plans'} · {detail}
    </p>
  </div>
{/snippet}

{#snippet deleteButton(project: ProjectWithMetadata)}
  <Button
    variant="destructive"
    size="sm"
    disabled={pendingProjectId !== null}
    aria-label="Delete {project.displayName}"
    onclick={() => startDelete(project)}>Delete</Button
  >
{/snippet}

<div class="h-full space-y-8 overflow-y-auto p-6">
  <div>
    <h1 class="text-xl font-semibold text-foreground">Projects</h1>
    <p class="mt-1 text-sm text-muted-foreground">
      Choose which projects show in the sidebar, adopt projects that tim discovered, and manage
      archived projects.
    </p>
  </div>

  {#if errorMessage}
    <p class="text-sm text-red-600 dark:text-red-400" role="alert">{errorMessage}</p>
  {/if}

  <section aria-labelledby="active-projects-heading" class="space-y-3">
    <div>
      <h2 id="active-projects-heading" class="text-base font-semibold text-foreground">Active</h2>
      <p class="text-sm text-muted-foreground">
        Projects that you created. Automatic shows them in the sidebar.
      </p>
    </div>
    {#if groups.active.length === 0}
      <p class="text-sm text-muted-foreground">There are no active projects.</p>
    {:else}
      <ul class="divide-y divide-border rounded-lg border border-border">
        {#each groups.active as project (project.id)}
          <li class="flex flex-wrap items-center gap-3 px-4 py-3">
            {@render projectSummary(
              project,
              isProjectShownInSidebar(project) ? 'Shown in the sidebar' : 'Hidden from the sidebar'
            )}
            <SidebarVisibilityControl
              label="Sidebar visibility for {project.displayName}"
              value={project.sidebarVisibility}
              disabled={pendingProjectId !== null}
              onchange={(visibility) => setVisibility(project, visibility)}
            />
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  {#if groups.discovered.length > 0}
    <section aria-labelledby="discovered-projects-heading" class="space-y-3">
      <div>
        <h2 id="discovered-projects-heading" class="text-base font-semibold text-foreground">
          Discovered
        </h2>
        <p class="text-sm text-muted-foreground">
          tim found these projects when a command ran in their directories. They are hidden from the
          sidebar. Adopt a project to make it a user-created project.
        </p>
      </div>
      <ul class="divide-y divide-border rounded-lg border border-border">
        {#each groups.discovered as project (project.id)}
          <li class="flex flex-wrap items-center gap-3 px-4 py-3">
            {@render projectSummary(project, 'Discovered')}
            <div class="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={pendingProjectId !== null}
                aria-label="Adopt {project.displayName}"
                onclick={() => runAction(project, () => adoptProject({ projectId: project.id }))}
                >Adopt</Button
              >
              {@render deleteButton(project)}
            </div>
          </li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if groups.archived.length > 0}
    <section aria-labelledby="archived-projects-heading" class="space-y-3">
      <div>
        <h2 id="archived-projects-heading" class="text-base font-semibold text-foreground">
          Archived
        </h2>
        <p class="text-sm text-muted-foreground">
          Archived projects are hidden from the sidebar and the project switchers. Their pages still
          open by URL.
        </p>
      </div>
      <ul class="divide-y divide-border rounded-lg border border-border">
        {#each groups.archived as project (project.id)}
          <li class="flex flex-wrap items-center gap-3 px-4 py-3">
            {@render projectSummary(project, 'Archived')}
            <div class="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={pendingProjectId !== null}
                aria-label="Unarchive {project.displayName}"
                onclick={() =>
                  runAction(project, () => unarchiveProject({ projectId: project.id }))}
                >Unarchive</Button
              >
              {@render deleteButton(project)}
            </div>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</div>

{#if deleteTarget}
  <ProjectDeleteDialog
    projectId={deleteTarget.id}
    displayName={deleteTarget.displayName}
    bind:open={deleteOpen}
    ondeleted={() => invalidateAll()}
  />
{/if}
