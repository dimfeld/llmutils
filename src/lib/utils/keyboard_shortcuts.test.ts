import { describe, expect, test, vi } from 'vitest';
import {
  getOptionShortcutNumber,
  isClearInactiveSessionsShortcut,
  isEndSessionShortcut,
  isToggleItemListShortcut,
  isTogglePrDiffShortcut,
  isTypingTarget,
  handleGlobalShortcuts,
} from './keyboard_shortcuts.js';
import { resolvePreservedTabForProjectSwitch, resolveTabSlugForIndex } from './tab_navigation.js';

function makeKeyEvent(
  code: string,
  modifiers: {
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
  } = {},
  target?: Partial<HTMLElement>
): KeyboardEvent {
  return {
    code,
    ctrlKey: modifiers.ctrlKey ?? false,
    metaKey: modifiers.metaKey ?? false,
    altKey: modifiers.altKey ?? false,
    shiftKey: modifiers.shiftKey ?? false,
    target: target ?? { tagName: 'DIV', isContentEditable: false },
    preventDefault: vi.fn(),
  } as unknown as KeyboardEvent;
}

describe('getOptionShortcutNumber', () => {
  const textarea = { tagName: 'TEXTAREA', isContentEditable: false };

  test('accepts a number with or without Alt outside a text field', () => {
    expect(getOptionShortcutNumber(makeKeyEvent('Digit1'))).toBe(1);
    expect(getOptionShortcutNumber(makeKeyEvent('Numpad3'))).toBe(3);
    expect(getOptionShortcutNumber(makeKeyEvent('Digit2', { altKey: true }))).toBe(2);
  });

  test('needs Alt in a text field, but not on a checkbox', () => {
    expect(getOptionShortcutNumber(makeKeyEvent('Digit1', {}, textarea))).toBe(null);
    expect(getOptionShortcutNumber(makeKeyEvent('Digit1', { altKey: true }, textarea))).toBe(1);
    const checkbox = { tagName: 'INPUT', type: 'checkbox' } as Partial<HTMLElement>;
    expect(getOptionShortcutNumber(makeKeyEvent('Digit1', {}, checkbox))).toBe(1);
  });

  test('ignores other keys and modifiers', () => {
    expect(getOptionShortcutNumber(makeKeyEvent('Digit0'))).toBe(null);
    expect(getOptionShortcutNumber(makeKeyEvent('KeyA', { altKey: true }))).toBe(null);
    expect(getOptionShortcutNumber(makeKeyEvent('Digit1', { ctrlKey: true }))).toBe(null);
    expect(getOptionShortcutNumber(makeKeyEvent('Digit1', { shiftKey: true }))).toBe(null);
  });
});

describe('isEndSessionShortcut', () => {
  test('returns true for Cmd+E', () => {
    expect(isEndSessionShortcut(makeKeyEvent('KeyE', { metaKey: true }))).toBe(true);
  });

  test('returns false without Cmd or with extra modifiers', () => {
    expect(isEndSessionShortcut(makeKeyEvent('KeyE'))).toBe(false);
    expect(isEndSessionShortcut(makeKeyEvent('KeyE', { ctrlKey: true }))).toBe(false);
    expect(isEndSessionShortcut(makeKeyEvent('KeyE', { metaKey: true, shiftKey: true }))).toBe(
      false
    );
    expect(isEndSessionShortcut(makeKeyEvent('KeyE', { metaKey: true, altKey: true }))).toBe(false);
  });

  test('returns false for other keys', () => {
    expect(isEndSessionShortcut(makeKeyEvent('KeyK', { metaKey: true }))).toBe(false);
  });
});

describe('isClearInactiveSessionsShortcut', () => {
  test('returns true for Alt/Option+C', () => {
    expect(isClearInactiveSessionsShortcut(makeKeyEvent('KeyC', { altKey: true }))).toBe(true);
  });

  test('returns true in a text field too', () => {
    expect(
      isClearInactiveSessionsShortcut(
        makeKeyEvent('KeyC', { altKey: true }, { tagName: 'TEXTAREA', isContentEditable: false })
      )
    ).toBe(true);
  });

  test('returns false without Alt, with extra modifiers, or for other keys', () => {
    expect(isClearInactiveSessionsShortcut(makeKeyEvent('KeyC'))).toBe(false);
    expect(isClearInactiveSessionsShortcut(makeKeyEvent('KeyC', { metaKey: true }))).toBe(false);
    expect(
      isClearInactiveSessionsShortcut(makeKeyEvent('KeyC', { altKey: true, shiftKey: true }))
    ).toBe(false);
    expect(
      isClearInactiveSessionsShortcut(makeKeyEvent('KeyC', { altKey: true, metaKey: true }))
    ).toBe(false);
    expect(isClearInactiveSessionsShortcut(makeKeyEvent('KeyV', { altKey: true }))).toBe(false);
  });
});

describe('isToggleItemListShortcut', () => {
  test('returns true only for Ctrl+\\', () => {
    expect(isToggleItemListShortcut(makeKeyEvent('Backslash', { ctrlKey: true }))).toBe(true);
    expect(isToggleItemListShortcut(makeKeyEvent('Backslash'))).toBe(false);
    expect(isToggleItemListShortcut(makeKeyEvent('Backslash', { metaKey: true }))).toBe(false);
    expect(
      isToggleItemListShortcut(makeKeyEvent('Backslash', { ctrlKey: true, shiftKey: true }))
    ).toBe(false);
    expect(isToggleItemListShortcut(makeKeyEvent('Slash', { ctrlKey: true }))).toBe(false);
  });
});

describe('isTogglePrDiffShortcut', () => {
  test('returns true only for Alt+D', () => {
    expect(isTogglePrDiffShortcut(makeKeyEvent('KeyD', { altKey: true }))).toBe(true);
    expect(isTogglePrDiffShortcut(makeKeyEvent('KeyD'))).toBe(false);
    expect(isTogglePrDiffShortcut(makeKeyEvent('KeyD', { ctrlKey: true }))).toBe(false);
    expect(isTogglePrDiffShortcut(makeKeyEvent('KeyD', { metaKey: true }))).toBe(false);
    expect(isTogglePrDiffShortcut(makeKeyEvent('KeyD', { altKey: true, shiftKey: true }))).toBe(
      false
    );
    expect(isTogglePrDiffShortcut(makeKeyEvent('KeyE', { altKey: true }))).toBe(false);
  });
});

describe('isTypingTarget', () => {
  test('returns true for INPUT elements', () => {
    const event = makeKeyEvent('Slash', {}, { tagName: 'INPUT', isContentEditable: false });
    expect(isTypingTarget(event)).toBe(true);
  });

  test('returns true for TEXTAREA elements', () => {
    const event = makeKeyEvent('Slash', {}, { tagName: 'TEXTAREA', isContentEditable: false });
    expect(isTypingTarget(event)).toBe(true);
  });

  test('returns true for SELECT elements', () => {
    const event = makeKeyEvent('Slash', {}, { tagName: 'SELECT', isContentEditable: false });
    expect(isTypingTarget(event)).toBe(true);
  });

  test('returns true for contenteditable elements', () => {
    const event = makeKeyEvent('Slash', {}, { tagName: 'DIV', isContentEditable: true });
    expect(isTypingTarget(event)).toBe(true);
  });

  test('returns false for regular DIV elements', () => {
    const event = makeKeyEvent('Slash', {}, { tagName: 'DIV', isContentEditable: false });
    expect(isTypingTarget(event)).toBe(false);
  });

  test('returns false for BUTTON elements', () => {
    const event = makeKeyEvent('Slash', {}, { tagName: 'BUTTON', isContentEditable: false });
    expect(isTypingTarget(event)).toBe(false);
  });

  test('returns false when target is null', () => {
    const event = { target: null } as unknown as KeyboardEvent;
    expect(isTypingTarget(event)).toBe(false);
  });
});

describe('handleGlobalShortcuts', () => {
  test('opens the overseer with Alt+Shift+O', () => {
    const navigateOverseer = vi.fn();
    const event = makeKeyEvent('KeyO', { altKey: true, shiftKey: true }, { tagName: 'TEXTAREA' });
    handleGlobalShortcuts(event, { navigateOverseer });
    expect(navigateOverseer).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledOnce();
    handleGlobalShortcuts(makeKeyEvent('KeyO', { ctrlKey: true }), { navigateOverseer });
    expect(navigateOverseer).toHaveBeenCalledOnce();
  });
  test('opens the sessions and agents views with Alt+Shift+S and Alt+Shift+G', () => {
    const navigateSessions = vi.fn();
    const navigateAgents = vi.fn();
    const callbacks = { navigateSessions, navigateAgents };
    const modifiers = { altKey: true, shiftKey: true };
    const sessions = makeKeyEvent('KeyS', modifiers, { tagName: 'TEXTAREA' });
    handleGlobalShortcuts(sessions, callbacks);
    expect(navigateSessions).toHaveBeenCalledOnce();
    expect(sessions.preventDefault).toHaveBeenCalledOnce();
    handleGlobalShortcuts(makeKeyEvent('KeyG', modifiers), callbacks);
    expect(navigateAgents).toHaveBeenCalledOnce();

    handleGlobalShortcuts(makeKeyEvent('KeyG', { altKey: true }), callbacks);
    handleGlobalShortcuts(makeKeyEvent('KeyS', { ...modifiers, ctrlKey: true }), callbacks);
    expect(navigateSessions).toHaveBeenCalledOnce();
    expect(navigateAgents).toHaveBeenCalledOnce();
  });

  test('Cmd+K calls openCommandBar with current-project scope', () => {
    const openCommandBar = vi.fn();
    const event = makeKeyEvent('KeyK', { metaKey: true });

    handleGlobalShortcuts(event, { openCommandBar });

    expect(openCommandBar).toHaveBeenCalledWith(false);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+K calls openCommandBar with current-project scope', () => {
    const openCommandBar = vi.fn();
    const event = makeKeyEvent('KeyK', { ctrlKey: true });

    handleGlobalShortcuts(event, { openCommandBar });

    expect(openCommandBar).toHaveBeenCalledWith(false);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Cmd+Shift+K calls openCommandBar with all-project scope', () => {
    const openCommandBar = vi.fn();
    const event = makeKeyEvent('KeyK', { metaKey: true, shiftKey: true });

    handleGlobalShortcuts(event, { openCommandBar });

    expect(openCommandBar).toHaveBeenCalledWith(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+Shift+K calls openCommandBar with all-project scope', () => {
    const openCommandBar = vi.fn();
    const event = makeKeyEvent('KeyK', { ctrlKey: true, shiftKey: true });

    handleGlobalShortcuts(event, { openCommandBar });

    expect(openCommandBar).toHaveBeenCalledWith(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Cmd+K fires even in typing targets (globally available)', () => {
    const openCommandBar = vi.fn();
    const event = makeKeyEvent(
      'KeyK',
      { metaKey: true },
      { tagName: 'INPUT', isContentEditable: false }
    );

    handleGlobalShortcuts(event, { openCommandBar });

    expect(openCommandBar).toHaveBeenCalledWith(false);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+/ calls focusSearch and prevents default when it returns true', () => {
    const focusSearch = vi.fn(() => true);
    const event = makeKeyEvent('Slash', { ctrlKey: true });
    handleGlobalShortcuts(event, { focusSearch });
    expect(focusSearch).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+/ calls focusSearch but does NOT prevent default when it returns false', () => {
    const focusSearch = vi.fn(() => false);
    const event = makeKeyEvent('Slash', { ctrlKey: true });
    handleGlobalShortcuts(event, { focusSearch });
    expect(focusSearch).toHaveBeenCalledOnce();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  test('Ctrl+/ in typing target does NOT call focusSearch', () => {
    const focusSearch = vi.fn(() => true);
    const event = makeKeyEvent(
      'Slash',
      { ctrlKey: true },
      { tagName: 'INPUT', isContentEditable: false }
    );
    handleGlobalShortcuts(event, { focusSearch });
    expect(focusSearch).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  test('Ctrl+/ in contenteditable does NOT call focusSearch', () => {
    const focusSearch = vi.fn(() => true);
    const event = makeKeyEvent(
      'Slash',
      { ctrlKey: true },
      { tagName: 'DIV', isContentEditable: true }
    );
    handleGlobalShortcuts(event, { focusSearch });
    expect(focusSearch).not.toHaveBeenCalled();
  });

  test('Ctrl+1 calls navigateTab with 1', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Digit1', { ctrlKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(1);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+2 calls navigateTab with 2', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Digit2', { ctrlKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(2);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+3 calls navigateTab with 3', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Digit3', { ctrlKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(3);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+5 calls navigateTab with 5', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Digit5', { ctrlKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(5);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+5 does not prevent default when navigateTab returns false', () => {
    const navigateTab = vi.fn(() => false);
    const event = makeKeyEvent('Digit5', { ctrlKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(5);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  test('Ctrl+1/2/3 fires even in typing targets', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent(
      'Digit1',
      { ctrlKey: true },
      { tagName: 'INPUT', isContentEditable: false }
    );
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(1);
  });

  test('Ctrl+2 fires in textarea targets and prevents default', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent(
      'Digit2',
      { ctrlKey: true },
      { tagName: 'TEXTAREA', isContentEditable: false }
    );
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(2);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+Shift+/ fires focusSearch (Shift modifier allowed)', () => {
    const focusSearch = vi.fn(() => true);
    const event = makeKeyEvent('Slash', { ctrlKey: true, shiftKey: true });
    handleGlobalShortcuts(event, { focusSearch });
    expect(focusSearch).toHaveBeenCalledOnce();
  });

  test('Ctrl+Shift+1 fires navigateProject with index 1', () => {
    const navigateProject = vi.fn();
    const event = makeKeyEvent('Digit1', { ctrlKey: true, shiftKey: true });
    handleGlobalShortcuts(event, { navigateProject });
    expect(navigateProject).toHaveBeenCalledWith(1);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+Shift+2 fires navigateProject with index 2', () => {
    const navigateProject = vi.fn();
    const event = makeKeyEvent('Digit2', { ctrlKey: true, shiftKey: true });
    handleGlobalShortcuts(event, { navigateProject });
    expect(navigateProject).toHaveBeenCalledWith(2);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+Shift+1/2 fires even in typing targets', () => {
    const navigateProject = vi.fn();
    const event = makeKeyEvent(
      'Digit1',
      { ctrlKey: true, shiftKey: true },
      { tagName: 'INPUT', isContentEditable: false }
    );
    handleGlobalShortcuts(event, { navigateProject });
    expect(navigateProject).toHaveBeenCalledWith(1);
  });

  test('Ctrl+Shift+1 does not trigger navigateTab', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Digit1', { ctrlKey: true, shiftKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  test('does nothing without Ctrl modifier', () => {
    const focusSearch = vi.fn();
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Slash');
    handleGlobalShortcuts(event, { focusSearch, navigateTab });
    expect(focusSearch).not.toHaveBeenCalled();
    expect(navigateTab).not.toHaveBeenCalled();
  });

  test('Meta+/ does NOT trigger focusSearch', () => {
    const focusSearch = vi.fn();
    const event = makeKeyEvent('Slash', { metaKey: true });
    handleGlobalShortcuts(event, { focusSearch });
    expect(focusSearch).not.toHaveBeenCalled();
  });

  test('Ctrl+Meta+/ does NOT trigger (extra modifier)', () => {
    const focusSearch = vi.fn();
    const event = makeKeyEvent('Slash', { ctrlKey: true, metaKey: true });
    handleGlobalShortcuts(event, { focusSearch });
    expect(focusSearch).not.toHaveBeenCalled();
  });

  test('Ctrl+Alt+/ does NOT trigger (extra modifier)', () => {
    const focusSearch = vi.fn();
    const event = makeKeyEvent('Slash', { ctrlKey: true, altKey: true });
    handleGlobalShortcuts(event, { focusSearch });
    expect(focusSearch).not.toHaveBeenCalled();
  });

  test('Meta+1 does NOT trigger navigateTab', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Digit1', { metaKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  test('Ctrl+4 calls navigateTab with 4', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Digit4', { ctrlKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(4);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+Digit5 calls navigateTab with 5', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Digit5', { ctrlKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(5);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+6 calls navigateTab with 6', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Digit6', { ctrlKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(6);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+7 calls navigateTab with 7 (resolver decides validity)', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Digit7', { ctrlKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(7);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  test('Ctrl+7 does not prevent default when navigateTab returns false', () => {
    const navigateTab = vi.fn(() => false);
    const event = makeKeyEvent('Digit7', { ctrlKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(navigateTab).toHaveBeenCalledWith(7);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  test('does nothing when no callbacks provided', () => {
    const event = makeKeyEvent('Slash', { ctrlKey: true });
    handleGlobalShortcuts(event, {});
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  test('does nothing when focusSearch callback missing for Ctrl+/', () => {
    const navigateTab = vi.fn();
    const event = makeKeyEvent('Slash', { ctrlKey: true });
    handleGlobalShortcuts(event, { navigateTab });
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  test('does nothing when navigateTab callback missing for Ctrl+1', () => {
    const focusSearch = vi.fn();
    const event = makeKeyEvent('Digit1', { ctrlKey: true });
    handleGlobalShortcuts(event, { focusSearch });
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  describe('integration with tab_navigation', () => {
    test('Ctrl+4 reaches the Triage tab end-to-end via resolveTabSlugForIndex', () => {
      let resolvedSlug: string | undefined;
      const event = makeKeyEvent('Digit4', { ctrlKey: true });
      handleGlobalShortcuts(event, {
        navigateTab(tabIndex) {
          resolvedSlug = resolveTabSlugForIndex('1', tabIndex);
          return !!resolvedSlug;
        },
      });
      expect(resolvedSlug).toBe('triage');
      expect(event.preventDefault).toHaveBeenCalledOnce();
    });

    test('Ctrl+5 reaches the Inbox tab end-to-end via resolveTabSlugForIndex', () => {
      let resolvedSlug: string | undefined;
      const event = makeKeyEvent('Digit5', { ctrlKey: true });
      handleGlobalShortcuts(event, {
        navigateTab(tabIndex) {
          resolvedSlug = resolveTabSlugForIndex('1', tabIndex);
          return !!resolvedSlug;
        },
      });
      expect(resolvedSlug).toBe('inbox');
      expect(event.preventDefault).toHaveBeenCalledOnce();
    });

    test('Ctrl+9 resolves to settings for a numeric project', () => {
      let resolvedSlug: string | undefined;
      const event = makeKeyEvent('Digit9', { ctrlKey: true });
      handleGlobalShortcuts(event, {
        navigateTab(tabIndex) {
          resolvedSlug = resolveTabSlugForIndex('1', tabIndex);
          return !!resolvedSlug;
        },
      });
      expect(resolvedSlug).toBe('settings');
      expect(event.preventDefault).toHaveBeenCalledOnce();
    });

    test('Ctrl+8 reaches the Settings tab in the all-projects context', () => {
      let resolvedSlug: string | undefined = 'unset';
      const event = makeKeyEvent('Digit8', { ctrlKey: true });
      handleGlobalShortcuts(event, {
        navigateTab(tabIndex) {
          resolvedSlug = resolveTabSlugForIndex('all', tabIndex);
          return !!resolvedSlug;
        },
      });
      expect(resolvedSlug).toBe('settings');
      expect(event.preventDefault).toHaveBeenCalled();
    });

    test('Ctrl+9 does nothing for all-projects', () => {
      let resolvedSlug: string | undefined = 'unset';
      const event = makeKeyEvent('Digit9', { ctrlKey: true });
      handleGlobalShortcuts(event, {
        navigateTab(tabIndex) {
          resolvedSlug = resolveTabSlugForIndex('all', tabIndex);
          return !!resolvedSlug;
        },
      });
      expect(resolvedSlug).toBeUndefined();
      expect(event.preventDefault).not.toHaveBeenCalled();
    });

    test('Ctrl+5 reaches the Plans tab in the all-projects context (no triage tab)', () => {
      let resolvedSlug: string | undefined = 'unset';
      const event = makeKeyEvent('Digit5', { ctrlKey: true });
      handleGlobalShortcuts(event, {
        navigateTab(tabIndex) {
          resolvedSlug = resolveTabSlugForIndex('all', tabIndex);
          return !!resolvedSlug;
        },
      });
      expect(resolvedSlug).toBe('plans');
      expect(event.preventDefault).toHaveBeenCalled();
    });

    test('Ctrl+9 does nothing in the all-projects context', () => {
      let resolvedSlug: string | undefined = 'unset';
      const event = makeKeyEvent('Digit9', { ctrlKey: true });
      handleGlobalShortcuts(event, {
        navigateTab(tabIndex) {
          resolvedSlug = resolveTabSlugForIndex('all', tabIndex);
          return !!resolvedSlug;
        },
      });
      expect(resolvedSlug).toBeUndefined();
      expect(event.preventDefault).not.toHaveBeenCalled();
    });

    test('Ctrl+Shift+2 project switch preserves the Inbox tab', () => {
      let preservedTab: string | undefined;
      const event = makeKeyEvent('Digit2', { ctrlKey: true, shiftKey: true });
      handleGlobalShortcuts(event, {
        navigateProject(projectIndex) {
          preservedTab = resolvePreservedTabForProjectSwitch('inbox');
          return true;
        },
      });
      expect(preservedTab).toBe('inbox');
      expect(event.preventDefault).toHaveBeenCalledOnce();
    });

    test('Ctrl+3 reaches the Inbox tab of a directory project, which has no Shepherd tab', () => {
      let resolvedSlug: string | undefined;
      const event = makeKeyEvent('Digit3', { ctrlKey: true });
      handleGlobalShortcuts(event, {
        navigateTab(tabIndex) {
          resolvedSlug = resolveTabSlugForIndex('1', tabIndex, 'directory');
          return !!resolvedSlug;
        },
      });
      expect(resolvedSlug).toBe('inbox');
      expect(event.preventDefault).toHaveBeenCalledOnce();
    });

    test('Ctrl+Shift+2 from the PRs tab to a directory project opens sessions', () => {
      let preservedTab: string | undefined;
      const event = makeKeyEvent('Digit2', { ctrlKey: true, shiftKey: true });
      handleGlobalShortcuts(event, {
        navigateProject() {
          preservedTab = resolvePreservedTabForProjectSwitch('prs', 'directory');
          return true;
        },
      });
      expect(preservedTab).toBe('sessions');
      expect(event.preventDefault).toHaveBeenCalledOnce();
    });
  });
});
