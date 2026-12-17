<script lang="ts">
  import PanelLeftClose from '@lucide/svelte/icons/panel-left-close';
  import PanelLeftOpen from '@lucide/svelte/icons/panel-left-open';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import { afterNavigate } from '$app/navigation';
  import type { Snippet } from 'svelte';
  import { cn } from '$lib/utils.js';
  import { isToggleItemListShortcut } from '$lib/utils/keyboard_shortcuts.js';

  let {
    label,
    class: className,
    detailActive = false,
    detailClass,
    showBackBar = true,
    children,
    detail,
  }: {
    label: string;
    /** Extra classes for the list pane. */
    class?: string;
    /**
     * True when a child route is showing an item in the detail pane. On small screens only one
     * pane is visible at a time: the list when nothing is selected, the detail otherwise.
     */
    detailActive?: boolean;
    /** Extra classes for the detail pane wrapper. */
    detailClass?: string;
    /** Set to false when the detail has its own link back to the list on small screens. */
    showBackBar?: boolean;
    /** The list pane contents. */
    children: Snippet;
    /** The detail pane contents. Omit to render only the list pane. */
    detail?: Snippet;
  } = $props();

  /** Desktop collapse state. */
  let expanded: boolean = $state(true);
  /** On small screens, show the list instead of the active detail. */
  let mobileListOpen: boolean = $state(false);

  // Picking an item (or any other navigation) returns to the detail pane on small screens.
  afterNavigate(() => {
    mobileListOpen = false;
  });

  function handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.repeat || !isToggleItemListShortcut(event)) return;
    // Small screens show one pane at a time and have no collapse control (Tailwind `md`).
    if (!window.matchMedia('(min-width: 48rem)').matches) return;
    event.preventDefault();
    expanded = !expanded;
  }

  let showListOnMobile = $derived(!detailActive || mobileListOpen);
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="flex h-full min-h-0 w-full">
  {#if expanded}
    <aside
      class={cn(
        'relative w-full shrink-0 border-border md:w-96 md:border-r',
        showListOnMobile ? 'block' : 'hidden md:block'
      )}
      aria-label={label}
    >
      <button
        type="button"
        class="absolute top-2 right-0 z-20 hidden size-7 translate-x-1/2 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm hover:bg-muted hover:text-foreground md:flex"
        aria-label={`Collapse ${label}`}
        title={`Collapse ${label} (Ctrl+\\)`}
        aria-expanded="true"
        onclick={() => (expanded = false)}
      >
        <PanelLeftClose size={15} />
      </button>
      <!-- The list scrolls in its own element, so that it does not cut off the button. -->
      <div class={cn('h-full', className)}>{@render children()}</div>
    </aside>
  {:else}
    <div class="relative hidden w-0 shrink-0 md:block">
      <button
        type="button"
        class="absolute top-2 left-2 z-20 flex size-7 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
        aria-label={`Expand ${label}`}
        title={`Expand ${label} (Ctrl+\\)`}
        aria-expanded="false"
        onclick={() => (expanded = true)}
      >
        <PanelLeftOpen size={15} />
      </button>
    </div>
  {/if}

  {#if detail}
    <div
      class={cn('min-h-0 min-w-0 flex-1 flex-col', showListOnMobile ? 'hidden md:flex' : 'flex')}
    >
      {#if detailActive && showBackBar}
        <div class="flex shrink-0 items-center border-b border-border md:hidden">
          <button
            type="button"
            class="flex min-h-11 items-center gap-1 px-2 text-sm text-muted-foreground hover:text-foreground"
            aria-label={`Back to ${label}`}
            onclick={() => (mobileListOpen = true)}
          >
            <ChevronLeft size={18} />
            {label}
          </button>
        </div>
      {/if}
      <div class={cn('min-h-0 min-w-0 flex-1', detailClass)}>
        {@render detail()}
      </div>
    </div>
  {/if}
</div>
