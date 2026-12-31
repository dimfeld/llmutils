import { beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { error as svelteKitError } from '@sveltejs/kit';

vi.mock('$app/navigation', () => ({
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  refreshAll: vi.fn(() => Promise.resolve()),
}));

vi.mock('#lib/remote/plan_metadata.remote.js', () => ({
  updatePlanMetadata: vi.fn(),
}));

vi.mock('#lib/remote/plan_picker.remote.js', () => ({
  searchPlanPicker: vi.fn(() => ({ current: null, error: null, loading: false })),
}));

import { beforeNavigate, goto, refreshAll } from '$app/navigation';
import { updatePlanMetadata } from '#lib/remote/plan_metadata.remote.js';
import EditPlanPage from './+page.svelte';

function makeInitialValue() {
  return {
    title: 'Current edit title',
    goal: 'Current edit goal',
    note: 'Current edit note',
    details: 'Current edit details',
    priority: 'high',
    status: 'in_progress',
    simple: true,
    tags: ['backend', 'web'],
    parent: null,
    basePlan: null,
    dependencies: [],
  };
}

function renderPage(overrides: Partial<Parameters<typeof EditPlanPage>[0]['props']['data']> = {}) {
  return render(EditPlanPage, {
    props: {
      data: {
        planUuid: 'target-plan-uuid',
        planId: 42,
        title: 'Current edit title',
        routeProjectId: '7',
        actualProjectId: 7,
        allowedTags: undefined,
        cancelHref: '/projects/7/plans/target-plan-uuid',
        initialValue: makeInitialValue(),
        ...overrides,
      },
    },
  });
}

function remoteCommandError(status: number, body: { message: string }): unknown {
  try {
    svelteKitError(status, body);
  } catch (err) {
    return err;
  }
}

describe('edit plan page interaction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(updatePlanMetadata).mockReset();
  });

  test('populates the shared form from route data and disables unchanged save', async () => {
    renderPage();

    await expect.element(page.getByRole('heading', { name: 'Edit Plan' })).toBeVisible();
    await expect.element(page.getByPlaceholder('Plan title')).toHaveValue('Current edit title');
    await expect
      .element(page.getByPlaceholder('What should this plan accomplish?'))
      .toHaveValue('Current edit goal');
    await expect.element(page.getByRole('button', { name: 'Save' }).first()).toBeDisabled();

    const prioritySelect = document.getElementById('plan-priority') as HTMLSelectElement;
    const statusSelect = document.getElementById('plan-status') as HTMLSelectElement;
    expect(prioritySelect.value).toBe('high');
    expect(statusSelect.value).toBe('in_progress');
    await expect
      .element(page.getByPlaceholder('e.g. frontend, bugfix, urgent'))
      .toHaveValue('backend, web');
  });

  test('searches allowed tags and saves the selected badges', async () => {
    (updatePlanMetadata as Mock).mockResolvedValueOnce({ planUuid: 'target-plan-uuid' });

    renderPage({ allowedTags: ['backend', 'bugfix', 'frontend', 'web'] });
    const tags = page.getByRole('combobox', { name: 'Tags' });
    const save = page.getByRole('button', { name: 'Save', exact: true });

    await expect.element(save).toBeDisabled();
    await page.getByRole('button', { name: 'Remove tag web' }).click();
    await page.getByRole('button', { name: 'Show allowed tags' }).click();
    await expect.element(page.getByRole('option', { name: 'backend' })).not.toBeInTheDocument();
    await tags.fill('FRONT');
    await expect.element(page.getByRole('option', { name: 'bugfix' })).not.toBeInTheDocument();
    await page.getByRole('option', { name: 'frontend' }).click();
    await expect.element(page.getByRole('button', { name: 'Remove tag frontend' })).toBeVisible();

    await tags.fill('bug');
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await expect.element(page.getByRole('button', { name: 'Remove tag bugfix' })).toBeVisible();

    await page.getByRole('button', { name: 'Show allowed tags' }).click();
    await page.getByRole('option', { name: 'web' }).click();
    await expect.element(tags).toHaveValue('');
    await page.getByRole('button', { name: 'Remove tag web' }).click();

    await tags.fill('unknown');
    await expect.element(page.getByText('No matching tags')).toBeVisible();
    await userEvent.keyboard('{Enter}');
    expect(updatePlanMetadata).not.toHaveBeenCalled();

    await save.click();
    expect(updatePlanMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ tags: ['backend', 'frontend', 'bugfix'] })
    );
  });

  test('an empty allowlist permits removal of existing tags', async () => {
    renderPage({ allowedTags: [] });

    await expect.element(page.getByRole('combobox', { name: 'Tags' })).toBeDisabled();
    await page.getByRole('button', { name: 'Remove tag backend' }).click();
    await expect
      .element(page.getByRole('button', { name: 'Remove tag backend' }))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  });

  test('successful submission calls updatePlanMetadata, invalidates, and returns to detail', async () => {
    (updatePlanMetadata as Mock).mockResolvedValueOnce({ planUuid: 'target-plan-uuid' });
    (refreshAll as Mock).mockResolvedValueOnce(undefined);
    (goto as Mock).mockResolvedValueOnce(undefined);

    renderPage();

    await page.getByPlaceholder('Plan title').fill('Updated edit title');
    await page.getByRole('button', { name: 'Save' }).first().click();

    await vi.waitFor(() => {
      expect(updatePlanMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 7,
          planUuid: 'target-plan-uuid',
          title: 'Updated edit title',
          goal: 'Current edit goal',
          note: 'Current edit note',
          details: 'Current edit details',
          priority: 'high',
          status: 'in_progress',
          simple: true,
          tags: ['backend', 'web'],
          parentUuid: null,
          basePlanUuid: null,
          dependencyUuids: [],
        })
      );
    });
    await vi.waitFor(() => {
      expect(refreshAll).toHaveBeenCalled();
      expect(goto).toHaveBeenCalledWith('/projects/7/plans/target-plan-uuid');
    });
  });

  test('Cmd+Enter submits while focus is in a textarea', async () => {
    (updatePlanMetadata as Mock).mockResolvedValueOnce({ planUuid: 'target-plan-uuid' });
    (refreshAll as Mock).mockResolvedValueOnce(undefined);
    (goto as Mock).mockResolvedValueOnce(undefined);

    renderPage();

    const detailsInput = page.getByPlaceholder(
      'Additional context, requirements, or notes (Markdown supported)'
    );
    await detailsInput.fill('Updated edit details');
    await userEvent.keyboard('{Meta>}{Enter}{/Meta}');

    await vi.waitFor(() => {
      expect(updatePlanMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          planUuid: 'target-plan-uuid',
          details: 'Updated edit details',
        })
      );
    });
  });

  test('uses the actual project id for all-project edit writes while returning to all-project detail', async () => {
    (updatePlanMetadata as Mock).mockResolvedValueOnce({ planUuid: 'target-plan-uuid' });
    (refreshAll as Mock).mockResolvedValueOnce(undefined);
    (goto as Mock).mockResolvedValueOnce(undefined);

    renderPage({
      routeProjectId: 'all',
      actualProjectId: 9,
      cancelHref: '/projects/all/plans/target-plan-uuid',
    });

    await page.getByPlaceholder('Plan title').fill('All-project edit title');
    await page.getByRole('button', { name: 'Save' }).first().click();

    await vi.waitFor(() => {
      expect(updatePlanMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 9,
          planUuid: 'target-plan-uuid',
          title: 'All-project edit title',
        })
      );
    });
    await vi.waitFor(() => {
      expect(goto).toHaveBeenCalledWith('/projects/all/plans/target-plan-uuid');
    });
  });

  test('failed submission shows validation error and preserves edited input', async () => {
    (updatePlanMetadata as Mock).mockRejectedValueOnce(
      remoteCommandError(400, { message: 'Invalid tag: blocked' })
    );
    (goto as Mock).mockClear();

    renderPage();

    await page.getByPlaceholder('Plan title').fill('Edited title with invalid tag');
    await page.getByRole('button', { name: 'Save' }).first().click();

    await expect.element(page.getByText('Invalid tag: blocked').first()).toBeVisible();
    await expect
      .element(page.getByPlaceholder('Plan title'))
      .toHaveValue('Edited title with invalid tag');
    await expect.element(page.getByRole('button', { name: 'Save' }).first()).toBeEnabled();
    expect(goto).not.toHaveBeenCalled();
  });

  test('keeps the line breaks of a multi-line goal', async () => {
    renderPage({ initialValue: { ...makeInitialValue(), goal: 'First line\nSecond line' } });

    await expect
      .element(page.getByPlaceholder('What should this plan accomplish?'))
      .toHaveValue('First line\nSecond line');
    await expect.element(page.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  test('asks before navigation only when there are unsaved changes', async () => {
    (beforeNavigate as Mock).mockClear();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      renderPage();
      const guard = (beforeNavigate as Mock).mock.calls[0][0];
      const cancel = vi.fn();

      guard({ type: 'link', cancel });
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();

      await page.getByPlaceholder('Plan title').fill('Changed');
      await expect.element(page.getByText('Unsaved changes')).toBeVisible();

      guard({ type: 'link', cancel });
      expect(cancel).toHaveBeenCalledTimes(1);

      confirmSpy.mockReturnValue(true);
      guard({ type: 'link', cancel });
      expect(cancel).toHaveBeenCalledTimes(1);

      // The browser shows its own dialog when the document unloads.
      guard({ type: 'leave', cancel });
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(confirmSpy).toHaveBeenCalledTimes(2);
    } finally {
      confirmSpy.mockRestore();
    }
  });
});
