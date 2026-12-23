<script lang="ts">
  import { Button } from '#lib/components/ui/button/index.js';
  import { getBoardflowLists } from '#lib/remote/scheduled_tasks.remote.js';
  import {
    BOARDFLOW_ISSUE_CATEGORIES,
    BOARDFLOW_ISSUE_PRIORITIES,
    type BoardflowIssueCategory,
    type BoardflowIssuePriority,
  } from '$common/boardflow/issue_fields.js';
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
  }: ProposalEditorProps<'boardflow_issue'> = $props();

  // Not `await`: the user can edit the text while the lists load, and when they cannot load.
  let lists = $derived(getBoardflowLists({ projectId }));
  let loaded = $derived(lists.current?.status === 'ok' ? lists.current : null);

  const toOption = (value: string): { id: string; label: string } => ({ id: value, label: value });
  /** The agent can use an ID that does not exist. */
  const getUnknownLabel = (id: string): string => (loaded ? `Unknown: ${id}` : id);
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
  name="body"
  label="Body"
  multiline
  value={payload.body}
  {disabled}
  {fieldError}
  onedit={(body) => onedit({ ...payload, body })}
/>
<div class="grid gap-3 sm:grid-cols-2">
  <ScheduledTaskProposalSelect
    name="projectId"
    label="Project"
    emptyLabel="No project"
    value={payload.projectId}
    options={loaded?.projects.map(({ id, name }) => ({ id, label: name })) ?? []}
    unknownLabel={getUnknownLabel}
    {disabled}
    {fieldError}
    onedit={(id) => onedit({ ...payload, projectId: id })}
  />
  <ScheduledTaskProposalSelect
    name="assigneeId"
    label="Assignee"
    emptyLabel="No assignee"
    value={payload.assigneeId}
    options={loaded?.people.map(({ id, name }) => ({ id, label: name })) ?? []}
    unknownLabel={getUnknownLabel}
    {disabled}
    {fieldError}
    onedit={(assigneeId) => onedit({ ...payload, assigneeId })}
  />
  <ScheduledTaskProposalSelect
    name="priority"
    label="Priority"
    emptyLabel="Not set"
    value={payload.priority}
    options={BOARDFLOW_ISSUE_PRIORITIES.map(toOption)}
    {disabled}
    {fieldError}
    onedit={(priority) =>
      onedit({ ...payload, priority: priority as BoardflowIssuePriority | undefined })}
  />
  <ScheduledTaskProposalSelect
    name="category"
    label="Category"
    emptyLabel="Not set"
    value={payload.category}
    options={BOARDFLOW_ISSUE_CATEGORIES.map(toOption)}
    {disabled}
    {fieldError}
    onedit={(category) =>
      onedit({ ...payload, category: category as BoardflowIssueCategory | undefined })}
  />
</div>
<ScheduledTaskBoardflowStatus {lists} />
<div class="flex flex-wrap items-center gap-2">
  <Button
    size="sm"
    disabled={disabled || lists.current?.status === 'no_credentials'}
    onclick={() => onapply({})}
  >
    Create issue
  </Button>
  {@render children()}
</div>
