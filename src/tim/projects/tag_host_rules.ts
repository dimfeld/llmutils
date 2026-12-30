import type { Database } from 'bun:sqlite';
import * as z from 'zod/v4';

import { getHost } from '../db/host.js';
import { listManagedHostIds } from '../db/managed_machine.js';
import { getPlanTagsByUuid } from '../db/plan.js';
import { getProjectSetting } from '../db/project_settings.js';
import { normalizeTags } from '../utils/tags.js';
import { getProjectHostPolicy } from './host_policy.js';

export const TAG_HOST_RULES_SETTING_KEY = 'tagHostRules';

const tagHostRuleSchema = z.object({
  /** Normalized like a plan tag, so that the two match. */
  tag: z.string().trim().toLowerCase().min(1),
  hostId: z.string().min(1),
});

/** Links plan tags to hosts. The order is significant: the first matching rule wins. */
export const tagHostRulesSchema = z.array(tagHostRuleSchema);

export type TagHostRule = z.infer<typeof tagHostRuleSchema>;

/** A value that cannot be read gives no rules. */
export function parseTagHostRules(value: unknown): TagHostRule[] {
  const parsed = tagHostRulesSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
}

export function getProjectTagHostRules(db: Database, projectId: number): TagHostRule[] {
  return parseTagHostRules(getProjectSetting(db, projectId, TAG_HOST_RULES_SETTING_KEY));
}

export function validateTagHostRulesForWrite(db: Database, rules: TagHostRule[]): void {
  const managedHostIds = listManagedHostIds(db);
  for (const { hostId } of rules) {
    const host = getHost(db, hostId);
    if (!host) throw new Error(`Host ${hostId} does not exist.`);
    if (managedHostIds.has(hostId)) {
      throw new Error(`Host ${host.name} is reserved for managed launches.`);
    }
  }
}

/**
 * The host that a launch of a plan uses when the user does not choose one: the linked host of the
 * plan, or else the host of the first tag rule that matches. Undefined leaves the choice to the
 * project host policy. A required or invalid policy ignores the tag rules.
 */
export function getPlanPreferredHostId(
  db: Database,
  plan: { uuid: string; project_id: number; host_id: string | null }
): string | undefined {
  if (plan.host_id) return plan.host_id;
  const rules = getProjectTagHostRules(db, plan.project_id);
  if (rules.length === 0) return undefined;
  const { mode } = getProjectHostPolicy(db, plan.project_id);
  if (mode === 'required' || mode === 'invalid') return undefined;
  const tags = new Set(normalizeTags(getPlanTagsByUuid(db, plan.uuid).map(({ tag }) => tag)));
  return rules.find((rule) => tags.has(rule.tag))?.hostId;
}
