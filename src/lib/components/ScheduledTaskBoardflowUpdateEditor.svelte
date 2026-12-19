<script lang="ts">
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { getBoardflowLists } from '$lib/remote/scheduled_tasks.remote.js';
  import type { ProposalEditorProps } from './scheduled_task_proposal_editor.js';
  import ScheduledTaskBoardflowStatus from './ScheduledTaskBoardflowStatus.svelte';
  import ScheduledTaskProposalField from './ScheduledTaskProposalField.svelte';
  import ScheduledTaskProposalSelect from './ScheduledTaskProposalSelect.svelte';

  let {
    payload,
    projectId,
    disabled,
    fieldError,
    onedit,
    onapply,
    children,
  }: ProposalEditorProps<'boardflow_project_update'> = $props();

  const uid = $props.id();
  // Not `await`: the user can edit the text while the lists load, and when they cannot load.
  let lists = $derived(getBoardflowLists({ projectId }));
  let loaded = $derived(lists.current?.status === 'ok' ? lists.current : null);
  let progressError = $derived(fieldError?.field === 'progress' ? fieldError.message : null);
</script>

<ScheduledTaskProposalSelect
  name="projectId"
  label="Project"
  emptyLabel="Select a project"
  value={payload.projectId}
  options={loaded?.projects.map(({ id, name }) => ({ id, label: name })) ?? []}
  unknownLabel={(id) => (loaded ? `Unknown: ${id}` : id)}
  {disabled}
  {fieldError}
  onedit={(id) => onedit({ ...payload, projectId: id })}
/>
<ScheduledTaskProposalField
  name="body"
  label="Update"
  multiline
  value={payload.body}
  {disabled}
  {fieldError}
  onedit={(body) => onedit({ ...payload, body })}
/>
<div class="flex flex-col gap-1">
  <Label for="{uid}-progress">Progress in percent (optional)</Label>
  <Input
    id="{uid}-progress"
    class="w-28"
    type="number"
    min="0"
    max="100"
    {disabled}
    aria-invalid={progressError !== null}
    aria-describedby="{uid}-progress-error"
    bind:value={
      () => payload.progress,
      (progress: number | null | undefined) =>
        onedit({ ...payload, progress: progress ?? undefined })
    }
  />
  {#if progressError}
    <p id="{uid}-progress-error" role="alert" class="text-xs text-red-700 dark:text-red-400">
      {progressError}
    </p>
  {/if}
</div>
<ScheduledTaskBoardflowStatus {lists} />
<div class="flex flex-wrap items-center gap-2">
  <Button
    size="sm"
    disabled={disabled || !payload.projectId || lists.current?.status === 'no_credentials'}
    onclick={() => onapply({})}
  >
    Post update
  </Button>
  {@render children()}
</div>
