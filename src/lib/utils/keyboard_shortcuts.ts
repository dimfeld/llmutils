export interface ShortcutCallbacks {
  /** Return true if focus was successfully moved; preventDefault is only called when true. */
  focusSearch?: () => boolean;
  navigateTab?: (tabIndex: number) => boolean | void;
  openCommandBar?: (allProjects: boolean) => void;
  /** Called with 1-based index: 1 = all projects, 2+ = projects[index-2] */
  navigateProject?: (projectIndex: number) => boolean | void;
}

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
 */
export function handleGlobalShortcuts(event: KeyboardEvent, callbacks: ShortcutCallbacks): void {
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
