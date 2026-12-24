import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';

import { refreshPrStatus } from '../../common/github/pr_status_service.js';
import { log, warn } from '../../logging.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import type {
  DraftPreparationRequest,
  DraftPreparationResponse,
} from '../plan_server/api_schema.js';
import type { PlanServerClient } from '../plan_server/client.js';
import { getPlanServer } from '../plan_server/mode.js';
import { sendPendingResults } from '../results/send.js';
import { detectExistingPrUrl } from '../commands/create_pr.js';
import { getDatabase } from '../db/database.js';
import { listHosts } from '../db/host.js';
import { getLinkedPlansByPrUrl, type PrStatusRow } from '../db/pr_status.js';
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
 * Ask the web server to prepare the draft PRs of an agent run that ended.
 * It does nothing when the project setting is off, and a failure only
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
  if (prUrls.length === 0) {
    return;
  }
  const planUuid = plan.uuid ?? null;

  const server = getPlanServer(db);
  let count: number;
  let note = '';
  if (server) {
    try {
      const answer = await requestPreparationFromServer(db, server, {
        projectUuid: project.uuid,
        prUrls: [...prUrls],
        planUuid,
        manual: false,
      });
      count = answer.count;
      note = describeMissingServerLocation(answer);
    } catch (err) {
      const commands = prUrls.map((prUrl) => `  tim pr prepare ${prUrl}`).join('\n');
      warn(
        `Failed to request the draft preparation: ${err as Error}\nRequest it later with:\n${commands}`
      );
      return;
    }
  } else {
    count = await addDraftPreparation(db, {
      projectId: project.id,
      prUrls,
      planUuid,
      endedAt: agentEndedAt,
      manual: false,
      // An agent of this machine, which is the server.
      hostId: listHosts(db).find((host) => host.kind === 'server')?.host_id ?? null,
    });
  }
  if (count > 0) {
    log(
      `Requested the draft preparation of ${count} pull request${count === 1 ? '' : 's'}.${note}`
    );
  }
}

/**
 * Ask the plan server of a remote host for a draft preparation. The server needs the proof result
 * of this machine first. Throws when the server did not confirm the request.
 */
export async function requestPreparationFromServer(
  db: Database,
  server: PlanServerClient,
  request: Omit<DraftPreparationRequest, 'apiVersion'>
): Promise<DraftPreparationResponse> {
  // A refused result never arrives, so only the pending results stop the request.
  const { pending } = await sendPendingResults(db);
  if (pending > 0) {
    throw new Error(
      'The tim server does not have all results of this machine, so the draft preparation was not requested.'
    );
  }
  return await server.requestDraftPreparation(request);
}

/** A sentence to add to the message of a request, or an empty string. */
export function describeMissingServerLocation({
  hasServerLocation,
  execution,
}: DraftPreparationResponse): string {
  if (execution) {
    return execution.ready
      ? ''
      : ` The preparation waits for host ${execution.hostName}: ${execution.reason}`;
  }
  // An older server does not tell where the preparation runs.
  return hasServerLocation
    ? ''
    : ' The preparation starts only after the project has a location on the server.';
}

/** The PR cannot be prepared. */
export class DraftPreparationRefusedError extends Error {}

/** GitHub did not give the state of a PR, so no row was added. */
export class DraftPreparationGitHubError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export interface AddDraftPreparationInput {
  projectId: number;
  prUrls: readonly string[];
  /** The plan of an agent run. A manual request uses the plan that is linked to the PR. */
  planUuid: string | null;
  /** When the agent run ended, or when the user made the manual request. */
  endedAt: string;
  manual: boolean;
  /** The host of the agent run. Omit or null to use the policy host. */
  hostId?: string | null;
}

/**
 * Add the preparation rows on the machine that does the preparation. It needs no checkout. Returns
 * the number of new rows. An automatic request does nothing when the project setting is off, and
 * skips PRs that cannot be prepared. A manual request throws for such a PR.
 */
export async function addDraftPreparation(
  db: Database,
  { projectId, prUrls, planUuid, endedAt, manual, hostId }: AddDraftPreparationInput
): Promise<number> {
  if (
    !manual &&
    !isDraftPreparationEnabled(getProjectSetting(db, projectId, DRAFT_PREPARATION_SETTING_KEY))
  ) {
    return 0;
  }

  const statuses: PrStatusRow[] = [];
  for (const prUrl of prUrls) {
    let status: PrStatusRow;
    try {
      ({ status } = await refreshPrStatus(db, prUrl));
    } catch (err) {
      throw new DraftPreparationGitHubError(err);
    }
    if (canPrepareDraft(db, status)) {
      statuses.push(status);
    } else if (manual) {
      throw new DraftPreparationRefusedError(
        `Preparation requires an open draft PR that has not been removed from Shepherd: ${status.pr_url}`
      );
    }
  }
  if (statuses.length === 0) {
    return 0;
  }

  let batchPlanUuid = planUuid;
  if (manual) {
    const links = getLinkedPlansByPrUrl(
      db,
      statuses.map((status) => status.pr_url)
    );
    const linked = new Set([...links.values()].flat().map((plan) => plan.planUuid));
    batchPlanUuid = linked.size === 1 ? [...linked][0] : null;
  }
  const batchId = randomUUID();
  return await retryOnSqliteBusy(
    () =>
      requestPrDraftPreparations(db, {
        prStatusIds: statuses.map((status) => status.id),
        projectId,
        planUuid: batchPlanUuid,
        batchId,
        agentEndedAt: endedAt,
        hostId,
      }),
    { label: 'draft preparation request' }
  );
}

/** Request preparation for a PR in the project that the caller has resolved and validated. */
export async function requestManualDraftPreparation(
  db: Database,
  projectId: number,
  prUrl: string
): Promise<boolean> {
  const count = await addDraftPreparation(db, {
    projectId,
    prUrls: [prUrl],
    planUuid: null,
    endedAt: new Date().toISOString(),
    manual: true,
  });
  return count > 0;
}

export function canPrepareDraft(db: Database, status: PrStatusRow): boolean {
  return (
    status.state === 'open' &&
    Boolean(status.draft) &&
    (getPrShepherd(db, status.id)?.removed_at ?? null) === null
  );
}
