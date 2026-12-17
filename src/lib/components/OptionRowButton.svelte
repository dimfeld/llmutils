<script lang="ts">
  import type { Snippet } from 'svelte';
  import Loader2Icon from '@lucide/svelte/icons/loader-2';

  let {
    shortcut,
    loading = false,
    loadingText = 'Loading…',
    disabled = false,
    ariaLabel = undefined,
    onclick,
    children,
  }: {
    /** Number key that activates the row. The key hint shows only for 1 to 9. */
    shortcut: number;
    loading?: boolean;
    loadingText?: string;
    disabled?: boolean;
    ariaLabel?: string;
    onclick: () => void;
    children: Snippet;
  } = $props();
</script>

<!-- One row in a bordered list of choices. The parent handles the number keys. -->
<button
  type="button"
  {onclick}
  {disabled}
  aria-label={ariaLabel}
  class={[
    'group flex w-full items-center gap-3 px-3 py-2 text-left transition-colors',
    'not-first:border-t not-first:border-border',
    'hover:bg-accent focus-visible:bg-accent focus-visible:outline-none',
    'disabled:cursor-not-allowed',
    loading ? 'bg-accent' : 'disabled:opacity-50',
  ]}
>
  {@render children()}
  {#if loading}
    <span class="flex items-center gap-1.5 text-xs text-muted-foreground">
      <Loader2Icon class="size-3.5 animate-spin" />
      {loadingText}
    </span>
  {:else if shortcut <= 9}
    <kbd
      aria-hidden="true"
      class="flex size-5 items-center justify-center rounded border border-border bg-muted font-mono text-[11px] text-muted-foreground group-hover:bg-background"
    >
      {shortcut}
    </kbd>
  {/if}
</button>
