import type { Database } from 'bun:sqlite';

import { isAutoReviewBodyWithoutIssues } from '$common/github/pr_reviews.js';
import { refreshPrStatus } from '$common/github/pr_status_service.js';
import { AUTO_REVIEW_MARKER } from '$common/github/review_guide_comment_marker.js';
import { loadEffectiveConfig } from '$tim/configLoader.js';
import type { TimConfig } from '$tim/configSchema.js';
import { upsertInboxItem } from '$tim/db/inbox_item.js';
import { recordPrEvent } from '$tim/db/project_event.js';
import { getHost } from '$tim/db/host.js';
import {
  getJobById,
  listJobsForLaunch,
  listJobsForPlan,
  listJobsForPrUrls,
  type JobRow,
} from '$tim/db/job.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import {
  getPrDraftPreparation,
  listActivePrDraftPreparations,
  listPrDraftPreparationsByBatch,
  recordPrDraftPreparationTimes,
  updatePrDraftPreparation,
  type PrDraftPreparationPatch,
  type PrDraftPreparationRow,
  type PrDraftPreparationState,
} from '$tim/db/pr_draft_preparation.js';
import {
  formatPrFixSourceKey,
  getRecordedPrFeedback,
  getUnresolvedPrFixThreadStates,
  isPrFeedbackHandled,
  listOpenPrDecisions,
  listPrFixItems,
  type PrFixOutcome,
} from '$tim/db/pr_fix_item.js';
import {
  createPrReviewGuideRun,
  failUnfinishedReviewParts,
  getActiveReviewParts,
  getExistingReviewParts,
  getPrReviewGuideRunByLaunch,
  getLatestReviewRun,
  type ReviewPartsQueryOptions,
} from '$tim/db/pr_review_guide_run.js';
import { enrollPrShepherd, getPrShepherd } from '$tim/db/pr_shepherd.js';
import { getPrStatusByUrl, type PrStatusDetail, type PrStatusRow } from '$tim/db/pr_status.js';
import { readLatestProofRun } from '$tim/db/proof_run.js';
import { planRowToSchemaInput } from '$tim/plans_db.js';
import { findPlanPrStack } from '$tim/proof/push_target.js';
import type { ProofResultSummary } from '$tim/proof/summary.js';
import { isProcessAlive as defaultIsProcessAlive } from '$tim/db/workspace_lock.js';
import { findOpenStackForPr, getStackPathToPr } from '$tim/shepherd_bot/stack.js';

import type { ActionLaunchSpec, PlanAction, PrAction } from '$tim/launch/action_spec.js';
import type { ActionConfig } from '$tim/launch/action_config.js';
import type { SpawnTargetProcessResult } from '$tim/launch/spawn_process.js';
import { getProjectById } from '$tim/db/project.js';
import { getProjectHostPolicy } from '$tim/projects/host_policy.js';

import { loadHostActionConfig } from './action_config.js';
import { selectDraftStepHost, type DraftStepHost } from './draft_step_host.js';
import { LaunchHostError, selectLaunchHost, type SelectedLaunchHost } from './launch_host.js';
import {
  hasLaunchReservation,
  refreshLaunchLocks,
  releaseLaunch,
  reserveLaunch,
  runReservedLaunch,
} from './launch_lock.js';
import { getProjectIdsForPrUrls } from './pr_event_utils.js';
import { loadProofStatus } from './proof_currency.js';
import {
  getAutomaticReviewParts,
  startMissingReviewParts,
} from './review_guide_comment_trigger.js';
import type { RemoteLaunchResult } from './remote_launch.js';
import type { RunnerHub } from './runner_hub.js';
import { getRemoteLaunchClient, getRunnerHub } from './session_context.js';
import type { SessionManager } from './session_manager.js';
import { isStackBusy, stackUrlsForPr } from './stack_sessions.js';
import { startReservedLaunch } from './start_launch.js';
import { isProofConfigured } from '#lib/utils/proof_eligibility.js';

const TICK_INTERVAL_MS = 15_000;
const INITIAL_DELAY_MS = 10_000;
/** The review starts at most this many times in one preparation. */
const MAX_REVIEW_ATTEMPTS = 2;
/** A started fix session or proof run must record its job within this time. */
const FIX_JOB_TIMEOUT_MS = 5 * 60 * 1000;

export type DraftPreparationSessionManager = Pick<
  SessionManager,
  | 'hasActiveSessionForPr'
  | 'emitPrUpdate'
  | 'hasPrUpdateListeners'
  | 'emitInboxUpdate'
  | 'hasInboxUpdateListeners'
>;

/**
 * True when a preparation can run for the project on the policy host. This does not wait for a
 * remote host: without a known config, the answer is true and the preparation checks it later.
 */
export async function projectSupportsManualDraftPreparation(
  db: Database,
  projectId: number
): Promise<boolean> {
  let host: SelectedLaunchHost;
  try {
    host = selectLaunchHost(db, currentRunnerHub(), { projectId });
  } catch (err) {
    if (!(err instanceof LaunchHostError)) throw err;
    // An offline host can come back.
    return err.code === 'host_offline';
  }
  if (host.kind === 'server') {
    const config = await loadEffectiveConfig(undefined, { cwd: host.path, quiet: true });
    return config.developmentWorkflow !== 'squash-rebase';
  }
  const client = getRemoteLaunchClient();
  const request = {
    repositoryId: getProjectById(db, projectId)!.repository_id,
    target: { path: host.path, projectKind: host.projectKind },
  };
  const cached = client?.getCachedActionConfig(host.host!.host_id, request);
  if (!cached) {
    void client?.requestActionConfig(host.host!.host_id, request);
    return true;
  }
  return cached.developmentWorkflow !== 'squash-rebase';
}

function currentRunnerHub(): RunnerHub | null {
  try {
    return getRunnerHub();
  } catch {
    return null;
  }
}

export interface DraftPreparationRunnerOptions {
  getSessionManager?: () => DraftPreparationSessionManager | null;
  startReviewParts?: typeof startMissingReviewParts;
  /** Replaces the fix session of the server host. */
  startFix?: (prUrl: string, cwd: string, requestId: string) => Promise<SpawnTargetProcessResult>;
  /** Replaces `tim proof --fix --max-fix-rounds 1` of the server host. */
  startProof?: (
    planId: number,
    cwd: string,
    requestId: string
  ) => Promise<SpawnTargetProcessResult>;
  /**
   * The newest proof result of the plan with the manual checks of the user, and its currency for
   * the head of the PR. Null when the plan has no readable result.
   */
  loadProofStatus?: (planUuid: string, prUrl: string) => Promise<ProofResultSummary | null>;
  /** Get the PR with its review threads from GitHub and store it in the DB. */
  refreshPr?: (prUrl: string) => Promise<void>;
  loadConfig?: (
    workspacePath: string
  ) => Promise<Pick<TimConfig, 'githubWebhooks' | 'proofGeneration'>>;
  getWorkspacePath?: (projectId: number) => string | null;
  isProcessAlive?: (pid: number) => boolean;
  now?: () => Date;
  intervalMs?: number;
  initialDelayMs?: number;
}

// ---------------------------------------------------------------------------
// Decisions

function isOpenListedDraft(db: Database, status: PrStatusRow): boolean {
  const removedAt = getPrShepherd(db, status.id)?.removed_at ?? null;
  return status.state === 'open' && status.draft !== 0 && removedAt === null;
}

/**
 * True when a fix session has something to do after the review: an unresolved thread that does
 * not wait for the user, or issues in the body of the automatic review. Conversation comments
 * do not count, because an informational comment never gets a record.
 */
export function hasReviewFeedback(
  db: Database,
  detail: Pick<PrStatusDetail, 'status' | 'reviews' | 'reviewThreads'>
): boolean {
  if (getUnresolvedPrFixThreadStates(db, detail).some((thread) => !thread.held)) {
    return true;
  }
  const recorded = getRecordedPrFeedback(db, detail.status.pr_url);
  return detail.reviews.some((review) => {
    if (!review.body?.includes(AUTO_REVIEW_MARKER) || isAutoReviewBodyWithoutIssues(review.body)) {
      return false;
    }
    const record = review.submitted_at
      ? recorded.get(
          formatPrFixSourceKey({
            kind: 'review',
            author: review.author,
            submittedAt: review.submitted_at,
          })
        )
      : undefined;
    return !isPrFeedbackHandled(record, review.submitted_at);
  });
}

/**
 * True when the other PRs of the batch permit a fix session for this PR. A fix rewrites the
 * branches above it. Thus all reviews must end first, and the sessions run one at a time, from
 * the PR nearest to the trunk to the tip. A failed PR does not stop the PRs above it.
 */
export function isFixTurn(
  preparation: PrDraftPreparationRow,
  batch: readonly PrDraftPreparationRow[],
  prStatusIdsBelow: ReadonlySet<number>
): boolean {
  return batch
    .filter((other) => other.pr_status_id !== preparation.pr_status_id)
    .every((other) => {
      switch (other.state) {
        case 'requested':
        case 'reviewing':
          return false;
        case 'fixing':
          return other.fix_started_at === null && !prStatusIdsBelow.has(other.pr_status_id);
        case 'proving':
          // A proof step that waits also waits for this PR. A running one can push a fix.
          return other.proof_started_at === null;
        case 'prepared':
        case 'failed':
        case 'ended':
          return true;
        default: {
          const unknownState: never = other.state;
          throw new Error(`Unknown draft preparation state: ${String(unknownState)}`);
        }
      }
    });
}

/** For a step from an older version, which the server ran and which has no launch ID. */
function isServerJob(job: JobRow): boolean {
  return job.host_id === null;
}

/**
 * The inbox text for the result of a preparation. The error is null when the PR is prepared.
 * `proofFailures` is the number of open proof failures after the proof step.
 */
function describeResult(
  db: Database,
  preparation: PrDraftPreparationRow,
  error: string | null,
  proofFailures = 0
): string {
  const openCount = listOpenPrDecisions(db, preparation.pr_url).length;
  const decisions = `${openCount} ${openCount === 1 ? 'needs' : 'need'} your decision`;
  if (error !== null) {
    return `Preparation failed: ${error}` + (openCount > 0 ? `\nReview items: ${decisions}.` : '');
  }
  // An earlier session can have recorded items of the same PR.
  const items = listPrFixItems(db, preparation.pr_url).filter(
    (item) => item.updated_at >= preparation.agent_ended_at
  );
  const count = (outcome: PrFixOutcome): number =>
    items.filter((item) => item.outcome === outcome).length;
  // The inbox page cuts long text, so the proof failures and the decisions are first.
  const prepared = `Prepared: ${decisions}, ${count('fixed')} fixed, ${count('declined')} declined.`;
  return proofFailures > 0
    ? `Proof failed: ${proofFailures} ${proofFailures === 1 ? 'failure remains' : 'failures remain'}. ${prepared}`
    : prepared;
}

// ---------------------------------------------------------------------------
// Runner

/** The host of a step, with the values of its config that decide the step. */
interface Step {
  host: SelectedLaunchHost;
  reviewGuideComments: boolean;
  proofConfigured: boolean;
}

/** What a started fix session or proof run does now. */
type StepState =
  | { kind: 'wait' }
  /** No host started it, for example because the user cleared an unknown launch. */
  | { kind: 'not_started' }
  | { kind: 'lost' }
  | { kind: 'job'; job: JobRow };

/**
 * Prepares the draft PRs that `tim agent` runs requested: one review, and then one unattended
 * fix session. CI has no effect. All of its state is in the DB, so it can stop and start again
 * at any time.
 */
export class DraftPreparationRunner {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private kicked = false;

  constructor(
    private readonly db: Database,
    private readonly options: DraftPreparationRunnerOptions = {}
  ) {}

  start(): void {
    this.stopped = false;
    this.schedule(this.options.initialDelayMs ?? INITIAL_DELAY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Run a tick soon, for example after the user retried a preparation. */
  kick(): void {
    if (this.running) {
      this.kicked = true;
    } else {
      this.schedule(0);
    }
  }

  private schedule(delayMs: number): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => {
        const delay = this.kicked ? 0 : (this.options.intervalMs ?? TICK_INTERVAL_MS);
        this.kicked = false;
        this.schedule(delay);
      });
    }, delayMs);
    this.timer.unref?.();
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private reviewQueryOptions(): ReviewPartsQueryOptions {
    return { now: this.now(), isProcessAlive: this.options.isProcessAlive };
  }

  private selectHost(preparation: PrDraftPreparationRow): DraftStepHost {
    const hub = currentRunnerHub();
    const origin = preparation.host_id;
    const override = this.options.getWorkspacePath;
    // Tests replace the location of the server checkout.
    if (
      override &&
      (origin === null || getHost(this.db, origin)?.kind !== 'runner') &&
      getProjectHostPolicy(this.db, preparation.project_id).mode === 'any'
    ) {
      const path = override(preparation.project_id);
      return path
        ? {
            ready: true,
            hostName: 'server',
            host: { host: null, kind: 'server', path, projectKind: 'repository' },
          }
        : { ready: false, hostName: 'server', reason: 'The project is not on the server.' };
    }
    return selectDraftStepHost(this.db, hub, preparation.project_id, origin);
  }

  /**
   * The host and config of the next step, or null when the preparation must wait. The row keeps
   * the reason.
   */
  private async nextStep(preparation: PrDraftPreparationRow): Promise<Step | null> {
    const selected = this.selectHost(preparation);
    if (!selected.ready) {
      this.setWaitReason(preparation, `Waits: ${selected.reason}`);
      return null;
    }
    const { host } = selected;
    let step: Step;
    try {
      if (host.kind === 'server') {
        const config = await (
          this.options.loadConfig ??
          ((workspacePath) => loadEffectiveConfig(undefined, { cwd: workspacePath, quiet: true }))
        )(host.path);
        step = {
          host,
          reviewGuideComments: config.githubWebhooks?.reviewGuideComments === true,
          proofConfigured: isProofConfigured(config),
        };
      } else {
        const config: ActionConfig = await loadHostActionConfig(
          this.db,
          getRemoteLaunchClient(),
          preparation.project_id,
          host
        );
        step = {
          host,
          reviewGuideComments: config.reviewGuideComments,
          proofConfigured: config.proofConfigured,
        };
      }
    } catch (err) {
      this.setWaitReason(
        preparation,
        `Waits for the settings of host ${selected.hostName}: ${(err as Error).message}`
      );
      return null;
    }
    this.setWaitReason(preparation, null);
    return step;
  }

  private setWaitReason(preparation: PrDraftPreparationRow, reason: string | null): void {
    if (getPrDraftPreparation(this.db, preparation.pr_status_id)?.wait_reason !== reason) {
      this.update(preparation, { wait_reason: reason });
      if (reason !== null) console.info(`[draft_preparation] ${preparation.pr_url}: ${reason}`);
    }
  }

  /** True for a runner host that can come back with the result of its step. */
  private isHostAway(hostId: string | null): boolean {
    const host = hostId ? getHost(this.db, hostId) : null;
    return (
      host?.kind === 'runner' && !host.revoked_at && !currentRunnerHub()?.isOnline(host.host_id)
    );
  }

  private runnerHostId(host: SelectedLaunchHost): string | null {
    return host.kind === 'runner' ? host.host!.host_id : null;
  }

  /** The reservation of a step of a PR, or null when something else uses the PR. */
  private reserveStep(
    command: string,
    prUrl: string,
    host: SelectedLaunchHost,
    sessionManager: DraftPreparationSessionManager | null
  ): string | null {
    const reservation = reserveLaunch(this.db, {
      command,
      prUrls: [prUrl],
      sessionManager,
      ...(host.kind === 'runner'
        ? { host: { hostId: host.host!.host_id, name: host.host!.name, kind: 'runner' } }
        : {}),
    });
    return reservation.ok ? reservation.reservation.requestId : null;
  }

  private buildSpec(
    preparation: PrDraftPreparationRow,
    host: SelectedLaunchHost,
    requestId: string,
    action: { pr: PrAction } | { plan: PlanAction; planId: number; planUuid: string }
  ): ActionLaunchSpec {
    const base = {
      requestId,
      repositoryId: getProjectById(this.db, preparation.project_id)!.repository_id,
      target: { path: host.path, projectKind: host.projectKind },
    };
    return 'pr' in action
      ? {
          ...base,
          kind: 'pr-action',
          prUrl: preparation.pr_url,
          prNumber: getPrStatusByUrl(this.db, preparation.pr_url)!.status.pr_number,
          action: action.pr,
        }
      : {
          ...base,
          kind: 'plan-action',
          planId: action.planId,
          planUuid: action.planUuid,
          action: action.plan,
        };
  }

  /**
   * Start the process of a reserved step. `startOnServer` replaces the process of the server host.
   * Returns the result of the host.
   */
  private async launch(
    host: SelectedLaunchHost,
    spec: ActionLaunchSpec,
    startOnServer?: () => Promise<SpawnTargetProcessResult>
  ): Promise<RemoteLaunchResult> {
    try {
      if (host.kind === 'server' && startOnServer) {
        const result = await runReservedLaunch(spec.requestId, startOnServer);
        return result.success ? { ok: true } : { ok: false, error: result.error };
      }
      return await startReservedLaunch(this.db, host, spec, {
        onLateResult: (hostId, requestId, result) =>
          this.handleLaunchResult(hostId, requestId, result),
      });
    } catch (err) {
      releaseLaunch(spec.requestId);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Apply the result of a step on a runner host, also a late one or one that the host sends again
   * after a restart of the server.
   */
  handleLaunchResult(hostId: string, requestId: string, result: RemoteLaunchResult): void {
    const preparation = listActivePrDraftPreparations(this.db).find(
      (row) => row.launch_request_id === requestId && row.step_host_id === hostId
    );
    if (!preparation) return;
    // The host did not answer, so the process may run.
    if (!result.ok && (result.timedOut || result.hostRemoved)) return;
    if (result.ok) {
      this.update(preparation, { step_confirmed_at: this.now().toISOString() });
    } else if (preparation.state === 'reviewing') {
      const run = getPrReviewGuideRunByLaunch(this.db, requestId);
      if (run) failUnfinishedReviewParts(this.db, run.id, result.error);
    } else if (preparation.state === 'fixing' || preparation.state === 'proving') {
      this.fail(preparation, result.error);
    }
  }

  private async refreshPr(prUrl: string): Promise<void> {
    if (this.options.refreshPr) {
      await this.options.refreshPr(prUrl);
    } else {
      await refreshPrStatus(this.db, prUrl);
    }
  }

  private update(preparation: PrDraftPreparationRow, patch: PrDraftPreparationPatch): void {
    updatePrDraftPreparation(this.db, preparation.pr_status_id, patch);
    const sessionManager = this.options.getSessionManager?.() ?? null;
    if (sessionManager?.hasPrUpdateListeners()) {
      const urls = [preparation.pr_url];
      sessionManager.emitPrUpdate(urls, getProjectIdsForPrUrls(this.db, urls));
    }
  }

  private fail(
    preparation: PrDraftPreparationRow,
    error: string,
    patch: PrDraftPreparationPatch = {}
  ): void {
    console.warn(`[draft_preparation] ${preparation.pr_url} failed: ${error}`);
    this.finish(preparation, { ...patch, state: 'failed', error });
  }

  private markPrepared(preparation: PrDraftPreparationRow, proofFailures = 0): void {
    this.finish(
      preparation,
      { state: 'prepared', error: null, prepared_at: this.now().toISOString() },
      proofFailures
    );
  }

  /** Store the result together with its inbox item, so that each result gets one item. */
  private finish(
    preparation: PrDraftPreparationRow,
    patch: PrDraftPreparationPatch & { error: string | null },
    proofFailures = 0
  ): void {
    const { status } = getPrStatusByUrl(this.db, preparation.pr_url)!;
    this.db
      .transaction((): void => {
        this.update(preparation, patch);
        const summary = describeResult(this.db, preparation, patch.error, proofFailures);
        recordPrEvent(
          this.db,
          {
            projectId: preparation.project_id,
            prUrl: preparation.pr_url,
            prNumber: status.pr_number,
            repo: `${status.owner}/${status.repo}`,
            title: status.title,
          },
          {
            key: `draft_prepared:${status.head_sha}:${summary}`,
            category: 'inboxItems',
            status: summary,
          }
        );
        upsertInboxItem(this.db, {
          projectId: preparation.project_id,
          kind: 'pr_draft_prepared',
          prUrl: preparation.pr_url,
          prNumber: status.pr_number,
          repo: `${status.owner}/${status.repo}`,
          prTitle: status.title,
          actor: 'tim',
          summary,
        });
      })
      .immediate();
    const sessionManager = this.options.getSessionManager?.() ?? null;
    if (sessionManager?.hasInboxUpdateListeners()) {
      sessionManager.emitInboxUpdate([preparation.project_id]);
    }
  }

  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      recordPrDraftPreparationTimes(this.db, this.now());
      // End all of them first, because the state of a PR decides if the PRs above it can go on.
      for (const preparation of listActivePrDraftPreparations(this.db)) {
        this.endWhenDone(preparation);
      }
      for (const { pr_status_id, pr_url } of listActivePrDraftPreparations(this.db)) {
        if (this.stopped) {
          return;
        }
        try {
          await this.advance(pr_status_id);
        } catch (err) {
          console.warn(`[draft_preparation] Failed to advance ${pr_url}; trying again later`, err);
        }
      }
    } catch (err) {
      console.warn('[draft_preparation] Tick failed', err);
    } finally {
      this.running = false;
    }
  }

  /**
   * End the preparation when the PR became ready, merged, or closed, or when the user removed it
   * from the shepherd list. A session that runs is not stopped. Returns true when it ended.
   */
  private endWhenDone(preparation: PrDraftPreparationRow): boolean {
    const status = getPrStatusByUrl(this.db, preparation.pr_url)?.status;
    if (!status || isOpenListedDraft(this.db, status)) {
      return false;
    }
    this.update(preparation, { state: 'ended' });
    return true;
  }

  private async advance(prStatusId: number): Promise<void> {
    // Read the row again, because earlier preparations of this tick can take some time.
    const preparation = getPrDraftPreparation(this.db, prStatusId);
    if (!preparation || this.endWhenDone(preparation)) {
      return;
    }
    switch (preparation.state) {
      case 'requested': {
        const step = await this.nextStep(preparation);
        if (!step) return;
        enrollPrShepherd(this.db, prStatusId, 'auto');
        await this.startReview(preparation, step);
        return;
      }
      case 'reviewing':
        await this.followReview(preparation);
        return;
      case 'fixing':
        if (preparation.fix_started_at === null) {
          await this.startFixWhenPossible(preparation);
        } else {
          await this.followFix(preparation, preparation.fix_started_at);
        }
        return;
      case 'proving':
        if (preparation.proof_started_at === null) {
          await this.startProofWhenPossible(preparation);
        } else {
          await this.followProof(preparation, preparation.proof_started_at);
        }
        return;
      case 'prepared':
      case 'failed':
      case 'ended':
        return;
      default: {
        const unknownState: never = preparation.state;
        throw new Error(`Unknown draft preparation state: ${String(unknownState)}`);
      }
    }
  }

  /** Start the parts that do not exist. A review that another process runs is no attempt. */
  private async startReview(preparation: PrDraftPreparationRow, step: Step): Promise<void> {
    const { guide } = getAutomaticReviewParts(this.db, preparation.project_id, {
      githubWebhooks: { reviewGuideComments: step.reviewGuideComments },
    });
    const existing = getExistingReviewParts(this.db, preparation.pr_url, this.reviewQueryOptions());
    const status = getPrStatusByUrl(this.db, preparation.pr_url)!.status;
    const attempts = preparation.review_attempts + (existing.review ? 0 : 1);

    if (step.host.kind === 'server') {
      // Store the attempt before the start, so that a restart of the server does not repeat it.
      this.update(preparation, {
        state: 'reviewing',
        review_attempts: attempts,
        step_host_id: this.runnerHostId(step.host),
        launch_request_id: null,
        step_confirmed_at: null,
      });
      // The run row has the error when the start fails. The next tick handles it.
      await (this.options.startReviewParts ?? startMissingReviewParts)(
        this.db,
        { prUrl: preparation.pr_url, prNumber: status.pr_number },
        step.host.path,
        { guide, review: true }
      );
      return;
    }

    const parts = { guide: guide && !existing.guide, review: !existing.review };
    if (!parts.guide && !parts.review) {
      this.update(preparation, { state: 'reviewing', launch_request_id: null });
      return;
    }
    await refreshLaunchLocks(this.db, { prUrls: [preparation.pr_url] });
    const sessionManager = this.options.getSessionManager?.() ?? null;
    const requestId = this.reserveStep(
      'draft-review',
      preparation.pr_url,
      step.host,
      sessionManager
    );
    if (!requestId) return;

    const hostId = step.host.host!.host_id;
    const run = createPrReviewGuideRun(this.db, {
      prUrl: preparation.pr_url,
      guideStatus: parts.guide ? 'queued' : null,
      reviewStatus: parts.review ? 'queued' : null,
      remote: { hostId, launchRequestId: requestId },
    });
    this.update(preparation, {
      state: 'reviewing',
      review_attempts: attempts,
      step_host_id: hostId,
      launch_request_id: requestId,
      step_confirmed_at: null,
    });
    const result = await this.launch(
      step.host,
      this.buildSpec(preparation, step.host, requestId, {
        pr: { type: 'draft-review', ...parts },
      })
    );
    if (result.ok) {
      this.update(preparation, { step_confirmed_at: this.now().toISOString() });
    } else if (!result.timedOut && !result.hostRemoved) {
      failUnfinishedReviewParts(this.db, run.id, result.error);
    }
  }

  /**
   * A review launch that no host confirmed, and that nothing keeps or shows, did not start. This
   * occurs when the user cleared an unknown launch. It is not an attempt.
   */
  private forgetUnstartedReview(preparation: PrDraftPreparationRow, requestId: string): boolean {
    const sessionManager = this.options.getSessionManager?.() ?? null;
    if (
      preparation.step_confirmed_at !== null ||
      listJobsForLaunch(this.db, requestId).length > 0 ||
      hasLaunchReservation(this.db, requestId) ||
      sessionManager?.hasActiveSessionForPr(preparation.pr_url, 'draft-review').active === true
    ) {
      return false;
    }
    const run = getPrReviewGuideRunByLaunch(this.db, requestId);
    const unfinished = [run?.guide_status, run?.review_status].some(
      (status) => status === 'queued' || status === 'running'
    );
    if (!run || !unfinished) return false;
    failUnfinishedReviewParts(this.db, run.id, 'The review run did not start.');
    this.update(preparation, {
      review_attempts: preparation.review_attempts - 1,
      launch_request_id: null,
    });
    return true;
  }

  private async followReview(row: PrDraftPreparationRow): Promise<void> {
    let preparation = row;
    const prUrl = preparation.pr_url;
    const requestId = preparation.launch_request_id;
    // A host that is not connected keeps its run.
    if (requestId && this.isHostAway(preparation.step_host_id)) {
      const name = getHost(this.db, preparation.step_host_id!)!.name;
      this.setWaitReason(preparation, `Waits: Host ${name} is offline.`);
      return;
    }
    this.setWaitReason(preparation, null);
    if (requestId && this.forgetUnstartedReview(preparation, requestId)) {
      preparation = getPrDraftPreparation(this.db, preparation.pr_status_id)!;
    }
    const active = getActiveReviewParts(this.db, prUrl, this.reviewQueryOptions());
    if (active.guide || active.review) {
      return;
    }

    if (!getExistingReviewParts(this.db, prUrl, this.reviewQueryOptions()).review) {
      const attempts = preparation.review_attempts;
      if (attempts < MAX_REVIEW_ATTEMPTS) {
        const step = await this.nextStep(preparation);
        if (step) await this.startReview({ ...preparation, review_attempts: attempts }, step);
      } else {
        this.fail(
          preparation,
          getLatestReviewRun(this.db, prUrl)?.error ??
            'The review process stopped before it posted the review'
        );
      }
      return;
    }

    await this.refreshPr(prUrl);
    if (this.endWhenDone(preparation)) {
      return;
    }
    const detail = getPrStatusByUrl(this.db, prUrl, { includeReviewThreads: true })!;
    if (hasReviewFeedback(this.db, detail)) {
      this.update(preparation, { state: 'fixing' });
    } else {
      await this.markFixDone(preparation);
    }
  }

  private async startFixWhenPossible(preparation: PrDraftPreparationRow): Promise<void> {
    const prUrl = preparation.pr_url;

    // The base branches can change, so calculate the order again for each start.
    const { status } = getPrStatusByUrl(this.db, prUrl)!;
    const below = getStackPathToPr(findOpenStackForPr(this.db, status), status.pr_number)
      .map((pr) => pr.status.id)
      .filter((id) => id !== status.id);
    const batch = listPrDraftPreparationsByBatch(this.db, preparation.batch_id);
    if (!isFixTurn(preparation, batch, new Set(below))) {
      return;
    }

    const step = await this.nextStep(preparation);
    if (!step) return;
    await refreshLaunchLocks(this.db, { prUrls: [prUrl] });
    // No await between the busy check and the reservation: the shepherd bot uses the same one.
    const sessionManager = this.options.getSessionManager?.() ?? null;
    if (isStackBusy(stackUrlsForPr(this.db, status), sessionManager, this.db)) {
      return;
    }
    const requestId = this.reserveStep('pr-fix', prUrl, step.host, sessionManager);
    if (!requestId) return;

    this.update(preparation, {
      fix_started_at: this.now().toISOString(),
      step_host_id: this.runnerHostId(step.host),
      launch_request_id: requestId,
      step_confirmed_at: null,
    });
    const startFix = this.options.startFix;
    const result = await this.launch(
      step.host,
      this.buildSpec(preparation, step.host, requestId, {
        pr: { type: 'pr-fix', unattended: true },
      }),
      startFix && (() => startFix(prUrl, step.host.path, requestId))
    );
    this.applyStartResult(preparation, result);
  }

  private applyStartResult(preparation: PrDraftPreparationRow, result: RemoteLaunchResult): void {
    if (result.ok) {
      this.update(preparation, { step_confirmed_at: this.now().toISOString() });
    } else if (!result.timedOut && !result.hostRemoved) {
      this.fail(preparation, result.error);
    }
  }

  /**
   * The state of a started step. The job is found by the launch ID and the host of the step, so an
   * unrelated job of the same PR has no effect.
   */
  private followStep(
    preparation: PrDraftPreparationRow,
    jobType: string,
    hasSession: () => boolean
  ): StepState {
    const requestId = preparation.launch_request_id!;
    const hostId = preparation.step_host_id;
    const host = hostId ? getHost(this.db, hostId) : null;
    const jobHostId = host?.kind === 'server' ? null : hostId;
    const jobs = listJobsForLaunch(this.db, requestId).filter(
      (job) => job.job_type === jobType && job.host_id === jobHostId
    );
    const job = this.findJob(jobs);
    if (job) return { kind: 'job', job };

    const away = this.isHostAway(hostId);
    if (preparation.step_confirmed_at === null) {
      // The launch request is open, or its result is unknown.
      return hasLaunchReservation(this.db, requestId) || away || hasSession()
        ? { kind: 'wait' }
        : { kind: 'not_started' };
    }
    if (away || hasSession()) {
      // The time limit starts again when the host is back and shows nothing.
      this.update(preparation, { step_confirmed_at: this.now().toISOString() });
      return { kind: 'wait' };
    }
    return this.now().getTime() - Date.parse(preparation.step_confirmed_at) >= FIX_JOB_TIMEOUT_MS
      ? { kind: 'lost' }
      : { kind: 'wait' };
  }

  private async followFix(preparation: PrDraftPreparationRow, startedAt: string): Promise<void> {
    let job: JobRow | null;
    if (preparation.launch_request_id === null) {
      job = this.findFixJob(preparation.pr_url, startedAt);
      if (!job) {
        if (this.now().getTime() - Date.parse(startedAt) >= FIX_JOB_TIMEOUT_MS) {
          this.fail(preparation, 'The fix session did not start');
        }
        return;
      }
    } else {
      const sessionManager = this.options.getSessionManager?.() ?? null;
      const state = this.followStep(
        preparation,
        'pr-fix',
        () => sessionManager?.hasActiveSessionForPr(preparation.pr_url, 'pr-fix').active === true
      );
      if (state.kind === 'not_started') {
        this.update(preparation, { fix_started_at: null, launch_request_id: null });
      } else if (state.kind === 'lost') {
        this.fail(preparation, 'The fix session did not start');
      }
      if (state.kind !== 'job') return;
      job = state.job;
    }
    if (job.status === 'running') {
      return;
    }

    // The session also pushed the branches above the PR.
    const { status } = getPrStatusByUrl(this.db, preparation.pr_url)!;
    for (const prUrl of stackUrlsForPr(this.db, status)) {
      await this.refreshPr(prUrl);
    }
    if (this.endWhenDone(preparation)) {
      return;
    }
    if (job.status === 'completed') {
      await this.markFixDone(preparation);
    } else {
      this.fail(preparation, 'The fix session failed or stopped before it finished');
    }
  }

  /**
   * The review and the fix session of the PR are done. The tip PR of the batch then goes to the
   * proof step when the plan has a proof result and the project has proof configured.
   */
  private async markFixDone(preparation: PrDraftPreparationRow): Promise<void> {
    if (this.needsProofResult(preparation)) {
      const step = await this.nextStep(preparation);
      // Without the config of the host, the next tick tries again.
      if (!step) return;
      if (step.proofConfigured) {
        this.update(preparation, { state: 'proving', proof_started_at: null });
        return;
      }
    }
    this.markPrepared(preparation);
  }

  private needsProofResult(preparation: PrDraftPreparationRow): boolean {
    if (!preparation.plan_uuid) {
      return false;
    }
    const read = readLatestProofRun(this.db, preparation.plan_uuid);
    const plan = getPlanByUuid(this.db, preparation.plan_uuid);
    if (!read || !plan) {
      return false;
    }
    // Only the tip PR has the complete feature. A split keeps the plan branch on the tip.
    const stack = findPlanPrStack(this.db, planRowToSchemaInput(plan, [], [], []));
    return stack?.tip.id === preparation.pr_status_id;
  }

  /**
   * Wait for the other PRs of the batch. Then the PR is prepared when the result is current for
   * the PR head, and otherwise proof runs again with at most one fix session.
   */
  private async startProofWhenPossible(preparation: PrDraftPreparationRow): Promise<void> {
    const prUrl = preparation.pr_url;
    const batch = listPrDraftPreparationsByBatch(this.db, preparation.batch_id);
    const othersDone = batch
      .filter((other) => other.pr_status_id !== preparation.pr_status_id)
      .every((other) => ['prepared', 'failed', 'ended'].includes(other.state));
    const sessionManager = this.options.getSessionManager?.() ?? null;
    const { status } = getPrStatusByUrl(this.db, prUrl)!;
    if (!othersDone || isStackBusy(stackUrlsForPr(this.db, status), sessionManager, this.db)) {
      return;
    }
    const plan = preparation.plan_uuid ? getPlanByUuid(this.db, preparation.plan_uuid) : null;
    if (!plan) {
      this.fail(preparation, 'The plan does not exist', {
        proof_started_at: this.now().toISOString(),
      });
      return;
    }
    if (this.isProofJobRunning(plan.uuid)) {
      // A proof run that the user started. The next tick compares its result.
      return;
    }

    // A fix session of this batch can have pushed the branch.
    await this.refreshPr(prUrl);
    if (this.endWhenDone(preparation)) {
      return;
    }
    const summary = await this.loadProofStatus(plan.uuid, prUrl);
    if (!summary) {
      this.markPrepared(preparation);
      return;
    }
    if (summary.currency?.state === 'current') {
      this.markPrepared(preparation, summary.openFailures);
      return;
    }

    const step = await this.nextStep(preparation);
    if (!step) return;
    await refreshLaunchLocks(this.db, { prUrls: [prUrl] });
    // No await between the busy check and the reservation: the shepherd bot uses the same one.
    if (isStackBusy(stackUrlsForPr(this.db, status), sessionManager, this.db)) {
      return;
    }
    const requestId = this.reserveStep('proof', prUrl, step.host, sessionManager);
    if (!requestId) return;

    this.update(preparation, {
      proof_started_at: this.now().toISOString(),
      step_host_id: this.runnerHostId(step.host),
      launch_request_id: requestId,
      step_confirmed_at: null,
    });
    const startProof = this.options.startProof;
    const result = await this.launch(
      step.host,
      this.buildSpec(preparation, step.host, requestId, {
        plan: { type: 'draft-preparation-proof' },
        planId: plan.plan_id,
        planUuid: plan.uuid,
      }),
      startProof && (() => startProof(plan.plan_id, step.host.path, requestId))
    );
    this.applyStartResult(preparation, result);
  }

  private async followProof(preparation: PrDraftPreparationRow, startedAt: string): Promise<void> {
    const planUuid = preparation.plan_uuid!;
    let job: JobRow | null;
    if (preparation.launch_request_id === null) {
      job = this.findJob(
        listJobsForPlan(this.db, planUuid, 'proof', startedAt).filter(isServerJob)
      );
      if (!job) {
        if (this.now().getTime() - Date.parse(startedAt) >= FIX_JOB_TIMEOUT_MS) {
          this.fail(preparation, 'The proof run did not start');
        }
        return;
      }
    } else {
      const sessionManager = this.options.getSessionManager?.() ?? null;
      const state = this.followStep(
        preparation,
        'proof',
        () => sessionManager?.hasActiveSessionForPr(preparation.pr_url, 'proof').active === true
      );
      if (state.kind === 'not_started') {
        this.update(preparation, { proof_started_at: null, launch_request_id: null });
      } else if (state.kind === 'lost') {
        this.fail(preparation, 'The proof run did not start');
      }
      if (state.kind !== 'job') return;
      job = state.job;
    }
    if (job.status === 'running') {
      return;
    }

    // A fix session of the proof run can change a lower branch of the stack.
    const { status } = getPrStatusByUrl(this.db, preparation.pr_url)!;
    for (const prUrl of stackUrlsForPr(this.db, status)) {
      await this.refreshPr(prUrl);
    }
    if (this.endWhenDone(preparation)) {
      return;
    }
    if (job.status === 'completed') {
      const summary = await this.loadProofStatus(planUuid, preparation.pr_url);
      this.markPrepared(preparation, summary?.openFailures ?? 0);
    } else {
      this.fail(preparation, 'The proof run failed or stopped before it finished');
    }
  }

  private async loadProofStatus(
    planUuid: string,
    prUrl: string
  ): Promise<ProofResultSummary | null> {
    return this.options.loadProofStatus
      ? await this.options.loadProofStatus(planUuid, prUrl)
      : await loadProofStatus(this.db, { planUuid, prUrl });
  }

  private isProofJobRunning(planUuid: string): boolean {
    const running = listJobsForPlan(this.db, planUuid, 'proof', '').filter(
      (job) => job.status === 'running'
    );
    return running.some((job) => this.findJob([job])?.status === 'running');
  }

  /**
   * The job of the fix session that this runner started. A job whose process is gone has the
   * status `failed` here. This does not change the job table, because the shepherd bot must find
   * the dead job itself to wake the bot.
   */
  private findFixJob(prUrl: string, startedAt: string): JobRow | null {
    // Both times are UTC ISO strings with milliseconds.
    return this.findJob(
      listJobsForPrUrls(this.db, [prUrl], startedAt, 100).filter(
        (row) => row.job_type === 'pr-fix' && isServerJob(row)
      )
    );
  }

  /**
   * The oldest of the jobs, newest first, is the started one. A dead process gives `failed`. The
   * process of a remote job cannot be checked here, so its recorded status counts.
   */
  private findJob(jobs: readonly JobRow[]): JobRow | null {
    const job = jobs.at(-1);
    if (!job) {
      return null;
    }
    const isAlive = this.options.isProcessAlive ?? defaultIsProcessAlive;
    if (job.status !== 'running' || job.pid === null || isAlive(job.pid)) {
      return job;
    }
    // The process can record its result between the query and the check.
    const latest = getJobById(this.db, job.id) ?? job;
    return latest.status === 'running' ? { ...latest, status: 'failed' } : latest;
  }
}

// ---------------------------------------------------------------------------
// User operations

export type RetryDraftPreparationResult =
  | { success: true; state: PrDraftPreparationState }
  | { success: false; error: string };

/**
 * Continue a failed preparation: with the proof step when it failed there, with the fix session
 * when the review is posted, and otherwise with the review. Call `DraftPreparationRunner.kick()`
 * after it.
 */
export function retryDraftPreparation(
  db: Database,
  prStatusId: number,
  options: ReviewPartsQueryOptions = {}
): RetryDraftPreparationResult {
  const preparation = getPrDraftPreparation(db, prStatusId);
  if (preparation?.state !== 'failed') {
    return { success: false, error: 'The PR has no failed draft preparation' };
  }
  const status = getPrStatusByUrl(db, preparation.pr_url)?.status;
  if (!status || !isOpenListedDraft(db, status)) {
    return { success: false, error: 'The PR is not an open draft in the shepherd list' };
  }

  if (preparation.proof_started_at !== null) {
    updatePrDraftPreparation(db, prStatusId, {
      state: 'proving',
      error: null,
      proof_started_at: null,
      launch_request_id: null,
    });
    return { success: true, state: 'proving' };
  }

  const reviewIsPosted =
    getExistingReviewParts(db, preparation.pr_url, options).review &&
    !getActiveReviewParts(db, preparation.pr_url, options).review;
  const state = reviewIsPosted ? 'fixing' : 'requested';
  updatePrDraftPreparation(db, prStatusId, {
    state,
    error: null,
    fix_started_at: null,
    launch_request_id: null,
    ...(reviewIsPosted ? {} : { review_attempts: 0 }),
  });
  return { success: true, state };
}
