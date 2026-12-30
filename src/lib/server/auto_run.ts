import type { Database } from 'bun:sqlite';

import {
  deleteAutoRunLaunch,
  getAutoRunLaunch,
  insertAutoRunLaunch,
  listAutoRunLaunches,
  recordAutoRunEvidence,
  type AutoRunLaunchRow,
} from '$tim/db/auto_run_launch.js';
import { getHost } from '$tim/db/host.js';
import { listJobsForLaunch } from '$tim/db/job.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getProjectById } from '$tim/db/project.js';
import { getProjectSetting } from '$tim/db/project_settings.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import { isProcessAlive as defaultIsProcessAlive } from '$tim/db/workspace_lock.js';
import { loadEffectiveConfig, loadGlobalConfigForNotifications } from '$tim/configLoader.js';
import { isWorkCompleteStatus } from '$tim/plans/plan_state_utils.js';
import { getAgentMultiPlansForProject } from '$tim/commands/agent_multi/plan_loader.js';
import type { AgentMultiPlan } from '$tim/commands/agent_multi/orchestrator.js';
import type { SpawnDetachedTimProcess } from '$tim/launch/spawn_process.js';
import { assertProjectSupportsGit } from '$tim/projects/git_support.js';
import { getPlanPreferredHostId } from '$tim/projects/tag_host_rules.js';
import { LAUNCH_ACTIONS_CAPABILITY } from '$tim/runner/protocol.js';
import { writePlanSetStatus } from '$tim/sync/write_router.js';
import { AUTO_RUN_SETTING_KEY, parseAutoRunSetting } from '$tim/auto_run/settings.js';

import {
  createSkipLogger,
  selectLaunchHost,
  type SelectedLaunchHost,
  type SkipLogger,
} from './launch_host.js';
import {
  hasLaunchReservation,
  LAUNCH_HANDOFF_MS,
  listReservedPlanUuids,
  refreshLaunchLocks,
  releaseLaunch,
  reserveLaunch,
} from './launch_lock.js';
import type { RemoteLaunchResult } from './remote_launch.js';
import { getRunnerHub } from './session_context.js';
import type { RunnerHub } from './runner_hub.js';
import type { SessionManager } from './session_manager.js';
import { startReservedLaunch } from './start_launch.js';

const RECONCILE_INTERVAL_MS = 30_000;

export function selectQueuedPlans(
  plans: AgentMultiPlan[],
  active: Set<string>,
  activeSessionUuids: Set<string>
): AgentMultiPlan[] {
  const byUuid = new Map(plans.map((plan) => [plan.uuid, plan]));
  return plans
    .filter((plan) => {
      if (
        plan.status !== 'queued' ||
        plan.epic === true ||
        (!plan.planned && plan.simple !== true) ||
        active.has(plan.uuid)
      ) {
        return false;
      }
      return [...plan.dependencies, ...(plan.basePlanUuid ? [plan.basePlanUuid] : [])].every(
        (uuid) => isWorkCompleteStatus(byUuid.get(uuid)?.status) && !activeSessionUuids.has(uuid)
      );
    })
    .sort((a, b) => a.planId - b.planId);
}

export function selectPlansForAvailableSlots(
  plans: AgentMultiPlan[],
  occupied: Iterable<string>,
  activeSessionUuids: string[],
  maxConcurrent: number,
  canStartPlan: (plan: AgentMultiPlan) => boolean = () => true
): AgentMultiPlan[] {
  const planUuids = new Set(plans.map((plan) => plan.uuid));
  // One plan uses one slot, also when a run, a reservation, and a session show it.
  const active = new Set(occupied);
  const slots = maxConcurrent - [...active].filter((uuid) => planUuids.has(uuid)).length;
  if (slots <= 0) return [];
  return selectQueuedPlans(plans, active, new Set(activeSessionUuids))
    .filter(canStartPlan)
    .slice(0, slots);
}

export interface AutoRunSchedulerOptions {
  /** Replaces the process start of the server host, for tests. */
  spawn?: SpawnDetachedTimProcess;
  isProcessAlive?: (pid: number) => boolean;
  now?: () => Date;
}

function currentRunnerHub(): RunnerHub | null {
  try {
    return getRunnerHub();
  } catch {
    return null;
  }
}

/**
 * Starts `tim agent` for queued plans on the host that the project policy selects, and follows
 * each run by the job with its launch request ID. A plan goes to `needs_attention` only after a
 * confirmed start failure, or when its run ended and it is still `queued` or `in_progress`. The
 * agent writes its plan status to the server before it records the end of its job, so an ended
 * job comes after the last status.
 */
export class AutoRunScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;
  /** Plans between their selection and the record of their run. */
  private readonly starting = new Set<string>();
  /**
   * The runs of the server host whose start was confirmed. It is in memory: after a restart of the
   * server, a run without a job frees its slot and stays queued.
   */
  private readonly confirmedServerRuns = new Set<string>();
  private readonly skips: SkipLogger = createSkipLogger('[auto-run]');

  /**
   * @param getSessionManager Gives the session manager, or null before it exists. Running plans
   *   are counted from its sessions on all hosts, so a plan that runs on a remote host is not
   *   started again here.
   */
  constructor(
    private readonly db: Database,
    private readonly getSessionManager: () => SessionManager | null,
    private readonly options: AutoRunSchedulerOptions = {}
  ) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.runOnce().catch(console.error), RECONCILE_INTERVAL_MS);
    void this.runOnce().catch(console.error);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  async runOnce(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const sessionManager = this.getSessionManager();
      // Without the session manager, running plans are not known. Do not start anything.
      if (!sessionManager) return;
      for (const run of listAutoRunLaunches(this.db)) {
        await this.follow(run, sessionManager).catch((err: unknown) =>
          console.error(`[auto-run] Could not follow the run of plan ${run.plan_uuid}`, err)
        );
      }

      const settings = this.db
        .prepare('SELECT project_id FROM project_setting WHERE setting = ?')
        .all(AUTO_RUN_SETTING_KEY) as Array<{ project_id: number }>;
      const sessions = sessionManager.listRunningPlanSessions();
      const occupied = [
        ...sessions.filter((session) => session.command === 'agent').map((s) => s.planUuid),
        ...listReservedPlanUuids(this.db, 'agent'),
        ...listAutoRunLaunches(this.db).map((run) => run.plan_uuid),
        ...this.starting,
      ];
      for (const { project_id: projectId } of settings) {
        const setting = parseAutoRunSetting(
          getProjectSetting(this.db, projectId, AUTO_RUN_SETTING_KEY)
        );
        if (!setting?.enabled || !setting.maxConcurrent) continue;
        const candidates = selectPlansForAvailableSlots(
          getAgentMultiPlansForProject(this.db, projectId),
          occupied,
          sessions.map((session) => session.planUuid),
          setting.maxConcurrent,
          (plan) => this.selectHostForPlan(projectId, plan.uuid) !== null
        );
        for (const plan of candidates) {
          this.starting.add(plan.uuid);
          void this.launch(projectId, plan)
            .catch((err: unknown) =>
              console.error(`[auto-run] Plan ${plan.planId} failed to start`, err)
            )
            .finally(() => this.starting.delete(plan.uuid));
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** The preferred host of the plan, or the project policy when the plan has none. */
  private selectHost(projectId: number, hostId?: string | null): SelectedLaunchHost | null {
    const hub = currentRunnerHub();
    let host: SelectedLaunchHost;
    try {
      assertProjectSupportsGit(getProjectById(this.db, projectId), '`tim agent`');
      host = selectLaunchHost(this.db, hub, { projectId, requestedHostId: hostId });
    } catch (err) {
      this.skips.skip(projectId, (err as Error).message);
      return null;
    }
    if (
      host.kind === 'runner' &&
      hub?.lacksCapability(host.host!.host_id, LAUNCH_ACTIONS_CAPABILITY)
    ) {
      this.skips.skip(projectId, `Update tim on host ${host.host!.name}.`);
      return null;
    }
    this.skips.clear(projectId);
    return host;
  }

  /** Check each plan before applying the shared concurrency limit. */
  private selectHostForPlan(projectId: number, planUuid: string): SelectedLaunchHost | null {
    const plan = getPlanByUuid(this.db, planUuid);
    if (!plan || plan.project_id !== projectId) return null;
    return this.selectHost(projectId, getPlanPreferredHostId(this.db, plan));
  }

  private async launch(projectId: number, plan: AgentMultiPlan): Promise<void> {
    const targets = { planUuids: [plan.uuid] };
    await refreshLaunchLocks(this.db, targets);

    // No await between these checks and the reservation.
    const savedPlan = getPlanByUuid(this.db, plan.uuid);
    if (
      this.stopped ||
      !savedPlan ||
      savedPlan.project_id !== projectId ||
      savedPlan.status !== 'queued'
    ) {
      return;
    }
    // Read the saved link again after refreshing launch locks. If it changed, reserve only for
    // the route that is current at this point. An unavailable link leaves the plan queued.
    const host = this.selectHost(projectId, getPlanPreferredHostId(this.db, savedPlan));
    if (!host) return;
    const reservation = reserveLaunch(this.db, {
      command: 'agent',
      ...targets,
      sessionManager: this.getSessionManager(),
      ...(host.kind === 'runner'
        ? { host: { hostId: host.host!.host_id, name: host.host!.name, kind: 'runner' } }
        : {}),
    });
    // For example a run that the user started. The plan stays queued.
    if (!reservation.ok) return;

    const { requestId } = reservation.reservation;
    try {
      insertAutoRunLaunch(this.db, {
        request_id: requestId,
        plan_uuid: plan.uuid,
        project_id: projectId,
        host_id: host.kind === 'runner' ? host.host!.host_id : null,
        started_at: this.now().toISOString(),
      });
    } catch (err) {
      releaseLaunch(requestId);
      throw err;
    }

    let result: RemoteLaunchResult;
    try {
      result = await startReservedLaunch(
        this.db,
        host,
        {
          kind: 'plan-action',
          requestId,
          repositoryId: getProjectById(this.db, projectId)!.repository_id,
          target: { path: host.path, projectKind: host.projectKind },
          planId: savedPlan.plan_id,
          planUuid: plan.uuid,
          action: { type: 'agent' },
        },
        {
          spawn: this.options.spawn,
          onLateResult: (lateHostId, lateRequestId, late) =>
            void this.handleLaunchResult(lateHostId, lateRequestId, late),
        }
      );
    } catch (err) {
      // The process did not start.
      console.error(`[auto-run] Plan ${plan.planId} failed to start`, err);
      await this.finish(getAutoRunLaunch(this.db, requestId));
      return;
    }
    if (result.ok && host.kind === 'server') this.confirmedServerRuns.add(requestId);
    await this.applyResult(requestId, result);
  }

  /** A result of a runner host that arrives late, or again after a restart of the server. */
  async handleLaunchResult(
    hostId: string,
    requestId: string,
    result: RemoteLaunchResult
  ): Promise<void> {
    if (getAutoRunLaunch(this.db, requestId)?.host_id !== hostId) return;
    await this.applyResult(requestId, result);
  }

  private async applyResult(requestId: string, result: RemoteLaunchResult): Promise<void> {
    // The host did not answer, so the process may run.
    if (!result.ok && (result.timedOut || result.hostRemoved)) return;
    if (result.ok && !result.earlyExit) return;
    if (!result.ok) console.error(`[auto-run] A run failed to start: ${result.error}`);
    await this.finish(getAutoRunLaunch(this.db, requestId));
  }

  /** Free the slot when the run ended. A lost connection or a missing job is not an end. */
  private async follow(run: AutoRunLaunchRow, sessionManager: SessionManager): Promise<void> {
    if (!getPlanByUuid(this.db, run.plan_uuid)) {
      deleteAutoRunLaunch(this.db, run.request_id);
      return;
    }
    const now = this.now();
    const jobs = listJobsForLaunch(this.db, run.request_id).filter(
      (job) => job.job_type === 'agent' && job.host_id === run.host_id
    );
    const isAlive = this.options.isProcessAlive ?? defaultIsProcessAlive;
    // Only the server can check the process of its own job. A runner reports a dead job itself.
    const live = jobs.find(
      (job) =>
        job.status === 'running' && (job.host_id !== null || job.pid === null || isAlive(job.pid))
    );
    if (live) {
      recordAutoRunEvidence(this.db, run.request_id, now.toISOString(), live.uuid);
      return;
    }
    if (jobs.length > 0) {
      await this.finish(run);
      return;
    }

    if (
      hasLaunchReservation(this.db, run.request_id) ||
      sessionManager.hasActiveSessionForPlan(run.plan_uuid, 'agent').active ||
      this.isHostAway(run.host_id)
    ) {
      recordAutoRunEvidence(this.db, run.request_id, now.toISOString());
      return;
    }
    if (now.getTime() - Date.parse(run.last_evidence_at) >= LAUNCH_HANDOFF_MS) {
      // The process and its job are on this machine, so a confirmed start without a job is an end.
      if (this.confirmedServerRuns.has(run.request_id)) {
        console.warn(`[auto-run] The run of plan ${run.plan_uuid} ended without a job.`);
        await this.finish(run);
        return;
      }
      console.warn(
        `[auto-run] The run of plan ${run.plan_uuid} left no job and no session. Its slot is free.`
      );
      deleteAutoRunLaunch(this.db, run.request_id);
    }
  }

  /** True for a runner host that can come back with the result of its run. */
  private isHostAway(hostId: string | null): boolean {
    if (hostId === null) return false;
    const host = getHost(this.db, hostId);
    return host !== null && !host.revoked_at && !currentRunnerHub()?.isOnline(hostId);
  }

  /** The run ended, or did not start. */
  private async finish(run: AutoRunLaunchRow | null): Promise<void> {
    if (!run) return;
    releaseLaunch(run.request_id);
    this.confirmedServerRuns.delete(run.request_id);
    const plan = getPlanByUuid(this.db, run.plan_uuid);
    if (plan?.status === 'in_progress' || plan?.status === 'queued') {
      const cwd = getPrimaryWorkspacePath(this.db, run.project_id);
      // A project that is only on a runner host has no repository config on the server.
      const config = cwd
        ? await loadEffectiveConfig(undefined, { cwd })
        : await loadGlobalConfigForNotifications();
      await writePlanSetStatus(
        this.db,
        config,
        getProjectById(this.db, run.project_id)!.uuid,
        run.plan_uuid,
        'needs_attention'
      );
    }
    // After the status write, so that a failed write is tried again.
    deleteAutoRunLaunch(this.db, run.request_id);
  }
}
