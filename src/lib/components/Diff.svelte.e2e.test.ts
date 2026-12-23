import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import TooltipProviderHarness from '#lib/test-utils/TooltipProviderHarness.svelte';
import Diff from './Diff.svelte';

const PATCH = `--- a/src/lib/foo.ts
+++ b/src/lib/foo.ts
@@ -1,1 +1,1 @@
-a
+b`;

function renderDiff(props: Record<string, unknown> = {}): void {
  render(TooltipProviderHarness, {
    props: { component: Diff, props: { patch: PATCH, virtualize: false, ...props } },
  });
}

describe('Diff file header', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('copies the file path, also after the header renders again', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    renderDiff();

    const copyButton = page.getByRole('button', { name: 'Copy file path' });
    await copyButton.click();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('src/lib/foo.ts');

    await page.getByRole('button', { name: 'Hide' }).click();
    await expect.element(page.getByRole('button', { name: 'Show' })).toBeVisible();
    await copyButton.click();
    expect(writeText).toHaveBeenCalledTimes(2);
    await expect.element(page.getByRole('button', { name: 'Show' })).toBeVisible();
  });

  test.each([false, true])(
    'shows the copy button directly after the file path (sticky header: %s)',
    async (stickyHeader) => {
      renderDiff({ stickyHeader });

      const copyButton = page.getByRole('button', { name: 'Copy file path' });
      await expect.element(copyButton).toBeVisible();
      const getGap = (): number => {
        const title = document
          .querySelector('diffs-container')!
          .shadowRoot!.querySelector('[data-title]')!;
        return (
          copyButton.element().getBoundingClientRect().left - title.getBoundingClientRect().right
        );
      };
      await expect.poll(getGap).toBeGreaterThanOrEqual(0);
      expect(getGap()).toBeLessThan(24);
    }
  );

  test('does not show the copy button when the file header is off', async () => {
    renderDiff({ disableFileHeader: true });

    await expect
      .poll(() => document.querySelector('diffs-container')?.shadowRoot?.textContent)
      .toContain('b');
    expect(page.getByRole('button', { name: 'Copy file path' }).elements()).toHaveLength(0);
  });
});
