/**
 * Does the work of a managed launch (a project chat or a plan action) on its machine: it prepares
 * the machine and sends the launch to its runner. See `docs/runner.md`.
 */
import type { Database } from 'bun:sqlite';

import { redactSecrets } from '../../../common/redact_secrets.js';
import type { TimConfig } from '$tim/configSchema.js';
import { listJobsForLaunch } from '$tim/db/job.js';
import { getHost } from '$tim/db/host.js';
import { deleteLaunchedChat, insertLaunchedChat } from '$tim/db/launched_chat.js';
import {
  getManagedMachine,
  setManagedMachinePhase,
  updateManagedLaunch,
  type ManagedLaunch,
  type ManagedMachine,
} from '$tim/db/managed_machine.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getProjectById } from '$tim/db/project.js';
import { getProjectHostLocation } from '$tim/db/project_host_location.js';
import type { PlanActionLaunchSpec } from '$tim/launch/action_spec.js';
import type { ManagedLaunchStep } from '$tim/launch/managed_steps.js';
import { buildRepositoryChatPrompt } from '$tim/launch/chat_prompts.js';
import type { ChatLaunchSpec } from '$tim/launch/launch_request.js';

import { loadHostActionConfig } from '../action_config.js';
import { getSessionToolSet } from '../chat_launch.js';
import { refreshLaunchLocks } from '../launch_lock.js';
import { getPlanActionRefusal, loadPlanEligibilityData } from '../plan_eligibility.js';
import type { ProjectHostSetupDeps } from '../project_host_setup.js';
import type { RemoteLaunchClient, RemoteLaunchResult } from '../remote_launch.js';
import type { RunnerHub } from '../runner_hub.js';
import type { SessionData, SessionManager } from '../session_manager.js';
import { readAgentSupply, type ManagedExecutor } from './agent_credentials.js';
import {
  ManagedLaunchRefusal,
  type ManagedDispatchResult,
  type ManagedLaunchContext,
  type ManagedLaunchWorker,
} from './launch_queue.js';
import { getRequiredPlanBranch } from './plan_base_branch.js';
import { prepareManagedMachine } from './project_prepare.js';
import { enrollRunner, type EnrollRunnerInput } from './runner_enrollment.js';
import { installRunner, type RunnerInstallation } from './runner_install.js';
import type { SpritesAdapter } from './sprites_adapter.js';
import type { ToolOptions } from './tool_install.js';

/**
 * Arguments: the environment entry of the launch. The environment of a process at its start stays
 * visible in `/proc`, also after tim removes the variable. This command does not have the entry in
 * its own environment, so it cannot find itself.
 */
const PROCESS_CHECK_SCRIPT = `for file in /proc/[0-9]*/environ; do
  if tr '\\0' '\\n' 2>/dev/null <"$file" | grep -qxF "$1"; then echo running; exit 0; fi
done
echo none`;

const NOT_RECORDED_ERROR = 'The machine has no record of the launch, so the launch did not start.';

const UNREDACTED_HOST_ERROR =
  'The host could not start the launch. The server restarted after the launch, so the error text of the host is not shown.';

/** Replaces parts of the preparation, for tests. */
export interface ManagedPreparationOptions {
  /** Replaces the whole preparation. */
  prepare?: (context: ManagedLaunchContext) => Promise<void>;
  installRunner?: (adapter: SpritesAdapter, machineId: string) => Promise<RunnerInstallation>;
  enrollment?: Pick<
    EnrollRunnerInput,
    'tailscaleApi' | 'tailnet' | 'connectTimeoutMs' | 'probeTimeoutMs'
  >;
  tools?: ToolOptions;
  /** Replaces the installation and enrollment of a recovery. */
  restoreRunner?: (machineId: string) => Promise<void>;
}

export interface ManagedMachineWorkerOptions {
  db: Database;
  config: TimConfig;
  adapter: SpritesAdapter;
  hub: RunnerHub;
  client: RemoteLaunchClient;
  manager: SessionManager;
  setupDeps: ProjectHostSetupDeps;
  preparation?: ManagedPreparationOptions;
  /** Gets a result that arrives after the launch timeout. */
  onLateResult: (hostId: string, requestId: string, result: RemoteLaunchResult) => void;
  /** A launch was sent to the host. */
  onDispatched?: (hostId: string) => void;
  /** Resolves when the machine has no sleep, recovery, or deletion in progress. */
  waitForMachine: (machineId: string) => Promise<void>;
}

/** The launch that a session claims. The chat ID of a managed chat is the ID of its launch. */
export function getSessionLaunchId(session: Pick<SessionData, 'sessionInfo'>): string | undefined {
  return session.sessionInfo.projectChatId ?? session.sessionInfo.launchRequestId;
}

/** The result of a launch request, as the queue needs it. */
export function toDispatchResult(result: RemoteLaunchResult): ManagedDispatchResult {
  if (result.ok) return { status: 'started', ...(result.earlyExit ? { ended: true } : {}) };
  if (result.timedOut || result.hostRemoved) return { status: 'unknown', error: result.error };
  return { status: 'not_started', error: result.error };
}

/**
 * The agents that need their credentials. The commands of a plan select their executors from the
 * config of the project and can use more than one, so they get each configured agent.
 */
function managedExecutors(config: TimConfig, launch: ManagedLaunch): ManagedExecutor[] {
  if (launch.target.kind === 'plan') {
    const agents = config.managedMachines?.agents;
    const executors: ManagedExecutor[] = [
      ...(agents?.claudeCode ? (['claude-code'] as const) : []),
      ...(agents?.codex ? (['codex-cli'] as const) : []),
    ];
    if (executors.length === 0) {
      throw new Error(
        'managedMachines.agents has no credentials. Set managedMachines.agents.claudeCode or managedMachines.agents.codex.'
      );
    }
    return executors;
  }
  const { executor } = launch.request;
  return [executor === 'codex' || executor === 'codex-cli' ? 'codex-cli' : 'claude-code'];
}

export class ManagedMachineWorker implements ManagedLaunchWorker {
  /** The credentials that this process sent to machines, for the redaction of host errors. */
  private readonly secrets = new Set<string>();
  /** The launches that this process prepared, so that `secrets` has all their credentials. */
  private readonly preparedLaunches = new Set<string>();

  constructor(private readonly options: ManagedMachineWorkerOptions) {}

  async prepare({ launch, machine }: ManagedLaunchContext): Promise<void> {
    await this.options.waitForMachine(machine.id);
    // A repeated preparation starts its steps again.
    updateManagedLaunch(this.options.db, launch.request_id, { lastStep: null });
    // That work can have changed the machine.
    const context = { launch, machine: getManagedMachine(this.options.db, machine.id)! };
    const { prepare } = this.options.preparation ?? {};
    if (prepare) {
      this.preparedLaunches.add(context.launch.request_id);
      await prepare(context);
    } else {
      await this.prepareMachine(context);
    }
    await this.checkPreparedPlan(context);
  }

  private async prepareMachine({ launch, machine }: ManagedLaunchContext): Promise<void> {
    const { db, config, adapter, setupDeps, preparation = {} } = this.options;
    const { target } = launch;
    const executors = managedExecutors(config, launch);
    for (const secret of (await readAgentSupply(config, executors)).secrets) {
      this.secrets.add(secret);
    }
    this.preparedLaunches.add(launch.request_id);

    if (machine.phase === 'idle' || machine.phase === 'hibernated') {
      setManagedMachinePhase(db, machine.id, 'setup');
    }
    const info = await adapter.createMachine(machine.id);
    if (info.state !== 'running') await adapter.wakeMachine(machine.id);
    await adapter.holdAwake(machine.id);
    const step = (lastStep: ManagedLaunchStep): void => {
      updateManagedLaunch(db, launch.request_id, { lastStep });
    };
    step('machine_ready');
    const installation = await this.installAndEnroll(machine.id, step);
    await prepareManagedMachine({
      db,
      config,
      adapter,
      deps: setupDeps,
      machineId: machine.id,
      executablePath: installation.executablePath,
      executors,
      // Not for a chat: `tim chat` checks out the branch of a pull request itself.
      baseBranch:
        target.kind === 'plan'
          ? getRequiredPlanBranch(db, config, target.planUuid, target.action)
          : undefined,
      tools: preparation.tools,
    });
    step('project_prepared');
  }

  private async installAndEnroll(
    machineId: string,
    onStep: (step: ManagedLaunchStep) => void = () => {}
  ): Promise<RunnerInstallation> {
    const { db, config, adapter, hub, preparation = {} } = this.options;
    const installation = await (preparation.installRunner
      ? preparation.installRunner(adapter, machineId)
      : installRunner(adapter, machineId));
    onStep('runner_installed');
    await enrollRunner({
      db,
      config,
      adapter,
      hub,
      machineId,
      installation,
      ...preparation.enrollment,
    });
    onStep('runner_connected');
    return installation;
  }

  /** Starts a stopped runner of an awake machine again. It does not prepare the project. */
  async restoreRunner(machineId: string): Promise<void> {
    const { restoreRunner } = this.options.preparation ?? {};
    await (restoreRunner ? restoreRunner(machineId) : this.installAndEnroll(machineId));
  }

  /**
   * The checks of a plan that need the machine or a wait. The queue then does the other checks again
   * immediately before the dispatch.
   */
  private async checkPreparedPlan({ launch, machine }: ManagedLaunchContext): Promise<void> {
    const { target } = launch;
    if (target.kind !== 'plan') return;
    const { db, client } = this.options;
    if (target.action === 'proof') {
      const hostId = getManagedMachine(db, machine.id)!.host_id!;
      const path = getProjectHostLocation(db, launch.project_id!, hostId)?.path;
      if (!path) throw new Error('The project is not ready on the machine');
      const config = await loadHostActionConfig(db, client, launch.project_id!, {
        kind: 'runner',
        host: getHost(db, hostId),
        path,
        projectKind: 'repository',
      });
      const plan = loadPlanEligibilityData(db, target.planUuid);
      const refusal = plan && getPlanActionRefusal(target.action, plan, config);
      if (refusal) throw new ManagedLaunchRefusal(refusal);
    }
    await refreshLaunchLocks(db, { planUuids: [target.planUuid] });
  }

  async dispatch(context: ManagedLaunchContext): Promise<ManagedDispatchResult> {
    return context.launch.target.kind === 'plan'
      ? this.dispatchPlan(context)
      : this.dispatchChat(context);
  }

  private async dispatchPlan({
    launch,
    machine,
  }: ManagedLaunchContext): Promise<ManagedDispatchResult> {
    const { db } = this.options;
    const { target } = launch;
    const hostId = machine.host_id;
    const project = launch.project_id === null ? null : getProjectById(db, launch.project_id);
    const location = project && hostId ? getProjectHostLocation(db, project.id, hostId) : null;
    const plan = target.kind === 'plan' ? getPlanByUuid(db, target.planUuid) : null;
    if (target.kind !== 'plan' || !plan || !hostId || location?.state !== 'ready') {
      return { status: 'not_started', error: 'The project is not ready on the machine' };
    }
    const spec: PlanActionLaunchSpec = {
      kind: 'plan-action',
      requestId: launch.request_id,
      repositoryId: project!.repository_id,
      target: { path: location.path, projectKind: 'repository' },
      planId: plan.plan_id,
      planUuid: plan.uuid,
      action: { type: target.action },
    };
    return this.send(launch.request_id, hostId, spec);
  }

  private async send(
    requestId: string,
    hostId: string,
    spec: ChatLaunchSpec | PlanActionLaunchSpec
  ): Promise<ManagedDispatchResult> {
    const { db, client, onLateResult, onDispatched } = this.options;
    updateManagedLaunch(db, requestId, { lastStep: 'launch_sent' });
    const result = await client.requestLaunch(hostId, spec, { onLateResult });
    // Only a chat has this record.
    if (!result.ok && !result.timedOut && !result.hostRemoved) deleteLaunchedChat(db, requestId);
    onDispatched?.(hostId);
    return this.toSafeResult(requestId, result);
  }

  private async dispatchChat({
    launch,
    machine,
  }: ManagedLaunchContext): Promise<ManagedDispatchResult> {
    const { db } = this.options;
    const hostId = machine.host_id;
    const project = launch.project_id === null ? null : getProjectById(db, launch.project_id);
    const location = project && hostId ? getProjectHostLocation(db, project.id, hostId) : null;
    if (launch.target.kind !== 'project_chat' || !hostId || location?.state !== 'ready') {
      return { status: 'not_started', error: 'The project is not ready on the machine' };
    }

    const { request } = launch;
    const { pullRequest } = launch.target;
    const sessionTools = getSessionToolSet(request);
    const spec: ChatLaunchSpec = {
      kind: 'chat',
      chatId: launch.request_id,
      target: {
        type: 'project',
        repositoryId: project!.repository_id,
        path: location.path,
        projectKind: 'repository',
        ...(pullRequest ? { pullRequest } : {}),
      },
      prompt: buildRepositoryChatPrompt(request.initialPrompt, pullRequest, {
        startedBySession: request.parentChatId !== undefined,
      }),
      executor: request.executor ?? 'claude-code',
      ...(request.model ? { model: request.model } : {}),
      ...(request.title ? { title: request.title } : {}),
      ...(sessionTools ? { sessionTools } : {}),
    };

    // Only now, with the host: a row without the host looks like a chat of the server.
    if (sessionTools) {
      insertLaunchedChat(db, {
        chatId: launch.request_id,
        hostId,
        parentChatId: request.parentChatId,
        sessionAccess: request.sessionAccess,
        projectId: project!.id,
        title: request.title,
      });
    }
    return this.send(launch.request_id, hostId, spec);
  }

  /**
   * The dispatch result of a host answer, without credentials in its error. After a restart, the
   * credentials of the launch are not known, so the text of the host is not used.
   */
  toSafeResult(requestId: string, result: RemoteLaunchResult): ManagedDispatchResult {
    if (result.ok) return toDispatchResult(result);
    const error = this.preparedLaunches.has(requestId)
      ? redactSecrets(result.error, [...this.secrets])
      : UNREDACTED_HOST_ERROR;
    return toDispatchResult({ ...result, error });
  }

  async inspect({ launch, machine }: ManagedLaunchContext): Promise<ManagedDispatchResult> {
    const jobs = listJobsForLaunch(this.options.db, launch.request_id);
    if (jobs.length > 0) {
      const ended = jobs.every((job) => job.status !== 'running');
      return { status: 'started', jobUuid: jobs[0].uuid, ...(ended ? { ended } : {}) };
    }
    const session = this.findSession(launch.request_id, machine);
    if (session) return { status: 'started', sessionId: session.connectionId };
    // The queue inspects only after the dispatch call ended, and the messages of a connection arrive
    // in order. Thus a runner without a record or a pending start cannot start this launch later.
    const runner = machine.host_id
      ? await this.options.client.requestLaunchStatus(machine.host_id, launch.request_id)
      : null;
    if (runner === 'running') return { status: 'started' };
    const process =
      runner === 'ended' || runner === null
        ? await this.checkProcess(launch.request_id, machine)
        : null;
    // A process that just started can be without the process ID in its record. Only the check of
    // the machine shows that no process runs.
    if (runner === 'ended' && process === 'none') return { status: 'started', ended: true };
    if (runner === 'not_recorded') {
      deleteLaunchedChat(this.options.db, launch.request_id);
      return { status: 'not_started', error: NOT_RECORDED_ERROR };
    }
    if (process === 'running') {
      return { status: 'started' };
    }
    return {
      status: 'unknown',
      error: launch.last_error ?? 'The result of the launch is not known yet',
    };
  }

  /** A session of the launch on the host of the machine. The IDs of a session are only a claim. */
  findSession(
    requestId: string,
    machine: ManagedMachine
  ): { connectionId: string; status: string } | null {
    if (!machine.host_id) return null;
    const sessions = [...this.options.manager.getStoredSessions()].filter(
      (session) => session.hostId === machine.host_id && getSessionLaunchId(session) === requestId
    );
    return sessions.find((session) => session.status === 'active') ?? sessions[0] ?? null;
  }

  /** Whether a process of the launch exists on the machine. A failed check is `not_known`. */
  async checkProcess(
    requestId: string,
    machine: ManagedMachine
  ): Promise<'running' | 'none' | 'not_known'> {
    try {
      const result = await this.options.adapter.runCommand(machine.id, {
        argv: [
          '/bin/sh',
          '-c',
          PROCESS_CHECK_SCRIPT,
          'tim-launch-check',
          `TIM_LAUNCH_REQUEST_ID=${requestId}`,
        ],
      });
      const answer = result.stdout.trim();
      if (result.exitCode === 0 && (answer === 'running' || answer === 'none')) return answer;
    } catch (error) {
      console.warn(`[managed_launch] Could not check the processes of launch ${requestId}`, error);
    }
    return 'not_known';
  }
}
