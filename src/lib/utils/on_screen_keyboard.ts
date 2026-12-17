/** A smaller difference is browser chrome, not a keyboard. */
const MIN_KEYBOARD_HEIGHT = 120;

/**
 * Returns the height that stays visible above the on-screen keyboard, or null when there is no
 * keyboard over the page. A pinch zoom also makes the visual viewport smaller, so it is ignored.
 */
export function getHeightAboveKeyboard(
  viewport: Pick<VisualViewport, 'height' | 'scale'>,
  layoutHeight: number
): number | null {
  if (Math.abs(viewport.scale - 1) > 0.01) return null;
  return layoutHeight - viewport.height >= MIN_KEYBOARD_HEIGHT ? Math.round(viewport.height) : null;
}

/**
 * Keeps the app above the on-screen keyboard. iOS puts the keyboard over the page and does not make
 * `dvh` smaller, so this sets `--app-height` from the visual viewport. Browsers that support
 * `interactive-widget=resizes-content` resize the page themselves, and then this does nothing.
 */
export function trackOnScreenKeyboard(): () => void {
  const viewport = window.visualViewport;
  if (!viewport) return () => {};
  const { style } = document.documentElement;

  const update = (): void => {
    const height = getHeightAboveKeyboard(viewport, window.innerHeight);
    if (height === null) {
      style.removeProperty('--app-height');
      style.removeProperty('--safe-bottom');
      return;
    }
    style.setProperty('--app-height', `${height}px`);
    style.setProperty('--safe-bottom', '0px');
    // iOS scrolls the page to show the focused field. The smaller app already shows it.
    window.scrollTo(0, 0);
  };

  viewport.addEventListener('resize', update);
  update();
  return () => {
    viewport.removeEventListener('resize', update);
    style.removeProperty('--app-height');
    style.removeProperty('--safe-bottom');
  };
}
