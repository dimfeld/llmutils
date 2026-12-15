<script lang="ts">
  import Pencil from '@lucide/svelte/icons/pencil';
  import Trash from '@lucide/svelte/icons/trash';
  import { updateReviewIssueFields } from '$lib/remote/pr_review_submission.remote.js';
  import { deleteReviewIssue } from '$lib/remote/review_issue_actions.remote.js';
  import { renderMarkdown } from '$lib/utils/markdown_parser.js';
  import { draftLocationLabel } from '$lib/utils/pr_diff_threads.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import type { ReviewIssueRow } from '$tim/db/review.js';
  import type { ReviewIssuePatch } from '../../routes/projects/[projectId]/prs/[prNumber]/reviews/[reviewId]/review_issue_editor_utils.js';
  import ReviewIssueEditor from '../../routes/projects/[projectId]/prs/[prNumber]/reviews/[reviewId]/ReviewIssueEditor.svelte';

  interface Props {
    comment: ReviewIssueRow;
    /** The commented line, when the comment is on another line of the diff. */
    hiddenLine?: number | null;
    /** Runs after the comment was changed or deleted. */
    onChanged: () => Promise<void>;
  }

  let { comment, hiddenLine = null, onChanged }: Props = $props();

  let editing = $state(false);
  let busy = $state(false);
  let errorMessage = $state<string | null>(null);

  /** The editor shows an error from this function. */
  async function save(patch: ReviewIssuePatch): Promise<void> {
    busy = true;
    try {
      await updateReviewIssueFields({ issueId: comment.id, patch });
      await onChanged();
      editing = false;
    } finally {
      busy = false;
    }
  }

  async function remove(): Promise<void> {
    busy = true;
    errorMessage = null;
    try {
      await deleteReviewIssue({ reviewId: comment.review_id, issueId: comment.id });
      await onChanged();
    } catch (err) {
      errorMessage = extractRemoteErrorMessage(err);
    } finally {
      busy = false;
    }
  }

  const actionClass =
    'rounded p-1 text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:opacity-50 dark:hover:bg-gray-800';
</script>

<div
  class="rounded-md border border-amber-400/70 bg-background font-sans text-sm whitespace-normal text-foreground dark:border-amber-600/70"
>
  <div class="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1.5 text-xs">
    <span class="min-w-0 font-mono [overflow-wrap:anywhere] text-muted-foreground">
      {draftLocationLabel(comment, true)}
    </span>
    <span
      class="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
      title="Only you can see this comment. Submit the review to send it to GitHub.">Not sent</span
    >
    {#if !editing}
      <div class="ml-auto flex items-center gap-0.5">
        <button
          type="button"
          class={actionClass}
          aria-label="Edit comment"
          title="Edit comment"
          disabled={busy}
          onclick={() => (editing = true)}
        >
          <Pencil class="size-3.5" />
        </button>
        <button
          type="button"
          class={actionClass}
          aria-label="Delete comment"
          title="Delete comment"
          disabled={busy}
          onclick={() => void remove()}
        >
          <Trash class="size-3.5" />
        </button>
      </div>
    {/if}
  </div>
  <div class="px-3 py-2">
    {#if hiddenLine != null}
      <p class="mb-1 text-xs text-muted-foreground">
        Line {hiddenLine} is outside the changes, so this is nearby. GitHub cannot show it inline, so
        tim puts it in the text of the review.
      </p>
    {/if}
    {#if editing}
      <ReviewIssueEditor
        issue={comment}
        saving={busy}
        onSave={save}
        onCancel={() => (editing = false)}
      />
    {:else}
      <div class="plan-rendered-content [overflow-wrap:anywhere]">
        {@html renderMarkdown(comment.content)}
      </div>
      {#if comment.suggestion}
        <p class="mt-2 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          Suggestion
        </p>
        <div class="plan-rendered-content [overflow-wrap:anywhere]">
          {@html renderMarkdown(comment.suggestion)}
        </div>
      {/if}
    {/if}
    {#if errorMessage}
      <p class="mt-1 text-xs text-red-600 dark:text-red-400">{errorMessage}</p>
    {/if}
  </div>
</div>
