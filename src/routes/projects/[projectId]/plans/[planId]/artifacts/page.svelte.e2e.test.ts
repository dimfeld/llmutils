import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import ArtifactsPage from './+page.svelte';

type Navigation = { from: { url: URL } | null; to: { url: URL } | null };

const navigation = vi.hoisted(() => ({
  callback: undefined as ((navigation: Navigation) => void) | undefined,
}));

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('$app/navigation', () => ({
  afterNavigate: (callback: (navigation: Navigation) => void) => {
    navigation.callback = callback;
  },
  refreshAll: vi.fn(),
}));
vi.mock('#lib/remote/plan_actions.remote.js', () => ({ startProofFix: vi.fn() }));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ sessions: new Map(), onEvent: () => () => {} }),
}));
vi.mock('#lib/remote/proof_manual_checks.remote.js', () => ({
  addProofManualCheck: vi.fn(),
  removeProofManualCheck: vi.fn(),
}));

function artifact(uuid: string, filename: string): Record<string, unknown> {
  return {
    uuid,
    filename,
    mimeType: 'text/markdown',
    size: 100,
    createdAt: '2026-12-10T10:00:00.000Z',
    viewKind: 'markdown',
    content: Array.from({ length: 200 }, (_, i) => `${filename} line ${i}`).join('\n\n'),
    url: `/api/artifacts/${uuid}?view=1`,
    downloadUrl: `/api/artifacts/${uuid}`,
  };
}

const pageUrl = new URL('http://localhost/projects/7/plans/plan-uuid/artifacts');

describe('Proof artifacts page scroll keys', () => {
  let unmount: (() => unknown) | undefined;

  beforeEach(() => {
    // The app shell gives the page a fixed height. The tests do not load the app shell or its CSS.
    const style = document.createElement('style');
    style.id = 'test-layout';
    style.textContent = `
      [data-testid='proof-page-scroller'] { height: 400px; overflow-y: auto; }
      main, section { height: 300px; overflow-y: auto; }
    `;
    document.head.append(style);
    unmount = render(ArtifactsPage, {
      props: {
        data: {
          projectId: '7',
          proofSummary: null,
          proofResult: null,
          manualChecks: [],
          proofConfigured: false,
          proofEligibility: { status: 'done', epic: false, children: [] },
          plan: { uuid: 'plan-uuid', planId: 12, title: 'Plan', projectId: 7 },
          artifacts: [artifact('a', 'notes.md'), artifact('b', 'report.md')],
        },
      } as never,
    }).unmount;
  });

  afterEach(async () => {
    await unmount?.();
    document.getElementById('test-layout')?.remove();
  });

  function scroller(): HTMLElement {
    return page.getByTestId('proof-page-scroller').element() as HTMLElement;
  }

  test('scrolls the page after navigation without a click', async () => {
    navigation.callback?.({ from: null, to: { url: pageUrl } });

    await userEvent.keyboard('{PageDown}');
    await expect.poll(() => scroller().scrollTop).toBeGreaterThan(0);
    await userEvent.keyboard('{PageUp}');
    await expect.poll(() => scroller().scrollTop).toBe(0);
    await userEvent.keyboard('{End}');
    await expect.poll(() => scroller().scrollTop).toBeGreaterThan(0);
    await userEvent.keyboard('{Home}');
    await expect.poll(() => scroller().scrollTop).toBe(0);
  });

  test('scrolls the report after a click in the report', async () => {
    navigation.callback?.({ from: null, to: { url: pageUrl } });
    await page.getByText('report.md line 0', { exact: true }).click();
    const report = page.getByRole('region', { name: 'Report' }).element();
    const before = report.scrollTop;

    await userEvent.keyboard('{PageDown}');
    await expect.poll(() => report.scrollTop).toBeGreaterThan(before);
  });

  test('keeps the focus when navigation stays on the page', () => {
    const button = page.getByRole('button', { name: /notes\.md/ }).element() as HTMLElement;
    button.focus();
    navigation.callback?.({ from: { url: pageUrl }, to: { url: pageUrl } });
    expect(document.activeElement).toBe(button);
  });
});
