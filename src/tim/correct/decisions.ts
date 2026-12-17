import type { Database } from 'bun:sqlite';

import { getGitRoot } from '../../common/git.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import {
  listCorrectClasses,
  reserveCorrectClassPlan,
  updateCorrectClass,
  type CorrectClassKind,
  type CorrectClassRow,
  type CorrectClassUpdate,
} from '../db/correct.js';
import { getPlanByUuid, type PlanRow } from '../db/plan.js';
import { getProject, getProjectById } from '../db/project.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { resolveProjectContext, type ProjectContext } from '../plan_materialize.js';
import { createPlanStub, writeNewPlan } from '../plans/new_plan.js';
import { getPreferredProjectGitRoot } from '../workspace/workspace_info.js';
import { buildCorrectPlan, type AcceptAs } from './plan_template.js';
import { getCurrentProposal, parseStoredProposal, type ProposalCandidate } from './propose.js';
import { buildReportClass } from './report.js';

/** The tag of each plan that `tim correct accept` creates. */
const PLAN_TAG = 'correct';

/**
 * Mark accepted classes as completed when their plan is done. Other finished statuses do not count:
 * with `needs_review`, `review_deferred`, and `reviewed`, the check is not merged yet, and a
 * cancelled plan adds no check.
 *
 * Plans have no completion time, so the last update of the plan is used. This runs at each start of
 * the commands, so a later change to a done plan usually has no effect on the stored time.
 */
export async function completeFinishedClasses(db: Database, projectId: number): Promise<void> {
  for (const row of listCorrectClasses(db, projectId)) {
    const plan =
      row.state === 'accepted' && row.plan_uuid !== null ? getPlanByUuid(db, row.plan_uuid) : null;
    if (plan?.status === 'done') {
      await update(db, row, { state: 'completed', completed_at: toIsoTime(plan.updated_at) });
    }
  }
}

function toIsoTime(value: string): string {
  return new Date(value).toISOString();
}

function update(db: Database, row: CorrectClassRow, values: CorrectClassUpdate): Promise<boolean> {
  return retryOnSqliteBusy(() => updateCorrectClass(db, row.id, row.state, values), {
    label: `update mistake class ${row.id}`,
  });
}

async function decide(
  db: Database,
  row: CorrectClassRow,
  values: CorrectClassUpdate
): Promise<void> {
  if (!(await update(db, row, values))) {
    throw new Error(`The state of class ${row.id} changed at the same time. Try again.`);
  }
}

/** A completed class needs a new decision only when it returned. */
function assertNotCompleted({ row, visibility }: ProposalCandidate, action: string): void {
  if (row.state === 'completed' && visibility.status !== 'returned') {
    throw new Error(
      `Cannot ${action} class ${row.id}: its check was added, and there is no new evidence after that.`
    );
  }
}

// ---------------------------------------------------------------------------
// Accept

export interface ProjectLocation {
  repoRoot: string;
  config: TimConfig;
}

/**
 * Find a checkout of a project: its primary workspace, its last known checkout, or the current
 * directory. Each one is used only when its repository is really the one of the project.
 */
export async function findProjectCheckout(db: Database, projectId: number): Promise<string> {
  const candidates = [getPreferredProjectGitRoot(db, projectId), process.cwd()];
  for (const candidate of candidates) {
    if (candidate !== null && (await isProjectCheckout(db, projectId, candidate))) {
      return getGitRoot(candidate);
    }
  }
  const name = getProjectById(db, projectId)?.repository_id ?? 'unknown';
  throw new Error(
    `Could not find a checkout of project ${projectId} (${name}). Run the command in a checkout of it.`
  );
}

export async function isProjectCheckout(
  db: Database,
  projectId: number,
  directory: string
): Promise<boolean> {
  try {
    const { repositoryId } = await getRepositoryIdentity({ cwd: directory });
    return getProject(db, repositoryId)?.id === projectId;
  } catch {
    // The directory does not exist now.
    return false;
  }
}

async function loadProjectContext(
  db: Database,
  projectId: number,
  configPath: string | undefined
): Promise<{ repoRoot: string; config: TimConfig; projectContext: ProjectContext }> {
  const repoRoot = await findProjectCheckout(db, projectId);
  const config = await loadEffectiveConfig(configPath, { cwd: repoRoot, quiet: true });
  const projectContext = await resolveProjectContext(repoRoot);
  if (projectContext.projectId !== projectId) {
    throw new Error(`The checkout ${repoRoot} does not belong to project ${projectId}`);
  }
  return { repoRoot, config, projectContext };
}

function resolveAcceptAs(item: ProposalCandidate, value: AcceptAs | undefined): AcceptAs {
  if (value) {
    return value;
  }
  if (item.ranked.kind === 'needs-decision') {
    throw new Error(
      `Class ${item.row.id} needs a decision. Use --as mistake to add a check, --as review-rule to change the reviewer instructions, or --as both.`
    );
  }
  return item.ranked.kind;
}

/**
 * The kind decides which later findings are new evidence. With `both`, a fixed finding shows that
 * the check has a gap, and a declined finding shows that the instruction has one. The kind
 * `needs-decision` counts both.
 */
function getAcceptedKind(acceptAs: AcceptAs): CorrectClassKind {
  return acceptAs === 'both' ? 'needs-decision' : acceptAs;
}

export interface AcceptOptions {
  acceptAs?: AcceptAs;
  context?: string;
  configPath?: string;
}

export interface AcceptResult {
  planId: number;
  /** False when the class uses a plan that existed. Its text was not changed. */
  isNewPlan: boolean;
  /** True when nothing changed, because the class was accepted before. The options were not used. */
  wasAccepted: boolean;
}

/**
 * Accept a class, and create its plan in the project of the class.
 *
 * The plan write and the class update cannot be one transaction. So the class first gets a reserved
 * plan UUID, then the plan is created with this UUID, and then the class is updated. When a step
 * fails, the next accept continues with the same UUID, and uses the plan if it exists.
 */
export async function acceptClass(
  db: Database,
  item: ProposalCandidate,
  options: AcceptOptions
): Promise<AcceptResult> {
  const { row } = item;
  const linkedPlan = row.plan_uuid === null ? null : getPlanByUuid(db, row.plan_uuid);
  // A finished plan cannot add a check again, and a cancelled one never adds it.
  const usablePlan = linkedPlan && !['done', 'cancelled'].includes(linkedPlan.status);
  if (usablePlan && row.state === 'accepted') {
    return { planId: linkedPlan.plan_id, isNewPlan: false, wasAccepted: true };
  }
  assertNotCompleted(item, 'accept');
  const acceptAs = resolveAcceptAs(item, options.acceptAs);
  const userContext = options.context?.trim() || row.user_context;

  const { plan, isNewPlan } = usablePlan
    ? { plan: linkedPlan, isNewPlan: false }
    : await createClassPlan(db, item, acceptAs, userContext, options.configPath);
  await decide(db, row, {
    kind: getAcceptedKind(acceptAs),
    state: 'accepted',
    permanent: 0,
    user_context: userContext,
    plan_uuid: plan.uuid,
    reserved_plan_uuid: null,
    decision_reason: null,
    decided_at: new Date().toISOString(),
    completed_at: null,
  });
  return { planId: plan.plan_id, isNewPlan, wasAccepted: false };
}

async function createClassPlan(
  db: Database,
  item: ProposalCandidate,
  acceptAs: AcceptAs,
  userContext: string | null,
  configPath: string | undefined
): Promise<{ plan: PlanRow; isNewPlan: boolean }> {
  const { row } = item;
  const { repoRoot, config, projectContext } = await loadProjectContext(
    db,
    row.project_id,
    configPath
  );
  const uuid = await retryOnSqliteBusy(() => reserveCorrectClassPlan(db, row.id, row.state), {
    label: `reserve a plan for mistake class ${row.id}`,
  });
  if (uuid === null) {
    throw new Error(`The state of class ${row.id} changed at the same time. Try again.`);
  }
  const earlierPlan = getPlanByUuid(db, uuid);
  if (earlierPlan) {
    return { plan: earlierPlan, isNewPlan: false };
  }

  const withContext = { ...item, row: { ...row, user_context: userContext } };
  const content = buildCorrectPlan({
    projectId: row.project_id,
    item: buildReportClass(item, parseStoredProposal(row)?.proposal ?? null, null, (planUuid) =>
      getPlanByUuid(db, planUuid)
    ),
    findings: item.allFindings,
    acceptAs,
    userContext,
    isProposalCurrent: getCurrentProposal(withContext) !== null,
  });
  const stub = createPlanStub(db, config, projectContext, { ...content, uuid, tags: [PLAN_TAG] });
  await writeNewPlan(stub, { config, repoRoot, projectContext });
  const plan = getPlanByUuid(db, uuid);
  if (!plan) {
    throw new Error(`The plan for class ${row.id} was not created`);
  }
  return { plan, isNewPlan: true };
}

// ---------------------------------------------------------------------------
// Other decisions

export async function rejectClass(
  db: Database,
  item: ProposalCandidate,
  options: { reason: string; permanent: boolean }
): Promise<void> {
  const reason = options.reason.trim();
  if (!reason) {
    throw new Error('A rejection needs a reason');
  }
  assertNotCompleted(item, 'reject');
  await decide(db, item.row, {
    kind: item.ranked.kind,
    state: 'rejected',
    permanent: options.permanent ? 1 : 0,
    decision_reason: reason,
    decided_at: new Date().toISOString(),
    completed_at: null,
  });
}

/** Store the context of the user without a decision. An empty text removes it. */
export async function setClassContext(
  db: Database,
  item: ProposalCandidate,
  context: string
): Promise<void> {
  await decide(db, item.row, { user_context: context.trim() || null });
}

/** Record that a check exists, for a check that was added without the plan of the class. */
export async function completeClass(db: Database, item: ProposalCandidate): Promise<void> {
  const { row, visibility } = item;
  assertNotCompleted(item, 'complete');
  if (row.state === 'rejected' && visibility.status !== 'shown-again') {
    throw new Error(`Cannot complete class ${row.id}: it is rejected. Accept it first.`);
  }
  const now = new Date().toISOString();
  await decide(db, row, {
    kind: item.ranked.kind,
    state: 'completed',
    permanent: 0,
    decision_reason: null,
    completed_at: now,
    // An accepted class keeps its decision. Otherwise this is the decision, and an earlier plan
    // did not add this check.
    ...(row.state === 'accepted' ? {} : { decided_at: now, plan_uuid: null }),
  });
}
