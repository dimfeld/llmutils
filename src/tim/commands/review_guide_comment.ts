import * as fs from 'node:fs/promises';
import { REVIEW_GUIDE_COMMENT_MARKER } from '../../common/github/review_guide_comment_marker.js';
import * as path from 'node:path';
import { $ } from 'bun';
import type { Database } from 'bun:sqlite';
import { getGitRoot, getUsingJj } from '../../common/git.js';
import { parsePrOrIssueNumber } from '../../common/github/identifiers.js';
import { getGitHubAppInstallationTokenForOwner } from '../../common/github/app_auth.js';
import {
  isReviewCommandEnabled,
  REVIEW_COMMAND_PROJECT_SETTING_KEY,
  type ReviewCommandProjectSetting,
} from '../../common/github/review_command.js';
import {
  isReviewGuideCommentPostReviewEnabled,
  parseReviewGuideCommentProjectSetting,
  REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY,
  type ReviewGuideCommentProjectSetting,
} from '../../common/github/review_guide_comment_setting.js';
import {
  addIssueCommentReaction,
  removeIssueLabel,
  findPullRequestCommentByMarker,
  type IssueCommentReaction,
  parseOwnerRepoFromRepositoryId,
  postPullRequestComment,
  updatePullRequestComment,
} from '../../common/github/pull_requests.js';
import { log, warn } from '../../logging.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { getProject, type Project } from '../db/project.js';
import { getProjectSetting } from '../db/project_settings.js';
import {
  createPrReviewGuideRun,
  failUnfinishedReviewParts,
  getActiveReviewParts,
  getExistingReviewParts,
  getPrReviewGuideRun,
  updatePrReviewGuideRun,
  type PrReviewGuideRunRow,
  type ReviewPartStatus,
} from '../db/pr_review_guide_run.js';
import { getLinkedPlansByPrUrl } from '../db/pr_status.js';
import {
  buildExecutorAndLog,
  ClaudeCodeExecutorName,
  CodexCliExecutorName,
} from '../executors/index.js';
import { writeProjectSettingSet } from '../sync/write_router.js';
import { TMP_DIR } from '../plan_materialize.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { runWithHeadlessAdapterIfEnabled, updateHeadlessSessionInfo } from '../headless.js';
import { WorkspaceAutoSelector } from '../workspace/workspace_auto_selector.js';
import { resetReusedWorkspaceToRemote } from '../workspace/workspace_manager.js';
import { WorkspaceLock } from '../workspace/workspace_lock.js';
import { gatherPrContext, checkoutPrBranch, resolvePrUrl } from '../utils/pr_context_gathering.js';
import {
  buildReviewGuideCommentPrompt,
  JJ_NON_TEST_CHANGE_STATS_FILESET,
  type PrReviewMetadata,
} from './review_pr_prompt.js';
import { loadCustomReviewInstructions, resolveProjectContextForRepo } from './review_workflow.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { LATEST_GPT5_MODEL } from '../constants.js';
import type { TimConfig } from '../configSchema.js';
import { withReviewQueue } from './review_queue.js';
import { runAutomaticPrReview, type AutomaticPrReviewResult } from './review_guide_auto_review.js';
import {
  buildGuideCommentBody,
  formatAutoReviewStatus,
  type AutoReviewState,
} from './review_guide_comment_body.js';

/** Hidden marker used to detect an existing review-guide comment so we post at most one per PR. */
export { REVIEW_GUIDE_COMMENT_MARKER };
export { buildGuideCommentBody, formatAutoReviewStatus, type AutoReviewState };
interface RootCommandLike {
  parent?: RootCommandLike;
  opts?: () => {
    config?: string;
  };
}

export interface PrReviewGuideCommentOptions {
  executor?: string;
  model?: string;
  autoWorkspace?: boolean;
  nonInteractive?: boolean;
  terminalInput?: boolean;
  /** Re-post even if a review-guide comment already exists. */
  force?: boolean;
  /** Generate and print the guide, but do not post it to GitHub. */
  dryRun?: boolean;
  /**
   * Also generate review issues and post them as a GitHub review. When unset, the
   * project's reviewGuideComment.postReview setting decides.
   */
  postReview?: boolean;
  /**
   * Post only a new automatic review. Do not post, check for, or edit a guide comment.
   * Used by the `/tim review` PR comment command.
   */
  reviewOnly?: boolean;
  /** PR comment that requested the review. It gets 👀 at the start and 😕 on failure. */
  triggerCommentId?: number;
  /**
   * PR label that requested the review. It is removed after the review is posted, so adding
   * it again requests another review. It stays on the PR if the review fails.
   */
  triggerLabel?: string;
  /**
   * The `pr_review_guide_run` row that the process that started this command made. The command
   * takes over the row. The row also decides if a review is wanted when no option does.
   */
  runId?: number;
  verbose?: boolean;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Records the progress of this command in its `pr_review_guide_run` row. */
class ReviewRunRecorder {
  /** The row from --run-id, or null when there is none. */
  readonly claimedRun: PrReviewGuideRunRow | null;
  private runId: number | undefined;

  constructor(
    private readonly db: Database,
    private readonly options: { runId: number | undefined; dryRun: boolean }
  ) {
    this.claimedRun =
      options.runId !== undefined && !options.dryRun
        ? updatePrReviewGuideRun(db, options.runId, { pid: process.pid, error: null })
        : null;
    this.runId = this.claimedRun?.id;
  }

  get id(): number | undefined {
    return this.runId;
  }

  /** Write the first state of both parts, in a new row when there is no claimed one. */
  start(
    prUrl: string,
    statuses: { guideStatus: ReviewPartStatus | null; reviewStatus: ReviewPartStatus | null }
  ): void {
    if (this.options.dryRun) {
      return;
    }
    if (this.runId === undefined) {
      this.runId = createPrReviewGuideRun(this.db, { prUrl, ...statuses, pid: process.pid }).id;
    } else {
      updatePrReviewGuideRun(this.db, this.runId, statuses);
    }
  }

  update(statuses: {
    guideStatus?: ReviewPartStatus;
    reviewStatus?: ReviewPartStatus;
    error?: string;
  }): void {
    if (this.runId !== undefined) {
      updatePrReviewGuideRun(this.db, this.runId, statuses);
    }
  }

  /** The error of the guide must not replace the error of the review. */
  failGuide(err: unknown): void {
    const row = this.runId === undefined ? null : getPrReviewGuideRun(this.db, this.runId);
    if (row) {
      this.update({ guideStatus: 'failed', error: row.error ?? getErrorMessage(err) });
    }
  }

  failUnfinished(err: unknown): void {
    if (this.runId !== undefined) {
      failUnfinishedReviewParts(this.db, this.runId, getErrorMessage(err));
    }
  }
}

function getRootOptions(command: RootCommandLike | undefined): { config?: string } {
  let current = command;
  while (current?.parent) {
    current = current.parent;
  }
  return current?.opts?.() ?? {};
}

export function resolveCommentExecutor(
  executor: string | undefined,
  configuredExecutor?: string
): string {
  const selectedExecutor = executor ?? configuredExecutor;
  if (selectedExecutor === ClaudeCodeExecutorName || selectedExecutor === CodexCliExecutorName) {
    return selectedExecutor;
  }
  if (selectedExecutor) {
    throw new Error(
      `Unknown executor "${selectedExecutor}". Use "${ClaudeCodeExecutorName}" or "${CodexCliExecutorName}".`
    );
  }
  // The automatic guide comment is a short, single-pass task; default to codex-cli.
  return CodexCliExecutorName;
}

function buildPrMetadata(
  context: Awaited<ReturnType<typeof gatherPrContext>>,
  baseSha: string
): PrReviewMetadata {
  return {
    kind: 'pr',
    prUrl: context.prUrl,
    prNumber: context.prNumber,
    title: context.prStatus.title,
    author: context.prStatus.author,
    baseBranch: context.baseBranch,
    baseSha,
    headBranch: context.headBranch,
    owner: context.owner,
    repo: context.repo,
  };
}

export async function loadJjNonTestChangeStats(
  baseDir: string,
  baseSha: string
): Promise<string | null> {
  if (!(await getUsingJj(baseDir))) {
    return null;
  }

  const proc = Bun.spawn(
    ['jj', 'diff', '--stat', '-f', baseSha, JJ_NON_TEST_CHANGE_STATS_FILESET],
    {
      cwd: baseDir,
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (exitCode !== 0) {
    warn(
      `Failed to compute jj non-test change stats for review guide comment: ${stderr.trim() || `exit code ${exitCode}`}`
    );
    return null;
  }

  const trimmed = stdout.trim();
  return trimmed || null;
}

export function updateReviewGuideCommentSessionInfo(
  db: Database,
  context: Awaited<ReturnType<typeof gatherPrContext>>
): void {
  const linkedPlan = getLinkedPlansByPrUrl(db, [context.prUrl]).get(context.prUrl)?.[0];

  updateHeadlessSessionInfo({
    linkedPrUrl: context.prUrl,
    linkedPrNumber: context.prNumber,
    linkedPrTitle: context.prStatus.title ?? undefined,
    linkedPlanId: linkedPlan?.planId,
    linkedPlanUuid: linkedPlan?.planUuid,
    linkedPlanTitle: linkedPlan?.title ?? undefined,
  });
}

async function resolveCurrentProject(cwd: string = process.cwd()): Promise<Project> {
  const repoIdentity = await getRepositoryIdentity({ cwd });
  const parsedRepositoryId = parseOwnerRepoFromRepositoryId(repoIdentity.repositoryId);
  if (!parsedRepositoryId) {
    throw new Error(
      `Cannot resolve current project: ${repoIdentity.repositoryId} is not a recognized GitHub repository.`
    );
  }

  const project = getProject(getDatabase(), repoIdentity.repositoryId);
  if (!project) {
    throw new Error(
      `Project not found for current repository: ${parsedRepositoryId.owner}/${parsedRepositoryId.repo}`
    );
  }
  return project;
}

async function writeReviewGuideCommentSetting(
  patch: ReviewGuideCommentProjectSetting,
  command: RootCommandLike | undefined
): Promise<{ project: Project; setting: ReviewGuideCommentProjectSetting }> {
  const globalOpts = getRootOptions(command);
  const config = await loadEffectiveConfig(globalOpts.config, { cwd: process.cwd() });
  const project = await resolveCurrentProject();
  const db = getDatabase();
  const existing = parseReviewGuideCommentProjectSetting(
    getProjectSetting(db, project.id, REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY)
  );
  const setting: ReviewGuideCommentProjectSetting = { ...existing, ...patch };
  await writeProjectSettingSet(
    db,
    config,
    project.id,
    REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY,
    setting,
    'latest'
  );
  return { project, setting };
}

export interface PrReviewGuideCommentEnableOptions {
  /** Sets the postReview field. Named `review` so it does not collide with the parent command's --post-review. */
  review?: boolean;
}

export async function handlePrReviewGuideCommentEnableCommand(
  options: PrReviewGuideCommentEnableOptions,
  command: RootCommandLike | undefined
): Promise<void> {
  const { project, setting } = await writeReviewGuideCommentSetting(
    {
      enabled: true,
      ...(options.review !== undefined ? { postReview: options.review } : {}),
    },
    command
  );
  log(`Enabled automatic PR review-guide comments for ${project.repository_id}.`);
  log(
    `Automatic reviews with inline issue comments are ${setting.postReview === true ? 'enabled' : 'disabled'}.`
  );
}

export async function handlePrReviewGuideCommentDisableCommand(
  _options: Record<string, never>,
  command: RootCommandLike | undefined
): Promise<void> {
  const { project } = await writeReviewGuideCommentSetting({ enabled: false }, command);
  log(`Disabled automatic PR review-guide comments for ${project.repository_id}.`);
}

export async function handlePrReviewGuideCommentStatusCommand(): Promise<void> {
  const project = await resolveCurrentProject();
  const setting = parseReviewGuideCommentProjectSetting(
    getProjectSetting(getDatabase(), project.id, REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY)
  );
  const status = setting?.enabled === true ? 'enabled' : 'disabled';
  const reviewStatus = setting?.postReview === true ? 'enabled' : 'disabled';
  log(`Automatic PR review-guide comments are ${status} for ${project.repository_id}.`);
  log(`Automatic reviews with inline issue comments are ${reviewStatus}.`);
}

async function writeReviewCommandSetting(
  enabled: boolean,
  command: RootCommandLike | undefined
): Promise<Project> {
  const globalOpts = getRootOptions(command);
  const config = await loadEffectiveConfig(globalOpts.config, { cwd: process.cwd() });
  const project = await resolveCurrentProject();
  const setting: ReviewCommandProjectSetting = { enabled };
  await writeProjectSettingSet(
    getDatabase(),
    config,
    project.id,
    REVIEW_COMMAND_PROJECT_SETTING_KEY,
    setting,
    'latest'
  );
  return project;
}

export async function handlePrReviewCommandEnableCommand(
  _options: Record<string, never>,
  command: RootCommandLike | undefined
): Promise<void> {
  const project = await writeReviewCommandSetting(true, command);
  log(`Enabled \`/tim review\` PR comment commands for ${project.repository_id}.`);
}

export async function handlePrReviewCommandDisableCommand(
  _options: Record<string, never>,
  command: RootCommandLike | undefined
): Promise<void> {
  const project = await writeReviewCommandSetting(false, command);
  log(`Disabled \`/tim review\` PR comment commands for ${project.repository_id}.`);
}

export async function handlePrReviewCommandStatusCommand(): Promise<void> {
  const project = await resolveCurrentProject();
  const enabled = isReviewCommandEnabled(
    getProjectSetting(getDatabase(), project.id, REVIEW_COMMAND_PROJECT_SETTING_KEY)
  );
  log(
    `\`/tim review\` PR comment commands are ${enabled ? 'enabled' : 'disabled'} for ${project.repository_id}.`
  );
}

/** A posted guide comment, with what is needed to edit its review status line later. */
interface PostedGuideComment {
  commentId: number;
  guide: string;
  updatedAt: string | null;
  /** The status line in the posted body, or null if it had none. */
  reviewState: AutoReviewState | null;
}

export interface GenerateGuideInput {
  config: TimConfig;
  executorName: string;
  model: string | undefined;
  baseDir: string;
  prContext: Awaited<ReturnType<typeof gatherPrContext>>;
  metadata: PrReviewMetadata;
  nonTestChangeStats: string | null;
  customInstructions: string | undefined;
}

/** Run the executor that writes the guide text of a checked out PR. */
export async function generateGuideText(input: GenerateGuideInput): Promise<string> {
  const { config, executorName, baseDir, prContext } = input;
  const outputDir = path.join(baseDir, TMP_DIR);
  const outputPath = path.join(outputDir, `pr-review-guide-comment-${prContext.prNumber}.md`);
  await fs.mkdir(outputDir, { recursive: true });

  const configModel =
    executorName === ClaudeCodeExecutorName
      ? config.reviewGuideComments?.model?.claude
      : config.reviewGuideComments?.model?.codex;

  const executor = buildExecutorAndLog(
    executorName,
    {
      baseDir,
      model:
        input.model ??
        configModel ??
        (executorName === CodexCliExecutorName ? LATEST_GPT5_MODEL : undefined),
      terminalInput: false,
      noninteractive: true,
      timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(config, baseDir, {
        branch: prContext.headBranch,
      }),
    },
    config,
    executorName === ClaudeCodeExecutorName ? { reasoningEffort: 'medium' } : {}
  );

  try {
    await executor.execute(
      buildReviewGuideCommentPrompt({
        metadata: input.metadata,
        outputPath,
        // checkoutPrBranch uses Git fetch/checkout even for colocated jj repositories, so the
        // executor must diff against the detached Git HEAD instead of the jj working-copy revision.
        useJj: false,
        nonTestChangeStats: input.nonTestChangeStats,
        customInstructions: input.customInstructions,
        commentInstructions: config.reviewGuideComments?.instructions,
      }),
      {
        planId: `pr-${prContext.prNumber}`,
        planTitle: `PR review guide comment: ${prContext.prUrl}`,
        planFilePath: '',
        captureOutput: 'result',
        executionMode: 'bare',
      }
    );

    let guide: string;
    try {
      guide = (await fs.readFile(outputPath, 'utf8')).trim();
    } catch (err) {
      throw new Error(
        `The executor completed but did not write the review guide to ${outputPath}.`,
        { cause: err }
      );
    }

    if (!guide) {
      throw new Error('The executor produced an empty review guide; nothing to post.');
    }

    log(guide);
    return guide;
  } finally {
    await fs
      .rm(outputPath, { force: true })
      .catch((err) => warn(`Failed to clean up ${outputPath}: ${String(err)}`));
  }
}

async function generateAndPostGuideComment(args: {
  config: TimConfig;
  options: PrReviewGuideCommentOptions;
  executorName: string;
  baseDir: string;
  prContext: Awaited<ReturnType<typeof gatherPrContext>>;
  metadata: PrReviewMetadata;
  nonTestChangeStats: string | null;
  customInstructions: string | undefined;
  existingComment: Awaited<ReturnType<typeof findPullRequestCommentByMarker>>;
  appToken: string;
  /** Returns the automatic review state when the comment is posted, or null with no review. */
  getReviewState: () => AutoReviewState | null;
}): Promise<PostedGuideComment | null> {
  const { options, prContext, existingComment, appToken } = args;
  const guide = await generateGuideText({ ...args, model: options.model });

  if (options.dryRun === true) {
    log('Dry run: not posting review guide comment.');
    return null;
  }

  const reviewState = args.getReviewState();
  const updatedAt = options.force && existingComment ? new Date().toISOString() : null;
  const body = buildGuideCommentBody({
    guide,
    reviewStatus: reviewState ? formatAutoReviewStatus(reviewState) : null,
    updatedAt,
  });

  if (options.force && existingComment) {
    const updated = await updatePullRequestComment(
      prContext.owner,
      prContext.repo,
      existingComment.id,
      body,
      { authToken: appToken }
    );
    log(
      `Updated review guide comment for ${prContext.prUrl}: ${updated.htmlUrl ?? `comment #${updated.id}`}`
    );
    return { commentId: updated.id, guide, updatedAt, reviewState };
  }

  const posted = await postPullRequestComment(
    prContext.owner,
    prContext.repo,
    prContext.prNumber,
    body,
    { authToken: appToken }
  );
  log(
    `Posted review guide comment to ${prContext.prUrl}: ${posted.htmlUrl ?? `comment #${posted.id}`}`
  );
  return { commentId: posted.id, guide, updatedAt, reviewState };
}

/**
 * The config of a review command, with the model provider of `reviewGuideComments` in the
 * environment of the executors.
 */
export async function loadReviewCommandConfig(
  configPath: string | undefined,
  cwd: string
): Promise<TimConfig> {
  const config = { ...(await loadEffectiveConfig(configPath, { cwd })) };
  const modelProvider = config.reviewGuideComments?.modelProvider;
  if (modelProvider) {
    config.environment = {
      ...config.environment,
      TIM_CODEX_MODEL_PROVIDER: { value: modelProvider, precedence: 'override-dotenv' },
    };
  }
  return config;
}

/**
 * The project of the current repository. Throws unless it is the repository of the PR, which must
 * be true before its branch is checked out.
 */
export async function resolvePrReviewProject(
  db: Database,
  initialRepoRoot: string,
  prContext: Awaited<ReturnType<typeof gatherPrContext>>
): Promise<{ projectId: number }> {
  const { repoRoot, projectId } = await resolveProjectContextForRepo(db, initialRepoRoot, {
    create: { origin: 'discovered' },
  });
  const repoIdentity = await getRepositoryIdentity({ cwd: repoRoot });
  const parsedRepositoryId = parseOwnerRepoFromRepositoryId(repoIdentity.repositoryId);
  if (!parsedRepositoryId) {
    throw new Error(
      `Cannot validate repository identity: ${repoIdentity.repositoryId} is not a recognized GitHub repository. This command only works with GitHub PRs.`
    );
  }
  if (
    parsedRepositoryId.owner.toLowerCase() !== prContext.owner.toLowerCase() ||
    parsedRepositoryId.repo.toLowerCase() !== prContext.repo.toLowerCase()
  ) {
    throw new Error(
      `PR ${prContext.prUrl} belongs to ${prContext.owner}/${prContext.repo}, but the current repository is ${parsedRepositoryId.owner}/${parsedRepositoryId.repo}. Run this command from inside the matching repository.`
    );
  }
  return { projectId };
}

export interface PrReviewCheckout {
  baseDir: string;
  /** The checked out head commit of the PR. */
  reviewedSha: string;
  /** The merge base with the base branch. */
  baseSha: string;
  metadata: PrReviewMetadata;
  customInstructions: string | undefined;
}

/** Check out the PR, in a locked workspace with `autoWorkspace`, for a review of it. */
export async function preparePrReviewCheckout({
  config,
  initialRepoRoot,
  prContext,
  autoWorkspace,
  interactive,
}: {
  config: TimConfig;
  initialRepoRoot: string;
  prContext: Awaited<ReturnType<typeof gatherPrContext>>;
  autoWorkspace: boolean;
  interactive: boolean;
}): Promise<PrReviewCheckout> {
  let baseDir = initialRepoRoot;
  if (autoWorkspace) {
    const selector = new WorkspaceAutoSelector(baseDir, config);
    const taskId = `pr-review-guide-comment-${prContext.prNumber}-${Date.now()}`;
    const selectedWorkspace = await selector.selectWorkspace(taskId, undefined, {
      interactive,
      createBranch: false,
    });
    if (!selectedWorkspace) {
      throw new Error('Failed to select or create a workspace for the PR review guide comment.');
    }

    const lockInfo = await WorkspaceLock.acquireLock(
      selectedWorkspace.workspace.workspacePath,
      'tim pr review-guide-comment',
      {
        type: 'pid',
        ...(selectedWorkspace.isNew ? { allowPersistentToPidTransition: true } : {}),
      }
    );
    WorkspaceLock.setupCleanupHandlers(selectedWorkspace.workspace.workspacePath, lockInfo.type);
    baseDir = selectedWorkspace.workspace.workspacePath;
    // A reused "auto" workspace can hold leftover changes from an earlier task, which
    // would make the PR checkout fail. Start it from the remote state.
    if (!selectedWorkspace.isNew && selectedWorkspace.workspace.workspaceType === 'auto') {
      await resetReusedWorkspaceToRemote(baseDir);
    }
    updateHeadlessSessionInfo({ workspacePath: baseDir });
  }

  const reviewedSha = await checkoutPrBranch({
    branch: prContext.headBranch,
    baseBranch: prContext.baseBranch,
    prNumber: prContext.prNumber,
    skipDirtyCheck: autoWorkspace,
    cwd: baseDir,
  });

  const remoteBaseRef = `origin/${prContext.baseBranch}`;
  const mergeBaseResult = await $`git merge-base HEAD ${remoteBaseRef}`
    .cwd(baseDir)
    .quiet()
    .nothrow();
  const baseSha = mergeBaseResult.stdout.toString().trim();
  if (mergeBaseResult.exitCode !== 0 || !baseSha) {
    throw new Error(
      `Failed to resolve PR review guide comment merge base from ${remoteBaseRef}: ${mergeBaseResult.stderr.toString().trim() || 'git merge-base failed.'}`
    );
  }

  return {
    baseDir,
    reviewedSha,
    baseSha,
    metadata: buildPrMetadata(prContext, baseSha),
    customInstructions: await loadCustomReviewInstructions(config, baseDir),
  };
}

export async function handlePrReviewGuideCommentCommand(
  prArg: string | undefined,
  options: PrReviewGuideCommentOptions,
  command: RootCommandLike
): Promise<void> {
  if (options.runId !== undefined && (!Number.isInteger(options.runId) || options.runId <= 0)) {
    throw new Error('--run-id must be a positive integer.');
  }

  const db = getDatabase();
  const run = new ReviewRunRecorder(db, {
    runId: options.runId,
    dryRun: options.dryRun === true,
  });
  try {
    await runPrReviewGuideComment(db, run, prArg, options, command);
  } catch (err) {
    run.failUnfinished(err);
    throw err;
  }
}

async function runPrReviewGuideComment(
  db: Database,
  run: ReviewRunRecorder,
  prArg: string | undefined,
  options: PrReviewGuideCommentOptions,
  command: RootCommandLike
): Promise<void> {
  if (!prArg) {
    throw new Error('Provide a PR URL or number.');
  }
  if (options.reviewOnly === true && options.postReview === false) {
    throw new Error('--review-only cannot be used with --no-post-review.');
  }
  if (
    options.triggerCommentId !== undefined &&
    (!Number.isInteger(options.triggerCommentId) || options.triggerCommentId <= 0)
  ) {
    throw new Error('--trigger-comment-id must be a positive integer.');
  }
  if (options.triggerLabel !== undefined && options.reviewOnly !== true) {
    throw new Error('--trigger-label requires --review-only.');
  }

  const globalOpts = getRootOptions(command);
  const initialRepoRoot = await getGitRoot(process.cwd());
  const config = await loadReviewCommandConfig(globalOpts.config, initialRepoRoot);
  const tunnelActive = isTunnelActive();

  await runWithHeadlessAdapterIfEnabled({
    enabled: !tunnelActive,
    command: 'review-guide-comment',
    interactive: options.nonInteractive !== true,
    callback: async () => {
      const executorName = resolveCommentExecutor(
        options.executor,
        config.reviewGuideComments?.executor
      );

      const prUrl = await resolvePrUrl({
        db,
        prUrlOrNumber: prArg,
        cwd: initialRepoRoot,
      });
      const parsedPr = await parsePrOrIssueNumber(prUrl);
      if (!parsedPr) {
        throw new Error(`Invalid GitHub pull request identifier: ${prUrl}`);
      }
      const appToken = await getGitHubAppInstallationTokenForOwner(parsedPr.owner);
      if (!appToken) {
        throw new Error(
          `GitHub App installation token is not configured for ${parsedPr.owner}. Run \`tim github-app set\` from a repository owned by an installed account, or pass an explicit installation with \`tim github-app token --owner ${parsedPr.owner}\`.`
        );
      }

      const triggerCommentId = options.triggerCommentId;
      const reactToTrigger = async (content: IssueCommentReaction): Promise<void> => {
        if (triggerCommentId === undefined) {
          return;
        }
        try {
          await addIssueCommentReaction(parsedPr.owner, parsedPr.repo, triggerCommentId, content, {
            authToken: appToken,
          });
        } catch (err) {
          warn(
            `Failed to add a ${content} reaction to comment ${triggerCommentId}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      };

      await reactToTrigger('eyes');
      try {
        const prContext = await gatherPrContext({
          db,
          prUrlOrNumber: prUrl,
          cwd: initialRepoRoot,
          authToken: appToken,
        });
        updateReviewGuideCommentSessionInfo(db, prContext);

        const { projectId } = await resolvePrReviewProject(db, initialRepoRoot, prContext);

        // The search on GitHub decides if a guide comment exists, because the cached state can be
        // old and the comment can be deleted.
        const existingComment =
          options.dryRun === true || options.reviewOnly === true
            ? null
            : await findPullRequestCommentByMarker(
                prContext.owner,
                prContext.repo,
                prContext.prNumber,
                REVIEW_GUIDE_COMMENT_MARKER,
                { authToken: appToken }
              );
        let runGuide = options.reviewOnly !== true;
        let runReview =
          options.reviewOnly === true ||
          (options.postReview ??
            (run.claimedRun
              ? run.claimedRun.review_status !== null
              : isReviewGuideCommentPostReviewEnabled(
                  getProjectSetting(db, projectId, REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY)
                )));

        // Skip each part that exists, unless the user asked for it explicitly. This does not
        // compare the head commit: a changed PR does not get a second guide or review.
        if (options.dryRun !== true && options.force !== true) {
          if (runGuide && existingComment) {
            log(
              `Review guide comment already exists for ${prContext.prUrl} (${existingComment.htmlUrl ?? `#${existingComment.id}`}); skipping it. Pass --force to update it.`
            );
            runGuide = false;
          } else if (
            runGuide &&
            getActiveReviewParts(db, prContext.prUrl, { excludeRunId: run.id }).guide
          ) {
            log(
              `Another process is generating the review guide comment for ${prContext.prUrl}; skipping it.`
            );
            runGuide = false;
          }
          if (
            runReview &&
            options.reviewOnly !== true &&
            options.postReview !== true &&
            getExistingReviewParts(db, prContext.prUrl, { excludeRunId: run.id }).review
          ) {
            log(
              `An automatic review already exists or is in progress for ${prContext.prUrl}; skipping it. Pass --review-only to post a new one.`
            );
            runReview = false;
          }
        }

        const nothingToDo = !runGuide && !runReview;
        if (!nothingToDo || run.id !== undefined) {
          run.start(prContext.prUrl, {
            guideStatus: runGuide ? 'queued' : existingComment ? 'posted' : null,
            reviewStatus: runReview ? 'queued' : null,
          });
        }
        if (nothingToDo) {
          return;
        }

        const { baseDir, reviewedSha, baseSha, metadata, customInstructions } =
          await preparePrReviewCheckout({
            config,
            initialRepoRoot,
            prContext,
            autoWorkspace: options.autoWorkspace === true,
            interactive: options.nonInteractive !== true,
          });
        const runQueuedReview = async (onStart?: () => void): Promise<AutomaticPrReviewResult> => {
          try {
            const result = await withReviewQueue({
              concurrency: config.reviewGuideComments?.reviewConcurrency ?? 2,
              onStart: (): void => {
                run.update({ reviewStatus: 'running' });
                onStart?.();
              },
              run: async (): Promise<AutomaticPrReviewResult> =>
                runAutomaticPrReview({
                  db,
                  config,
                  baseDir,
                  projectId,
                  prStatusId: prContext.prStatus.id,
                  metadata,
                  baseSha,
                  reviewedSha,
                  customInstructions,
                  authToken: appToken,
                  dryRun: options.dryRun,
                  filesReviewed: prContext.prStatus.changed_files ?? 0,
                }),
            });
            run.update({ reviewStatus: 'posted' });
            return result;
          } catch (err) {
            run.update({ reviewStatus: 'failed', error: getErrorMessage(err) });
            throw err;
          }
        };

        if (!runGuide) {
          await runQueuedReview();
          if (options.triggerLabel !== undefined && options.dryRun !== true) {
            try {
              await removeIssueLabel(
                prContext.owner,
                prContext.repo,
                prContext.prNumber,
                options.triggerLabel,
                { authToken: appToken }
              );
            } catch (err) {
              warn(
                `Failed to remove the ${options.triggerLabel} label from ${prContext.prUrl}: ${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
          return;
        }

        const nonTestChangeStats = await loadJjNonTestChangeStats(baseDir, baseSha);

        let reviewState: AutoReviewState | null = null;
        let reviewPromise: Promise<unknown> | null = null;
        let postedComment: PostedGuideComment | null = null;
        let statusUpdates: Promise<void> = Promise.resolve();
        let lastStatusAttempt: AutoReviewState | null = null;
        const updateCommentStatus = (): void => {
          statusUpdates = statusUpdates.then(async (): Promise<void> => {
            if (
              !postedComment ||
              !reviewState ||
              postedComment.reviewState === reviewState ||
              lastStatusAttempt === reviewState
            )
              return;
            const state = reviewState;
            lastStatusAttempt = state;
            try {
              await updatePullRequestComment(
                prContext.owner,
                prContext.repo,
                postedComment.commentId,
                buildGuideCommentBody({
                  guide: postedComment.guide,
                  reviewStatus: formatAutoReviewStatus(state),
                  updatedAt: postedComment.updatedAt,
                }),
                { authToken: appToken }
              );
              postedComment.reviewState = state;
            } catch (err) {
              warn(
                `Failed to update the review status in the guide comment: ${err instanceof Error ? err.message : String(err)}`
              );
            }
          });
        };
        if (runReview) {
          reviewState = { kind: 'queued' };
          reviewPromise = runQueuedReview((): void => {
            reviewState = { kind: 'running' };
            updateCommentStatus();
          }).then(
            (result: AutomaticPrReviewResult): void => {
              reviewState = { kind: 'posted', result };
            },
            (err: unknown): never => {
              reviewState = { kind: 'failed' };
              throw err;
            }
          );
          // Errors are handled below, after the comment step finishes.
          reviewPromise.catch(() => {});
        }

        let commentError: unknown;
        try {
          run.update({ guideStatus: 'running' });
          postedComment = await generateAndPostGuideComment({
            config,
            options,
            executorName,
            baseDir,
            prContext,
            metadata,
            nonTestChangeStats,
            customInstructions,
            existingComment,
            appToken,
            getReviewState: () => reviewState,
          });
          run.update({ guideStatus: 'posted' });
          updateCommentStatus();
        } catch (err) {
          run.failGuide(err);
          commentError = err;
        }

        let reviewError: Error | null = null;
        if (reviewPromise) {
          try {
            await reviewPromise;
          } catch (err) {
            reviewError = err instanceof Error ? err : new Error(String(err));
          }
        }

        updateCommentStatus();
        await statusUpdates;

        if (reviewError) {
          if (!commentError) {
            throw reviewError;
          }
          warn(`Automatic review failed: ${reviewError.message}`);
        }

        if (commentError) {
          throw commentError;
        }
      } catch (err) {
        await reactToTrigger('confused');
        throw err;
      }
    },
  });
}
