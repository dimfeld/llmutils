<script lang="ts">
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { useUIState } from '$lib/stores/ui_state.svelte.js';
  import {
    getMessageDraft,
    isMessageSubmitKey,
    persistMessageDraft,
    sendMessageDraft,
  } from './message_input.js';

  let { connectionId, onSent }: { connectionId: string; onSent?: () => void } = $props();
  const sessionManager = useSessionManager();
  const uiState = useUIState();

  let content = $derived(getMessageDraft(uiState, connectionId));
  let sending = $state(false);
  let sendFailed = $state(false);
  let textareaEl: HTMLTextAreaElement;

  function isTouchScreen(): boolean {
    return window.matchMedia('(pointer: coarse)').matches;
  }

  function autofocusOnMount(node: HTMLTextAreaElement): void {
    // On a touch screen the focus opens the keyboard, which hides most of the transcript.
    if (isTouchScreen()) return;
    node.focus();
  }

  function handleInput(e: Event): void {
    sendFailed = false;
    const value = (e.target as HTMLTextAreaElement).value;
    persistMessageDraft(uiState, connectionId, value);
  }

  async function send(): Promise<void> {
    if (!content.trim() || sending) return;
    sending = true;
    sendFailed = false;
    try {
      const sent = await sendMessageDraft(sessionManager, uiState, connectionId, content);
      sendFailed = !sent;
      if (sent) onSent?.();
    } finally {
      sending = false;
    }
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (isMessageSubmitKey(e, { touchKeyboard: isTouchScreen() })) {
      e.preventDefault();
      void send();
    }
  }

  // The border area around the text is part of the box, so a click on it focuses the text.
  function handleBoxPointerDown(e: PointerEvent): void {
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    textareaEl.focus();
  }
</script>

<div class="mx-auto w-full max-w-4xl px-3 pt-2 pb-[calc(0.75rem+var(--safe-bottom))] md:px-4">
  {#if sendFailed}
    <p role="alert" class="mb-1.5 px-1 text-sm text-red-700 dark:text-red-400">
      The message was not sent. Your text is still here, so you can try again.
    </p>
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="flex items-end gap-2 rounded-2xl border border-input bg-background py-1.5 pr-1.5 pl-4 shadow-sm transition-shadow focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30 dark:bg-muted/40"
    onpointerdown={handleBoxPointerDown}
  >
    <!-- readonly and not disabled, so that the focus and the on-screen keyboard stay after a send. -->
    <textarea
      class="max-h-[min(40dvh,20rem)] min-w-0 flex-1 resize-none self-center bg-transparent py-1.5 text-sm leading-6 text-foreground placeholder:text-muted-foreground focus:outline-none"
      rows="1"
      placeholder="Message the agent…"
      aria-label="Send input to session"
      style="field-sizing: content;"
      use:autofocusOnMount
      bind:this={textareaEl}
      value={content}
      readonly={sending}
      oninput={handleInput}
      onkeydown={handleKeydown}
    ></textarea>
    <span
      class="mb-2.5 hidden shrink-0 text-xs text-muted-foreground/80 select-none pointer-fine:sm:inline"
      aria-hidden="true">⇧↵ to send</span
    >
    <button
      type="button"
      class="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40 pointer-coarse:size-10"
      disabled={sending || !content.trim()}
      aria-label="Send"
      title="Send (Shift+Enter or Cmd/Ctrl+Enter)"
      onmousedown={(event) => event.preventDefault()}
      onclick={() => void send()}
    >
      {#if sending}
        <LoaderCircle class="size-4 animate-spin" aria-hidden="true" />
      {:else}
        <ArrowUp class="size-5" aria-hidden="true" />
      {/if}
    </button>
  </div>
</div>
