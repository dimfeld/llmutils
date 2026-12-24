import { TIM_LAUNCH_REQUEST_ID_ENV } from '$tim/session_environment.js';
import {
  buildPlanActionCommand,
  buildPrActionCommand,
  type PlanCommandAction,
  type PrCommandAction,
  type TimActionCommand,
} from '$tim/launch/action_command.js';
import type { PrAction } from '$tim/launch/action_spec.js';
import type { ReviewParts } from '$tim/db/pr_review_guide_run.js';
import type { ReviewCommandTrigger } from '$common/github/review_command.js';
import {
  createLogFile as createLogFileImpl,
  formatLogFileName as formatLogFileNameImpl,
} from '../../common/log_files.js';
import {
  spawnDetachedTimProcess,
  type SpawnDetachedTimProcess,
  type SpawnProcessResult,
  type SpawnTargetProcessResult,
} from '$tim/launch/spawn_process.js';
import type { ProjectKind } from '$tim/db/project.js';
import type { SessionToolSet } from '$tim/executors/shared/session_management_tools.js';
import { buildProjectChatArgs } from '$tim/launch/launch_request.js';

export type {
  SpawnProcessFailure,
  SpawnProcessResult,
  SpawnProcessSuccess,
  SpawnTargetProcessResult,
  SpawnTargetProcessSuccess,
} from '$tim/launch/spawn_process.js';

export const createLogFile = createLogFileImpl;
export const formatLogFileName = formatLogFileNameImpl;

type PrFixExecutor = Extract<PrAction, { type: 'pr-fix' }>['executor'];

export {
  buildDirectoryChatPrompt,
  buildPlanChatPrompt,
  buildPrChatPrompt,
  buildProjectDirectoryChatPrompt,
  buildTrunkChatPrompt,
  CHAT_WAIT_INSTRUCTION,
  type ChatPromptOptions,
} from '$tim/launch/chat_prompts.js';

function spawnTimProcess(
  targetLabel: string,
  planId: number | null,
  args: string[],
  cwd: string,
  envOverrides?: Record<string, string>
): Promise<SpawnTargetProcessResult> {
  return spawnDetachedTimProcess({
    targetLabel,
    planId,
    args,
    cwd,
    envOverrides,
    logPrefix: '[web-ui]',
  });
}

async function spawnPlanTimProcess(
  targetLabel: string,
  planId: number,
  args: string[],
  cwd: string,
  envOverrides?: Record<string, string>
): Promise<SpawnProcessResult> {
  const result = await spawnTimProcess(targetLabel, planId, args, cwd, envOverrides);
  return result.success ? { ...result, planId } : result;
}

function spawnCommand(
  { targetLabel, planId, args, envOverrides }: TimActionCommand,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(targetLabel, planId, args, cwd, envOverrides);
}

async function spawnPlanAction(
  planId: number,
  cwd: string,
  action: PlanCommandAction,
  extraEnv?: Record<string, string>
): Promise<SpawnProcessResult> {
  const command = buildPlanActionCommand(planId, action);
  const envOverrides = extraEnv ? { ...command.envOverrides, ...extraEnv } : command.envOverrides;
  const result = await spawnCommand({ ...command, envOverrides }, cwd);
  return result.success ? { ...result, planId } : result;
}

function spawnPrAction(
  prUrl: string,
  cwd: string,
  action: PrCommandAction
): Promise<SpawnTargetProcessResult> {
  return spawnCommand(buildPrActionCommand({ prUrl }, action), cwd);
}

export function spawnGenerateProcess(planId: number, cwd: string): Promise<SpawnProcessResult> {
  return spawnPlanAction(planId, cwd, { type: 'generate' });
}

export function spawnAgentProcess(planId: number, cwd: string): Promise<SpawnProcessResult> {
  return spawnPlanAction(planId, cwd, { type: 'agent' });
}

export interface ProjectChatLaunch {
  /** The web interface finds the session by this ID. */
  chatId: string;
  /** The primary workspace of the project. */
  cwd: string;
  executor: string;
  model?: string;
  /** The complete first message. */
  prompt: string;
  /** Custom session title. */
  title?: string;
  /** The session tools to install. The server still decides if the chat can use them. */
  sessionTools?: SessionToolSet;
  /** Run on the head branch of this pull request. Without it, the chat runs on trunk. */
  pullRequest?: { number: number; headBranch: string } | null;
  /** A `directory` project chat runs in `cwd` with no trunk or workspace setup. */
  projectKind?: ProjectKind | null;
}

/**
 * Start a chat about a project. It is not linked to a pull request in the session info, also when
 * it runs on the branch of one, because "Chat with PR" opens the chat that is linked to the PR.
 */
export async function spawnProjectChatProcess(
  launch: ProjectChatLaunch,
  spawn: SpawnDetachedTimProcess = spawnDetachedTimProcess
): Promise<SpawnTargetProcessResult> {
  const { chatId, cwd } = launch;
  return spawn({
    targetLabel: `project chat ${chatId}`,
    planId: null,
    args: buildProjectChatArgs(launch),
    cwd,
    envOverrides: { [TIM_LAUNCH_REQUEST_ID_ENV]: chatId },
    logPrefix: '[web-ui]',
  });
}

export interface PrFixSpawnOptions {
  /** End without user input, and record the items that need a decision of the user. */
  unattended: boolean;
  stack?: boolean;
  executor?: PrFixExecutor;
  model?: string;
}

export function spawnPrFixForPrProcess(
  prUrl: string,
  cwd: string,
  selection: PrFixSpawnOptions
): Promise<SpawnTargetProcessResult> {
  return spawnPrAction(prUrl, cwd, { type: 'pr-fix', ...selection });
}

export function spawnCiFixForPrProcess(
  prUrl: string,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnPrAction(prUrl, cwd, { type: 'ci-fix' });
}

export function spawnPrRebaseForPrProcess(
  prUrl: string,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnPrAction(prUrl, cwd, { type: 'rebase' });
}

export async function spawnShepherdBotRunProcess(
  runId: number,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    `shepherd bot run ${runId}`,
    null,
    ['shepherd-bot', 'run', String(runId)],
    cwd,
    { TIM_HIDE_PLAN_DETAILS: '1' }
  );
}

export async function spawnTriageBotRunProcess(
  runId: number,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    `triage bot run ${runId}`,
    null,
    ['triage-bot', 'run', String(runId)],
    cwd,
    { TIM_HIDE_PLAN_DETAILS: '1' }
  );
}

export async function spawnCorrectRunProcess(
  runId: number,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    `correct run ${runId}`,
    null,
    ['correct', 'run', '--run-id', String(runId)],
    cwd,
    { TIM_HIDE_PLAN_DETAILS: '1' }
  );
}

export async function spawnBoardflowInboxPrepareProcess(
  threadRowId: number,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    `Boardflow inbox preparation ${threadRowId}`,
    null,
    ['boardflow-inbox', 'prepare', String(threadRowId)],
    cwd,
    { TIM_HIDE_PLAN_DETAILS: '1' }
  );
}

export async function spawnBoardflowKbRunProcess(
  runId: number,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    `Boardflow KB integration run ${runId}`,
    null,
    ['boardflow-kb', 'run', String(runId)],
    cwd,
    { TIM_HIDE_PLAN_DETAILS: '1' }
  );
}

export async function spawnScheduledTaskRunProcess(
  { scheduledTaskId, runId }: { scheduledTaskId: number; runId: number },
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    `scheduled task run ${runId}`,
    null,
    ['scheduled-task', 'run', String(scheduledTaskId), '--run-id', String(runId)],
    cwd,
    { TIM_HIDE_PLAN_DETAILS: '1' }
  );
}

/** Start the review guide command for a `pr_review_guide_run` row. At least one part is wanted. */
export async function spawnPrReviewGuideCommentProcess(
  prNumber: number,
  cwd: string,
  options: { runId: number; parts: ReviewParts }
): Promise<SpawnProcessResult> {
  const { runId, parts } = options;
  return spawnPlanTimProcess(
    `pr ${prNumber}`,
    prNumber,
    [
      'pr',
      'review-guide-comment',
      String(prNumber),
      ...(parts.guide ? [] : ['--review-only']),
      ...(parts.review ? [] : ['--no-post-review']),
      '--run-id',
      String(runId),
      '--auto-workspace',
      '--no-terminal-input',
      '--non-interactive',
    ],
    cwd
  );
}

export async function spawnPrReviewCommandProcess(
  prNumber: number,
  trigger: ReviewCommandTrigger,
  cwd: string
): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    `pr ${prNumber}`,
    prNumber,
    [
      'pr',
      'review-guide-comment',
      String(prNumber),
      '--review-only',
      ...(trigger.kind === 'comment'
        ? ['--trigger-comment-id', String(trigger.commentId)]
        : ['--trigger-label', trigger.label]),
      '--auto-workspace',
      '--no-terminal-input',
      '--non-interactive',
    ],
    cwd
  );
}
