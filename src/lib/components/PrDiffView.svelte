<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import PanelRightClose from '@lucide/svelte/icons/panel-right-close';
  import PanelRightOpen from '@lucide/svelte/icons/panel-right-open';
  import Send from '@lucide/svelte/icons/send';
  import { onDestroy, tick, untrack } from 'svelte';
  import { MediaQuery, SvelteSet } from 'svelte/reactivity';
  import { Pane, Splitpanes } from 'svelte-splitpanes';
  import { toast } from 'svelte-sonner';
  import { openPrDraftReview, setPrFileViewed, type PrDiff } from '#lib/remote/pr_diff.remote.js';
  import { isTypingTarget } from '#lib/utils/keyboard_shortcuts.js';
  import {
    draftLocationLabel,
    filterReviewThreads,
    isLargeDiff,
    placeDraftComments,
    placementNote,
    placeReviewThreads,
    type PlacedDraftComment,
    type PrDiffThread,
  } from '#lib/utils/pr_diff_threads.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import { buildReviewFileTree } from '#lib/utils/review_file_tree.js';
  import { lineStats, ReviewFileIndex } from '#lib/utils/review_guide_files.js';
  import {
    threadDisplayLine,
    threadGithubLink,
    threadHasCommentBy,
    threadLocationLabel,
    threadSummary,
  } from '#lib/utils/review_threads.js';
  import { formatRelativeTime } from '#lib/utils/time.js';
  import type { PrReviewThreadDetail } from '$tim/db/pr_status.js';
  import type { ReviewIssueRow } from '$tim/db/review.js';
  import {
    highlightAnnotationNode,
    type AnnotationHighlightHandle,
  } from '../../routes/projects/[projectId]/prs/[prNumber]/reviews/[reviewId]/annotation_highlight.js';
  import {
    normalizeGutterRange,
    type NormalizedGutterRange,
  } from '../../routes/projects/[projectId]/prs/[prNumber]/reviews/[reviewId]/new_issue_modal_utils.js';
  import NewReviewIssueModal from '../../routes/projects/[projectId]/prs/[prNumber]/reviews/[reviewId]/NewReviewIssueModal.svelte';
  import SubmitReviewDialog from '../../routes/projects/[projectId]/prs/[prNumber]/reviews/[reviewId]/SubmitReviewDialog.svelte';
  import DiffStyleToggle from './DiffStyleToggle.svelte';
  import PrDraftComment from './PrDraftComment.svelte';
  import PrReviewThreadList from './PrReviewThreadList.svelte';
  import ReviewFileTree from './ReviewFileTree.svelte';
  import ReviewGuideFilesView, { type GutterRange } from './ReviewGuideFilesView.svelte';

  interface Props {
    diff: PrDiff;
    prUrl: string;
    /** Review threads with their comments. */
    threads: PrReviewThreadDetail[];
    /** Comments on this version of the diff that the user did not send yet. */
    draftComments?: ReviewIssueRow[];
    /** The newest head commit of the PR. It can be newer than the diff. */
    currentHeadSha?: string | null;
    /** GitHub does not permit authors to approve their own PR or request changes on it. */
    submitAsCommentOnly?: boolean;
    /** Runs after a draft comment was added, changed, or deleted. */
    onDraftsChanged?: () => Promise<void>;
    /** Runs after a review was sent to GitHub. */
    onReviewSubmitted?: () => void;
    username?: string | null;
    planUuid?: string;
    /** False while another tab hides this view. */
    active?: boolean;
    /** The thread to show, from the URL. */
    focusThreadId?: string | null;
    /** Show only the diff: no comments, no review, and no viewed marks. */
    readOnly?: boolean;
  }

  let {
    diff,
    prUrl,
    threads,
    draftComments = [],
    currentHeadSha = null,
    submitAsCommentOnly = false,
    onDraftsChanged = async () => {},
    onReviewSubmitted,
    username = null,
    planUuid,
    active = true,
    focusThreadId = null,
    readOnly = false,
  }: Props = $props();

  /** The id of a draft comment in the diff. Thread ids are from GitHub and have no colon. */
  function draftId(comment: ReviewIssueRow): string {
    return `draft:${comment.id}`;
  }

  let diffStyle = $state<'unified' | 'split'>('unified');
  const mobile = new MediaQuery('(max-width: 639px)');
  let onlyMine = $state(false);
  let hideResolved = $state(false);
  let commentListOpen = $state(false);

  let fileIndex = $derived(new ReviewFileIndex(diff.files));
  let fileTree = $derived(buildReviewFileTree(diff.files.map((file) => file.path)));
  let patchHashes = $derived(new Map(diff.files.map((file) => [file.path, file.patchHash])));
  let lineStatsByPath = $derived(
    new Map(fileIndex.changed.map((entry) => [entry.row.path, lineStats(entry)]))
  );
  let largeFiles = $derived(
    new Set(fileIndex.changed.filter(isLargeDiff).map((entry) => entry.row.path))
  );

  const viewedFiles = new SvelteSet<string>(untrack(() => diff.viewedPaths));

  let visibleThreads = $derived(filterReviewThreads(threads, { onlyMine, hideResolved }, username));
  let myThreadCount = $derived(
    threads.filter((thread) => threadHasCommentBy(thread, username)).length
  );
  let pathOrder = $derived(fileTree.flatMap((group) => group.paths));
  let placedThreads = $derived(placeReviewThreads(visibleThreads, fileIndex.changed, pathOrder));
  let placedDrafts = $derived(placeDraftComments(draftComments, fileIndex.changed, pathOrder));
  let placedDraftsById = $derived(
    new Map(placedDrafts.map((item) => [draftId(item.comment), item]))
  );
  let draftsOutsideDiff = $derived(placedDrafts.filter((item) => item.placement == null));
  let placedThreadsById = $derived(new Map(placedThreads.map((item) => [item.id, item])));
  let threadsOutsideDiff = $derived(placedThreads.filter((item) => item.placement == null));
  let threadAnnotations = $derived(
    placedThreads.flatMap(({ id, placement }) =>
      placement
        ? [{ id, path: placement.path, side: placement.side, lineNumber: placement.lineNumber }]
        : []
    )
  );
  let draftAnnotations = $derived(
    placedDrafts.flatMap(({ comment, placement }) =>
      placement
        ? [
            {
              id: draftId(comment),
              path: placement.path,
              side: placement.side,
              lineNumber: placement.lineNumber,
            },
          ]
        : []
    )
  );
  let annotations = $derived([...threadAnnotations, ...draftAnnotations]);
  let threadCountByPath = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const { path } of annotations) counts.set(path, (counts.get(path) ?? 0) + 1);
    return counts;
  });

  let currentThreadId = $state<string | null>(null);
  let currentIndex = $derived(placedThreads.findIndex((item) => item.id === currentThreadId));

  let filesView = $state<ReturnType<typeof ReviewGuideFilesView> | null>(null);
  let filesScroll = $state<HTMLElement | null>(null);
  let fileSidebar = $state<HTMLElement | null>(null);
  let threadSidebar = $state<HTMLElement | null>(null);
  let visibleFilePath = $state('');

  let highlight: AnnotationHighlightHandle | null = null;
  let holdFrame = 0;
  onDestroy(() => {
    highlight?.cancel();
    releaseScroll();
  });

  /** Put the top of a thread below some of the code it is about. A thread can be very tall. */
  function scrollToThread(node: HTMLElement): void {
    if (!filesScroll) return;
    const view = filesScroll.getBoundingClientRect();
    filesScroll.scrollTop += node.getBoundingClientRect().top - view.top - view.height * 0.35;
  }

  /** How long to keep a thread in place after a jump. */
  const HOLD_SCROLL_MS = 1200;

  function releaseScroll(): void {
    if (holdFrame) cancelAnimationFrame(holdFrame);
    holdFrame = 0;
  }

  /**
   * Scroll to a thread and keep it there for a short time. Diffs near the new position render
   * only after the jump, and their final height moves the thread. User input ends this at once.
   */
  function holdThreadInPlace(node: HTMLElement): void {
    releaseScroll();
    const end = performance.now() + HOLD_SCROLL_MS;
    const step = (): void => {
      holdFrame = 0;
      if (!node.isConnected) return;
      scrollToThread(node);
      if (performance.now() < end) holdFrame = requestAnimationFrame(step);
    };
    step();
  }

  function revealThread(item: PrDiffThread): Promise<void> {
    return revealComment(item.id, item.placement?.path ?? null);
  }

  function revealDraft(item: PlacedDraftComment): Promise<void> {
    return revealComment(draftId(item.comment), item.placement?.path ?? null);
  }

  /** Go to a thread or draft comment. The path is null when the diff has no place for it. */
  async function revealComment(id: string, path: string | null): Promise<void> {
    currentThreadId = id;
    await tick();
    threadSidebar
      ?.querySelector(`[data-thread-card="${CSS.escape(id)}"]`)
      ?.scrollIntoView({ block: 'nearest' });

    let node: HTMLElement | null | undefined;
    if (path != null) {
      visibleFilePath = path;
      node = await filesView?.revealCustomAnnotation(id, path);
    } else {
      node = filesScroll?.querySelector<HTMLElement>(`[data-outside-thread="${CSS.escape(id)}"]`);
    }
    // A newer jump started while this one waited for the diff.
    if (!node || currentThreadId !== id) return;
    const details = node.querySelector('details');
    if (details) details.open = true;
    holdThreadInPlace(node);
    highlight?.cancel();
    highlight = highlightAnnotationNode(node);
  }

  // The list starts closed, so show the current comment when the list opens.
  $effect(() => {
    if (!threadSidebar) return;
    const id = untrack(() => currentThreadId);
    if (id == null) return;
    threadSidebar
      .querySelector(`[data-thread-card="${CSS.escape(id)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  });

  function toggleOnlyMine(): void {
    onlyMine = !onlyMine;
    if (onlyMine) commentListOpen = true;
  }

  function stepThread(direction: 1 | -1): void {
    const next = currentIndex === -1 ? (direction === 1 ? 0 : -1) : currentIndex + direction;
    const item = placedThreads[next];
    if (item) void revealThread(item);
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!active || newComment || submitReviewId != null) return;
    if (event.defaultPrevented || isTypingTarget(event)) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'n' && event.key !== 'p') return;
    event.preventDefault();
    stepThread(event.key === 'n' ? 1 : -1);
  }

  // Show the thread that the URL names.
  $effect(() => {
    const threadId = focusThreadId;
    if (!threadId || !active || !filesView) return;
    untrack(() => {
      if (!placedThreadsById.has(threadId)) {
        onlyMine = false;
        hideResolved = false;
      }
      const item = placedThreadsById.get(threadId);
      if (item) void revealThread(item);
    });
  });

  async function selectFile(path: string): Promise<void> {
    releaseScroll();
    visibleFilePath = path;
    await filesView?.revealFile(path);
  }

  /** Mark the file whose card is at the top of the list. */
  function updateVisibleFile(): void {
    if (!filesScroll) return;
    const top = filesScroll.getBoundingClientRect().top + 8;
    for (const section of filesScroll.querySelectorAll<HTMLElement>('section[data-file-path]')) {
      if (section.getBoundingClientRect().bottom > top) {
        visibleFilePath = section.dataset.filePath ?? '';
        return;
      }
    }
  }

  $effect(() => {
    if (!visibleFilePath || !fileSidebar) return;
    fileSidebar
      .querySelector(`[data-tree-file-path="${CSS.escape(visibleFilePath)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  });

  async function setViewed(path: string, viewed: boolean): Promise<void> {
    const patchHash = patchHashes.get(path);
    if (!patchHash) return;
    if (viewed) viewedFiles.add(path);
    else viewedFiles.delete(path);
    try {
      await setPrFileViewed({ prUrl, path, patchHash, viewed });
    } catch (err) {
      if (viewed) viewedFiles.delete(path);
      else viewedFiles.add(path);
      toast.error(`Failed to save viewed state: ${extractRemoteErrorMessage(err)}`);
    }
  }

  let newComment = $state<(NormalizedGutterRange & { reviewId: number; file: string }) | null>(
    null
  );
  /** The review in the open submit dialog. */
  let submitReviewId = $state<number | null>(null);

  async function openDraftReview(): Promise<number | null> {
    try {
      return (await openPrDraftReview({ prUrl, headSha: diff.headSha })).reviewId;
    } catch (err) {
      toast.error(`Failed to start a review: ${extractRemoteErrorMessage(err)}`);
      return null;
    }
  }

  async function addComment(file: string, range: GutterRange): Promise<void> {
    if (newComment) return;
    const lines = normalizeGutterRange({ ...range, side: range.side ?? 'additions' });
    if (!lines) {
      toast.error('A comment cannot include lines from both sides of the diff.');
      return;
    }
    const reviewId = await openDraftReview();
    if (reviewId != null) newComment = { ...lines, reviewId, file };
  }

  async function openSubmitDialog(): Promise<void> {
    submitReviewId = await openDraftReview();
  }

  function sidebarLocation(item: PrDiffThread): string {
    const { placement, thread } = item;
    if (!placement) return threadLocationLabel(thread);
    const fileName = placement.path.split('/').at(-1);
    if (placement.kind === 'file') return fileName ?? placement.path;
    const line =
      placement.hiddenLine ??
      (placement.kind === 'exact' ? threadDisplayLine(thread) : null) ??
      placement.lineNumber;
    return `${fileName}:${line}`;
  }

  const filterButtonClass = (pressed: boolean): string =>
    `rounded border px-2 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
      pressed
        ? 'border-blue-500 bg-blue-50 text-blue-700 dark:border-blue-400 dark:bg-blue-900/30 dark:text-blue-300'
        : 'border-gray-300 text-muted-foreground hover:bg-gray-100 hover:text-foreground dark:border-gray-600 dark:hover:bg-gray-800'
    }`;
  const stepButtonClass =
    'inline-flex size-7 items-center justify-center rounded border border-border text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800';
</script>

<svelte:window onkeydown={handleKeydown} />

{#snippet threadBox(item: PrDiffThread)}
  {@const note = item.placement ? placementNote(item.placement) : null}
  {#if note}
    <p class="mb-1 text-xs text-muted-foreground">{note}</p>
  {/if}
  <!-- The hunk from the review shows the code that an outdated comment is about. -->
  <PrReviewThreadList
    threads={[item.thread]}
    {prUrl}
    {planUuid}
    currentUsername={username}
    showExpandControls={false}
    showDiff={item.placement?.kind !== 'exact' && item.placement?.kind !== 'file'}
  />
{/snippet}

{#snippet draftBox(item: PlacedDraftComment)}
  <PrDraftComment
    comment={item.comment}
    hiddenLine={item.placement?.hiddenLine}
    onChanged={onDraftsChanged}
  />
{/snippet}

{#snippet commentAnnotation(id: string)}
  {@const draft = placedDraftsById.get(id)}
  {@const item = placedThreadsById.get(id)}
  {#if item}
    <div class="mx-1 my-1 font-sans whitespace-normal" data-review-thread={id}>
      {@render threadBox(item)}
    </div>
  {:else if draft}
    <div class="mx-1 my-1" data-draft-comment={draft.comment.id}>
      {@render draftBox(draft)}
    </div>
  {/if}
{/snippet}

<div class="@container flex min-h-0 flex-1 flex-col">
  <div class="mb-2 flex shrink-0 flex-wrap items-center gap-2">
    <DiffStyleToggle bind:diffStyle mobileStacked />
    {#if !readOnly}
      <button
        type="button"
        class={filterButtonClass(onlyMine)}
        aria-pressed={onlyMine}
        disabled={!username}
        title={username
          ? 'Show only the threads where you commented'
          : 'Set a username to use this filter'}
        onclick={toggleOnlyMine}
      >
        My comments{username ? ` (${myThreadCount})` : ''}
      </button>
      <button
        type="button"
        class={filterButtonClass(hideResolved)}
        aria-pressed={hideResolved}
        onclick={() => (hideResolved = !hideResolved)}
      >
        Hide resolved
      </button>
      <div class="ml-auto flex items-center gap-1" role="group" aria-label="Go between comments">
        <span class="mr-1 text-xs text-muted-foreground tabular-nums">
          {#if placedThreads.length === 0}
            No comments
          {:else}
            Comment {currentIndex === -1 ? '–' : currentIndex + 1} of {placedThreads.length}
          {/if}
        </span>
        <button
          type="button"
          class={stepButtonClass}
          aria-label="Previous comment"
          title="Previous comment (p)"
          disabled={placedThreads.length === 0 || currentIndex === 0}
          onclick={() => stepThread(-1)}
        >
          <ChevronUp class="size-4" />
        </button>
        <button
          type="button"
          class={stepButtonClass}
          aria-label="Next comment"
          title="Next comment (n)"
          disabled={placedThreads.length === 0 || currentIndex === placedThreads.length - 1}
          onclick={() => stepThread(1)}
        >
          <ChevronDown class="size-4" />
        </button>
      </div>
      <button
        type="button"
        class="inline-flex items-center gap-1.5 rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700"
        onclick={() => void openSubmitDialog()}
      >
        <Send class="size-3.5" />
        Submit review{draftComments.length > 0 ? ` (${draftComments.length})` : ''}
      </button>
      <button
        type="button"
        class="inline-flex h-7 items-center gap-1.5 rounded border border-border px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
        aria-expanded={commentListOpen}
        title={commentListOpen ? 'Hide the comment list' : 'Show the comment list'}
        onclick={() => (commentListOpen = !commentListOpen)}
      >
        {#if commentListOpen}
          <PanelRightClose class="size-4" />
        {:else}
          <PanelRightOpen class="size-4" />
        {/if}
        Comments
      </button>
    {/if}
  </div>

  <Splitpanes theme="tim-split" class="min-h-0 flex-1">
    <Pane minSize={20}>
      <div class="flex h-full min-h-0 gap-3">
        <nav
          bind:this={fileSidebar}
          aria-label="Changed files"
          class="hidden w-60 shrink-0 overflow-y-auto border-r border-border pr-2 @4xl:block"
        >
          <ReviewFileTree
            groups={fileTree}
            {viewedFiles}
            currentPath={visibleFilePath}
            {lineStatsByPath}
            onSelect={selectFile}
          >
            {#snippet fileBadge(path)}
              {@const count = threadCountByPath.get(path) ?? 0}
              {#if count > 0}
                <span
                  class="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-muted-foreground"
                  title="{count} comment thread{count === 1 ? '' : 's'}"
                >
                  <MessageSquare class="size-3" />{count}
                </span>
              {/if}
            {/snippet}
          </ReviewFileTree>
        </nav>
        <div
          class="min-h-0 min-w-0 flex-1 overflow-y-auto pr-1"
          bind:this={filesScroll}
          onscroll={updateVisibleFile}
          onwheel={releaseScroll}
          ontouchstart={releaseScroll}
          onpointerdown={releaseScroll}
          onkeydown={releaseScroll}
          role="presentation"
        >
          <ReviewGuideFilesView
            bind:this={filesView}
            files={fileIndex.changed}
            groups={fileTree}
            {viewedFiles}
            closedByDefault={largeFiles}
            customAnnotations={annotations}
            customAnnotation={commentAnnotation}
            onAddComment={readOnly ? undefined : (path, range) => void addComment(path, range)}
            {diffStyle}
            overflow={mobile.current ? 'wrap' : 'scroll'}
            onToggleViewed={readOnly ? undefined : setViewed}
          />
          {#if threadsOutsideDiff.length + draftsOutsideDiff.length > 0}
            <section class="pb-6" aria-label="Comments outside the diff">
              <h3 class="pb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                Comments on code that is not in the current diff ({threadsOutsideDiff.length +
                  draftsOutsideDiff.length})
              </h3>
              <div class="space-y-3">
                {#each draftsOutsideDiff as item (item.comment.id)}
                  <div data-outside-thread={draftId(item.comment)}>
                    {@render draftBox(item)}
                  </div>
                {/each}
                {#each threadsOutsideDiff as item (item.id)}
                  <div data-outside-thread={item.id}>
                    {@render threadBox(item)}
                  </div>
                {/each}
              </div>
            </section>
          {/if}
        </div>
      </div>
    </Pane>

    {#if commentListOpen && !readOnly}
      <Pane size={25} minSize={12}>
        <div bind:this={threadSidebar} class="h-full overflow-y-auto pl-3">
          {#if placedDrafts.length > 0}
            <h3 class="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              Not sent ({placedDrafts.length})
            </h3>
            <ul class="space-y-1.5 pb-4">
              {#each placedDrafts as item (item.comment.id)}
                {@const id = draftId(item.comment)}
                {@const current = id === currentThreadId}
                <li
                  data-thread-card={id}
                  class={[
                    'relative rounded-md border bg-card px-2.5 py-2 text-xs hover:bg-muted/60',
                    current
                      ? 'border-blue-500 ring-1 ring-blue-500'
                      : 'border-amber-400/70 dark:border-amber-600/70',
                  ]}
                >
                  <button
                    type="button"
                    class="min-w-0 text-left font-mono text-[11px] [overflow-wrap:anywhere] text-blue-600 after:absolute after:inset-0 dark:text-blue-400"
                    title="Show {draftLocationLabel(item.comment, true)} in the diff"
                    aria-current={current ? 'true' : undefined}
                    onclick={() => void revealDraft(item)}
                  >
                    {draftLocationLabel(item.comment, false)}
                  </button>
                  <p class="mt-1 line-clamp-3 text-foreground/80">{item.comment.content}</p>
                </li>
              {/each}
            </ul>
          {/if}
          <h3 class="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Comments ({placedThreads.length})
          </h3>
          {#if placedThreads.length === 0}
            <p class="text-xs text-muted-foreground">
              {threads.length === 0
                ? 'This PR has no review comments.'
                : 'No comments match the filters.'}
            </p>
          {/if}
          <ul class="space-y-1.5 pb-4">
            {#each placedThreads as item (item.id)}
              {@const row = item.thread.thread}
              {@const current = item.id === currentThreadId}
              {@const firstComment = item.thread.comments[0]}
              <li
                data-thread-card={item.id}
                class={[
                  'relative rounded-md border bg-card px-2.5 py-2 text-xs hover:bg-muted/60',
                  current ? 'border-blue-500 ring-1 ring-blue-500' : 'border-border',
                  row.is_resolved && !current && 'opacity-60',
                ]}
              >
                <div class="flex min-w-0 flex-wrap items-center gap-1">
                  <!-- The button covers the full card. The GitHub link is above it. -->
                  <button
                    type="button"
                    class="min-w-0 text-left font-mono text-[11px] [overflow-wrap:anywhere] text-blue-600 after:absolute after:inset-0 dark:text-blue-400"
                    title="Show {threadLocationLabel(item.thread)} in the diff"
                    aria-current={current ? 'true' : undefined}
                    onclick={() => void revealThread(item)}
                  >
                    {sidebarLocation(item)}
                  </button>
                  {#if row.is_resolved}
                    <span
                      class="rounded bg-emerald-100 px-1 py-0.5 text-[10px] font-medium text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300"
                      >Resolved</span
                    >
                  {/if}
                  {#if !item.placement}
                    <span
                      class="rounded bg-gray-100 px-1 py-0.5 text-[10px] font-medium text-gray-600 dark:bg-gray-800 dark:text-gray-400"
                      >Not in diff</span
                    >
                  {:else if item.placement.kind === 'changed'}
                    <span
                      class="rounded bg-amber-100 px-1 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
                      title="The commented code changed after this comment">Code changed</span
                    >
                  {/if}
                  <a
                    href={threadGithubLink(item.thread, prUrl)}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="relative z-10 ml-auto text-[10px] text-muted-foreground hover:text-foreground hover:underline"
                  >
                    GitHub
                  </a>
                </div>
                <p class="mt-1 line-clamp-3 text-foreground/80">{threadSummary(item.thread)}</p>
                <p class="mt-1 text-[10px] text-muted-foreground">
                  {firstComment?.author ?? 'Unknown'}
                  {#if firstComment?.created_at}
                    · {formatRelativeTime(firstComment.created_at)}
                  {/if}
                  {#if item.thread.comments.length > 1}
                    · {item.thread.comments.length} comments
                  {/if}
                </p>
              </li>
            {/each}
          </ul>
        </div>
      </Pane>
    {/if}
  </Splitpanes>
</div>

<!-- The dialogs are outside the `@container` element, because it changes `position: fixed`. -->
{#if newComment}
  <NewReviewIssueModal
    open={true}
    noun="comment"
    reviewId={newComment.reviewId}
    file={newComment.file}
    startLine={newComment.startLine}
    endLine={newComment.endLine}
    side={newComment.side}
    onSaved={() => void onDraftsChanged()}
    onClose={() => (newComment = null)}
  />
{/if}

{#if submitReviewId != null}
  <SubmitReviewDialog
    open={true}
    noun="comment"
    reviewId={submitReviewId}
    reviewedSha={diff.headSha}
    {currentHeadSha}
    {submitAsCommentOnly}
    issues={draftComments}
    onClose={() => (submitReviewId = null)}
    onSubmitted={() => onReviewSubmitted?.()}
  />
{/if}
