export interface ShortcutCallbacks {
  /** Return true if focus was successfully moved; preventDefault is only called when true. */
  focusSearch?: () => boolean;
  navigateTab?: (tabIndex: number) => boolean | void;
  openCommandBar?: (allProjects: boolean) => void;
  /** Called with 1-based index: 1 = all projects, 2+ = projects[index-2] */
  navigateProject?: (projectIndex: number) => boolean | void;
  navigateOverseer?: () => void;
  navigateProjectAgent?: () => void;
  navigateSessions?: () => void;
  navigateAgents?: () => void;
}

/** The physical keys of the Alt+Shift shortcuts. */
const ALT_SHIFT_SHORTCUTS: Record<
  string,
  'navigateOverseer' | 'navigateProjectAgent' | 'navigateSessions' | 'navigateAgents'
> = {
  KeyO: 'navigateOverseer',
  KeyA: 'navigateProjectAgent',
  KeyS: 'navigateSessions',
  KeyG: 'navigateAgents',
};

/** Returns true if the event is Cmd+E (the End Session shortcut on the session detail page). */
export function isEndSessionShortcut(event: KeyboardEvent): boolean {
  return (
    event.code === 'KeyE' && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
  );
}

/**
 * Returns true if the event is Alt/Option+C (the Clear Inactive Sessions shortcut on the
 * sessions page). It applies in text fields too, so Option+C never types "ç" there.
 * The check uses the physical key code, because on macOS `event.key` is "ç".
 */
export function isClearInactiveSessionsShortcut(event: KeyboardEvent): boolean {
  return (
    event.code === 'KeyC' && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey
  );
}

/**
 * Returns true if the event is Ctrl+\, which collapses or expands the item list on the left.
 * It applies in text fields too, because the combination types no character.
 */
export function isToggleItemListShortcut(event: KeyboardEvent): boolean {
  return (
    event.code === 'Backslash' &&
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey
  );
}

/**
 * Returns true if the event is an Alt/Option+T press that must open the Trunk Chat dialog. It
 * applies in text fields too. The check uses the physical key code, because on macOS `event.key`
 * is "†". The press is ignored when:
 * - The focus is in a terminal, where programs such as Claude Code use Alt+T.
 * - A modal dialog is open.
 */
export function shouldOpenTrunkChat(event: KeyboardEvent): boolean {
  if (
    event.defaultPrevented ||
    event.repeat ||
    event.code !== 'KeyT' ||
    !event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey
  ) {
    return false;
  }
  if (event.target instanceof Element && event.target.closest('[data-terminal]')) return false;
  return !document.querySelector('[aria-modal="true"]');
}

/**
 * Returns true if the event is Alt/Option+D, which opens or closes the PR diff. The check uses the
 * physical key code, because on macOS `event.key` is "∂".
 */
export function isTogglePrDiffShortcut(event: KeyboardEvent): boolean {
  return (
    event.code === 'KeyD' &&
    event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.repeat
  );
}

/**
 * Returns true if an Alt/Option+D press is for the view with the given root element. The press is not
 * for the view when:
 * - The focus is in a different floating window, or the view is in a floating window without the focus.
 * - The focus is in a terminal, where Alt+D deletes the next word.
 * - A modal dialog is open.
 */
export function shouldTogglePrDiff(event: KeyboardEvent, root: Element | undefined): boolean {
  if (!root || event.defaultPrevented || !isTogglePrDiffShortcut(event)) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('[data-terminal]')) return false;
  if (document.querySelector('[aria-modal="true"]')) return false;
  const floatingWindow = '[data-floating-window]';
  return (target?.closest(floatingWindow) ?? null) === root.closest(floatingWindow);
}

export type FloatingWindowShortcut = 'close' | 'minimize';

/**
 * Returns the floating window action for a key press, or null:
 * - Ctrl+W or Cmd+W closes the window. The session continues to run.
 * - Ctrl+M or Cmd+M minimizes the window.
 *
 * The caller gets only key presses from inside its window, so the press is for that window. The
 * press is ignored when:
 * - The focus is in a terminal, where Ctrl+W deletes a word and Ctrl+M is Enter.
 * - A modal dialog is open.
 *
 * In a normal browser tab, the browser keeps Ctrl+W for itself and closes the tab. The page gets
 * Ctrl+W only in the installed app window.
 */
export function getFloatingWindowShortcut(event: KeyboardEvent): FloatingWindowShortcut | null {
  if (event.defaultPrevented || event.repeat || event.altKey || event.shiftKey) return null;
  // Exactly one of Ctrl and Cmd.
  if (event.ctrlKey === event.metaKey) return null;
  const action = event.code === 'KeyW' ? 'close' : event.code === 'KeyM' ? 'minimize' : null;
  if (!action) return null;
  if (event.target instanceof Element && event.target.closest('[data-terminal]')) return null;
  if (document.querySelector('[aria-modal="true"]')) return null;
  return action;
}

/** Returns true if the event target is a text-entry element where Ctrl+/ would type a character. */
export function isTypingTarget(event: KeyboardEvent): boolean {
  const target = event.target;
  if (!target || typeof target !== 'object') return false;

  const candidate = target as { tagName?: unknown; isContentEditable?: unknown };
  if (typeof candidate.tagName !== 'string') return false;

  const tagName = candidate.tagName;
  if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') return true;
  if (candidate.isContentEditable === true) return true;
  return false;
}

/**
 * Returns the number (1 to 9) of the dialog option that a key press selects, or null. Alt+number
 * always works. A number alone works only when the focus is not in a text field, where it must
 * type the number. The check uses the physical key code, because on macOS Alt+1 types "¡".
 */
export function getOptionShortcutNumber(event: KeyboardEvent): number | null {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return null;
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code)?.[1];
  if (!digit) return null;
  if (!event.altKey && isTypingTarget(event)) {
    // A checkbox or a radio button is an INPUT, but the user cannot type in it.
    const { type } = event.target as HTMLInputElement;
    if (type !== 'checkbox' && type !== 'radio') return null;
  }
  return Number(digit);
}

const DIGIT_MAP: Record<string, number> = {
  Digit1: 1,
  Digit2: 2,
  Digit3: 3,
  Digit4: 4,
  Digit5: 5,
  Digit6: 6,
  Digit7: 7,
  Digit8: 8,
  Digit9: 9,
};

const TAB_DIGIT_MAX = 9;

/**
 * Handles global keyboard shortcuts using physical key codes for locale independence.
 * - Ctrl+/ → focusSearch (suppressed in typing targets)
 * - Ctrl+1..9 → navigateTab (always active; resolver decides validity)
 * - Ctrl+Shift+1 → all projects, Ctrl+Shift+2..9 → project by index (always active)
 * - Alt+Shift+O → open the overseer
 * - Alt+Shift+A → open the enabled project agent
 * - Alt+Shift+S → open the sessions of the current project
 * - Alt+Shift+G → open the agents list of the sessions view
 */
export function handleGlobalShortcuts(event: KeyboardEvent, callbacks: ShortcutCallbacks): void {
  if (
    event.altKey &&
    event.shiftKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.defaultPrevented &&
    !event.repeat
  ) {
    const name = ALT_SHIFT_SHORTCUTS[event.code];
    const navigate = name && callbacks[name];
    if (navigate) {
      event.preventDefault();
      navigate();
      return;
    }
  }
  if (event.code === 'KeyK' && (event.metaKey || event.ctrlKey) && !event.altKey) {
    if (!callbacks.openCommandBar) return;

    event.preventDefault();
    callbacks.openCommandBar(event.shiftKey);
    return;
  }

  const digit = DIGIT_MAP[event.code];

  if (event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && digit !== undefined) {
    if (callbacks.navigateProject) {
      if (callbacks.navigateProject(digit) !== false) {
        event.preventDefault();
      }
    }
    return;
  }

  if (!event.ctrlKey) return;
  if (event.metaKey || event.altKey) return;

  if (event.code === 'Slash' && callbacks.focusSearch) {
    if (isTypingTarget(event)) return;
    if (callbacks.focusSearch()) {
      event.preventDefault();
    }
    return;
  }

  if (digit !== undefined && digit <= TAB_DIGIT_MAX && callbacks.navigateTab) {
    if (callbacks.navigateTab(digit) !== false) {
      event.preventDefault();
    }
  }
}
