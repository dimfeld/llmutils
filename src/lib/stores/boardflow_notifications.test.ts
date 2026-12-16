import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  showBrowserNotification: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('svelte-sonner', () => ({ toast: mocks.toast }));
vi.mock('$lib/utils/browser_notifications.js', () => ({
  showBrowserNotification: mocks.showBrowserNotification,
}));

import { initBoardflowNotifications } from './boardflow_notifications.js';

const EVENT = { projectId: 7, threadId: 3, title: 'Retries', failed: false, text: 'Do we retry?' };

describe('initBoardflowNotifications', () => {
  let hasFocus: boolean;
  const focus = vi.fn();
  const navigate = vi.fn();
  let emit: (eventName: string, payload: unknown) => void;

  beforeEach(() => {
    vi.clearAllMocks();
    hasFocus = false;
    vi.stubGlobal('document', { hasFocus: () => hasFocus });
    vi.stubGlobal('window', { focus });
    initBoardflowNotifications(
      {
        onEvent: (callback) => {
          emit = callback as typeof emit;
          return () => {};
        },
      },
      navigate
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('shows a browser notification that opens the thread in the inbox', () => {
    emit('inbox:updated', { projectIds: [7] });
    expect(mocks.showBrowserNotification).not.toHaveBeenCalled();

    emit('boardflow:prep-finished', EVENT);
    const options = mocks.showBrowserNotification.mock.calls[0][0];
    expect(options.title).toContain('Retries');
    expect(options.body).toBe('Do we retry?');
    options.onClick();
    expect(focus).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/projects/7/inbox?thread=3');
  });

  test('shows a toast while the window has the focus', () => {
    hasFocus = true;
    emit('boardflow:prep-finished', { ...EVENT, failed: true, text: null });
    expect(mocks.showBrowserNotification).not.toHaveBeenCalled();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    mocks.toast.error.mock.calls[0][1].action.onClick();
    expect(navigate).toHaveBeenCalledWith('/projects/7/inbox?thread=3');
  });
});
