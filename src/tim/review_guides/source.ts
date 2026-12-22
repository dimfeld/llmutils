// The review guides for the commands. On a remote host, they come from the server, because the server
// owns a review after its end. The IDs are then those of the server, so never look for them in the
// local database. Without the server, a command stops: there is no fallback to the local rows.

import type { Database } from 'bun:sqlite';

import { getProjectById } from '../db/project.js';
import type { ReviewTarget } from '../plan_server/api_schema.js';
import { getPlanServer } from '../plan_server/mode.js';
import { sendPendingResults, warnAboutUnsentResults } from '../results/send.js';
import {
  lookupReviewGuide,
  resolveReviewIssue,
  type ResolveReviewIssueInput,
  type ReviewGuideLookup,
  type ReviewGuideSelection,
  type ReviewGuideTarget,
  type ReviewIssueState,
} from './lookup.js';

/** The project IDs are different on each machine, so the server gets the UUID. */
function toServerTarget(db: Database, target: ReviewGuideTarget): ReviewTarget {
  if ('prUrl' in target) {
    const project = target.projectId == null ? null : getProjectById(db, target.projectId);
    return { prUrl: target.prUrl, projectUuid: project?.uuid };
  }
  const projectUuid = getProjectById(db, target.projectId)!.uuid;
  return 'planId' in target
    ? { projectUuid, planId: target.planId }
    : { projectUuid, branch: target.branch };
}

/** Sends the new reviews of this host first. Without this, the server can give an older guide. */
async function sendPendingReviews(db: Database): Promise<void> {
  const { pending } = await sendPendingResults(db, { kinds: ['review'] });
  if (pending > 0) warnAboutUnsentResults();
}

export async function getReviewGuide(
  db: Database,
  target: ReviewGuideTarget,
  selection: ReviewGuideSelection
): Promise<ReviewGuideLookup> {
  const server = getPlanServer(db);
  if (!server) return lookupReviewGuide(db, target, selection);
  const serverTarget = toServerTarget(db, target);
  await sendPendingReviews(db);
  return server.getReviewGuide({ target: serverTarget, selection });
}

export async function setReviewIssueResolved(
  db: Database,
  { issueId, resolved, target }: ResolveReviewIssueInput
): Promise<ReviewIssueState> {
  const server = getPlanServer(db);
  if (!server) return resolveReviewIssue(db, { issueId, resolved, target });
  const serverTarget = target && toServerTarget(db, target);
  await sendPendingReviews(db);
  return server.resolveReviewIssue({ issueId, resolved, target: serverTarget });
}
