import { randomUUID } from 'node:crypto';

import { refreshPrStatus } from '../../common/github/pr_status_service.js';
import { log, warn } from '../../logging.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { detectExistingPrUrl } from '../commands/create_pr.js';
import { getDatabase } from '../db/database.js';
import { requestPrDraftPreparations } from '../db/pr_draft_preparation.js';
import { getPrShepherd } from '../db/pr_shepherd.js';
import { getProject } from '../db/project.js';
import { getProjectSetting } from '../db/project_settings.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import type { PlanSchema } from '../planSchema.js';
import { DRAFT_PREPARATION_SETTING_KEY, isDraftPreparationEnabled } from './settings.js';

export interface RequestDraftPreparationOptions {
  plan: Pick<PlanSchema, 'uuid' | 'status' | 'branch'>;
  /** The PRs of the agent run. With null, the open PR of the plan branch is used. */
  prUrls: readonly string[] | null;
  baseDir: string;
}

/**
 * Ask the web server to prepare the draft PRs of an agent run that ended. This is the only place
 * that makes a PR eligible. It does nothing when the project setting is off, and a failure only
 * writes a warning, because the agent run itself was successful.
 */
export async function requestDraftPreparation(
  options: RequestDraftPreparationOptions
): Promise<void> {
  try {
    await requestPreparation(options);
  } catch (err) {
    warn(`Failed to request the draft preparation: ${err as Error}`);
  }
}

async function requestPreparation(options: RequestDraftPreparationOptions): Promise<void> {
  const { plan, baseDir } = options;
  if (plan.status !== 'done' && plan.status !== 'needs_review') {
    return;
  }

  const db = getDatabase();
  const { repositoryId } = await getRepositoryIdentity({ cwd: baseDir });
  const project = getProject(db, repositoryId);
  if (
    !project ||
    !isDraftPreparationEnabled(getProjectSetting(db, project.id, DRAFT_PREPARATION_SETTING_KEY))
  ) {
    return;
  }

  const agentEndedAt = new Date().toISOString();
  let prUrls = options.prUrls;
  if (!prUrls) {
    const existing = plan.branch ? await detectExistingPrUrl(plan.branch, baseDir) : null;
    prUrls = existing ? [existing] : [];
  }

  const prStatusIds: number[] = [];
  for (const prUrl of prUrls) {
    const { status } = await refreshPrStatus(db, prUrl);
    const removed = (getPrShepherd(db, status.id)?.removed_at ?? null) !== null;
    if (status.state === 'open' && status.draft && !removed) {
      prStatusIds.push(status.id);
    }
  }
  if (prStatusIds.length === 0) {
    return;
  }

  const count = await retryOnSqliteBusy(
    () =>
      requestPrDraftPreparations(db, {
        prStatusIds,
        projectId: project.id,
        planUuid: plan.uuid ?? null,
        batchId: randomUUID(),
        agentEndedAt,
      }),
    { label: 'draft preparation request' }
  );
  if (count > 0) {
    log(`Requested the draft preparation of ${count} pull request${count === 1 ? '' : 's'}.`);
  }
}
