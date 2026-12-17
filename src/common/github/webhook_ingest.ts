import type { Database } from 'bun:sqlite';
import {
  isBoardflowWebhookEventType,
  parseBoardflowAgentEvent,
  type BoardflowAgentEvent,
} from '../boardflow/agent_webhook.js';
import {
  fetchWebhookEvents,
  getWebhookInternalApiToken,
  getWebhookServerUrl,
} from './webhook_client.js';
import {
  fetchAndUpdatePrMergeableStatus,
  fetchAndUpdatePrReviewThreads,
} from './pr_status_service.js';
import { tryCanonicalizePrUrl } from './identifiers.js';
import {
  describeReviewCommandTrigger,
  parseReviewCommandEvent,
  parseReviewLabelEvent,
  type ReviewCommandRequest,
} from './review_command.js';
import {
  handleCheckRunEvent,
  handleIssueCommentEvent,
  handlePullRequestEvent,
  handlePullRequestReviewEvent,
  handlePullRequestReviewThreadEvent,
  handlePushEvent,
  type InboxSignal,
  type PrDraftTransition,
  type PrRefreshTarget,
  type WebhookHandlerResult,
  type WebhookHandlerOptions,
} from './webhook_event_handlers.js';
import { constructGitHubRepositoryId } from './pull_requests.js';
import { getKnownRepoFullNames } from '../../tim/db/pr_status.js';
import { removeAssignment } from '../../tim/db/assignment.js';
import {
  getPlanByUuid,
  getPlanDependenciesByUuid,
  getPlanTasksByUuid,
  getPlanTagsByUuid,
  getPlansByProject,
} from '../../tim/db/plan.js';
import { getProject } from '../../tim/db/project.js';
import {
  getWebhookCursor,
  insertWebhookLogEntry,
  pruneOldWebhookLogs,
  updateWebhookCursor,
} from '../../tim/db/webhook_log.js';
import { checkAndMarkParentDone } from '../../tim/plans/parent_cascade.js';
import { invertPlanIdToUuidMap, planRowToSchemaInput } from '../../tim/plans_db.js';
import { loadEffectiveConfig } from '../../tim/configLoader.js';
import { hasHumanReviewRequest } from './review_requests.js';
import { getPrStatusByRepoAndNumber, getPrStatusForPlan } from '../../tim/db/pr_status.js';
import { getProjectUuidForId, routeSyncOperation } from '../../tim/sync/write_router.js';
import { setPlanScalarOperation } from '../../tim/sync/operations.js';
import type { TimConfig } from '../../tim/configSchema.js';
import { isWebhookSideEffectAllowed } from './webhook_side_effects.js';

export type { InboxSignal };

const MERGEABLE_REFRESH_DELAY_MS = 15_000;

type WebhookEventHandler = (
  db: Database,
  payload: unknown,
  options: WebhookHandlerOptions
) => WebhookHandlerResult;

const WEBHOOK_EVENT_HANDLERS: ReadonlyMap<string, WebhookEventHandler> = new Map([
  ['pull_request', handlePullRequestEvent],
  ['issue_comment', handleIssueCommentEvent],
  ['pull_request_review', handlePullRequestReviewEvent],
  ['pull_request_review_thread', handlePullRequestReviewThreadEvent],
  ['pull_request_review_comment', handlePullRequestReviewThreadEvent],
  ['check_run', handleCheckRunEvent],
  ['push', handlePushEvent],
]);

type DelayFn = (ms: number) => Promise<void>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve: () => void): void => {
    setTimeout(resolve, ms);
  });
}

function getMergeableRefreshDelayMs(): number {
  const rawDelay = process.env.TIM_WEBHOOK_MERGEABLE_REFRESH_DELAY_MS;
  if (rawDelay === undefined) {
    return MERGEABLE_REFRESH_DELAY_MS;
  }

  const parsedDelay = Number.parseInt(rawDelay, 10);
  if (!Number.isFinite(parsedDelay) || parsedDelay < 0) {
    return MERGEABLE_REFRESH_DELAY_MS;
  }

  return parsedDelay;
}

function isMergedPrPayload(payload: unknown): payload is {
  pull_request: { number: number; merged_at?: string | null; state?: string };
} {
  if (!payload || typeof payload !== 'object') {
    return false;
  }

  const pullRequest = (payload as { pull_request?: unknown }).pull_request;
  if (!pullRequest || typeof pullRequest !== 'object') {
    return false;
  }

  const mergedAt = (pullRequest as { merged_at?: unknown }).merged_at;
  const state = (pullRequest as { state?: unknown }).state;
  return typeof mergedAt === 'string' && state === 'closed';
}

function parseCanonicalPlanPrUrls(value: string | null): string[] {
  if (!value) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  const urls = new Set<string>();
  for (const item of parsed) {
    if (typeof item !== 'string') {
      continue;
    }

    const canonicalUrl = tryCanonicalizePrUrl(item);
    if (canonicalUrl !== null) {
      urls.add(canonicalUrl);
    }
  }

  return [...urls];
}

/**
 * True when every open linked PR is non-draft and has a review request.
 * Closed and merged PRs are not checked. A stack that was rebuilt often leaves a closed
 * draft PR linked to the plan, and that PR must not block the status change.
 */
function areAllPlanPrsReadyAndRequested(
  db: Database,
  planUuid: string,
  explicitPrUrls: string[]
): boolean {
  const linkedPrs = getPrStatusForPlan(db, planUuid, explicitPrUrls);
  const linkedPrUrls = new Set(linkedPrs.map((detail) => detail.status.pr_url));

  return (
    linkedPrs.length > 0 &&
    explicitPrUrls.every((prUrl) => linkedPrUrls.has(prUrl)) &&
    linkedPrs.every(
      (detail) =>
        detail.status.state !== 'open' ||
        (detail.status.draft === 0 && hasHumanReviewRequest(detail))
    )
  );
}

function getPlanUuidsLinkedToPr(
  db: Database,
  projectId: number,
  prStatusId: number,
  prUrl: string
): string[] {
  const linkedPlanUuids = new Set<string>();
  const linkedPlanRows = db
    .prepare(
      `
      SELECT DISTINCT plan_uuid
      FROM plan_pr
      WHERE pr_status_id = ?
      ORDER BY plan_uuid
    `
    )
    .all(prStatusId) as Array<{ plan_uuid: string }>;

  for (const { plan_uuid: planUuid } of linkedPlanRows) {
    linkedPlanUuids.add(planUuid);
  }

  for (const planRow of getPlansByProject(db, projectId)) {
    if (linkedPlanUuids.has(planRow.uuid)) {
      continue;
    }

    if (parseCanonicalPlanPrUrls(planRow.pull_request).includes(prUrl)) {
      linkedPlanUuids.add(planRow.uuid);
    }
  }

  return [...linkedPlanUuids].sort();
}

async function autoCompleteMergedLinkedPlans(
  db: Database,
  owner: string,
  repo: string,
  prNumber: number
): Promise<void> {
  const prStatus = getPrStatusByRepoAndNumber(db, owner, repo, prNumber);
  if (!prStatus) {
    return;
  }

  const project = getProject(db, constructGitHubRepositoryId(owner, repo));
  if (!project) {
    return;
  }

  const linkedPlanUuids = getPlanUuidsLinkedToPr(db, project.id, prStatus.id, prStatus.pr_url);

  if (linkedPlanUuids.length === 0) {
    return;
  }

  const planRows = getPlansByProject(db, project.id);
  const planIdToUuid = new Map(planRows.map((row) => [row.plan_id, row.uuid]));
  const uuidToPlanId = invertPlanIdToUuidMap(planIdToUuid);
  const projectUuid = getProjectUuidForId(db, project.id);
  const completedParents = new Set<number>();
  const config = await loadEffectiveConfig(undefined, {
    cwd: project.last_git_root ?? undefined,
    quiet: true,
  });

  for (const planUuid of linkedPlanUuids) {
    const planRow = getPlanByUuid(db, planUuid);
    if (
      !planRow ||
      (planRow.status !== 'needs_review' &&
        planRow.status !== 'review_deferred' &&
        planRow.status !== 'reviewed')
    ) {
      continue;
    }

    const plan = planRowToSchemaInput(
      planRow,
      getPlanTasksByUuid(db, planUuid).map((task) => ({
        title: task.title,
        description: task.description,
        done: task.done === 1,
      })),
      getPlanDependenciesByUuid(db, planUuid).map((dependency) => dependency.depends_on_uuid),
      getPlanTagsByUuid(db, planUuid).map((tag) => tag.tag),
      uuidToPlanId
    );
    if (plan.tasks.length === 0 || !plan.tasks.every((task) => task.done)) {
      continue;
    }

    await routeSyncOperation(db, config, (options) =>
      setPlanScalarOperation(
        projectUuid,
        {
          planUuid,
          field: 'status',
          value: 'done',
          baseRevision: planRow.revision,
        },
        options
      )
    );
    console.log(
      `[webhook-ingest] auto-updated plan ${plan.id ?? planUuid} status ${planRow.status} -> done after PR ${owner}/${repo}#${prNumber} merged`
    );
    removeAssignment(db, project.id, planUuid);

    if (plan.parent != null) {
      completedParents.add(plan.parent);
    }
  }

  for (const parentId of completedParents) {
    await checkAndMarkParentDone(parentId, config, { db, projectId: project.id });
  }
}

async function applyDraftReadyStatusToLinkedPlans(
  db: Database,
  owner: string,
  repo: string,
  prNumber: number,
  transition: PrDraftTransition
): Promise<void> {
  const prStatus = getPrStatusByRepoAndNumber(db, owner, repo, prNumber);
  if (!prStatus) {
    return;
  }

  const project = getProject(db, constructGitHubRepositoryId(owner, repo));
  if (!project) {
    return;
  }

  const linkedPlanUuids = getPlanUuidsLinkedToPr(db, project.id, prStatus.id, prStatus.pr_url);

  if (linkedPlanUuids.length === 0) {
    return;
  }

  const sourceStatus = transition === 'became_ready' ? 'needs_review' : 'reviewed';
  const targetStatus = transition === 'became_ready' ? 'reviewed' : 'needs_review';
  const config = await loadEffectiveConfig(undefined, {
    cwd: project.last_git_root ?? undefined,
    quiet: true,
  });

  const updatedParentIds = new Set<number>();
  for (const planUuid of linkedPlanUuids) {
    const planRow = getPlanByUuid(db, planUuid);
    if (!planRow || planRow.status !== sourceStatus) {
      continue;
    }

    if (
      transition === 'became_ready' &&
      !areAllPlanPrsReadyAndRequested(db, planUuid, parseCanonicalPlanPrUrls(planRow.pull_request))
    ) {
      continue;
    }

    await routeSyncOperation(
      db,
      config,
      (options) =>
        setPlanScalarOperation(
          project.uuid,
          {
            planUuid,
            field: 'status',
            value: targetStatus,
            baseRevision: planRow.revision,
          },
          options
        ),
      { applyOptions: { cleanupAssignmentsOnStatusChange: false } }
    );
    console.log(
      `[webhook-ingest] auto-updated plan ${planRow.plan_id ?? planUuid} status ${sourceStatus} -> ${targetStatus} after PR ${owner}/${repo}#${prNumber} ${transition}`
    );

    const parentRow = planRow.parent_uuid ? getPlanByUuid(db, planRow.parent_uuid) : null;
    if (parentRow) {
      updatedParentIds.add(parentRow.plan_id);
    }
  }

  if (transition === 'became_ready') {
    for (const parentId of updatedParentIds) {
      await checkAndMarkParentDone(parentId, config, { db, projectId: project.id });
    }
  }
}

/** A PR that just entered the ready-for-review state during this ingestion run. */
export interface ReadyForReviewPr {
  owner: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  readyForReviewAt: string;
}

/** A review submitted on a known PR during this ingestion run. */
export interface SubmittedPrReview {
  owner: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  author: string;
  /** GitHub account type of the review author (e.g. 'User' or 'Bot'), when the payload has it. */
  authorType: string | null;
  /** Uppercased review state: APPROVED, CHANGES_REQUESTED, or COMMENTED. */
  state: string;
  submittedAt: string | null;
}

export interface IngestResult {
  eventsIngested: number;
  prsUpdated: string[];
  /** PRs that became ready for review (opened ready or draft -> ready) during this run. */
  prsReadyForReview: ReadyForReviewPr[];
  /** Reviews submitted on known PRs during this run (side-effect cutoff already applied). */
  reviewsSubmitted: SubmittedPrReview[];
  /**
   * Review requests from `/tim review` PR comments by allowed authors and from the
   * `tim-review` PR label (side-effect cutoff already applied).
   */
  reviewCommands: ReviewCommandRequest[];
  /** Raw inbox signals emitted by handlers during this run. */
  inboxSignals: InboxSignal[];
  /**
   * Boardflow agent webhook events (delegations and related events), in relay order. The relay
   * stores them in the same stream as the GitHub events, so every ingest path must handle them.
   */
  boardflowAgentEvents?: BoardflowAgentEvent[];
  errors: string[];
}

export interface IngestWebhookEventsOptions {
  planStatusUpdates?: boolean;
  mergeableRefreshDelayMs?: number;
  delay?: DelayFn;
}

export function formatWebhookIngestErrors(errors: string[]): string | undefined {
  return errors.length > 0 ? `Webhook ingestion had issues: ${errors.join('; ')}` : undefined;
}

function formatIngestError(eventId: number, message: string): string {
  return `webhook event ${eventId}: ${message}`;
}

function areWebhookPlanStatusUpdatesEnabled(config: Pick<TimConfig, 'githubWebhooks'>): boolean {
  return config.githubWebhooks?.planStatusUpdates !== false;
}

const WEBHOOK_LOG_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const lastWebhookLogPruneAt = new WeakMap<Database, number>();

/** Prune the webhook log at most once an hour for each database connection. */
function pruneOldWebhookLogsThrottled(db: Database, now: number = Date.now()): void {
  const lastPruneAt = lastWebhookLogPruneAt.get(db);
  if (lastPruneAt !== undefined && now - lastPruneAt < WEBHOOK_LOG_PRUNE_INTERVAL_MS) {
    return;
  }
  lastWebhookLogPruneAt.set(db, now);
  pruneOldWebhookLogs(db);
}

export async function ingestWebhookEvents(
  db: Database,
  options: IngestWebhookEventsOptions = {}
): Promise<IngestResult> {
  const serverUrl = getWebhookServerUrl();
  if (!serverUrl) {
    return {
      eventsIngested: 0,
      prsUpdated: [],
      prsReadyForReview: [],
      reviewsSubmitted: [],
      reviewCommands: [],
      inboxSignals: [],
      errors: [],
    };
  }

  const token = getWebhookInternalApiToken();
  if (!token) {
    console.warn('TIM_WEBHOOK_SERVER_URL is set but WEBHOOK_INTERNAL_API_TOKEN is missing');
    return {
      eventsIngested: 0,
      prsUpdated: [],
      prsReadyForReview: [],
      reviewsSubmitted: [],
      reviewCommands: [],
      inboxSignals: [],
      errors: ['WEBHOOK_INTERNAL_API_TOKEN is not configured but TIM_WEBHOOK_SERVER_URL is set'],
    };
  }

  const config = await loadEffectiveConfig(undefined, { quiet: true });
  const planStatusUpdatesEnabled =
    options.planStatusUpdates ?? areWebhookPlanStatusUpdatesEnabled(config);
  const mergeableRefreshDelayMs = options.mergeableRefreshDelayMs ?? getMergeableRefreshDelayMs();
  const delay = options.delay ?? sleep;

  const BATCH_SIZE = 500;
  const prsUpdated = new Set<string>();
  /** Deduplicated set of PRs that became ready for review, keyed by "owner/repo#number". */
  const prsReadyForReview = new Map<string, ReadyForReviewPr>();
  /** Deduplicated submitted reviews, keyed by "prUrl:author:state". */
  const reviewsSubmitted = new Map<string, SubmittedPrReview>();
  /** Review requests, keyed by comment ID for comments and by PR for labels. */
  const reviewCommands = new Map<string, ReviewCommandRequest>();
  /** Deduplicated inbox signals, keyed by kind, PR, actor/target, event time, and review thread. */
  const inboxSignals = new Map<string, InboxSignal>();
  const boardflowAgentEvents: BoardflowAgentEvent[] = [];
  const errors: string[] = [];
  /** Deduplicated set of PRs needing API refresh, keyed by "owner/repo#number:type[:threadId]". */
  const apiRefreshTargets = new Map<string, PrRefreshTarget>();
  let eventsProcessed = 0;
  let cursorId = getWebhookCursor(db);

  // Cache known repos once per ingestion run to avoid repeated DB queries
  const knownRepos = getKnownRepoFullNames(db);

  // Fetch and process in batches until the server returns fewer than BATCH_SIZE events
  while (true) {
    const events = await fetchWebhookEvents(serverUrl, token, {
      afterId: cursorId,
      limit: BATCH_SIZE,
    });
    if (events.length === 0) {
      break;
    }

    for (const event of events) {
      console.log(
        `[webhook-ingest] event id=${event.id} delivery=${event.deliveryId} type=${event.eventType} action=${event.action ?? 'none'} repo=${event.repositoryFullName ?? 'unknown'}`
      );
      const { inserted } = insertWebhookLogEntry(db, {
        deliveryId: event.deliveryId,
        eventType: event.eventType,
        action: event.action,
        repositoryFullName: event.repositoryFullName,
        payloadJson: event.payloadJson,
        receivedAt: event.receivedAt,
      });

      // Skip handler dispatch for duplicate delivery IDs
      if (!inserted) {
        console.log(`[webhook-ingest] skipped duplicate delivery ${event.deliveryId}`);
        continue;
      }

      eventsProcessed += 1;

      if (isBoardflowWebhookEventType(event.eventType)) {
        const boardflowEvent = parseBoardflowAgentEvent(event.eventType, event.payloadJson);
        if (boardflowEvent) {
          boardflowAgentEvents.push(boardflowEvent);
        } else {
          console.log(
            `[webhook-ingest] ignored unknown or malformed Boardflow event ${event.deliveryId} type=${event.eventType}`
          );
        }
        continue;
      }

      try {
        const payload = JSON.parse(event.payloadJson) as unknown;
        const handlerOptions: WebhookHandlerOptions = {
          knownRepos,
          receivedAt: event.receivedAt,
        };
        const handler = WEBHOOK_EVENT_HANDLERS.get(event.eventType);
        const result = handler ? handler(db, payload, handlerOptions) : null;

        if (!result) {
          continue;
        }

        for (const signal of result.inboxSignals ?? []) {
          const eventAt = signal.eventAt ?? event.receivedAt;
          const normalizedSignal: InboxSignal =
            signal.eventAt === eventAt ? signal : { ...signal, eventAt };
          const signalIdentity =
            normalizedSignal.kind === 'review_requested'
              ? normalizedSignal.requestedReviewer
              : normalizedSignal.actor;
          // One submitted review can add comments to several threads at the same time, and the inbox
          // producer handles each thread differently.
          const threadIdentity =
            normalizedSignal.kind === 'review_requested'
              ? ''
              : (normalizedSignal.reviewThreadRootCommentId ?? '');
          const key = `${normalizedSignal.kind}:${normalizedSignal.prUrl}:${signalIdentity}:${normalizedSignal.eventAt}:${threadIdentity}`;
          inboxSignals.set(key, normalizedSignal);
        }

        console.log(
          `[webhook-ingest] handler result event=${event.id} updated=${result.updated} prUrl=${result.prUrl ?? 'none'} prUrls=${(result.prUrls ?? []).join(',') || 'none'} refreshTargets=${(result.apiRefreshTargets ?? []).length}`
        );

        if (result.prUrl) {
          prsUpdated.add(result.prUrl);
        }
        for (const prUrl of result.prUrls ?? []) {
          prsUpdated.add(prUrl);
        }

        // Collect refresh targets. Deduplicate by PR and refresh type so a review-thread
        // refresh cannot overwrite a mergeable refresh for the same PR in the same batch.
        for (const target of result.apiRefreshTargets ?? []) {
          const key =
            target.type === 'review_threads'
              ? `${target.owner}/${target.repo}#${target.prNumber}:${target.type}:${target.threadId ?? 'all'}`
              : `${target.owner}/${target.repo}#${target.prNumber}:${target.type}`;
          console.log(
            `[webhook-ingest] queued refresh key=${key} type=${target.type} thread=${target.threadId ?? 'all'} op=${target.operation}`
          );
          apiRefreshTargets.set(key, target);
        }

        if (
          event.eventType === 'pull_request' &&
          result.prReadyForReview &&
          result.prUrl &&
          event.repositoryFullName &&
          isWebhookSideEffectAllowed(config, event.receivedAt)
        ) {
          const pullRequest = (payload as { pull_request?: { number?: unknown } }).pull_request;
          const [owner, repo] = event.repositoryFullName.split('/');
          if (owner && repo && typeof pullRequest?.number === 'number') {
            prsReadyForReview.set(`${owner}/${repo}#${pullRequest.number}`, {
              owner,
              repo,
              prNumber: pullRequest.number,
              prUrl: result.prUrl,
              readyForReviewAt: event.receivedAt,
            });
          }
        }

        const parsedReviewCommand =
          event.eventType === 'issue_comment'
            ? parseReviewCommandEvent(payload, event.repositoryFullName, event.receivedAt)
            : event.eventType === 'pull_request'
              ? parseReviewLabelEvent(payload, event.repositoryFullName, event.receivedAt)
              : null;
        if (parsedReviewCommand?.kind === 'ignored') {
          const source =
            event.eventType === 'issue_comment' ? '/tim review comment' : 'tim-review label';
          console.info(
            `[review-command] ignored ${source} from ${parsedReviewCommand.requester ?? 'unknown user'} on ${parsedReviewCommand.target}: ${parsedReviewCommand.reason}`
          );
        } else if (parsedReviewCommand?.kind === 'request') {
          const request = parsedReviewCommand.request;
          const source = describeReviewCommandTrigger(request.trigger);
          if (!isWebhookSideEffectAllowed(config, event.receivedAt)) {
            console.info(
              `[review-command] ignored ${source} from ${request.requester} on ${request.prUrl}: received at ${event.receivedAt}, before githubWebhooks.ignoreSideEffectsBefore`
            );
          } else {
            const key =
              request.trigger.kind === 'comment'
                ? `comment:${request.trigger.commentId}`
                : `label:${request.prUrl}`;
            const detail =
              request.trigger.kind === 'comment' ? ` (comment ${request.trigger.commentId})` : '';
            console.info(
              `[review-command] found ${source} from ${request.requester} on ${request.prUrl}${detail}`
            );
            reviewCommands.set(key, request);
          }
        }

        if (
          event.eventType === 'pull_request_review' &&
          result.reviewSubmission &&
          isWebhookSideEffectAllowed(config, event.receivedAt)
        ) {
          const submission = result.reviewSubmission;
          reviewsSubmitted.set(
            `${submission.prUrl}:${submission.author}:${submission.state}`,
            submission
          );
        }

        if (
          planStatusUpdatesEnabled &&
          event.eventType === 'pull_request' &&
          result.updated &&
          (result.prDraftTransition || result.prReviewRequested)
        ) {
          // A review request on a ready PR can promote plans the same way that
          // a draft -> ready transition can.
          const transition: PrDraftTransition = result.prDraftTransition ?? 'became_ready';
          const pullRequest = (payload as { pull_request?: { number?: unknown } }).pull_request;
          if (event.repositoryFullName && typeof pullRequest?.number === 'number') {
            const [owner, repo] = event.repositoryFullName.split('/');
            if (owner && repo) {
              try {
                await applyDraftReadyStatusToLinkedPlans(
                  db,
                  owner,
                  repo,
                  pullRequest.number,
                  transition
                );
              } catch (err) {
                errors.push(
                  `webhook draft transition failed: ${
                    err instanceof Error ? err.message : String(err)
                  }`
                );
              }
            }
          }
        }

        if (
          planStatusUpdatesEnabled &&
          event.eventType === 'pull_request' &&
          isMergedPrPayload(payload) &&
          typeof payload.pull_request.number === 'number'
        ) {
          if (!event.repositoryFullName) {
            continue;
          }
          const [owner, repo] = event.repositoryFullName.split('/');
          if (!owner || !repo) {
            continue;
          }
          try {
            await autoCompleteMergedLinkedPlans(db, owner, repo, payload.pull_request.number);
          } catch (err) {
            errors.push(
              `webhook auto-complete failed: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      } catch (err) {
        errors.push(formatIngestError(event.id, err instanceof Error ? err.message : String(err)));
      }
    }

    // Advance cursor to the max event ID in this batch
    cursorId = events.reduce((maxId, event) => Math.max(maxId, event.id), cursorId);
    updateWebhookCursor(db, cursorId);

    if (events.length < BATCH_SIZE) {
      break;
    }
  }

  // Execute deduplicated API refresh calls
  const apiCallPromises = [...apiRefreshTargets.values()].map((target) => {
    const refreshType = target.type ?? 'mergeable'; // Default to mergeable for backwards compatibility
    if (refreshType === 'review_threads') {
      console.log(
        `[webhook-ingest] starting review-thread refresh ${target.owner}/${target.repo}#${target.prNumber} thread=${target.threadId ?? 'all'}`
      );
      return fetchAndUpdatePrReviewThreads(
        db,
        `${target.owner}/${target.repo}/pull/${target.prNumber}`,
        target.threadId
      )
        .then(() => {
          console.log(
            `[webhook-ingest] completed review-thread refresh ${target.owner}/${target.repo}#${target.prNumber} thread=${target.threadId ?? 'all'}`
          );
        })
        .catch((err: unknown) => {
          console.error(
            `[webhook-ingest] review-thread refresh failed ${target.owner}/${target.repo}#${target.prNumber} thread=${target.threadId ?? 'all'}: ${err instanceof Error ? err.message : String(err)}`
          );
          throw new Error(
            `${target.owner}/${target.repo}#${target.prNumber}: ${target.operation}`,
            {
              cause: err instanceof Error ? err : new Error(String(err)),
            }
          );
        });
    } else {
      console.log(
        `[webhook-ingest] starting mergeable refresh ${target.owner}/${target.repo}#${target.prNumber}`
      );
      return (async (): Promise<void> => {
        try {
          if (mergeableRefreshDelayMs > 0) {
            console.log(
              `[webhook-ingest] waiting ${mergeableRefreshDelayMs}ms before mergeable refresh ${target.owner}/${target.repo}#${target.prNumber}`
            );
            await delay(mergeableRefreshDelayMs);
          }
          await fetchAndUpdatePrMergeableStatus(db, target.owner, target.repo, target.prNumber);
          console.log(
            `[webhook-ingest] completed mergeable refresh ${target.owner}/${target.repo}#${target.prNumber}`
          );
        } catch (err: unknown) {
          console.error(
            `[webhook-ingest] mergeable refresh failed ${target.owner}/${target.repo}#${target.prNumber}: ${err instanceof Error ? err.message : String(err)}`
          );
          throw new Error(
            `${target.owner}/${target.repo}#${target.prNumber}: ${target.operation}`,
            {
              cause: err instanceof Error ? err : new Error(String(err)),
            }
          );
        }
      })();
    }
  });

  const apiResults = await Promise.allSettled(apiCallPromises);
  if (apiResults.length) {
    console.log(
      `[webhook-ingest] refresh results fulfilled=${apiResults.filter((result) => result.status === 'fulfilled').length} rejected=${apiResults.filter((result) => result.status === 'rejected').length}`
    );
  }
  for (const result of apiResults) {
    if (result.status === 'rejected') {
      errors.push(
        `webhook follow-up refresh failed: ${
          result.reason instanceof Error ? result.reason.message : String(result.reason)
        }`
      );
    }
  }

  if (eventsProcessed > 0) {
    pruneOldWebhookLogsThrottled(db);
  }

  return {
    eventsIngested: eventsProcessed,
    prsUpdated: [...prsUpdated],
    prsReadyForReview: [...prsReadyForReview.values()],
    reviewsSubmitted: [...reviewsSubmitted.values()],
    reviewCommands: [...reviewCommands.values()],
    inboxSignals: [...inboxSignals.values()],
    boardflowAgentEvents,
    errors,
  };
}
