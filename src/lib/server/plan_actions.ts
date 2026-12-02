import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

import { resolveConfiguredTimExecutable } from '../../common/tim_executable.js';
import {
  readDaemonProcessStatus,
  TIM_DAEMON_PAYLOAD_ENV,
  type DaemonProcessPayload,
} from '../../common/daemon_process.js';
import { buildWorkspaceCommandEnv } from '$common/env.js';
import { TIM_LINKED_PR_URL_ENV } from '$tim/headless.js';
import { loadEffectiveConfig } from '$tim/configLoader.js';
import type { ReviewCommandTrigger } from '$common/github/review_command.js';
import {
  createLogFile as createLogFileImpl,
  formatLogFileName as formatLogFileNameImpl,
  type LogFileInfo,
} from '../../common/log_files.js';

export const createLogFile = createLogFileImpl;
export const formatLogFileName = formatLogFileNameImpl;

const EARLY_EXIT_CHECK_DELAY_MS = 2000;

export interface SpawnProcessSuccess {
  success: true;
  planId: number;
  /** True when the process exited with code 0 within the early-exit check window. */
  earlyExit?: boolean;
}

export interface SpawnTargetProcessSuccess {
  success: true;
  planId?: number;
  /** True when the process exited with code 0 within the early-exit check window. */
  earlyExit?: boolean;
}

export interface SpawnProcessFailure {
  success: false;
  error: string;
}

export type SpawnProcessResult = SpawnProcessSuccess | SpawnProcessFailure;
export type SpawnTargetProcessResult = SpawnTargetProcessSuccess | SpawnProcessFailure;

function waitForSpawnWindow(delayMs = EARLY_EXIT_CHECK_DELAY_MS): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function removeStatusFile(statusPath: string): void {
  try {
    fs.unlinkSync(statusPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[web-ui] Failed to remove daemon status file ${statusPath}`, error);
    }
  }
}

function describeCommand(args: string[]): string {
  return ['tim', ...args].join(' ');
}

function describeTarget(kind: 'plan' | 'pr', id: number | string): string {
  return `${kind} ${id}`;
}

const CHAT_WAIT_INSTRUCTION =
  "This is an interactive chat session. Wait for the user's first question before doing anything. Until the user sends that question, do not read files, inspect the repository, run commands, query GitHub, or perform any other inspection or action.";

const CHAT_INITIAL_PROMPT_INSTRUCTION = 'This is an interactive chat session.';

/**
 * Build a chat prompt. Without an initial prompt, the model waits for the user's first
 * question. With one, the model gets the user's first request immediately.
 */
function buildChatPrompt(context: string, initialPrompt: string | undefined): string {
  const trimmed = initialPrompt?.trim();
  if (!trimmed) {
    return `${CHAT_WAIT_INSTRUCTION} ${context}`;
  }
  return `${CHAT_INITIAL_PROMPT_INSTRUCTION} ${context}\n\nThe user's first request:\n\n${trimmed}`;
}

export function buildPlanChatPrompt(planId: number, initialPrompt?: string): string {
  return buildChatPrompt(
    `This chat is about plan ${planId}. Use the plan and repository context as needed to answer the user's questions. Do not change files unless the user explicitly asks you to.`,
    initialPrompt
  );
}

export function buildPrChatPrompt(prUrl: string, initialPrompt?: string): string {
  return buildChatPrompt(
    `This chat is about pull request ${prUrl}. Answer the user's questions using the repository context as needed. You may use gh to read the pull request's diff and description or read any stored tim review guide for this PR if that additional context would help, but do not assume that either is needed. Do not change files unless the user explicitly asks you to.`,
    initialPrompt
  );
}

export function buildProjectChatPrompt(initialPrompt?: string): string {
  return buildChatPrompt(
    "This chat is about the current project. Use the repository context as needed to answer the user's questions. Do not change files unless the user explicitly asks you to.",
    initialPrompt
  );
}

export function buildTrunkChatPrompt(initialPrompt?: string): string {
  return buildChatPrompt(
    'This chat is about the current project and runs in a workspace on the trunk branch. The user will usually ask you to do project management tasks, such as running tim commands for plans. Use the repository context as needed. Do not change files, commit, or push unless the user explicitly asks you to.',
    initialPrompt
  );
}

export function buildProjectChatFinishPrompt(input: {
  branch: string;
  trunk: string;
  workflow: 'pr-based' | 'trunk-based' | 'squash-rebase';
  chatId: string;
}): string {
  if (input.workflow === 'pr-based') {
    return `Finish the work on \`${input.branch}\`. Inspect the branch and working copy, fetch the latest \`${input.trunk}\` from origin, and create a pull request from \`${input.branch}\` into \`${input.trunk}\`. Use a descriptive title and body. If a pull request already exists, report its URL. Report the final pull request URL.`;
  }
  const squash =
    input.workflow === 'squash-rebase'
      ? `Squash the chat commits into one commit with a descriptive message and a \`Project-Chat-Id: ${input.chatId}\` trailer. Rebase that commit onto the updated \`${input.trunk}\`.`
      : `Squash the chat commits into one commit with a descriptive message. Rebase that commit onto the updated \`${input.trunk}\`.`;
  const finishBranch =
    input.workflow === 'squash-rebase'
      ? `After the push succeeds, remove \`${input.branch}\` locally and on origin if it exists. Do not create a pull request.`
      : 'Do not create a pull request.';
  const priorIntegration =
    input.workflow === 'squash-rebase'
      ? `Before rewriting the branch, check \`origin/${input.trunk}\` for a commit with the \`Project-Chat-Id: ${input.chatId}\` trailer. If it is present, report that the chat is already integrated and stop.`
      : '';
  return `# Finish project chat work

The work is on \`${input.branch}\`. The target is \`${input.trunk}\`. Work in the current workspace. Use Jujutsu (jj) for version control if this is a jj workspace; otherwise use Git.

1. Inspect the branch and working copy. Keep all changes that belong to the chat. Do not rewrite unrelated branches.${priorIntegration ? ` ${priorIntegration}` : ''}
2. Fetch the latest \`${input.trunk}\` from origin. ${squash}
3. If the rebase has conflicts, inspect both sides, resolve each conflict according to the current code, continue, and run relevant checks. Do not discard either side without examining it.
4. Check the remote \`${input.trunk}\` tip immediately before pushing. If it moved, fetch and rebase again, resolve conflicts, and repeat the checks.
5. Push directly to \`origin/${input.trunk}\` as a fast-forward update. Never force-update it. If the push is rejected because the target moved, fetch, rebase, check, and retry until it succeeds.
6. ${finishBranch}

If a conflict cannot be resolved from the available evidence, report a line starting with \`FAILED:\` and explain what decision is needed. Report the final \`${input.trunk}\` revision when finished.`;
}

async function spawnTimProcess(
  targetLabel: string,
  planId: number | null,
  args: string[],
  cwd: string,
  envOverrides?: Record<string, string>
): Promise<SpawnTargetProcessResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  let logFile: LogFileInfo | undefined;
  let logFileIsOpen = false;
  let statusPath: string | undefined;

  const closeLogFile = (): void => {
    if (logFile && logFileIsOpen) {
      fs.closeSync(logFile.fd);
      logFileIsOpen = false;
    }
  };

  try {
    const command = args[0];
    const projectConfig = await loadEffectiveConfig(undefined, { cwd, quiet: true });
    const configuredTimPath = projectConfig.timPath?.trim();
    const executable = resolveConfiguredTimExecutable(configuredTimPath);
    console.info(`[web-ui] Starting ${describeCommand(args)} for ${targetLabel} in ${cwd}`);
    logFile = createLogFile(command, planId ?? 0);
    logFileIsOpen = true;
    const env: Record<string, string> = {
      ...(await buildWorkspaceCommandEnv(
        cwd,
        configuredTimPath ? { ...envOverrides, TIM_PATH: executable } : envOverrides
      )),
      ...(configuredTimPath ? { TIM_PATH: executable } : {}),
    };

    statusPath = `${logFile.path}.${randomUUID()}.daemon-status`;
    const payload: DaemonProcessPayload = {
      launcherCommand: [executable],
      workerCommand: [executable, ...args],
      statusPath,
      startupCheckDelayMs: EARLY_EXIT_CHECK_DELAY_MS,
    };
    env[TIM_DAEMON_PAYLOAD_ENV] = JSON.stringify(payload);

    proc = Bun.spawn([executable, '__daemon-launch'], {
      cwd,
      env,
      stdin: 'ignore',
      stdout: logFile.fd,
      stderr: logFile.fd,
      detached: true,
    });

    // The launcher exits only after the monitor has spawned the real command.
    // At that point the monitor/worker subtree has been reparented away from us.
    const launcherExitCode = await proc.exited;
    if (launcherExitCode !== 0) {
      const logContents = fs.readFileSync(logFile.path, 'utf-8').trim();
      removeStatusFile(statusPath);
      closeLogFile();
      return {
        success: false,
        error: logContents || `Failed to daemonize tim ${args[0]} (exit code ${launcherExitCode})`,
      };
    }

    closeLogFile();
    await waitForSpawnWindow();
    const status = readDaemonProcessStatus(statusPath);
    removeStatusFile(statusPath);

    if (status?.state === 'failed') {
      const logContents = fs.readFileSync(logFile.path, 'utf-8').trim();
      return { success: false, error: logContents || status.error };
    }
    if (status?.state === 'exited') {
      if (status.exitCode === 0) {
        console.info(
          `[web-ui] ${describeCommand(args)} for ${targetLabel} exited successfully during startup`
        );
        return { success: true, ...(planId == null ? {} : { planId }), earlyExit: true };
      }
      const logContents = fs.readFileSync(logFile.path, 'utf-8').trim();
      return {
        success: false,
        error:
          logContents ||
          (status.exitCode === null
            ? `tim ${args[0]} exited early from signal ${status.signalCode ?? 'unknown'}`
            : `tim ${args[0]} exited early with code ${status.exitCode}`),
      };
    }
  } catch (err) {
    closeLogFile();
    if (statusPath) {
      removeStatusFile(statusPath);
    }
    console.error(`[web-ui] Failed to start ${describeCommand(args)} for ${targetLabel}`, err);
    return {
      success: false,
      error: `Failed to start tim ${args[0]}: ${err as Error}`,
    };
  }

  console.info(`[web-ui] ${describeCommand(args)} for ${targetLabel} is running detached`);
  return { success: true, ...(planId == null ? {} : { planId }) };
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

export async function spawnGenerateProcess(
  planId: number,
  cwd: string
): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    ['generate', String(planId), '--auto-workspace', '--no-terminal-input'],
    cwd
  );
}

export async function spawnAgentProcess(planId: number, cwd: string): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    ['agent', String(planId), '--auto-workspace', '--no-terminal-input'],
    cwd
  );
}

export async function spawnAgentMultiProcess(
  epicPlanId: number,
  planIds: number[],
  cwd: string
): Promise<SpawnProcessResult> {
  if (planIds.length === 0) {
    return { success: false, error: 'At least one plan ID is required.' };
  }

  return spawnPlanTimProcess(
    `epic ${epicPlanId} plans ${planIds.join(', ')}`,
    epicPlanId,
    [
      'agent-multi',
      ...planIds.map((planId) => String(planId)),
      '--epic',
      String(epicPlanId),
      '--no-terminal-input',
      '--non-interactive',
    ],
    cwd
  );
}

export async function spawnChatProcess(
  planId: number,
  cwd: string,
  executor: string,
  model?: string,
  sessionEnv?: Record<string, string>,
  initialPrompt?: string
): Promise<SpawnProcessResult> {
  const args = [
    'chat',
    buildPlanChatPrompt(planId, initialPrompt),
    '--plan',
    String(planId),
    '--executor',
    executor,
    '--auto-workspace',
  ];
  if (model !== undefined) {
    args.push('--model', model);
  }
  args.push('--no-terminal-input');

  return spawnPlanTimProcess(describeTarget('plan', planId), planId, args, cwd, sessionEnv);
}

export async function spawnChatForPrProcess(
  prUrl: string,
  cwd: string,
  executor: string,
  model?: string,
  sessionEnv: Record<string, string> = {},
  initialPrompt?: string
): Promise<SpawnTargetProcessResult> {
  const prompt = buildPrChatPrompt(prUrl, initialPrompt);
  const args = ['chat', prompt, '--executor', executor, '--auto-workspace'];
  if (model !== undefined) args.push('--model', model);
  args.push('--no-terminal-input');
  return spawnTimProcess(describeTarget('pr', prUrl), null, args, cwd, {
    TIM_HIDE_PLAN_DETAILS: '1',
    [TIM_LINKED_PR_URL_ENV]: prUrl,
    ...sessionEnv,
  });
}

export async function spawnProjectChatProcess(
  chatId: string,
  cwd: string,
  executor: string,
  model?: string,
  options: { trunk?: boolean; initialPrompt?: string } = {}
): Promise<SpawnTargetProcessResult> {
  const args = [
    'chat',
    options.trunk
      ? buildTrunkChatPrompt(options.initialPrompt)
      : buildProjectChatPrompt(options.initialPrompt),
    '--executor',
    executor,
    '--auto-workspace',
    '--project-chat-id',
    chatId,
  ];
  if (options.trunk) args.push('--trunk');
  if (model !== undefined) args.push('--model', model);
  args.push('--no-terminal-input');
  return spawnTimProcess(`${options.trunk ? 'trunk' : 'project'} chat ${chatId}`, null, args, cwd);
}

export async function spawnProjectChatFinishProcess(
  input: Parameters<typeof buildProjectChatFinishPrompt>[0] & { cwd: string }
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    `finish project chat ${input.chatId}`,
    null,
    [
      'chat',
      buildProjectChatFinishPrompt(input),
      '--executor',
      'codex-cli',
      '--model',
      'gpt-6-luna',
      '--auto-workspace',
      '--project-chat-id',
      input.chatId,
      '--project-chat-finish',
      '--no-workspace-sync',
      '--no-terminal-input',
    ],
    input.cwd
  );
}

export async function spawnRebaseProcess(planId: number, cwd: string): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    ['rebase', String(planId), '--auto-workspace', '--no-terminal-input'],
    cwd
  );
}

export interface PrFixExecutorSelection {
  executor?: string;
  model?: string;
}

function prFixExecutorArgs(selection: PrFixExecutorSelection): string[] {
  const args: string[] = [];
  if (selection.executor !== undefined) args.push('--executor', selection.executor);
  if (selection.model !== undefined) args.push('--model', selection.model);
  return args;
}

export async function spawnPrFixProcess(
  planId: number,
  cwd: string,
  selection: PrFixExecutorSelection = {}
): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    [
      'pr',
      'fix',
      String(planId),
      ...prFixExecutorArgs(selection),
      '--auto-workspace',
      '--no-terminal-input',
    ],
    cwd
  );
}

export async function spawnCiFixProcess(planId: number, cwd: string): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    ['pr', 'fix-ci', String(planId), '--auto-workspace', '--no-terminal-input'],
    cwd
  );
}

export async function spawnPrFixForPrProcess(
  prUrlOrNumber: string,
  cwd: string,
  selection: PrFixExecutorSelection = {}
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    describeTarget('pr', prUrlOrNumber),
    null,
    [
      'pr',
      'fix',
      '--pr',
      prUrlOrNumber,
      ...prFixExecutorArgs(selection),
      '--auto-workspace',
      '--no-terminal-input',
    ],
    cwd,
    { [TIM_LINKED_PR_URL_ENV]: prUrlOrNumber }
  );
}

export async function spawnCiFixForPrProcess(
  prUrlOrNumber: string,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    describeTarget('pr', prUrlOrNumber),
    null,
    ['pr', 'fix-ci', '--pr', prUrlOrNumber, '--auto-workspace', '--no-terminal-input'],
    cwd,
    { [TIM_LINKED_PR_URL_ENV]: prUrlOrNumber }
  );
}

export async function spawnPrRebaseForPrProcess(
  prUrlOrNumber: string,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    describeTarget('pr', prUrlOrNumber),
    null,
    ['pr', 'rebase', '--pr', prUrlOrNumber, '--auto-workspace', '--no-terminal-input'],
    cwd,
    { [TIM_LINKED_PR_URL_ENV]: prUrlOrNumber }
  );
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

export async function spawnAutoreviewProcess(
  planId: number,
  cwd: string
): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    ['autoreview', String(planId), '--no-terminal-input'],
    cwd
  );
}

export async function spawnAutoreviewForPrProcess(
  prUrlOrNumber: string,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    describeTarget('pr', prUrlOrNumber),
    null,
    ['autoreview', '--pr', prUrlOrNumber, '--no-terminal-input'],
    cwd,
    { TIM_HIDE_PLAN_DETAILS: '1', [TIM_LINKED_PR_URL_ENV]: prUrlOrNumber }
  );
}

export async function spawnShellProcess(planId: number, cwd: string): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    ['shell', String(planId), '--auto-workspace', '--non-interactive'],
    cwd,
    { TIM_HIDE_PLAN_DETAILS: '1' }
  );
}

export async function spawnShellForPrProcess(
  prUrlOrNumber: string,
  cwd: string
): Promise<SpawnTargetProcessResult> {
  return spawnTimProcess(
    describeTarget('pr', prUrlOrNumber),
    null,
    ['shell', '--pr', prUrlOrNumber, '--auto-workspace', '--non-interactive'],
    cwd,
    { TIM_HIDE_PLAN_DETAILS: '1', [TIM_LINKED_PR_URL_ENV]: prUrlOrNumber }
  );
}

export async function spawnPrCreateProcess(
  planId: number,
  cwd: string
): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    ['pr', 'create', String(planId), '--auto-workspace', '--no-terminal-input'],
    cwd
  );
}

export async function spawnPrStackProcess(
  planId: number,
  cwd: string
): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    ['pr', 'split', String(planId), '--auto-workspace', '--no-terminal-input'],
    cwd
  );
}

export async function spawnReviewProcess(planId: number, cwd: string): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    [
      'review',
      String(planId),
      '--auto-workspace',
      '--no-terminal-input',
      '--save-issues',
      '--no-autofix',
    ],
    cwd
  );
}

export async function spawnProofProcess(planId: number, cwd: string): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    ['proof', String(planId), '--auto-workspace', '--no-terminal-input'],
    cwd
  );
}

export async function spawnUploadArtifactsProcess(
  planId: number,
  cwd: string
): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    ['pr', 'upload-artifacts', String(planId), '--auto-workspace', '--no-terminal-input'],
    cwd
  );
}

export async function spawnUpdateDocsProcess(
  planId: number,
  cwd: string
): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('plan', planId),
    planId,
    ['update-docs', String(planId), '--auto-workspace', '--no-terminal-input'],
    cwd
  );
}

export async function spawnPrReviewGuideProcess(
  prNumber: number,
  cwd: string,
  envOverrides?: Record<string, string>,
  options: { guideOnly?: boolean } = {}
): Promise<SpawnProcessResult> {
  const args = ['pr', 'review-guide', String(prNumber), '--auto-workspace'];
  if (options.guideOnly === true) {
    args.push('--guide-only');
  }

  return spawnPlanTimProcess(describeTarget('pr', prNumber), prNumber, args, cwd, envOverrides);
}

export async function spawnPlanReviewGuideProcess(
  planId: number,
  cwd: string,
  options: { guideOnly?: boolean } = {}
): Promise<SpawnProcessResult> {
  const args = ['review-guide', 'generate', String(planId), '--auto-workspace'];
  if (options.guideOnly === true) {
    args.push('--guide-only');
  }

  return spawnPlanTimProcess(describeTarget('plan', planId), planId, args, cwd);
}

export async function spawnPrReviewGuideCommentProcess(
  prNumber: number,
  cwd: string
): Promise<SpawnProcessResult> {
  return spawnPlanTimProcess(
    describeTarget('pr', prNumber),
    prNumber,
    [
      'pr',
      'review-guide-comment',
      String(prNumber),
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
    describeTarget('pr', prNumber),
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
