<script lang="ts">
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import { isMessageSubmitKey } from './message_input.js';

  /** The text box with the send button. The parent owns the text and sends it. */
  let {
    value,
    label,
    placeholder = 'Message the agent…',
    sending = false,
    disabled = false,
    oninput,
    onsend,
  }: {
    value: string;
    /** The accessible name of the text box. */
    label: string;
    placeholder?: string;
    sending?: boolean;
    /** The text stays editable, but it cannot be sent. */
    disabled?: boolean;
    oninput: (value: string) => void;
    onsend: () => void;
  } = $props();

  let textareaEl: HTMLTextAreaElement;

  export function focus(): void {
    textareaEl.focus();
  }

  function isTouchScreen(): boolean {
    return window.matchMedia('(pointer: coarse)').matches;
  }

  function autofocusOnMount(node: HTMLTextAreaElement): void {
    // On a touch screen the focus opens the keyboard, which hides most of the transcript.
    if (isTouchScreen()) return;
    node.focus();
  }

  function send(): void {
    if (!value.trim() || sending || disabled) return;
    onsend();
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (isMessageSubmitKey(e, { touchKeyboard: isTouchScreen() })) {
      e.preventDefault();
      send();
    }
  }

  // The border area around the text is part of the box, so a click on it focuses the text.
  function handleBoxPointerDown(e: PointerEvent): void {
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    textareaEl.focus();
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="flex items-end gap-2 rounded-2xl border border-input bg-background py-1.5 pr-1.5 pl-4 shadow-sm transition-shadow focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30 dark:bg-muted/40"
  onpointerdown={handleBoxPointerDown}
>
  <!-- readonly and not disabled, so that the focus and the on-screen keyboard stay after a send. -->
  <textarea
    class="max-h-[min(25dvh,8rem)] min-w-0 flex-1 resize-none self-center overflow-y-auto bg-transparent py-1.5 text-sm leading-6 text-foreground placeholder:text-muted-foreground focus:outline-none sm:max-h-[min(40dvh,20rem)]"
    rows="1"
    {placeholder}
    aria-label={label}
    style="field-sizing: content;"
    use:autofocusOnMount
    bind:this={textareaEl}
    {value}
    readonly={sending}
    oninput={(e) => oninput(e.currentTarget.value)}
    onkeydown={handleKeydown}
  ></textarea>
  <span
    class="mb-2.5 hidden shrink-0 text-xs text-muted-foreground/80 select-none pointer-fine:sm:inline"
    aria-hidden="true">⇧↵ to send</span
  >
  <button
    type="button"
    class="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40 pointer-coarse:size-10"
    disabled={sending || disabled || !value.trim()}
    aria-label="Send"
    title="Send (Shift+Enter or Cmd/Ctrl+Enter)"
    onmousedown={(event) => event.preventDefault()}
    onclick={send}
  >
    {#if sending}
      <LoaderCircle class="size-4 animate-spin" aria-hidden="true" />
    {:else}
      <ArrowUp class="size-5" aria-hidden="true" />
    {/if}
  </button>
</div>
