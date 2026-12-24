import type { Database } from 'bun:sqlite';
import * as z from 'zod/v4';

import { MANAGED_MACHINE_PROVIDERS, type TimConfig } from '../configSchema.js';
import { getHost, resolveHostReference } from '../db/host.js';
import { getProjectSetting } from '../db/project_settings.js';
import { writeProjectSettingDelete, writeProjectSettingSet } from '../sync/write_router.js';
import { MANAGED_PROVIDER_LABELS } from './provider_labels.js';

export const HOST_POLICY_SETTING_KEY = 'hostPolicy';

const targetModeSchema = z.enum(['default', 'required']);

/** `default` and `required` name exactly one target: a registered host or a provider. */
export const hostPolicySchema = z.union([
  z.object({ mode: z.literal('any') }),
  z.strictObject({ mode: targetModeSchema, hostId: z.string().min(1) }),
  z.strictObject({ mode: targetModeSchema, provider: z.enum(MANAGED_MACHINE_PROVIDERS) }),
]);

/** A policy that can be stored. */
export type HostPolicy = z.infer<typeof hostPolicySchema>;

/**
 * The stored policy of a project. `invalid` is a setting that is present but cannot be read. It is
 * not writable, and each launch refuses it, so that a required target never becomes `any`.
 */
export type HostPolicyState = HostPolicy | { mode: 'invalid' };

export function parseHostPolicy(value: unknown): HostPolicyState {
  if (value === undefined || value === null) return { mode: 'any' };
  const parsed = hostPolicySchema.safeParse(value);
  return parsed.success ? parsed.data : { mode: 'invalid' };
}

export function getProjectHostPolicy(db: Database, projectId: number): HostPolicyState {
  return parseHostPolicy(getProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY));
}

export function invalidHostPolicyMessage(projectName: string): string {
  return `The host policy of project ${projectName} is not valid. Set the host policy again.`;
}

/** Why the policy of a project keeps a command of this machine from running, or null. */
export type ServerRunBlock =
  | { kind: 'host'; name: string }
  | { kind: 'provider'; label: string }
  | { kind: 'invalid' };

export function getServerRunBlock(db: Database, projectId: number): ServerRunBlock | null {
  const policy = getProjectHostPolicy(db, projectId);
  if (policy.mode === 'any') return null;
  if (policy.mode === 'invalid') return { kind: 'invalid' };
  if ('provider' in policy) {
    return { kind: 'provider', label: MANAGED_PROVIDER_LABELS[policy.provider] };
  }
  const host = getHost(db, policy.hostId);
  return host?.kind === 'server' ? null : { kind: 'host', name: host?.name ?? policy.hostId };
}

export function validateHostPolicyForWrite(db: Database, policy: HostPolicy): void {
  // A provider that is not enabled now is permitted, as an offline host is.
  if (policy.mode === 'any' || 'provider' in policy) return;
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

/**
 * Builds a policy from user input. `hostRef` is a host ID or a host name. Give a host or a
 * provider, not both.
 */
export function resolveHostPolicyInput(
  db: Database,
  mode: string,
  hostRef: string | undefined,
  provider?: string
): HostPolicy {
  if (mode === 'any') {
    if (hostRef !== undefined || provider !== undefined) {
      throw new Error('The host policy "any" does not take a host or a provider.');
    }
    return { mode };
  }
  if (mode !== 'default' && mode !== 'required') {
    throw new Error(`Unknown host policy "${mode}". Use any, default, or required.`);
  }
  if (provider !== undefined) {
    if (hostRef !== undefined) {
      throw new Error('Give a host or a provider, not both.');
    }
    const parsed = z.enum(MANAGED_MACHINE_PROVIDERS).safeParse(provider);
    if (!parsed.success) {
      throw new Error(
        `Unknown provider "${provider}". Use ${MANAGED_MACHINE_PROVIDERS.join(' or ')}.`
      );
    }
    return { mode, provider: parsed.data };
  }
  if (!hostRef?.trim()) {
    throw new Error(`The host policy "${mode}" needs a host or a provider.`);
  }
  return { mode, hostId: resolveHostReference(db, hostRef).host_id };
}

/** Describes a policy for the CLI, for example "default: laptop (laptop-1)". */
export function formatHostPolicy(db: Database, policy: HostPolicyState): string {
  if (policy.mode === 'any') return 'any';
  if (policy.mode === 'invalid') return 'invalid (set the host policy again)';
  if ('provider' in policy) {
    return `${policy.mode}: ${MANAGED_PROVIDER_LABELS[policy.provider]} (provider ${policy.provider})`;
  }
  const host = getHost(db, policy.hostId);
  return host
    ? `${policy.mode}: ${host.name} (${host.host_id})`
    : `${policy.mode}: ${policy.hostId} (warning: this host does not exist)`;
}
