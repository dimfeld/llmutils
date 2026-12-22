import { render } from 'svelte/server';
import { describe, expect, test } from 'vitest';

import ActivityPage from './+page.svelte';
import { activityJob, activityPageData } from './activity_test_data';
import type { ActivityJob } from './+page.server';

async function renderPage(...jobs: Array<Partial<ActivityJob>>): Promise<string> {
  const data = activityPageData(jobs.map((job, index) => activityJob({ id: index + 1, ...job })));
  return (await render(ActivityPage, { props: { data } as never })).body;
}

describe('activity page', () => {
  test('labels ci-fix jobs and prefers their pull request target', async () => {
    const body = await renderPage({
      job_type: 'ci-fix',
      plan_id: 42,
      plan_uuid: 'plan-42',
      plan_title: 'Repair CI',
      pr_url: 'https://github.com/owner/repo/pull/42',
      pr_number: 42,
    });
    expect(body).toMatch(/>\s*Fix CI\s*</);
    expect(body).not.toMatch(/>\s*ci-fix\s*</);
    expect(body).toContain('PR #42');
    expect(body).toContain('Plan #42: Repair CI');
  });

  test.each([
    ['pr-rebase', 'Rebase PR'],
    ['pr-split', 'Split PR'],
    ['pr-stack', 'Split PR'],
    ['upload-artifacts', 'Upload artifacts'],
  ])('labels %s jobs', async (jobType, label) => {
    const body = await renderPage({ job_type: jobType });
    expect(body).toMatch(new RegExp(`>\\s*${label}\\s*<`));
  });

  test('shows the host only for a remote job', async () => {
    expect(await renderPage({ hostName: 'My laptop' })).toMatch(/>\s*on My laptop\s*</);
    expect(await renderPage({})).not.toMatch(/>\s*on /);
  });

  test('shows the offline note and keeps the running status', async () => {
    const offline = await renderPage({
      status: 'running',
      finished_at: null,
      hostName: 'My laptop',
      hostOffline: true,
    });
    expect(offline).toMatch(/>\s*Running\s*</);
    expect(offline).toContain('Host offline. Status from the last contact.');
    expect(await renderPage({ status: 'running', hostName: 'My laptop' })).not.toContain(
      'Host offline'
    );
  });
});
