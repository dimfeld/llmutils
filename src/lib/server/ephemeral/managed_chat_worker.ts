/**
 * Does the work of a managed project chat on its machine: it prepares the machine and sends the
 * chat to its runner. See `docs/runner.md`.
 */
import type { Database } from 'bun:sqlite';

import { redactSecrets } from '../../../common/redact_secrets.js';
import type { TimConfig } from '$tim/configSchema.js';
import { listJobsForLaunch } from '$tim/db/job.js';
import { deleteLaunchedChat, insertLaunchedChat } from '$tim/db/launched_chat.js';
import {
  setManagedMachinePhase,
  type ManagedLaunch,
  type ManagedMachine,
} from '$tim/db/managed_machine.js';
import { getProjectById } from '$tim/db/project.js';
import { getProjectHostLocation } from '$tim/db/project_host_location.js';
import { buildRepositoryChatPrompt } from '$tim/launch/chat_prompts.js';
import type { ChatLaunchSpec } from '$tim/launch/launch_request.js';

import { getSessionToolSet } from '../chat_launch.js';
import type { ProjectHostSetupDeps } from '../project_host_setup.js';
import type { RemoteLaunchClient, RemoteLaunchResult } from '../remote_launch.js';
import type { RunnerHub } from '../runner_hub.js';
import type { SessionManager } from '../session_manager.js';
import { readAgentSupply, type ManagedExecutor } from './agent_credentials.js';
import type {
  ManagedDispatchResult,
  ManagedLaunchContext,
  ManagedLaunchWorker,
} from './launch_queue.js';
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

const UNREDACTED_HOST_ERROR =
  'The host could not start the chat. The server restarted after the launch, so the error text of the host is not shown.';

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
}

export interface ManagedChatWorkerOptions {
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
  /** A chat was sent to the host. */
  onDispatched?: (hostId: string) => void;
}

/** The result of a launch request, as the queue needs it. */
export function toDispatchResult(result: RemoteLaunchResult): ManagedDispatchResult {
  if (result.ok) return { status: 'started', ...(result.earlyExit ? { ended: true } : {}) };
  if (result.timedOut || result.hostRemoved) return { status: 'unknown', error: result.error };
  return { status: 'not_started', error: result.error };
}

function managedExecutor(launch: ManagedLaunch): ManagedExecutor {
  const { executor } = launch.request;
  return executor === 'codex' || executor === 'codex-cli' ? 'codex-cli' : 'claude-code';
}

export class ManagedChatWorker implements ManagedLaunchWorker {
  /** The credentials that this process sent to machines, for the redaction of host errors. */
  private readonly secrets = new Set<string>();
  /** The launches that this process prepared, so that `secrets` has all their credentials. */
  private readonly preparedLaunches = new Set<string>();

  constructor(private readonly options: ManagedChatWorkerOptions) {}

  async prepare(context: ManagedLaunchContext): Promise<void> {
    const { launch, machine } = context;
    if (launch.target.kind !== 'project_chat') {
      throw new Error('Plan launches on managed machines are not supported yet');
    }
    const { db, config, adapter, hub, setupDeps, preparation = {} } = this.options;
    if (preparation.prepare) {
      this.preparedLaunches.add(launch.request_id);
      return preparation.prepare(context);
    }
    const executor = managedExecutor(launch);
    for (const secret of (await readAgentSupply(config, [executor])).secrets) {
      this.secrets.add(secret);
    }
    this.preparedLaunches.add(launch.request_id);

    if (machine.phase === 'idle' || machine.phase === 'hibernated') {
      setManagedMachinePhase(db, machine.id, 'setup');
    }
    const info = await adapter.createMachine(machine.id);
    if (info.state !== 'running') await adapter.wakeMachine(machine.id);
    await adapter.holdAwake(machine.id);
    const installation = await (preparation.installRunner
      ? preparation.installRunner(adapter, machine.id)
      : installRunner(adapter, machine.id));
    await enrollRunner({
      db,
      config,
      adapter,
      hub,
      machineId: machine.id,
      installation,
      ...preparation.enrollment,
    });
    // Without a base branch: `tim chat` checks out the branch of a pull request itself.
    await prepareManagedMachine({
      db,
      config,
      adapter,
      deps: setupDeps,
      machineId: machine.id,
      executablePath: installation.executablePath,
      executors: [executor],
      tools: preparation.tools,
    });
  }

  async dispatch({ launch, machine }: ManagedLaunchContext): Promise<ManagedDispatchResult> {
    const { db, client, onLateResult, onDispatched } = this.options;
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
    const result = await client.requestLaunch(hostId, spec, { onLateResult });
    if (!result.ok && !result.timedOut && !result.hostRemoved) {
      deleteLaunchedChat(db, launch.request_id);
    }
    onDispatched?.(hostId);
    return this.toSafeResult(launch.request_id, result);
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
    if ((await this.checkProcess(launch.request_id, machine)) === 'running') {
      return { status: 'started' };
    }
    return {
      status: 'unknown',
      error: launch.last_error ?? 'The result of the launch is not known yet',
    };
  }

  /** A session of the chat on the host of the machine. The chat ID of a session is only a claim. */
  findSession(
    chatId: string,
    machine: ManagedMachine
  ): { connectionId: string; status: string } | null {
    if (!machine.host_id) return null;
    const sessions = [...this.options.manager.getStoredSessions()].filter(
      (session) =>
        session.hostId === machine.host_id && session.sessionInfo.projectChatId === chatId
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
