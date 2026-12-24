<script lang="ts">
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { useUIState } from '#lib/stores/ui_state.svelte.js';
  import MessageBox from './MessageBox.svelte';
  import { getMessageDraft, persistMessageDraft, sendMessageDraft } from './message_input.js';

  let { connectionId, onSent }: { connectionId: string; onSent?: () => void } = $props();
  const sessionManager = useSessionManager();
  const uiState = useUIState();

  let content = $derived(getMessageDraft(uiState, connectionId));
  let sending = $state(false);
  let sendFailed = $state(false);

  function handleInput(value: string): void {
    sendFailed = false;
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
</script>

<div class="mx-auto w-full max-w-4xl px-3 pt-2 pb-[calc(0.75rem+var(--safe-bottom))] md:px-4">
  {#if sendFailed}
    <p role="alert" class="mb-1.5 px-1 text-sm text-red-700 dark:text-red-400">
      The message was not sent. Your text is still here, so you can try again.
    </p>
  {/if}
  <MessageBox
    value={content}
    label="Send input to session"
    {sending}
    oninput={handleInput}
    onsend={() => void send()}
  />
</div>
