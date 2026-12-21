import type { Database } from 'bun:sqlite';
import * as z from 'zod/v4';

import type { TimConfig } from '../configSchema.js';
import { getHost, resolveHostReference } from '../db/host.js';
import { getProjectSetting } from '../db/project_settings.js';
import { writeProjectSettingDelete, writeProjectSettingSet } from '../sync/write_router.js';

export const HOST_POLICY_SETTING_KEY = 'hostPolicy';

export const hostPolicySchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('any') }),
  z.object({ mode: z.literal('default'), hostId: z.string().min(1) }),
  z.object({ mode: z.literal('required'), hostId: z.string().min(1) }),
]);

export type HostPolicy = z.infer<typeof hostPolicySchema>;

export function parseHostPolicy(value: unknown): HostPolicy {
  const parsed = hostPolicySchema.safeParse(value);
  return parsed.success ? parsed.data : { mode: 'any' };
}

export function getProjectHostPolicy(db: Database, projectId: number): HostPolicy {
  return parseHostPolicy(getProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY));
}

/** The host of the policy, or null when the project runs on the server. */
export function getRunnerPolicyHost(
  db: Database,
  projectId: number
): { hostId: string; name: string } | null {
  const policy = getProjectHostPolicy(db, projectId);
  if (policy.mode === 'any') return null;
  const host = getHost(db, policy.hostId);
  return host?.kind === 'server'
    ? null
    : { hostId: policy.hostId, name: host?.name ?? policy.hostId };
}

export function validateHostPolicyForWrite(db: Database, policy: HostPolicy): void {
  if (policy.mode === 'any') return;
  if (!getHost(db, policy.hostId)) {
    throw new Error(`Host ${policy.hostId} does not exist.`);
  }
}

/**
 * Validates and stores the host policy of a project. `any` deletes the setting, so that a project
 * that returns to `any` looks the same as a project that never had a policy.
 */
export async function setProjectHostPolicy(
  db: Database,
  config: TimConfig,
  projectId: number,
  policy: HostPolicy,
  baseRevision: number | 'latest' = 'latest'
): Promise<void> {
  validateHostPolicyForWrite(db, policy);
  if (policy.mode === 'any') {
    await writeProjectSettingDelete(db, config, projectId, HOST_POLICY_SETTING_KEY, baseRevision);
  } else {
    await writeProjectSettingSet(
      db,
      config,
      projectId,
      HOST_POLICY_SETTING_KEY,
      policy,
      baseRevision
    );
  }
}

/** Builds a policy from user input. `hostRef` is a host ID or a host name. */
export function resolveHostPolicyInput(
  db: Database,
  mode: string,
  hostRef: string | undefined
): HostPolicy {
  if (mode === 'any') {
    if (hostRef !== undefined) {
      throw new Error('The host policy "any" does not take a host.');
    }
    return { mode };
  }
  if (mode !== 'default' && mode !== 'required') {
    throw new Error(`Unknown host policy "${mode}". Use any, default, or required.`);
  }
  if (!hostRef?.trim()) {
    throw new Error(`The host policy "${mode}" needs a host.`);
  }
  return { mode, hostId: resolveHostReference(db, hostRef).host_id };
}

/** Describes a policy for the CLI, for example "default: laptop (laptop-1)". */
export function formatHostPolicy(db: Database, policy: HostPolicy): string {
  if (policy.mode === 'any') return 'any';
  const host = getHost(db, policy.hostId);
  return host
    ? `${policy.mode}: ${host.name} (${host.host_id})`
    : `${policy.mode}: ${policy.hostId} (warning: this host does not exist)`;
}
