import type { Database } from 'bun:sqlite';
import * as z from 'zod/v4';

import { getHost } from '../db/host.js';
import { getProjectSetting } from '../db/project_settings.js';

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

export function validateHostPolicyForWrite(db: Database, policy: HostPolicy): void {
  if (policy.mode === 'any') return;
  if (!getHost(db, policy.hostId)) {
    throw new Error(`Host ${policy.hostId} does not exist.`);
  }
}
