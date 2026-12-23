<script lang="ts">
  import Columns2 from '@lucide/svelte/icons/columns-2';
  import Rows2 from '@lucide/svelte/icons/rows-2';
  import { onMount } from 'svelte';

  type DiffStyle = 'unified' | 'split';
  const DIFF_STYLE_STORAGE_KEY = 'tim.reviewGuide.diffStyle';

  /** The diff layout. The last choice is kept in this browser for all diff viewers. */
  let {
    diffStyle = $bindable(),
    mobileStacked = false,
  }: { diffStyle: DiffStyle; mobileStacked?: boolean } = $props();

  onMount(() => {
    const stored = localStorage.getItem(DIFF_STYLE_STORAGE_KEY);
    if (mobileStacked && window.matchMedia('(max-width: 639px)').matches) {
      diffStyle = 'unified';
    } else if (stored === 'unified' || stored === 'split') diffStyle = stored;
  });

  function setDiffStyle(style: DiffStyle): void {
    diffStyle = style;
    localStorage.setItem(DIFF_STYLE_STORAGE_KEY, style);
  }
</script>

<div
  class="inline-flex shrink-0 overflow-hidden rounded-md border border-border bg-background"
  aria-label="Diff layout"
>
  <button
    type="button"
    class="inline-flex h-8 items-center gap-1.5 px-2.5 text-xs font-medium transition-colors {diffStyle ===
    'unified'
      ? 'bg-muted text-foreground'
      : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'}"
    aria-pressed={diffStyle === 'unified'}
    title="Stacked diff layout"
    onclick={() => {
      setDiffStyle('unified');
    }}
  >
    <Rows2 class="size-3.5" />
    Stacked
  </button>
  <button
    type="button"
    class="inline-flex h-8 items-center gap-1.5 border-l border-border px-2.5 text-xs font-medium transition-colors {diffStyle ===
    'split'
      ? 'bg-muted text-foreground'
      : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'}"
    aria-pressed={diffStyle === 'split'}
    title="Side-by-side diff layout"
    onclick={() => {
      setDiffStyle('split');
    }}
  >
    <Columns2 class="size-3.5" />
    Side by side
  </button>
</div>
