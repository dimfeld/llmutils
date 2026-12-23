<script lang="ts" module>
  import type { Component } from 'svelte';
  import type { ProposalPayload, ProposalType } from '$tim/scheduled_tasks/proposals.js';
  import type { ProposalEditorProps } from './scheduled_task_proposal_editor.js';
  import ScheduledTaskBoardflowIssueEditor from './ScheduledTaskBoardflowIssueEditor.svelte';
  import ScheduledTaskBoardflowUpdateEditor from './ScheduledTaskBoardflowUpdateEditor.svelte';
  import ScheduledTaskChatEditor from './ScheduledTaskChatEditor.svelte';
  import ScheduledTaskPlanEditor from './ScheduledTaskPlanEditor.svelte';
  import ScheduledTaskProposalResult from './ScheduledTaskProposalResult.svelte';

  /** To support a new proposal type, add one entry. */
  const PROPOSAL_EDITORS: { [T in ProposalType]: Component<ProposalEditorProps<T>> } = {
    chat: ScheduledTaskChatEditor,
    plan: ScheduledTaskPlanEditor,
    boardflow_issue: ScheduledTaskBoardflowIssueEditor,
    boardflow_project_update: ScheduledTaskBoardflowUpdateEditor,
  };

  const SAVE_DELAY_MS = 500;
</script>

<script lang="ts">
  import { onDestroy } from 'svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import {
    applyScheduledTaskProposal,
    dismissScheduledTaskProposal,
    editScheduledTaskProposal,
    type ScheduledTaskErrorBody,
    type ScheduledTaskProposalView,
  } from '#lib/remote/scheduled_tasks.remote.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import { getProposalTitle, PROPOSAL_TYPE_REGISTRY } from '$tim/scheduled_tasks/proposals.js';

  /**
   * One proposal. A pending proposal has an editor, and the other ones show what occurred. The parent
   * must use the ID of the proposal as the key.
   */
  let {
    proposal,
    onsettled,
  }: {
    proposal: ScheduledTaskProposalView;
    /**
     * Called when an action ended, also when it failed. `message` is set when this card cannot show the
     * answer, because the proposal is no longer pending: it was applied or dismissed here or before.
     */
    onsettled: (proposal: ScheduledTaskProposalView, message: string | null) => void;
  } = $props();

  /** What the user typed. A refresh does not change it. Null while the user changed nothing. */
  let draft = $state.raw<ProposalPayload | null>(null);
  let payload = $derived(draft ?? proposal.payload);
  let busy = $state(false);
  let saveState = $state<'saved' | 'saving' | 'failed' | null>(null);
  let failure = $state.raw<{ field?: string; message: string } | null>(null);
  let isApplying = $derived(proposal.state === 'applying');
  let disabled = $derived(busy || isApplying);
  // The map connects each type with its payload, but the compiler cannot see it here.
  let Editor = $derived(
    PROPOSAL_EDITORS[proposal.type] as unknown as Component<ProposalEditorProps>
  );
  let target = $derived({ projectId: proposal.projectId, proposalId: proposal.id });

  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** The saves go to the server one at a time, so that an old text cannot replace a new one. */
  let lastSave: Promise<void> = Promise.resolve();

  function toFailure(err: unknown): { field?: string; message: string } {
    const field = (err as { body?: Partial<ScheduledTaskErrorBody> }).body?.field;
    return { field, message: extractRemoteErrorMessage(err) };
  }

  function edit(next: ProposalPayload): void {
    draft = next;
    saveState = null;
    failure = null;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, SAVE_DELAY_MS);
  }

  /** Store the text that is not stored yet. */
  function saveNow(): void {
    if (saveTimer === undefined) return;
    clearTimeout(saveTimer);
    saveTimer = undefined;
    const text = payload;
    const arguments_ = { ...target, payload: text };
    lastSave = lastSave.then(async () => {
      if (draft === text) saveState = 'saving';
      try {
        await editScheduledTaskProposal(arguments_);
        if (draft === text) saveState = 'saved';
      } catch (err) {
        // The answer to an old text, or during an action, is not interesting.
        if (draft !== text || busy) return;
        saveState = 'failed';
        failure = toFailure(err);
      }
    });
  }

  // Do not lose the last words when the user leaves the page.
  onDestroy(saveNow);

  async function act(
    action: () => Promise<ScheduledTaskProposalView>,
    getMessage: (result: ScheduledTaskProposalView) => string
  ): Promise<void> {
    if (disabled) return;
    busy = true;
    failure = null;
    // A refresh can remove this card before the action ends.
    const before = { ...proposal, payload, error: null };
    // The action sends the text itself. A save that is active must not end after the action.
    clearTimeout(saveTimer);
    saveTimer = undefined;
    await lastSave;
    try {
      const result = await action();
      onsettled(result, getMessage(result));
    } catch (err) {
      failure = toFailure(err);
      const isDecided = (err as { status?: number }).status === 409;
      onsettled(before, isDecided ? failure.message : null);
    } finally {
      busy = false;
    }
  }

  function apply(options: unknown): Promise<void> {
    return act(
      () => applyScheduledTaskProposal({ ...target, payload, options }),
      () => 'Applied.'
    );
  }

  function dismiss(): Promise<void> {
    return act(
      async () => {
        await dismissScheduledTaskProposal(target);
        return { ...proposal, payload, state: 'dismissed', error: null };
      },
      () => 'Dismissed.'
    );
  }
</script>

<article
  class="flex flex-col gap-3 rounded-md border border-border p-3"
  aria-label={getProposalTitle(proposal.type, proposal.payload)}
  onfocusout={saveNow}
>
  <p class="text-xs font-medium text-muted-foreground">
    {PROPOSAL_TYPE_REGISTRY[proposal.type].label}
    {#if proposal.state === 'applied'}
      <span class="text-green-700 dark:text-green-400">(applied)</span>
    {:else if proposal.state === 'dismissed'}
      (dismissed)
    {/if}
  </p>

  {#if proposal.state === 'pending' || isApplying}
    <Editor
      {payload}
      projectId={proposal.projectId}
      {disabled}
      fieldError={failure}
      onedit={edit}
      onapply={apply}
    >
      <Button size="sm" variant="ghost" {disabled} onclick={dismiss}>Dismiss</Button>
      <span role="status" class="text-xs text-muted-foreground">
        {#if disabled}
          Working...
        {:else if saveState === 'saving'}
          Saving...
        {:else if saveState === 'saved'}
          Saved
        {:else if saveState === 'failed'}
          Not saved
        {/if}
      </span>
    </Editor>
  {:else}
    <p class="text-sm wrap-break-word text-foreground">
      {getProposalTitle(proposal.type, proposal.payload)}
      {#if proposal.result}
        <ScheduledTaskProposalResult result={proposal.result} />
      {/if}
    </p>
  {/if}

  <!-- A problem of a field shows at the field. -->
  {#if failure && !failure.field}
    <p role="alert" class="text-xs whitespace-pre-wrap text-red-700 dark:text-red-400">
      {failure.message}
    </p>
  {:else if proposal.error && !failure && (proposal.state === 'pending' || proposal.state === 'applied')}
    <p role="alert" class="text-xs whitespace-pre-wrap text-red-700 dark:text-red-400">
      {proposal.state === 'pending' ? 'The last action failed: ' : ''}{proposal.error}
    </p>
  {/if}
</article>
