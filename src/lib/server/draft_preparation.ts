import type { Database } from 'bun:sqlite';

import { isAutoReviewBodyWithoutIssues } from '$common/github/pr_reviews.js';
import { refreshPrStatus } from '$common/github/pr_status_service.js';
import { AUTO_REVIEW_MARKER } from '$common/github/review_guide_comment_marker.js';
import { loadEffectiveConfig } from '$tim/configLoader.js';
import type { TimConfig } from '$tim/configSchema.js';
import { upsertInboxItem } from '$tim/db/inbox_item.js';
import { getJobById, listJobsForPlan, listJobsForPrUrls, type JobRow } from '$tim/db/job.js';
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
  getActiveReviewParts,
  getExistingReviewParts,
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

import { getPrimaryWorkspacePath } from './db_queries.js';
import { createServerLaunchSkipLogger, type ServerLaunchSkipLogger } from './launch_host.js';
import { clearPrLaunchLock, setPrLaunchLock } from './launch_lock.js';
import {
  spawnDraftPreparationProofProcess,
  spawnPrFixForPrProcess,
  type SpawnTargetProcessResult,
} from './plan_actions.js';
import { getProjectIdsForPrUrls } from './pr_event_utils.js';
import { loadProofStatus } from './proof_currency.js';
import {
  getAutomaticReviewParts,
  startMissingReviewParts,
} from './review_guide_comment_trigger.js';
import type { SessionManager } from './session_manager.js';
import { isStackBusy, stackUrlsForPr } from './stack_sessions.js';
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

export async function projectSupportsManualDraftPreparation(
  db: Database,
  projectId: number
): Promise<boolean> {
  const cwd = getPrimaryWorkspacePath(db, projectId);
  if (!cwd) {
    return false;
  }
  const config = await loadEffectiveConfig(undefined, { cwd, quiet: true });
  return config.developmentWorkflow !== 'squash-rebase';
}

export interface DraftPreparationRunnerOptions {
  getSessionManager?: () => DraftPreparationSessionManager | null;
  startReviewParts?: typeof startMissingReviewParts;
  startFix?: (prUrl: string, cwd: string) => Promise<SpawnTargetProcessResult>;
  /** Start `tim proof --fix --max-fix-rounds 1` for the plan. */
  startProof?: (planId: number, cwd: string) => Promise<SpawnTargetProcessResult>;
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

/** Only the server starts the sessions that a preparation follows, so ignore the jobs of a host. */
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
  private readonly serverLaunch: ServerLaunchSkipLogger;

  constructor(
    private readonly db: Database,
    private readonly options: DraftPreparationRunnerOptions = {}
  ) {
    this.serverLaunch = createServerLaunchSkipLogger(db, '[draft_preparation]');
  }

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

  private getWorkspacePath(projectId: number): string | null {
    return this.options.getWorkspacePath
      ? this.options.getWorkspacePath(projectId)
      : this.serverLaunch.check(projectId);
  }

  private async loadConfig(
    cwd: string
  ): Promise<Pick<TimConfig, 'githubWebhooks' | 'proofGeneration'>> {
    return await (
      this.options.loadConfig ??
      ((workspacePath) => loadEffectiveConfig(undefined, { cwd: workspacePath, quiet: true }))
    )(cwd);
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
        upsertInboxItem(this.db, {
          projectId: preparation.project_id,
          kind: 'pr_draft_prepared',
          prUrl: preparation.pr_url,
          prNumber: status.pr_number,
          repo: `${status.owner}/${status.repo}`,
          prTitle: status.title,
          actor: 'tim',
          summary: describeResult(this.db, preparation, patch.error, proofFailures),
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
    // A skipped project keeps its preparation without a change, so that it can go on later.
    const cwd = this.getWorkspacePath(preparation.project_id);
    if (!cwd) {
      return;
    }
    switch (preparation.state) {
      case 'requested':
        enrollPrShepherd(this.db, prStatusId, 'auto');
        await this.startReview(preparation, cwd);
        return;
      case 'reviewing':
        await this.followReview(preparation, cwd);
        return;
      case 'fixing':
        if (preparation.fix_started_at === null) {
          await this.startFixWhenPossible(preparation, cwd);
        } else {
          await this.followFix(preparation, preparation.fix_started_at, cwd);
        }
        return;
      case 'proving':
        if (preparation.proof_started_at === null) {
          await this.startProofWhenPossible(preparation, cwd);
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
  private async startReview(preparation: PrDraftPreparationRow, cwd: string): Promise<void> {
    const config = await this.loadConfig(cwd);
    const { guide } = getAutomaticReviewParts(this.db, preparation.project_id, config);
    const reviewExists = getExistingReviewParts(
      this.db,
      preparation.pr_url,
      this.reviewQueryOptions()
    ).review;
    const status = getPrStatusByUrl(this.db, preparation.pr_url)!.status;

    // Store the attempt before the start, so that a restart of the server does not repeat it.
    this.update(preparation, {
      state: 'reviewing',
      review_attempts: preparation.review_attempts + (reviewExists ? 0 : 1),
    });
    // The run row has the error when the start fails. The next tick handles it.
    await (this.options.startReviewParts ?? startMissingReviewParts)(
      this.db,
      { prUrl: preparation.pr_url, prNumber: status.pr_number },
      cwd,
      { guide, review: true }
    );
  }

  private async followReview(preparation: PrDraftPreparationRow, cwd: string): Promise<void> {
    const prUrl = preparation.pr_url;
    const active = getActiveReviewParts(this.db, prUrl, this.reviewQueryOptions());
    if (active.guide || active.review) {
      return;
    }

    if (!getExistingReviewParts(this.db, prUrl, this.reviewQueryOptions()).review) {
      if (preparation.review_attempts < MAX_REVIEW_ATTEMPTS) {
        await this.startReview(preparation, cwd);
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
      await this.markFixDone(preparation, cwd);
    }
  }

  private async startFixWhenPossible(
    preparation: PrDraftPreparationRow,
    cwd: string
  ): Promise<void> {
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

    // No await between the busy check and the lock: the shepherd bot uses the same lock.
    const sessionManager = this.options.getSessionManager?.() ?? null;
    if (isStackBusy(stackUrlsForPr(this.db, status), sessionManager)) {
      return;
    }
    setPrLaunchLock(prUrl);
    let result: SpawnTargetProcessResult;
    try {
      this.update(preparation, { fix_started_at: this.now().toISOString() });
      result = await (
        this.options.startFix ??
        ((url, dir) => spawnPrFixForPrProcess(url, dir, { unattended: true }))
      )(prUrl, cwd);
    } catch (err) {
      result = { success: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!result.success || result.earlyExit) {
      clearPrLaunchLock(prUrl);
    }
    if (!result.success) {
      this.fail(preparation, result.error);
    }
  }

  private async followFix(
    preparation: PrDraftPreparationRow,
    startedAt: string,
    cwd: string
  ): Promise<void> {
    const job = this.findFixJob(preparation.pr_url, startedAt);
    if (!job) {
      if (this.now().getTime() - Date.parse(startedAt) >= FIX_JOB_TIMEOUT_MS) {
        this.fail(preparation, 'The fix session did not start');
      }
      return;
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
      await this.markFixDone(preparation, cwd);
    } else {
      this.fail(preparation, 'The fix session failed or stopped before it finished');
    }
  }

  /**
   * The review and the fix session of the PR are done. The tip PR of the batch then goes to the
   * proof step when the plan has a proof result and the project has proof configured.
   */
  private async markFixDone(preparation: PrDraftPreparationRow, cwd: string): Promise<void> {
    if (await this.needsProofStep(preparation, cwd)) {
      this.update(preparation, { state: 'proving', proof_started_at: null });
    } else {
      this.markPrepared(preparation);
    }
  }

  private async needsProofStep(preparation: PrDraftPreparationRow, cwd: string): Promise<boolean> {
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
    if (stack?.tip.id !== preparation.pr_status_id) {
      return false;
    }
    return isProofConfigured(await this.loadConfig(cwd));
  }

  /**
   * Wait for the other PRs of the batch. Then the PR is prepared when the result is current for
   * the PR head, and otherwise proof runs again with at most one fix session.
   */
  private async startProofWhenPossible(
    preparation: PrDraftPreparationRow,
    cwd: string
  ): Promise<void> {
    const prUrl = preparation.pr_url;
    const batch = listPrDraftPreparationsByBatch(this.db, preparation.batch_id);
    const othersDone = batch
      .filter((other) => other.pr_status_id !== preparation.pr_status_id)
      .every((other) => ['prepared', 'failed', 'ended'].includes(other.state));
    const sessionManager = this.options.getSessionManager?.() ?? null;
    const { status } = getPrStatusByUrl(this.db, prUrl)!;
    if (!othersDone || isStackBusy(stackUrlsForPr(this.db, status), sessionManager)) {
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

    // No await between the busy check and the lock: the shepherd bot uses the same lock.
    if (isStackBusy(stackUrlsForPr(this.db, status), sessionManager)) {
      return;
    }
    setPrLaunchLock(prUrl);
    let result: SpawnTargetProcessResult;
    try {
      this.update(preparation, { proof_started_at: this.now().toISOString() });
      result = await (this.options.startProof ?? spawnDraftPreparationProofProcess)(
        plan.plan_id,
        cwd
      );
    } catch (err) {
      result = { success: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!result.success || result.earlyExit) {
      clearPrLaunchLock(prUrl);
    }
    if (!result.success) {
      this.fail(preparation, result.error);
    }
  }

  private async followProof(preparation: PrDraftPreparationRow, startedAt: string): Promise<void> {
    const planUuid = preparation.plan_uuid!;
    const job = this.findJob(
      listJobsForPlan(this.db, planUuid, 'proof', startedAt).filter(isServerJob)
    );
    if (!job) {
      if (this.now().getTime() - Date.parse(startedAt) >= FIX_JOB_TIMEOUT_MS) {
        this.fail(preparation, 'The proof run did not start');
      }
      return;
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
    ...(reviewIsPosted ? {} : { review_attempts: 0 }),
  });
  return { success: true, state };
}
