import { createContext } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';

export interface SessionUIState {
  planPaneCollapsed: boolean;
  messageDraft: string;
  /** When true, render stdout/stderr from workspace lifecycle commands (hidden by default). */
  showLifecycleOutput: boolean;
  showToolCalls: boolean;
  /** When true, show the full list of active processes (collapsed by default). */
  processListExpanded: boolean;
  /** Which pane is visible when the transcript and the side pane do not fit side by side. */
  narrowScreenPane: 'transcript' | 'plan' | 'diff';
  /** When true, show the diff of the linked PR in place of the plan pane. */
  prDiffOpen: boolean;
}

function defaultSessionUIState(): SessionUIState {
  return {
    planPaneCollapsed: false,
    messageDraft: '',
    showLifecycleOutput: false,
    showToolCalls: false,
    processListExpanded: false,
    narrowScreenPane: 'transcript',
    prDiffOpen: false,
  };
}

export class UIStateStore {
  private sessionState = new SvelteMap<string, SessionUIState>();

  getSessionState(connectionId: string): SessionUIState {
    return this.sessionState.get(connectionId) ?? defaultSessionUIState();
  }

  setSessionState(connectionId: string, patch: Partial<SessionUIState>): void {
    const current = this.sessionState.get(connectionId) ?? defaultSessionUIState();
    this.sessionState.set(connectionId, { ...current, ...patch });
  }

  clearSessionState(connectionId: string): void {
    this.sessionState.delete(connectionId);
  }
}

const [getUIStateContext, setUIStateContext] = createContext<UIStateStore>();

export function setUIState(): UIStateStore {
  return setUIStateContext(new UIStateStore());
}

export function useUIState(): UIStateStore {
  return getUIStateContext();
}
