<script module lang="ts">
  export interface ProjectIdentity {
    id: number;
    name: string | null;
    description: string | null;
    displayName: string;
    origin: 'created' | 'discovered' | null;
    archivedAt: string | null;
  }
</script>

<script lang="ts">
  import { goto, invalidateAll } from '$app/navigation';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { Textarea } from '$lib/components/ui/textarea/index.js';
  import {
    adoptProject,
    archiveProject,
    unarchiveProject,
    updateProjectMetadata,
  } from '$lib/remote/projects.remote.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import ProjectDeleteDialog from './ProjectDeleteDialog.svelte';

  let {
    project,
    primaryWorkspacePath = null,
  }: { project: ProjectIdentity; primaryWorkspacePath?: string | null } = $props();

  let serverName = $derived(project.name ?? project.displayName);
  let serverDescription = $derived(project.description ?? '');

  let name = $derived(serverName);
  let description = $derived(serverDescription);
  let hasChanges = $derived(name.trim() !== serverName || description.trim() !== serverDescription);

  let saving = $state(false);
  let saveError: string | null = $state(null);
  let actionPending = $state(false);
  let actionError: string | null = $state(null);
  let deleteOpen = $state(false);

  async function handleSave(): Promise<void> {
    saving = true;
    saveError = null;
    try {
      const input: { projectId: number; name?: string; description?: string } = {
        projectId: project.id,
      };
      if (name.trim() !== serverName) input.name = name;
      if (description.trim() !== serverDescription) input.description = description;
      await updateProjectMetadata(input);
      await invalidateAll();
    } catch (err) {
      saveError = extractRemoteErrorMessage(err);
    } finally {
      saving = false;
    }
  }

  async function runAction(action: () => Promise<unknown>): Promise<void> {
    actionPending = true;
    actionError = null;
    try {
      await action();
      await invalidateAll();
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    } finally {
      actionPending = false;
    }
  }
</script>

<section class="space-y-4 rounded-lg border border-border p-4" aria-labelledby="project-heading">
  <h2 id="project-heading" class="text-base font-semibold text-foreground">Project</h2>

  <div class="space-y-2">
    <Label for="project-name-input" class="text-sm font-medium text-foreground">Name</Label>
    <Input id="project-name-input" bind:value={name} class="max-w-md" />
  </div>

  <div class="space-y-2">
    <Label for="project-description-input" class="text-sm font-medium text-foreground"
      >Description</Label
    >
    <Textarea
      id="project-description-input"
      bind:value={description}
      rows={3}
      class="max-w-xl"
      placeholder="Optional"
    />
  </div>

  <div class="flex items-center gap-3">
    <Button disabled={saving || !hasChanges || !name.trim()} onclick={handleSave}>
      {saving ? 'Saving...' : 'Save Name and Description'}
    </Button>
    {#if saveError}
      <p class="text-sm text-red-600 dark:text-red-400" role="alert">{saveError}</p>
    {/if}
  </div>

  {#if primaryWorkspacePath}
    <div class="space-y-1">
      <p class="text-sm font-medium text-foreground">Location</p>
      <p class="font-mono text-sm break-all text-muted-foreground">{primaryWorkspacePath}</p>
    </div>
  {/if}

  <div class="space-y-2 border-t border-border pt-4">
    <p class="text-sm font-medium text-foreground">Status</p>
    <p class="text-sm text-muted-foreground">
      {#if project.origin === 'discovered'}
        tim found this project when a command ran in its directory. It is hidden from the sidebar.
        Adopt it to make it a user-created project.
      {/if}
      {#if project.archivedAt}
        This project is archived. It is hidden from the sidebar and the project switchers. Its pages
        and CLI commands still work.
      {:else}
        Archive hides the project from the sidebar and the project switchers. Its data is kept.
      {/if}
    </p>
    <div class="flex flex-wrap items-center gap-2">
      {#if project.origin === 'discovered'}
        <Button
          variant="outline"
          disabled={actionPending}
          onclick={() => runAction(() => adoptProject({ projectId: project.id }))}>Adopt</Button
        >
      {/if}
      {#if project.archivedAt}
        <Button
          variant="outline"
          disabled={actionPending}
          onclick={() => runAction(() => unarchiveProject({ projectId: project.id }))}
          >Unarchive</Button
        >
      {:else}
        <Button
          variant="outline"
          disabled={actionPending}
          onclick={() => runAction(() => archiveProject({ projectId: project.id }))}>Archive</Button
        >
      {/if}
      {#if actionError}
        <p class="text-sm text-red-600 dark:text-red-400" role="alert">{actionError}</p>
      {/if}
    </div>
  </div>

  <div class="space-y-2 border-t border-border pt-4">
    <p class="text-sm font-medium text-foreground">Delete Project</p>
    <p class="text-sm text-muted-foreground">
      Removes the project and its database records. Files on disk are kept.
    </p>
    <Button variant="destructive" onclick={() => (deleteOpen = true)}>Delete project</Button>
  </div>
</section>

<ProjectDeleteDialog
  projectId={project.id}
  displayName={project.displayName}
  bind:open={deleteOpen}
  ondeleted={() => goto('/projects/all/sessions', { invalidateAll: true })}
/>
