<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import { onDestroy, tick, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { Pane, Splitpanes } from 'svelte-splitpanes';
  import { toast } from 'svelte-sonner';
  import { setPrFileViewed, type PrDiff } from '$lib/remote/pr_diff.remote.js';
  import { isTypingTarget } from '$lib/utils/keyboard_shortcuts.js';
  import {
    filterReviewThreads,
    isLargeDiff,
    placementNote,
    placeReviewThreads,
    type PrDiffThread,
  } from '$lib/utils/pr_diff_threads.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { buildReviewFileTree } from '$lib/utils/review_file_tree.js';
  import { ReviewFileIndex } from '$lib/utils/review_guide_files.js';
  import {
    threadDisplayLine,
    threadGithubLink,
    threadHasCommentBy,
    threadLocationLabel,
    threadSummary,
  } from '$lib/utils/review_threads.js';
  import { formatRelativeTime } from '$lib/utils/time.js';
  import type { PrReviewThreadDetail } from '$tim/db/pr_status.js';
  import {
    highlightAnnotationNode,
    type AnnotationHighlightHandle,
  } from '../../routes/projects/[projectId]/prs/[prNumber]/reviews/[reviewId]/annotation_highlight.js';
  import DiffStyleToggle from './DiffStyleToggle.svelte';
  import PrReviewThreadList from './PrReviewThreadList.svelte';
  import ReviewFileTree from './ReviewFileTree.svelte';
  import ReviewGuideFilesView from './ReviewGuideFilesView.svelte';

  interface Props {
    diff: PrDiff;
    prUrl: string;
    /** Review threads with their comments. */
    threads: PrReviewThreadDetail[];
    username?: string | null;
    planUuid?: string;
    /** False while another tab hides this view. */
    active?: boolean;
    /** The thread to show, from the URL. */
    focusThreadId?: string | null;
  }

  let {
    diff,
    prUrl,
    threads,
    username = null,
    planUuid,
    active = true,
    focusThreadId = null,
  }: Props = $props();

  let diffStyle = $state<'unified' | 'split'>('unified');
  let onlyMine = $state(false);
  let hideResolved = $state(false);

  let fileIndex = $derived(new ReviewFileIndex(diff.files));
  let fileTree = $derived(buildReviewFileTree(diff.files.map((file) => file.path)));
  let patchHashes = $derived(new Map(diff.files.map((file) => [file.path, file.patchHash])));
  let largeFiles = $derived(
    new Set(fileIndex.changed.filter(isLargeDiff).map((entry) => entry.row.path))
  );

  const viewedFiles = new SvelteSet<string>(untrack(() => diff.viewedPaths));

  let visibleThreads = $derived(filterReviewThreads(threads, { onlyMine, hideResolved }, username));
  let myThreadCount = $derived(
    threads.filter((thread) => threadHasCommentBy(thread, username)).length
  );
  let placedThreads = $derived(
    placeReviewThreads(
      visibleThreads,
      fileIndex.changed,
      fileTree.flatMap((group) => group.paths)
    )
  );
  let placedThreadsById = $derived(new Map(placedThreads.map((item) => [item.id, item])));
  let threadsOutsideDiff = $derived(placedThreads.filter((item) => item.placement == null));
  let threadAnnotations = $derived(
    placedThreads.flatMap(({ id, placement }) =>
      placement
        ? [{ id, path: placement.path, side: placement.side, lineNumber: placement.lineNumber }]
        : []
    )
  );
  let threadCountByPath = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const { path } of threadAnnotations) counts.set(path, (counts.get(path) ?? 0) + 1);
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

  async function revealThread(item: PrDiffThread): Promise<void> {
    currentThreadId = item.id;
    await tick();
    threadSidebar
      ?.querySelector(`[data-thread-card="${CSS.escape(item.id)}"]`)
      ?.scrollIntoView({ block: 'nearest' });

    let node: HTMLElement | null | undefined;
    if (item.placement) {
      visibleFilePath = item.placement.path;
      node = await filesView?.revealCustomAnnotation(item.id, item.placement.path);
    } else {
      node = filesScroll?.querySelector<HTMLElement>(
        `[data-outside-thread="${CSS.escape(item.id)}"]`
      );
    }
    // A newer jump started while this one waited for the diff.
    if (!node || currentThreadId !== item.id) return;
    const details = node.querySelector('details');
    if (details) details.open = true;
    holdThreadInPlace(node);
    highlight?.cancel();
    highlight = highlightAnnotationNode(node);
  }

  function stepThread(direction: 1 | -1): void {
    const next = currentIndex === -1 ? (direction === 1 ? 0 : -1) : currentIndex + direction;
    const item = placedThreads[next];
    if (item) void revealThread(item);
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!active || event.defaultPrevented || isTypingTarget(event)) return;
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

{#snippet threadAnnotation(id: string)}
  {@const item = placedThreadsById.get(id)}
  {#if item}
    <div class="mx-1 my-1 font-sans whitespace-normal" data-review-thread={id}>
      {@render threadBox(item)}
    </div>
  {/if}
{/snippet}

<div class="@container flex min-h-0 flex-1 flex-col">
  <div class="mb-2 flex shrink-0 flex-wrap items-center gap-2">
    <DiffStyleToggle bind:diffStyle />
    <button
      type="button"
      class={filterButtonClass(onlyMine)}
      aria-pressed={onlyMine}
      disabled={!username}
      title={username
        ? 'Show only the threads where you commented'
        : 'Set a username to use this filter'}
      onclick={() => (onlyMine = !onlyMine)}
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
            customAnnotations={threadAnnotations}
            customAnnotation={threadAnnotation}
            {diffStyle}
            onToggleViewed={setViewed}
          />
          {#if threadsOutsideDiff.length > 0}
            <section class="pb-6" aria-label="Comments outside the diff">
              <h3 class="pb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                Comments on code that is not in the current diff ({threadsOutsideDiff.length})
              </h3>
              <div class="space-y-3">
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

    <Pane size={25} minSize={12}>
      <div bind:this={threadSidebar} class="h-full overflow-y-auto pl-3">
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
  </Splitpanes>
</div>
