<script lang="ts">
  import Copy from '@lucide/svelte/icons/copy';
  import Download from '@lucide/svelte/icons/download';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Square from '@lucide/svelte/icons/square';
  import { tick, type Snippet } from 'svelte';
  import { Popover, PopoverContent, PopoverTrigger } from '#lib/components/ui/popover/index.js';

  /** The session actions that do not fit in a narrow session header. */
  let {
    hasMessages,
    canEnd,
    onRename,
    onCopy,
    onDownload,
    onEnd,
    visibilityOptions,
    info,
    trigger = $bindable(null),
    class: className = '',
  }: {
    hasMessages: boolean;
    canEnd: boolean;
    onRename: () => void;
    onCopy: () => void;
    onDownload: () => void;
    onEnd: () => void;
    visibilityOptions: Snippet;
    info: Snippet;
    trigger?: HTMLElement | null;
    class?: string;
  } = $props();

  let open = $state(false);
  /** The chosen action moves the focus, so the closing menu must not take it back. */
  let actionMovesFocus = false;

  async function choose(action: () => void, movesFocus = false): Promise<void> {
    actionMovesFocus = movesFocus;
    open = false;
    await tick();
    action();
  }
</script>

<Popover bind:open>
  <PopoverTrigger
    bind:ref={trigger}
    class={['app-bar-button', className]}
    aria-label="More session actions"
  >
    <Ellipsis class="size-5" aria-hidden="true" />
  </PopoverTrigger>
  <PopoverContent
    align="end"
    class="max-h-[70dvh] w-72 gap-0 overflow-y-auto p-1.5"
    onCloseAutoFocus={(event) => {
      if (actionMovesFocus) event.preventDefault();
      actionMovesFocus = false;
    }}
  >
    <button type="button" class="menu-item" onclick={() => void choose(onRename, true)}>
      <Pencil class="size-4 text-muted-foreground" aria-hidden="true" /> Rename
    </button>
    <button
      type="button"
      class="menu-item"
      disabled={!hasMessages}
      onclick={() => void choose(onCopy)}
    >
      <Copy class="size-4 text-muted-foreground" aria-hidden="true" /> Copy transcript
    </button>
    <button
      type="button"
      class="menu-item"
      disabled={!hasMessages}
      onclick={() => void choose(onDownload)}
    >
      <Download class="size-4 text-muted-foreground" aria-hidden="true" /> Download transcript
    </button>
    {#if canEnd}
      <button
        type="button"
        class="menu-item text-red-700 dark:text-red-400"
        onclick={() => void choose(onEnd, true)}
      >
        <Square class="size-4" aria-hidden="true" /> End session
      </button>
    {/if}
    <div class="mt-1.5 space-y-3 border-t border-border px-2.5 py-3">
      {@render visibilityOptions()}
    </div>
    <div class="border-t border-border px-2.5 py-3 text-xs">{@render info()}</div>
  </PopoverContent>
</Popover>
