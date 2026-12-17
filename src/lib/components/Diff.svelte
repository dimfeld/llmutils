<script lang="ts">
  import {
    FileDiff,
    parseDiffFromFile,
    parsePatchFiles,
    type FileContents,
    type FileDiffMetadata,
    type DiffLineAnnotation,
    type FileDiffOptions,
  } from '@pierre/diffs';
  import WorkerUrl from '@pierre/diffs/worker/worker.js?worker&url';
  import { getOrCreateWorkerPoolSingleton } from '@pierre/diffs/worker';
  import { untrack, type Snippet } from 'svelte';
  import { parsePatchFilename } from '$lib/utils/markdown_parser.js';
  import CopyButton from './CopyButton.svelte';

  type DiffStyle = 'split' | 'unified';
  type HunkSeparatorStyle = 'line-info' | 'line-info-basic' | 'metadata' | 'simple';
  type LineDiffStyle = 'word-alt' | 'word' | 'char' | 'none';
  type OverflowStyle = 'scroll' | 'wrap';

  const HUNK_HEADER_RE = /^@@\s/m;
  const PATCH_HEADER_RE = /^---\s/m;
  const EMPTY_LINE_ANNOTATIONS: DiffLineAnnotation<unknown>[] = [];
  const HEADER_TOGGLE_CLASS = 'tim-diff-collapse-toggle';
  /** Estimated per-line height used to size the lazy-mount placeholder so it roughly
   *  matches the real rendered height once mounted. */
  const ESTIMATED_LINE_HEIGHT = 22;
  const ESTIMATED_HEADER_HEIGHT = 37;
  /** How far outside the viewport a diff mounts and starts highlighting. */
  const LAZY_MOUNT_ROOT_MARGIN = '4000px 0px';
  /** The library puts the prefix slot before the file name. Show the copy button after the name. */
  const HEADER_CSS = `
    [data-header-content] ::slotted([slot='header-prefix']) {
      order: 1;
      flex-shrink: 0;
    }
  `;
  const STICKY_HEADER_CSS = `${HEADER_CSS}
    [data-diffs-header] {
      position: sticky;
      top: var(--tim-diff-sticky-header-top, 0px);
      z-index: 3;
      box-shadow: 0 1px 0 color-mix(in lab, var(--diffs-bg) 82%, var(--diffs-fg));
    }
  `;

  let workerPool: ReturnType<typeof getOrCreateWorkerPoolSingleton> | undefined;

  function getWorkerPool() {
    if (typeof window === 'undefined') {
      return undefined;
    }

    workerPool ??= getOrCreateWorkerPoolSingleton({
      poolOptions: {
        workerFactory: () =>
          new Worker(WorkerUrl, {
            type: 'module',
          }),
      },
      highlighterOptions: {
        theme: { dark: 'pierre-dark', light: 'pierre-light' },
      },
    });

    return workerPool;
  }

  /** If the patch is just a raw hunk (starts with @@ but has no --- header),
   *  wrap it with minimal file headers so parsePatchFiles can parse it. */
  function normalizePatch(raw: string, filename?: string): string {
    if (PATCH_HEADER_RE.test(raw)) {
      return raw;
    }
    if (HUNK_HEADER_RE.test(raw)) {
      const name = filename ?? 'file';
      return `--- a/${name}\n+++ b/${name}\n${raw}`;
    }
    return raw;
  }

  function handleLineSelected(
    ...args: Parameters<NonNullable<FileDiffOptions<unknown>['onLineSelected']>>
  ) {
    onLineSelected?.(...args);
  }

  function handleGutterUtilityClick(
    ...args: Parameters<NonNullable<FileDiffOptions<unknown>['onGutterUtilityClick']>>
  ) {
    onGutterUtilityClick?.(...args);
  }

  function handleLineClick(
    ...args: Parameters<NonNullable<FileDiffOptions<unknown>['onLineClick']>>
  ) {
    onLineClick?.(...args);
  }

  function createCollapseToggleButton(): HTMLButtonElement | undefined {
    if (disableFileHeader) {
      return undefined;
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.className = HEADER_TOGGLE_CLASS;
    button.ariaExpanded = String(!currentCollapsed);
    button.title = currentCollapsed ? 'Expand diff' : 'Collapse diff';
    button.innerText = currentCollapsed ? 'Show' : 'Hide';
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      currentCollapsed = !currentCollapsed;
    });
    return button;
  }

  /** The node in the file header that holds the copy button. One node is kept for the life of the
   *  diff instance, because the library renders the header content again on each rerender. */
  let copyPathNode = $state.raw<HTMLElement>();

  function createHeaderPrefixRenderer(): () => HTMLElement | undefined {
    const node = document.createElement('span');
    copyPathNode = node;
    return () => (disableFileHeader ? undefined : node);
  }

  interface AnnotationSlot {
    id: number;
    /** The node that the diff instance puts below the annotated line. */
    node: HTMLElement;
    annotation: DiffLineAnnotation<unknown>;
  }

  // The template renders the annotations and moves each one into its node. Do not use `mount()`
  // for them: it makes a separate effect root, and Svelte continues to update such a root while it
  // removes the view around it. The annotation then reads data that is gone, and the error leaves
  // the old view on the page.
  let annotationSlots = $state.raw<AnnotationSlot[]>([]);

  function createAnnotationRenderer() {
    let nextId = 0;
    let slots: AnnotationSlot[] = [];

    function renderAnnotation(
      diffAnnotation: DiffLineAnnotation<unknown>
    ): HTMLElement | undefined {
      if (!annotation) {
        return undefined;
      }

      const node = document.createElement('div');
      slots = [...slots, { id: nextId++, node, annotation: diffAnnotation }];
      annotationSlots = slots;
      return node;
    }

    function disposeDisconnected(): void {
      const connected = slots.filter(({ node }) => node.isConnected);
      if (connected.length === slots.length) return;
      slots = connected;
      annotationSlots = slots;
    }

    return { renderAnnotation, disposeDisconnected };
  }

  function moveInto(node: HTMLElement): (content: HTMLElement) => void {
    return (content) => node.append(content);
  }

  let {
    oldFile,
    newFile,
    patch,
    filename,
    fileDiff,
    id,
    diffStyle = 'unified',
    virtualize = true,
    hunkSeparators = 'line-info-basic',
    lineDiffType = 'word-alt',
    overflow = 'scroll',
    disableFileHeader = false,
    stickyHeader = false,
    disableLineNumbers = false,
    collapsed = false,
    lineAnnotations,
    annotation,
    enableLineSelection = false,
    onLineSelected,
    enableGutterUtility = false,
    onGutterUtilityClick,
    onLineClick,
    class: className = '',
  }: {
    /** Old file version for two-file comparison */
    oldFile?: FileContents;
    /** New file version for two-file comparison */
    newFile?: FileContents;
    /** Unified diff / patch string, or a raw hunk starting with @@ (alternative to oldFile/newFile).
     *  Raw hunks are auto-detected and wrapped with file headers. */
    patch?: string;
    /** Filename used when auto-wrapping a raw hunk into a patch. Also used for language detection. */
    filename?: string;
    /** Pre-parsed diff metadata (alternative to oldFile/newFile or patch) */
    fileDiff?: FileDiffMetadata;
    /** Stable DOM id for the diff container */
    id?: string;
    /** Side-by-side or single column */
    diffStyle?: DiffStyle;
    /** Lazily mount the diff when it approaches the viewport */
    virtualize?: boolean;
    /** What to show between diff hunks */
    hunkSeparators?: HunkSeparatorStyle;
    /** Inline change highlighting mode */
    lineDiffType?: LineDiffStyle;
    /** Long line handling */
    overflow?: OverflowStyle;
    /** Hide the file header */
    disableFileHeader?: boolean;
    /** Keep the file header visible while scrolling its parent container */
    stickyHeader?: boolean;
    /** Hide line numbers */
    disableLineNumbers?: boolean;
    /** Collapse file body, keep header visible */
    collapsed?: boolean;
    /** Annotations to render on specific lines */
    lineAnnotations?: DiffLineAnnotation<unknown>[];
    /** Custom annotation snippet */
    annotation?: Snippet<[DiffLineAnnotation<unknown>]>;
    /** Enable click-to-select on line numbers */
    enableLineSelection?: boolean;
    /** Callback when line selection completes */
    onLineSelected?: FileDiffOptions<unknown>['onLineSelected'];
    /** Show gutter utility button (e.g. for adding comments) */
    enableGutterUtility?: boolean;
    /** Callback when gutter utility button is clicked */
    onGutterUtilityClick?: FileDiffOptions<unknown>['onGutterUtilityClick'];
    /** Callback when a line is clicked */
    onLineClick?: FileDiffOptions<unknown>['onLineClick'];
    /** Additional CSS classes for the wrapper div */
    class?: string;
  } = $props();

  let resolvedDiff = $derived.by(() => {
    if (fileDiff) {
      return fileDiff;
    }

    if (patch) {
      try {
        const parsed = parsePatchFiles(normalizePatch(patch, filename));
        return parsed[0]?.files[0] ?? null;
      } catch (e) {
        console.error(e);
        return null;
      }
    }

    if (oldFile && newFile) {
      try {
        return parseDiffFromFile(oldFile, newFile);
      } catch (e) {
        console.error(e);
        return null;
      }
    }

    return null;
  });

  /** The path that the header button copies. The diff library keeps the `a/` and `b/` prefixes of
   *  patches that have no `diff --git` line, so its name is only the last choice. */
  let filePath = $derived(
    filename ?? (patch ? parsePatchFilename(patch) : null) ?? resolvedDiff?.name ?? ''
  );

  let currentCollapsed = $derived(collapsed);

  /** Whether this diff has scrolled near the viewport and should actually be
   *  instantiated. Until then we render a height-estimated placeholder so later
   *  diffs mounting/highlighting doesn't shift layout out from under a diff a user
   *  is scrolling toward. */
  let hasEnteredViewport = $state(false);

  let estimatedRenderedLineCount = $derived.by(() => {
    if (!resolvedDiff) {
      return 0;
    }
    return diffStyle === 'split' ? resolvedDiff.splitLineCount : resolvedDiff.unifiedLineCount;
  });

  let estimatedHeightPx = $derived.by(() => {
    if (!estimatedRenderedLineCount) {
      return 0;
    }
    return (
      estimatedRenderedLineCount * ESTIMATED_LINE_HEIGHT +
      (disableFileHeader ? 0 : ESTIMATED_HEADER_HEIGHT)
    );
  });

  function lazyMountAttachment(node: HTMLElement) {
    if (hasEnteredViewport || typeof IntersectionObserver === 'undefined') {
      hasEnteredViewport = true;
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          hasEnteredViewport = true;
          observer.disconnect();
        }
      },
      { rootMargin: LAZY_MOUNT_ROOT_MARGIN }
    );
    observer.observe(node);

    return () => observer.disconnect();
  }

  function buildOptions(
    renderAnnotation: FileDiffOptions<unknown>['renderAnnotation'],
    renderHeaderPrefix: FileDiffOptions<unknown>['renderHeaderPrefix']
  ): FileDiffOptions<unknown> {
    return {
      theme: { dark: 'pierre-dark', light: 'pierre-light' } as const,
      diffStyle,
      hunkSeparators,
      lineDiffType,
      overflow,
      unsafeCSS: disableFileHeader ? undefined : stickyHeader ? STICKY_HEADER_CSS : HEADER_CSS,
      disableFileHeader,
      disableLineNumbers,
      collapsed: currentCollapsed,
      renderHeaderPrefix,
      renderHeaderMetadata: createCollapseToggleButton,
      enableLineSelection,
      onLineSelected: handleLineSelected,
      enableGutterUtility,
      onGutterUtilityClick: handleGutterUtilityClick,
      onLineClick: handleLineClick,
      renderAnnotation,
    };
  }

  function areOptionsEquivalent(a: FileDiffOptions<unknown>, b: FileDiffOptions<unknown>): boolean {
    return (
      a.diffStyle === b.diffStyle &&
      a.hunkSeparators === b.hunkSeparators &&
      a.lineDiffType === b.lineDiffType &&
      a.overflow === b.overflow &&
      a.unsafeCSS === b.unsafeCSS &&
      a.disableFileHeader === b.disableFileHeader &&
      a.disableLineNumbers === b.disableLineNumbers &&
      a.collapsed === b.collapsed &&
      a.enableLineSelection === b.enableLineSelection &&
      a.onLineSelected === b.onLineSelected &&
      a.enableGutterUtility === b.enableGutterUtility &&
      a.onGutterUtilityClick === b.onGutterUtilityClick &&
      a.onLineClick === b.onLineClick &&
      a.renderAnnotation === b.renderAnnotation
    );
  }

  function diffAttachment(node: HTMLElement) {
    const annotationRenderer = createAnnotationRenderer();
    const renderHeaderPrefix = createHeaderPrefixRenderer();
    const initialOptions = untrack(() =>
      buildOptions(annotationRenderer.renderAnnotation, renderHeaderPrefix)
    );
    const instance = new FileDiff<unknown>(initialOptions, getWorkerPool());

    let renderedOnce = false;
    let renderedAnnotationSnippet = untrack(() => annotation);
    let renderedOptions = initialOptions;
    let renderedLineAnnotations: DiffLineAnnotation<unknown>[] = EMPTY_LINE_ANNOTATIONS;
    $effect(() => {
      // $inspect.trace();
      if (!resolvedDiff) {
        return;
      }

      const nextOptions = buildOptions(annotationRenderer.renderAnnotation, renderHeaderPrefix);
      const nextLineAnnotations = lineAnnotations || EMPTY_LINE_ANNOTATIONS;

      if (!renderedOnce) {
        renderedOnce = true;
        renderedOptions = nextOptions;
        renderedLineAnnotations = nextLineAnnotations;
        instance.render({
          fileDiff: resolvedDiff,
          lineAnnotations: nextLineAnnotations,
          containerWrapper: node,
        });
        annotationRenderer.disposeDisconnected();
        return;
      }

      let shouldRerender = false;
      if (renderedOnce && annotation !== renderedAnnotationSnippet) {
        instance.setLineAnnotations([]);
        annotationRenderer.disposeDisconnected();
        renderedAnnotationSnippet = annotation;
        renderedLineAnnotations = EMPTY_LINE_ANNOTATIONS;
        shouldRerender = true;
      }

      if (!areOptionsEquivalent(renderedOptions, nextOptions)) {
        instance.setOptions({
          ...instance.options,
          ...nextOptions,
        });
        renderedOptions = nextOptions;
        shouldRerender = true;
      }

      if (renderedLineAnnotations !== nextLineAnnotations) {
        instance.setLineAnnotations(nextLineAnnotations);
        renderedLineAnnotations = nextLineAnnotations;
        shouldRerender = true;
      }

      if (shouldRerender) {
        instance.rerender();
      }
      annotationRenderer.disposeDisconnected();
    });

    return () => instance.cleanUp();
  }
</script>

{#if resolvedDiff}
  <div {id} class={className}>
    {#if virtualize}
      <div
        style={hasEnteredViewport ? undefined : `min-height: ${estimatedHeightPx}px;`}
        {@attach lazyMountAttachment}
      >
        {#if hasEnteredViewport}
          <div {@attach diffAttachment}></div>
        {/if}
      </div>
    {:else}
      <div {@attach diffAttachment}></div>
    {/if}
    {#if copyPathNode && !disableFileHeader}
      <span class="inline-flex" {@attach moveInto(copyPathNode)}>
        <CopyButton
          text={filePath}
          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          title="Copy file path"
          ariaLabel="Copy file path"
        />
      </span>
    {/if}
    {#if annotation}
      {#each annotationSlots as slot (slot.id)}
        <div {@attach moveInto(slot.node)}>{@render annotation(slot.annotation)}</div>
      {/each}
    {/if}
  </div>
{/if}

<style>
  :global(.tim-diff-collapse-toggle) {
    margin: 0 0.35rem 0 0;
    border: 1px solid rgba(148, 163, 184, 0.35);
    border-radius: 4px;
    background: rgba(15, 23, 42, 0.04);
    color: inherit;
    cursor: pointer;
    font: inherit;
    font-size: 0.75rem;
    line-height: 1;
    padding: 0.2rem 0.35rem;
  }

  :global(.tim-diff-collapse-toggle:hover) {
    background: rgba(148, 163, 184, 0.16);
  }
</style>
