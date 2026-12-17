import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { ProofChanges } from '$lib/server/proof_currency.js';

const mocks = vi.hoisted(() => ({ getProofChanges: vi.fn() }));

vi.mock('$lib/remote/proof_currency.remote.js', () => ({
  getProofCurrency: vi.fn(),
  getProofChanges: mocks.getProofChanges,
}));

import TooltipProviderHarness from '$lib/test-utils/TooltipProviderHarness.svelte';
import ProofChangesSection from './ProofChangesSection.svelte';

const PATCH = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-old
+fixed
`;

function renderSection(changes: ProofChanges): void {
  mocks.getProofChanges.mockReturnValue({ current: changes });
  render(TooltipProviderHarness, {
    props: {
      component: ProofChangesSection,
      props: { planUuid: 'plan-1', prUrl: 'https://x/pull/1', open: true },
    },
  });
}

describe('ProofChangesSection (browser)', () => {
  beforeEach(() => {
    mocks.getProofChanges.mockReset();
  });

  test('loads nothing while closed', async () => {
    render(ProofChangesSection, { props: { planUuid: 'plan-1', prUrl: 'https://x/pull/1' } });
    await expect.element(page.getByText('Changes since proof')).toBeInTheDocument();
    expect(mocks.getProofChanges).not.toHaveBeenCalled();
  });

  test('a rebase only shows that no code changed', async () => {
    renderSection({ status: 'diff', files: [], conflict: false, ignoredFiles: [], headSha: 'a' });
    await expect.element(page.getByTestId('proof-changes-empty')).toBeInTheDocument();
    expect(mocks.getProofChanges).toHaveBeenCalledWith({
      planUuid: 'plan-1',
      prUrl: 'https://x/pull/1',
    });
  });

  test('shows the diff of a fix, the ignored files, and the conflict message', async () => {
    renderSection({
      status: 'diff',
      files: [
        {
          path: 'src/a.ts',
          oldPath: null,
          kind: 'changed',
          changeType: 'modified',
          patch: PATCH,
          oldContent: 'old\n',
          newContent: 'fixed\n',
          patchHash: 'h',
        },
      ],
      conflict: true,
      ignoredFiles: ['docs/a.md'],
      headSha: 'a',
    });
    await expect.element(page.getByTestId('proof-changes-conflict')).toBeInTheDocument();
    await expect.element(page.getByTestId('proof-changes-ignored')).toHaveTextContent('docs/a.md');
    await expect.element(page.getByText('src/a.ts').first()).toBeInTheDocument();
  });

  test('without the checked commit, it shows only the list of files', async () => {
    renderSection({
      status: 'files',
      changedFiles: ['src/a.ts'],
      reason: 'The checked commit is not available, so tim cannot show the diff.',
      headSha: 'a',
    });
    await expect
      .element(page.getByTestId('proof-changes-files-reason'))
      .toHaveTextContent('not available');
    await expect.element(page.getByTestId('proof-changes-files')).toHaveTextContent('src/a.ts');
  });

  test('shows why there is no comparison', async () => {
    renderSection({ status: 'unavailable', reason: 'The project has no local clone.' });
    await expect
      .element(page.getByTestId('proof-changes-unavailable'))
      .toHaveTextContent('The project has no local clone.');
  });
});
