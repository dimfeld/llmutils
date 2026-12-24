import type { Database } from 'bun:sqlite';

import { createRunnerHost, getHost } from '$tim/db/host.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';

export const TEST_RUNNER_HOST_ID = 'laptop';

/** Part of the refusal for a project whose policy names the host of {@link setRunnerHostPolicy}. */
export const SERVER_ONLY_MESSAGE = 'runs on host Laptop. This action can only run on the server.';

/** The refusal of an action that the policy sends to that host, which is not connected. */
export const RUNNER_OFFLINE_MESSAGE = 'Host Laptop is offline.';

/** Register a runner host, and make it the policy host of the project. */
export function setRunnerHostPolicy(
  db: Database,
  projectId: number,
  mode: 'default' | 'required' = 'required'
): void {
  if (!getHost(db, TEST_RUNNER_HOST_ID)) {
    createRunnerHost(db, { hostId: TEST_RUNNER_HOST_ID, name: 'Laptop' });
  }
  setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, {
    mode,
    hostId: TEST_RUNNER_HOST_ID,
  });
}

/** Make managed machines the policy target of the project. */
export function setProviderHostPolicy(
  db: Database,
  projectId: number,
  mode: 'default' | 'required' = 'required'
): void {
  setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, { mode, provider: 'sprites' });
}

/** Store a policy that tim cannot read. */
export function setInvalidHostPolicy(db: Database, projectId: number): void {
  setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, { mode: 'required' });
}

export function clearHostPolicy(db: Database, projectId: number): void {
  setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, { mode: 'any' });
}

/** The messages of a `console.info` spy that say that a runner skipped a project. */
export function getSkipMessages(info: { mock: { calls: unknown[][] } }): string[] {
  return info.mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.includes('Skipping project'));
}
