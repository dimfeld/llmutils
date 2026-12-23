import fs from 'node:fs';

import { buildWorkspaceCommandEnv } from '../../../common/env.js';
import { getGitRoot } from '../../../common/git.js';
import { createLogFile } from '../../../common/log_files.js';
import { resolveTimExecutable } from '../../../common/tim_executable.js';
import { getLoggerAdapter } from '../../../logging/adapter.js';
import { HeadlessAdapter } from '../../../logging/headless_adapter.js';
import { isTunnelActive } from '../../../logging/tunnel_client.js';
import { getDatabase } from '../../db/database.js';
import { getProjectById } from '../../db/project.js';
import { getProjectSetting } from '../../db/project_settings.js';
import { AUTO_RUN_SETTING_KEY, parseAutoRunSetting } from '../../auto_run/settings.js';
import { loadEffectiveConfig } from '../../configLoader.js';
import { addPlanSetScalarToBatch, beginSyncBatch } from '../../sync/write_router.js';
import { getPlanByPlanId, getPlanByUuid, type PlanRow } from '../../db/plan.js';
import { RESERVED_TIM_ENVIRONMENT_VARIABLE_SET } from '../../environment_templates.js';
import { resolveProjectContext } from '../../plan_materialize.js';
import { refreshBeforeRead } from '../../plan_server/activation.js';
import {
  runWithHeadlessAdapterIfEnabled,
  updateHeadlessSessionInfo,
  type HeadlessPlanSummary,
} from '../../headless.js';
import {
  MultiAgentRunner,
  SelectionValidationError,
  validateSelection,
  type MultiAgentRunResult,
  type SpawnAgentFn,
  type SpawnAgentResult,
} from './orchestrator.js';
import { getAgentMultiPlansForProject } from './plan_loader.js';

export interface AgentMultiCommandOptions {
  epic?: number;
  maxParallel: number;
  terminalInput?: boolean;
  nonInteractive?: boolean;
}

export interface AgentMultiGlobalOptions {
  config?: string;
}

const TIM_CHILD_ENV_PASSTHROUGH = new Set([
  // Parent-rendered plan/workspace/project TIM_* values are scrubbed so each
  // child agent resolves its own context after workspace selection. Keep only
  // process-control and infrastructure variables that affect how tim itself
  // starts or locates shared resources.
  'TIM_DATABASE_FILENAME',
  'TIM_DEBUG_STDIN',
  'TIM_GITHUB_APP_ID',
  'TIM_GITHUB_APP_INSTALLATION_ID',
  'TIM_GITHUB_APP_PRIVATE_KEY',
  'TIM_GITHUB_APP_PRIVATE_KEY_PATH',
  'TIM_HEADLESS_URL',
  'TIM_INTERACTIVE',
  'TIM_LOAD_GLOBAL_CONFIG',
  'TIM_NO_SERVER',
  'TIM_NONINTERACTIVE',
  'TIM_NOTIFY_SUPPRESS',
  'TIM_NOTIFY_SUPPRESS_INNER',
  'TIM_OUTPUT_SOCKET',
  'TIM_RUNNER_SERVER_URL',
  'TIM_RUNNER_TOKEN',
  'TIM_SERVER_HOSTNAME',
  'TIM_SERVER_PORT',
  'TIM_SUMMARY_ENABLED',
  'TIM_USER',
  'TIM_WEBHOOK_POLL_INTERVAL',
  'TIM_WEBHOOK_SERVER_URL',
  'TIM_WS_BEARER_TOKEN',
  'TIM_WS_PORT',
]);

function toHeadlessPlanSummary(row: PlanRow | null): HeadlessPlanSummary | undefined {
  if (!row) {
    return undefined;
  }

  return {
    id: row.plan_id,
    uuid: row.uuid,
    title: row.title ?? undefined,
  };
}

export async function createBunSpawnAgent(_options: { cwd: string }): Promise<SpawnAgentFn> {
  const inheritedEnv = scrubParentTimEnvironment(process.env);
  // Parallel agent runs cannot share a primary workspace or interactive stdin.
  return async (planId: number, cwd: string): Promise<SpawnAgentResult> => {
    const args = buildChildAgentArgs(planId);
    const env = await buildWorkspaceCommandEnv(cwd, undefined, { inheritedEnv });

    const logFile = createLogFile('agent-multi-child', planId);
    try {
      const proc = Bun.spawn([resolveTimExecutable(), ...args], {
        cwd,
        env,
        stdin: 'ignore',
        stdout: logFile.fd,
        stderr: logFile.fd,
        detached: true,
      });
      fs.closeSync(logFile.fd);
      return {
        exited: proc.exited,
        pid: proc.pid,
        // Let the orchestrator exit on "end session" while the child keeps running.
        detach: () => proc.unref(),
      };
    } catch (err) {
      fs.closeSync(logFile.fd);
      throw err;
    }
  };
}

function scrubParentTimEnvironment(
  inheritedEnv: NodeJS.ProcessEnv
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};

  for (const [key, value] of Object.entries(inheritedEnv)) {
    if (shouldPassParentTimEnvironmentVariable(key)) {
      env[key] = value;
    }
  }

  return env;
}

function shouldPassParentTimEnvironmentVariable(key: string): boolean {
  if (!key.startsWith('TIM_')) {
    return true;
  }
  // The child executable and any tim processes it launches must use the same
  // configured tim binary, even if TIM_PATH becomes a reserved variable later.
  if (key === 'TIM_PATH') {
    return true;
  }
  if (RESERVED_TIM_ENVIRONMENT_VARIABLE_SET.has(key)) {
    return false;
  }
  return TIM_CHILD_ENV_PASSTHROUGH.has(key);
}

export function buildChildAgentArgs(
  planId: number,
  options: { terminalInput?: boolean } = {}
): string[] {
  const args = ['agent', String(planId)];
  args.push('--auto-workspace');
  if (options.terminalInput !== true) {
    args.push('--no-terminal-input');
  }
  return args;
}

function getHeadlessPlanRow(options: {
  explicitEpicRow: PlanRow | null;
  inferredParentUuid?: string;
  db: ReturnType<typeof getDatabase>;
}): PlanRow | null {
  if (options.explicitEpicRow) {
    return options.explicitEpicRow;
  }
  // Root-level sibling runs have no shared parent plan to attribute the
  // orchestrator session to; keep the existing unattributed-session behavior.
  if (!options.inferredParentUuid) {
    return null;
  }
  return getPlanByUuid(options.db, options.inferredParentUuid);
}

export async function handleAgentMultiCommand(
  planIds: number[],
  options: AgentMultiCommandOptions,
  globalOptions: AgentMultiGlobalOptions
): Promise<void> {
  await runWithHeadlessAdapterIfEnabled({
    enabled: !isTunnelActive(),
    command: 'agent-multi',
    interactive: false,
    callback: async () => {
      await runAgentMultiCommand(planIds, options, globalOptions);
    },
  });
}

async function runAgentMultiCommand(
  planIds: number[],
  options: AgentMultiCommandOptions,
  globalOptions: AgentMultiGlobalOptions
): Promise<void> {
  if (planIds.length === 0) {
    throw new Error('At least one plan ID is required.');
  }
  const seenPlanIds = new Set<number>();
  for (const planId of planIds) {
    if (seenPlanIds.has(planId)) {
      throw new Error(`Duplicate plan id in input: ${planId}`);
    }
    seenPlanIds.add(planId);
  }

  const repoRoot = await getGitRoot();
  const context = await resolveProjectContext(repoRoot);
  const db = getDatabase();

  const allPlans =
    context.projectId === null ? [] : getAgentMultiPlansForProject(db, context.projectId);

  const allPlansById = new Map(allPlans.map((plan) => [plan.planId, plan]));
  const selectedPlans = planIds.map((planId) => {
    const plan = allPlansById.get(planId);
    if (!plan) {
      throw new Error(`Plan ${planId} not found.`);
    }
    return plan;
  });

  const epicRow =
    options.epic && context.projectId !== null
      ? getPlanByPlanId(db, context.projectId, options.epic)
      : null;
  if (options.epic && !epicRow) {
    throw new Error(`Epic plan ${options.epic} not found.`);
  }

  const validation = validateSelection(selectedPlans, {
    allPlans,
    epicUuid: epicRow?.uuid,
  });
  if (!validation.ok) {
    throw new SelectionValidationError(validation);
  }
  const autoRun =
    context.projectId === null
      ? null
      : parseAutoRunSetting(getProjectSetting(db, context.projectId, AUTO_RUN_SETTING_KEY));
  if (autoRun?.enabled && context.projectId !== null) {
    const project = getProjectById(db, context.projectId);
    if (!project) throw new Error('Project not found.');
    const config = await loadEffectiveConfig(globalOptions.config, { cwd: repoRoot });
    const batch = await beginSyncBatch(db, config);
    for (const plan of selectedPlans) {
      const row = getPlanByUuid(db, plan.uuid);
      if (!row) throw new Error(`Plan ${plan.planId} not found.`);
      addPlanSetScalarToBatch(batch, project.uuid, {
        planUuid: plan.uuid,
        field: 'status',
        value: 'queued',
        baseRevision: row.revision,
      });
    }
    await batch.commit();
    console.log(`Queued ${selectedPlans.length} plan(s) for automatic execution.`);
    return;
  }
  const headlessPlanRow = getHeadlessPlanRow({
    explicitEpicRow: epicRow,
    inferredParentUuid: validation.sharedParentUuid,
    db,
  });
  const headlessPlan = toHeadlessPlanSummary(headlessPlanRow);
  if (headlessPlan) {
    updateHeadlessSessionInfo({
      planId: headlessPlan.id,
      planUuid: headlessPlan.uuid,
      planTitle: headlessPlan.title,
    });
  }

  const runner = new MultiAgentRunner({
    plans: selectedPlans,
    allPlans,
    epicUuid: epicRow?.uuid,
    maxParallel: options.maxParallel,
    cwd: repoRoot,
    spawnAgent: await createBunSpawnAgent({
      cwd: repoRoot,
    }),
    readPlan: async (planUuid: string) => {
      await refreshBeforeRead();
      return getPlanByUuid(db, planUuid);
    },
  });
  const result = await runWithEndSessionStop(runner);
  if (!result.success && !result.stopped) {
    process.exitCode = 1;
  }
}

/**
 * Connect the headless "end session" request to the runner. Ending the session
 * stops new agents from starting but does not kill the running agents.
 */
export async function runWithEndSessionStop(
  runner: Pick<MultiAgentRunner, 'run' | 'requestStop'>
): Promise<MultiAgentRunResult> {
  const adapter = getLoggerAdapter();
  if (!(adapter instanceof HeadlessAdapter)) {
    return runner.run();
  }

  const stop = (): void => runner.requestStop();
  adapter.setEndSessionHandler(stop);
  adapter.setForceEndSessionHandler(stop);
  if (adapter.hasSessionEndRequest) {
    stop();
  }
  try {
    return await runner.run();
  } finally {
    adapter.setEndSessionHandler(undefined);
    adapter.setForceEndSessionHandler(undefined);
  }
}
