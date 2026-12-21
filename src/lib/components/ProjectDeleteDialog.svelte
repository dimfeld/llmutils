<script lang="ts">
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { deleteProject, getProjectDeleteSummary } from '$lib/remote/projects.remote.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';

  let {
    projectId,
    displayName,
    open = $bindable(false),
    ondeleted,
  }: {
    projectId: number;
    displayName: string;
    open?: boolean;
    /** Runs after a successful delete, after the dialog closes. */
    ondeleted: () => void | Promise<void>;
  } = $props();

  // Load the summary only while the dialog is open. Use the query object (no await) so that
  // a failed load shows an error in the dialog.
  let summaryQuery = $derived(open ? getProjectDeleteSummary({ projectId }) : null);
  let summary = $derived(summaryQuery?.current);

  let deleting = $state(false);
  let errorMessage: string | null = $state(null);

  let counts = $derived(
    summary
      ? [
          ['Plans', summary.plans],
          ['Tasks', summary.tasks],
          ['Workspace records', summary.workspaces],
          ['Permissions', summary.permissions],
          ['Reviews', summary.reviews],
          ['PR statuses', summary.prStatuses],
          ['Project settings', summary.settings],
          ['Scheduled tasks', summary.scheduledTasks],
          ['Jobs', summary.jobs],
          ['Inbox items', summary.inboxItems],
          ['Proof runs', summary.proofRuns],
          ['Correction runs', summary.correctionRuns],
          ['Other records', summary.otherRecords],
        ]
      : []
  );

  function handleOpenChange(next: boolean): void {
    if (!next) {
      errorMessage = null;
    }
  }

  function cancel(): void {
    open = false;
    errorMessage = null;
  }

  async function handleDelete(): Promise<void> {
    deleting = true;
    errorMessage = null;
    try {
      await deleteProject({ projectId });
      // Close first, so that nothing reloads the summary of the deleted project.
      open = false;
      await ondeleted();
    } catch (err) {
      errorMessage = extractRemoteErrorMessage(err);
    } finally {
      deleting = false;
    }
  }
</script>

<Dialog.Root bind:open onOpenChange={handleOpenChange}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>Delete project {displayName}?</Dialog.Title>
      <Dialog.Description>
        The delete removes these database records. You cannot undo it.
      </Dialog.Description>
    </Dialog.Header>

    {#if summaryQuery?.error}
      <p class="text-sm text-red-600 dark:text-red-400">
        {extractRemoteErrorMessage(summaryQuery.error)}
      </p>
    {:else if !summary}
      <p class="text-sm text-muted-foreground">Loading summary...</p>
    {:else}
      <dl class="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm" data-testid="delete-summary">
        {#each counts as [label, count] (label)}
          <dt class="text-muted-foreground">{label}</dt>
          <dd class="text-right text-foreground tabular-nums">{count}</dd>
        {/each}
      </dl>
      <p class="text-sm text-foreground">
        Files on disk (checkouts, plan files, and project directories) are kept.
      </p>
    {/if}

    {#if errorMessage}
      <p class="text-sm text-red-600 dark:text-red-400">{errorMessage}</p>
    {/if}

    <Dialog.Footer>
      <Button variant="outline" disabled={deleting} onclick={cancel}>Cancel</Button>
      <Button variant="destructive" disabled={deleting || !summary} onclick={handleDelete}>
        {deleting ? 'Deleting...' : 'Delete'}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
