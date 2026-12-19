<script lang="ts">
  import { Button } from '$lib/components/ui/button/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { prioritySchema, type Priority } from '$tim/planSchema.js';
  import type { ProposalEditorProps } from './scheduled_task_proposal_editor.js';
  import ScheduledTaskProposalField from './ScheduledTaskProposalField.svelte';

  let { payload, disabled, fieldError, onedit, onapply, children }: ProposalEditorProps<'plan'> =
    $props();

  const uid = $props.id();
</script>

<ScheduledTaskProposalField
  name="title"
  label="Title"
  value={payload.title}
  {disabled}
  {fieldError}
  onedit={(title) => onedit({ ...payload, title })}
/>
<ScheduledTaskProposalField
  name="goal"
  label="Goal"
  value={payload.goal ?? ''}
  {disabled}
  {fieldError}
  onedit={(goal) => onedit({ ...payload, goal })}
/>
<ScheduledTaskProposalField
  name="details"
  label="Details"
  multiline
  value={payload.details ?? ''}
  {disabled}
  {fieldError}
  onedit={(details) => onedit({ ...payload, details })}
/>
<div class="flex items-center gap-2">
  <Label for="{uid}-priority">Priority</Label>
  <!-- A plan without a priority gets `medium`. -->
  <select
    id="{uid}-priority"
    class="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
    {disabled}
    bind:value={
      () => payload.priority ?? 'medium', (priority: Priority) => onedit({ ...payload, priority })
    }
  >
    {#each prioritySchema.options as priority (priority)}
      <option value={priority}>{priority}</option>
    {/each}
  </select>
</div>
<div class="flex flex-wrap items-center gap-2">
  <Button size="sm" {disabled} onclick={() => onapply({ start: 'none' })}>Create plan</Button>
  <Button
    size="sm"
    variant="outline"
    {disabled}
    title="Create the plan, and let an agent add its tasks"
    onclick={() => onapply({ start: 'generate' })}
  >
    Create and generate
  </Button>
  <Button
    size="sm"
    variant="outline"
    {disabled}
    title="Create a simple plan, and start an agent that does the work"
    onclick={() => onapply({ start: 'agent' })}
  >
    Create and run agent
  </Button>
  {@render children()}
</div>
