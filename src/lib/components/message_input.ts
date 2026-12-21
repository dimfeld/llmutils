import type { UIStateStore } from '$lib/stores/ui_state.svelte.js';

interface SessionInputSender {
  sendUserInput(connectionId: string, content: string): Promise<boolean>;
}

type MessageInputKeyEvent = Pick<KeyboardEvent, 'key' | 'shiftKey' | 'metaKey'> &
  Partial<Pick<KeyboardEvent, 'ctrlKey' | 'isComposing'>>;

export interface MessageSubmitKeyOptions {
  /**
   * Set on a touch screen. An on-screen keyboard often turns on Shift by itself
   * (auto-capitalization), so there Shift+Enter must add a new line and not send.
   */
  touchKeyboard?: boolean;
}

export function isMessageSubmitKey(
  event: MessageInputKeyEvent,
  options: MessageSubmitKeyOptions = {}
): boolean {
  // An input method uses Enter to accept its text.
  if (event.isComposing) return false;
  if (event.key !== 'Enter') return false;
  if (event.metaKey || event.ctrlKey === true) return true;
  return event.shiftKey && !options.touchKeyboard;
}

export function getMessageDraft(uiState: UIStateStore, connectionId: string): string {
  return uiState.getSessionState(connectionId).messageDraft;
}

export function persistMessageDraft(
  uiState: UIStateStore,
  connectionId: string,
  value: string
): void {
  uiState.setSessionState(connectionId, { messageDraft: value });
}

export async function sendMessageDraft(
  sessionManager: SessionInputSender,
  uiState: UIStateStore,
  connectionId: string,
  content: string
): Promise<boolean> {
  if (!content.trim()) {
    return false;
  }

  const ok = await sessionManager.sendUserInput(connectionId, content);
  if (ok) {
    uiState.setSessionState(connectionId, { messageDraft: '' });
  }

  return ok;
}
