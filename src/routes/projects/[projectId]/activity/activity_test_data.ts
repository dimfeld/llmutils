import type { ActivityJob } from './+page.server';

/** A completed local job without a target. */
export function activityJob(overrides: Partial<ActivityJob> = {}): ActivityJob {
  return {
    id: 1,
    uuid: '11111111-1111-4111-8111-111111111111',
    host_id: null,
    project_id: 7,
    job_type: 'agent',
    plan_id: null,
    plan_uuid: null,
    plan_title: null,
    pr_url: null,
    pr_number: null,
    workspace_path: null,
    git_remote: null,
    status: 'completed',
    started_at: '2026-08-06T10:00:00.000Z',
    finished_at: '2026-08-06T10:05:00.000Z',
    created_at: '2026-08-06T10:00:00.000Z',
    updated_at: '2026-08-06T10:05:00.000Z',
    build_sha: null,
    build_time: null,
    binary_path: null,
    pid: null,
    launch_request_id: null,
    outputHref: null,
    outputExternal: false,
    hostName: null,
    hostOffline: false,
    ...overrides,
  };
}

/** The data of the page, with the fields of the layout that the page reads. */
export function activityPageData(activity: ActivityJob[]): object {
  return {
    currentUsername: 'owner',
    projects: [{ id: 7, repository_id: 'owner__repo', displayName: 'repo' }],
    activity,
  };
}
