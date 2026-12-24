import type { Database } from 'bun:sqlite';

import { tryCanonicalizePrUrl } from '$common/github/identifier_urls.js';
import { getOctokit } from '$common/github/octokit.js';
import {
  fetchAndUpdatePrMergeableStatus,
  refreshPrCheckStatus,
} from '$common/github/pr_status_service.js';
import { withRequiredCheckRollupState } from '$common/github/required_check_rollup.js';
import {
  describeRerunChecksResult,
  rerunActionsChecks,
  type RerunCheckInput,
  type RerunChecksResult,
} from '$common/github/rerun_checks.js';
import { resolveGitHubToken } from '$common/github/token.js';
import { getGitHubUsername } from '$common/github/user.js';
import type { TimConfig } from '$tim/configSchema.js';
import { reconcileDeadJobs } from '$tim/db/job.js';
import { getUnresolvedPrFixThreadStates } from '$tim/db/pr_fix_item.js';
import { getPrShepherd, listBotEnabledShepherdPrs } from '$tim/db/pr_shepherd.js';
import { getPrStatusByUrl, type PrStatusDetail, type PrStatusRow } from '$tim/db/pr_status.js';
import {
  countLaunchedShepherdBotActions,
  countShepherdBotRunsSince,
  finishShepherdBotRun,
  getActiveShepherdBotRun,
  hasShepherdBotTriggerSince,
  insertShepherdBotAction,
  insertShepherdBotTrigger,
  isShepherdBotRunning,
  listPendingShepherdBotTriggers,
  listRequestedShepherdBotActions,
  listRunningShepherdBotProjectIds,
  listRunningShepherdBotRuns,
  pruneShepherdBotTriggers,
  setShepherdBotRunning,
  startShepherdBotRun,
  updateShepherdBotAction,
  type ShepherdBotActionRow,
  type ShepherdBotTriggerRow,
} from '$tim/db/shepherd_bot.js';
import { resolveShepherdBotSettings } from '$tim/shepherd_bot/settings.js';
import { findOpenStackForPr } from '$tim/shepherd_bot/stack.js';
import { getActiveMergeQueueRemoval } from '$tim/shepherd_bot/snapshot.js';
import { SHEPHERD_BOT_FIX_COMMANDS } from '$tim/shepherd_bot/fix_commands.js';
import {
  enqueueShepherdBotSessionEnded,
  enqueueShepherdBotTriggerForJob,
  SESSION_END_BACKUP_WINDOW_MS,
  getProjectIdForPrStatus,
} from '$tim/shepherd_bot/triggers.js';
import { getCancelledChecks } from '#lib/utils/pr_shepherd.js';
import { isPrRebaseEligible } from '#lib/utils/pr_rebase_eligibility.js';

import { isCiFixEligibleForUsername } from './ci_fix_eligibility.js';
import { loadIgnoredCheckPatterns } from './ci_ignored_checks.js';
import {
  createServerLaunchSkipLogger,
  resolveServerLaunchCwd,
  type ServerLaunchCwdResult,
  type ServerLaunchSkipLogger,
} from './launch_host.js';
import { refreshLaunchLocks, reserveLaunch, runReservedLaunch } from './launch_lock.js';
import {
  spawnCiFixForPrProcess,
  spawnPrFixForPrProcess,
  spawnPrRebaseForPrProcess,
  spawnShepherdBotRunProcess,
  type SpawnTargetProcessResult,
} from './plan_actions.js';
import type { SessionData, SessionManager } from './session_manager.js';
import { isStackBusy, stackUrlsForPr } from './stack_sessions.js';

const TICK_INTERVAL_MS = 15_000;
const INITIAL_DELAY_MS = 10_000;
/** The bot command writes a heartbeat every 30 seconds. */
const STALE_HEARTBEAT_MS = 3 * 60 * 1000;
/** A run that takes longer than this is stopped. */
const MAX_RUN_DURATION_MS = 30 * 60 * 1000;
/** Debounced triggers never wait longer than this before a run. */
const MAX_TRIGGER_WAIT_MS = 10 * 60 * 1000;
/** A fix of the same kind for the same head SHA is started at most this many times. */
const MAX_FIX_ATTEMPTS_PER_SHA = 2;
const TRIGGER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Check again this much later when GitHub has not finished computing the mergeable state. */
const MERGEABLE_UNKNOWN_RECHECK_MS = 2 * 60 * 1000;
/**
 * Rerun a cancelled check only when it was cancelled at least this long ago. GitHub often
 * starts a new run of the check soon after it cancels one, and then no rerun is necessary.
 */
const CANCELLED_CHECK_SETTLE_MS = 2 * 60 * 1000;
/** Cancelled checks of the same head SHA are rerun at most this many times. */
const MAX_CHECK_RERUNS_PER_SHA = 2;

export type ShepherdBotFixKind = 'ci_fix' | 'pr_fix' | 'pr_rebase';

export type ShepherdBotSessionManager = Pick<SessionManager, 'hasActiveSessionForPr' | 'subscribe'>;

export interface ShepherdBotRunnerOptions {
  config: Pick<TimConfig, 'shepherdBot' | 'githubUsername'>;
  getSessionManager?: () => ShepherdBotSessionManager | null;
  spawnRun?: (runId: number, cwd: string) => Promise<SpawnTargetProcessResult>;
  launchFix?: (
    kind: ShepherdBotFixKind,
    prUrl: string,
    cwd: string
  ) => Promise<SpawnTargetProcessResult>;
  resolveUsername?: () => Promise<string | null>;
  /** Load the project's `ciFix.ignoredChecks` patterns. */
  loadIgnoredCheckPatterns?: (projectId: number) => Promise<readonly string[]>;
  /** Rerun the GitHub Actions runs of cancelled checks. */
  rerunChecks?: (
    owner: string,
    repo: string,
    checks: RerunCheckInput[]
  ) => Promise<RerunChecksResult>;
  /** Get the check status of the PR from GitHub and store it in the DB. */
  refreshChecks?: (prUrl: string) => Promise<void>;
  /** Get the mergeable state of the PR from GitHub and store it in the DB. */
  refreshMergeable?: (status: Pick<PrStatusRow, 'owner' | 'repo' | 'pr_number'>) => Promise<void>;
  isProcessAlive?: (pid: number) => boolean;
  killProcess?: (pid: number) => void;
  getWorkspacePath?: (projectId: number) => string | null;
  now?: () => Date;
  intervalMs?: number;
  initialDelayMs?: number;
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function defaultKillProcess(pid: number): void {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // The process is already gone.
  }
}

async function defaultLaunchFix(
  kind: ShepherdBotFixKind,
  prUrl: string,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  switch (kind) {
    case 'ci_fix':
      return spawnCiFixForPrProcess(prUrl, cwd);
    case 'pr_fix':
      return spawnPrFixForPrProcess(prUrl, cwd, { unattended: true, stack: true });
    case 'pr_rebase':
      return spawnPrRebaseForPrProcess(prUrl, cwd);
    default: {
      const unknownKind: never = kind;
      throw new Error(`Unknown shepherd bot fix kind: ${String(unknownKind)}`);
    }
  }
}

function isFixKind(kind: string): kind is ShepherdBotFixKind {
  return kind === 'ci_fix' || kind === 'pr_fix' || kind === 'pr_rebase';
}

/**
 * The unresolved threads that a PR fix session can handle, as a key. Threads that wait for a
 * decision of the user are not in the key. A new comment on a thread that a session handled
 * before gives a new key, so that the thread can be handled again.
 */
function actionableThreadKey(db: Database, stack: readonly PrStatusDetail[]): string {
  return stack
    .flatMap((detail) => getUnresolvedPrFixThreadStates(db, detail))
    .filter((state) => !state.held)
    .map((state) =>
      state.newCommentAt ? `${state.threadId}@${state.newCommentAt}` : state.threadId
    )
    .sort()
    .join(',');
}

/**
 * Starts shepherd bot runs from the trigger queue, checks the guardrails for the fix sessions
 * that runs ask for, and starts those sessions. All of its state is in the DB, so it can stop
 * and start again at any time.
 */
export class ShepherdBotRunner {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private unsubscribeDisconnect: (() => void) | null = null;
  private subscribedManager: ShepherdBotSessionManager | null = null;
  private readonly serverLaunch: ServerLaunchSkipLogger;

  constructor(
    private readonly db: Database,
    private readonly options: ShepherdBotRunnerOptions
  ) {
    this.serverLaunch = createServerLaunchSkipLogger(db, '[shepherd_bot]');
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
    this.unsubscribeDisconnect?.();
    this.unsubscribeDisconnect = null;
    this.subscribedManager = null;
  }

  /** Run a tick soon, for example after the user started the bot. */
  kick(): void {
    if (this.stopped) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.schedule(0);
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private getSessionManager(): ShepherdBotSessionManager | null {
    try {
      return this.options.getSessionManager?.() ?? null;
    } catch {
      return null;
    }
  }

  private schedule(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => this.schedule(this.options.intervalMs ?? TICK_INTERVAL_MS));
    }, delayMs);
    this.timer.unref?.();
  }

  /** The session manager may start after the runner, so subscribe when it exists. */
  private ensureDisconnectListener(sessionManager: ShepherdBotSessionManager | null): void {
    if (!sessionManager || this.subscribedManager === sessionManager) {
      return;
    }
    this.unsubscribeDisconnect?.();
    this.subscribedManager = sessionManager;
    this.unsubscribeDisconnect = sessionManager.subscribe('session:disconnect', ({ session }) => {
      this.handleSessionDisconnect(session);
    });
  }

  /**
   * Backup for sessions that ended without a job-log entry, for example after a crash. The
   * job log normally adds the trigger first, because a session marks its job as finished
   * before it disconnects.
   */
  handleSessionDisconnect(session: Pick<SessionData, 'sessionInfo'>): void {
    const { command, linkedPrUrl } = session.sessionInfo;
    if (!linkedPrUrl || !SHEPHERD_BOT_FIX_COMMANDS.includes(command)) {
      return;
    }
    const prUrl = tryCanonicalizePrUrl(linkedPrUrl);
    if (!prUrl) {
      return;
    }
    try {
      const now = this.now();
      const since = new Date(now.getTime() - SESSION_END_BACKUP_WINDOW_MS).toISOString();
      if (hasShepherdBotTriggerSince(this.db, { prUrl, kind: 'session_ended', sinceIso: since })) {
        return;
      }
      enqueueShepherdBotSessionEnded(this.db, { command, prUrl, outcome: 'unknown' }, now);
    } catch (err) {
      console.warn(`[shepherd_bot] Failed to handle the end of a session for ${prUrl}`, err);
    }
  }

  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      const sessionManager = this.getSessionManager();
      this.ensureDisconnectListener(sessionManager);
      this.reconcileRuns();
      this.reconcileJobs();
      await this.executeRequestedActions(sessionManager);
      await this.rerunCancelledChecks(sessionManager);
      for (const projectId of listRunningShepherdBotProjectIds(this.db)) {
        if (this.stopped) {
          return;
        }
        await this.maybeStartRun(projectId, sessionManager);
      }
      pruneShepherdBotTriggers(
        this.db,
        new Date(this.now().getTime() - TRIGGER_RETENTION_MS).toISOString()
      );
    } catch (err) {
      console.warn('[shepherd_bot] Tick failed', err);
    } finally {
      this.running = false;
    }
  }

  /**
   * Rerun the cancelled required checks of the PRs that the bot watches. GitHub sometimes
   * cancels checks when many branches are pushed at once. This needs no bot run.
   */
  private async rerunCancelledChecks(
    sessionManager: ShepherdBotSessionManager | null
  ): Promise<void> {
    const runningProjects = new Set(listRunningShepherdBotProjectIds(this.db));
    if (runningProjects.size === 0 || (!this.options.rerunChecks && !resolveGitHubToken())) {
      return;
    }

    const settledBefore = new Date(this.now().getTime() - CANCELLED_CHECK_SETTLE_MS).toISOString();
    for (const { status } of listBotEnabledShepherdPrs(this.db)) {
      if (this.stopped) {
        return;
      }
      if (status.state !== 'open' || status.draft || !status.head_sha) {
        continue;
      }
      const projectId = getProjectIdForPrStatus(this.db, status);
      if (projectId === null || !runningProjects.has(projectId)) {
        continue;
      }

      try {
        const detail = getPrStatusByUrl(this.db, status.pr_url);
        if (!detail) {
          continue;
        }
        const cancelled = getCancelledChecks(withRequiredCheckRollupState(this.db, detail)).filter(
          (check) =>
            check.required && check.completedAt !== null && check.completedAt <= settledBefore
        );
        if (
          cancelled.length === 0 ||
          isStackBusy([status.pr_url], sessionManager, this.db) ||
          countLaunchedShepherdBotActions(this.db, {
            prStatusId: status.id,
            kind: 'rerun_checks',
            headSha: status.head_sha,
            statuses: ['launched', 'failed'],
          }) >= MAX_CHECK_RERUNS_PER_SHA
        ) {
          continue;
        }

        const result = await (
          this.options.rerunChecks ??
          ((owner, repo, checks) => rerunActionsChecks(getOctokit(), owner, repo, checks))
        )(status.owner, status.repo, cancelled);
        // A run that has not finished is tried again on a later tick. Only record attempts.
        if (result.rerun.length === 0 && result.errors.length === 0) {
          continue;
        }

        insertShepherdBotAction(this.db, {
          projectId,
          prStatusId: status.id,
          prUrl: status.pr_url,
          prNumber: status.pr_number,
          kind: 'rerun_checks',
          headSha: status.head_sha,
          reason: `Required checks were cancelled: ${cancelled.map((check) => check.name).join(', ')}`,
          status: result.rerun.length > 0 ? 'launched' : 'failed',
          result: describeRerunChecksResult(result),
        });

        if (result.rerun.length > 0) {
          await (
            this.options.refreshChecks ??
            (async (prUrl) => {
              await refreshPrCheckStatus(this.db, prUrl);
            })
          )(status.pr_url);
        }
      } catch (err) {
        console.warn(`[shepherd_bot] Failed to rerun cancelled checks for ${status.pr_url}`, err);
      }
    }
  }

  /** Mark runs as interrupted when their process is gone, hangs, or runs too long. */
  private reconcileRuns(): void {
    const now = this.now();
    const isAlive = this.options.isProcessAlive ?? defaultIsProcessAlive;
    const kill = this.options.killProcess ?? defaultKillProcess;
    const staleBefore = new Date(now.getTime() - STALE_HEARTBEAT_MS).toISOString();
    const tooOldBefore = new Date(now.getTime() - MAX_RUN_DURATION_MS).toISOString();

    for (const run of listRunningShepherdBotRuns(this.db)) {
      let reason: string | null = null;
      if (run.started_at < tooOldBefore) {
        if (run.pid !== null) {
          kill(run.pid);
        }
        reason = 'The run took too long and was stopped';
      } else if (run.heartbeat_at < staleBefore) {
        reason = 'The run stopped sending heartbeats';
      } else if (run.pid !== null && !isAlive(run.pid)) {
        reason = 'The run process exited without finishing';
      }
      if (reason) {
        console.warn(`[shepherd_bot] Run ${run.id} interrupted: ${reason}`);
        finishShepherdBotRun(this.db, run.id, 'interrupted', { error: reason, now });
      }
    }
  }

  /**
   * Mark jobs as failed when their process died without recording an outcome. Otherwise the
   * bot sees the session as running forever and does not start a session in that stack.
   */
  private reconcileJobs(): void {
    const changed = reconcileDeadJobs(this.db, {
      isProcessAlive: this.options.isProcessAlive ?? defaultIsProcessAlive,
      now: this.now(),
    });
    for (const job of changed) {
      console.warn(
        `[shepherd_bot] Job ${job.id} (${job.job_type}) marked as failed: its process is gone`
      );
      // Wake the bot, because it saw this session as running in its last run. Jobs without a
      // pid are old rows from before the pid was recorded, so they do not wake the bot.
      if (job.pid !== null) {
        try {
          enqueueShepherdBotTriggerForJob(this.db, job);
        } catch (err) {
          console.warn(`[shepherd_bot] Failed to queue a trigger for job ${job.id}`, err);
        }
      }
    }
  }

  /** Hold a trigger while a fix session runs in its PR's stack. The session end wakes the bot. */
  private isTriggerHeld(
    trigger: ShepherdBotTriggerRow,
    sessionManager: ShepherdBotSessionManager | null
  ): boolean {
    if (!trigger.pr_url) {
      return false;
    }
    const detail = getPrStatusByUrl(this.db, trigger.pr_url);
    if (!detail) {
      return false;
    }
    return isStackBusy(stackUrlsForPr(this.db, detail.status), sessionManager, this.db);
  }

  private async maybeStartRun(
    projectId: number,
    sessionManager: ShepherdBotSessionManager | null
  ): Promise<void> {
    if (getActiveShepherdBotRun(this.db, projectId)) {
      return;
    }

    const now = this.now();
    const nowIso = now.toISOString();
    const pending = listPendingShepherdBotTriggers(this.db, projectId).filter(
      (trigger) => !this.isTriggerHeld(trigger, sessionManager)
    );
    const due = pending.filter((trigger) => trigger.due_at <= nowIso);
    if (due.length === 0) {
      return;
    }

    // Wait until the debounce windows close, so that a burst of changes becomes one run.
    // A steady stream of changes must not delay the run forever.
    const stillQuiet = pending.some(
      (trigger) => trigger.kind !== 'recheck' && trigger.due_at > nowIso
    );
    const oldestDue = due.reduce((oldest, trigger) =>
      trigger.created_at < oldest.created_at ? trigger : oldest
    );
    const waitedTooLong =
      oldestDue.created_at <= new Date(now.getTime() - MAX_TRIGGER_WAIT_MS).toISOString();
    if (stillQuiet && !waitedTooLong) {
      return;
    }

    const { maxRunsPerHour } = resolveShepherdBotSettings(this.options.config);
    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    if (countShepherdBotRunsSince(this.db, projectId, hourAgo) >= maxRunsPerHour) {
      return;
    }

    const cwd = this.options.getWorkspacePath
      ? this.options.getWorkspacePath(projectId)
      : this.serverLaunch.check(projectId);
    if (!cwd) {
      return;
    }

    // Future rechecks stay in the queue. All other pending triggers go into this run.
    const claimed = pending.filter(
      (trigger) => trigger.kind !== 'recheck' || trigger.due_at <= nowIso
    );
    const runId = startShepherdBotRun(
      this.db,
      projectId,
      claimed.map((trigger) => trigger.id)
    );
    if (runId === null) {
      return;
    }

    try {
      const result = await (this.options.spawnRun ?? spawnShepherdBotRunProcess)(runId, cwd);
      if (!result.success) {
        finishShepherdBotRun(this.db, runId, 'failed', { error: result.error, now: this.now() });
      }
    } catch (err) {
      finishShepherdBotRun(this.db, runId, 'failed', {
        error: err instanceof Error ? err.message : String(err),
        now: this.now(),
      });
    }
  }

  private resolveWorkspace(projectId: number): ServerLaunchCwdResult {
    if (!this.options.getWorkspacePath) {
      return resolveServerLaunchCwd(this.db, projectId);
    }
    const cwd = this.options.getWorkspacePath(projectId);
    return cwd ? { ok: true, cwd } : { ok: false, reason: 'The project has no primary workspace' };
  }

  private async executeRequestedActions(
    sessionManager: ShepherdBotSessionManager | null
  ): Promise<void> {
    const actions = listRequestedShepherdBotActions(this.db);
    if (actions.length === 0) {
      return;
    }

    let username: string | null | undefined;
    const resolveUsername = async (): Promise<string | null> => {
      if (username === undefined) {
        username = await (
          this.options.resolveUsername ??
          (() => getGitHubUsername({ githubUsername: this.options.config.githubUsername }))
        )();
      }
      return username;
    };

    for (const action of actions) {
      try {
        await this.executeAction(action, sessionManager, resolveUsername);
      } catch (err) {
        console.warn(`[shepherd_bot] Failed to execute action ${action.id}`, err);
        updateShepherdBotAction(this.db, action.id, {
          status: 'failed',
          result: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async executeAction(
    action: ShepherdBotActionRow,
    sessionManager: ShepherdBotSessionManager | null,
    resolveUsername: () => Promise<string | null>
  ): Promise<void> {
    const reject = (result: string): void => {
      updateShepherdBotAction(this.db, action.id, { status: 'rejected', result });
    };

    if (!isFixKind(action.kind)) {
      return reject(`Unknown action kind ${action.kind}`);
    }
    if (!isShepherdBotRunning(this.db, action.project_id)) {
      return reject('The bot was stopped');
    }
    const detail = action.pr_url
      ? getPrStatusByUrl(this.db, action.pr_url, { includeReviewThreads: true })
      : null;
    if (!detail || detail.status.state !== 'open') {
      return reject('The PR is not open');
    }
    const shepherd = getPrShepherd(this.db, detail.status.id);
    if (!shepherd || shepherd.removed_at !== null || shepherd.bot_enabled_at === null) {
      return reject('The bot does not watch the PR');
    }

    // One session for each stack at a time. Fixes in different levels of one stack at the
    // same time would make the branches diverge.
    if (isStackBusy(stackUrlsForPr(this.db, detail.status), sessionManager, this.db)) {
      return reject('A session is already running in this stack');
    }

    if (
      countLaunchedShepherdBotActions(this.db, {
        prStatusId: detail.status.id,
        kind: action.kind,
        headSha: detail.status.head_sha,
      }) >= MAX_FIX_ATTEMPTS_PER_SHA
    ) {
      return reject(
        `This fix was already started ${MAX_FIX_ATTEMPTS_PER_SHA} times for the current head SHA`
      );
    }

    // Before the checks of the fix kinds, because a rebase check can queue a trigger.
    const workspace = this.resolveWorkspace(action.project_id);
    if (!workspace.ok) {
      return reject(workspace.reason);
    }

    let dedupeKey: string | null = null;
    switch (action.kind) {
      case 'ci_fix':
        if (
          !isCiFixEligibleForUsername(this.db, detail, await resolveUsername(), {
            ignoredCheckPatterns: await (
              this.options.loadIgnoredCheckPatterns ??
              ((projectId: number) => loadIgnoredCheckPatterns(this.db, projectId))
            )(action.project_id),
          })
        ) {
          return reject(
            'The PR has no failing checks that a CI fix can handle. Checks in ciFix.ignoredChecks do not count.'
          );
        }
        break;
      case 'pr_rebase': {
        // A rebase without conflicts is useful only after the merge queue removed the PR:
        // the queue usually failed on changes from the trunk branch that the PR does not
        // have yet, for example a new migration. A PR that is only behind its base branch
        // does not get a rebase, because each push starts all of its checks again.
        if (getActiveMergeQueueRemoval(detail.status) !== null) {
          break;
        }
        if (!isPrRebaseEligible(detail)) {
          return reject(
            'The PR has no merge conflicts and was not removed from the merge queue. Being behind the base branch is not a reason to rebase.'
          );
        }
        // The cached state can be from before a recent push, for example while an earlier
        // session was still pushing the stack. Ask GitHub again before a rebase starts.
        await (
          this.options.refreshMergeable ??
          ((status) =>
            fetchAndUpdatePrMergeableStatus(this.db, status.owner, status.repo, status.pr_number))
        )(detail.status);
        const fresh = getPrStatusByUrl(this.db, detail.status.pr_url);
        if (!fresh?.status.mergeable || fresh.status.mergeable === 'UNKNOWN') {
          insertShepherdBotTrigger(this.db, {
            projectId: action.project_id,
            prStatusId: detail.status.id,
            prUrl: detail.status.pr_url,
            kind: 'recheck',
            details: {
              reason: `GitHub was still computing the merge conflicts of #${detail.status.pr_number}`,
            },
            dueAt: new Date(this.now().getTime() + MERGEABLE_UNKNOWN_RECHECK_MS),
          });
          return reject(
            'GitHub is still computing whether the PR has merge conflicts. The bot will check again.'
          );
        }
        if (!isPrRebaseEligible(fresh)) {
          return reject('GitHub no longer reports merge conflicts for the PR');
        }
        break;
      }
      case 'pr_fix': {
        const stack = findOpenStackForPr(this.db, detail.status).map(({ pr }) => pr);
        if (!stack.some((pr) => pr.reviewThreads?.some((thread) => !thread.thread.is_resolved))) {
          return reject('The PR has no unresolved review threads');
        }
        const threadKey = actionableThreadKey(this.db, stack);
        dedupeKey = threadKey;
        if (!threadKey) {
          return reject('All unresolved review threads wait for a decision of the user');
        }
        if (
          stack.some(
            ({ status }) =>
              countLaunchedShepherdBotActions(this.db, {
                prStatusId: status.id,
                kind: 'pr_fix',
                dedupeKey: threadKey,
              }) > 0
          )
        ) {
          return reject('A PR fix was already started for the same unresolved threads');
        }
        break;
      }
    }

    const prUrl = detail.status.pr_url;
    const fixKind = action.kind;
    await refreshLaunchLocks(this.db, { prUrls: [prUrl] });
    const reservation = reserveLaunch(this.db, {
      command: fixKind,
      prUrls: [prUrl],
      sessionManager,
    });
    if (!reservation.ok) {
      return reject(reservation.conflict.message);
    }
    const result: SpawnTargetProcessResult = await runReservedLaunch(
      reservation.reservation.requestId,
      () => (this.options.launchFix ?? defaultLaunchFix)(fixKind, prUrl, workspace.cwd)
    );
    if (!result.success) {
      updateShepherdBotAction(this.db, action.id, { status: 'failed', result: result.error });
      return;
    }
    updateShepherdBotAction(this.db, action.id, {
      status: 'launched',
      result: 'Session started',
      dedupeKey,
    });
  }
}

// ---------------------------------------------------------------------------
// User operations

/** Start or stop the bot for a project. Starting it queues a run that reviews all stacks. */
export function setShepherdBotRunningForProject(
  db: Database,
  projectId: number,
  running: boolean,
  now: Date = new Date()
): void {
  const wasRunning = isShepherdBotRunning(db, projectId);
  setShepherdBotRunning(db, projectId, running);
  if (running && !wasRunning) {
    insertShepherdBotTrigger(db, { projectId, kind: 'bot_started', dueAt: now });
  }
}

export {
  addStackPathToShepherdBot,
  removeStackFromShepherdBot,
  type AddStackPathToShepherdBotOptions,
} from '$tim/shepherd_bot/membership.js';
