import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import ActivityPage from './+page.svelte';
import { activityJob, activityPageData } from './activity_test_data';
import type { ActivityJob } from './+page.server';

/** Opens the page with one job, and then the popover of the job. */
async function openPopover(job: Partial<ActivityJob>): Promise<string> {
  render(ActivityPage, { props: { data: activityPageData([activityJob(job)]) } as never });
  await page.getByRole('button').hover();
  await expect.element(page.getByText('Binary')).toBeVisible();
  return document.querySelector('[data-slot="popover-content"]')!.textContent ?? '';
}

describe('activity page popover', () => {
  // AS-1 of plan 497
  test('shows the host and the workspace path of a remote job', async () => {
    const text = await openPopover({ hostName: 'My laptop', workspace_path: '/laptop/app' });
    expect(text).toMatch(/Host\s*My laptop/);
    expect(text).toMatch(/Workspace\s*\/laptop\/app/);
  });

  test('shows the workspace path of a local job without a host', async () => {
    const text = await openPopover({ workspace_path: '/server/app' });
    expect(text).toMatch(/Workspace\s*\/server\/app/);
    expect(text).not.toContain('Host');
  });

  test('has no workspace row for a job without a workspace', async () => {
    expect(await openPopover({})).not.toContain('Workspace');
  });
});
