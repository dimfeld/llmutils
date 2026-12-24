import path from 'node:path';

import chalk from 'chalk';
import PQueue from 'p-queue';
import {
  canonicalizePrUrl,
  deduplicatePrUrls,
  parsePrOrIssueNumber,
} from '../../common/github/identifiers.js';
import {
  fetchRemoteBranch,
  getCurrentBranchName,
  getGitRepository,
  getUsingJj,
  remoteBranchExists,
  trackJjStackBookmarks,
} from '../../common/git.js';
import { getWebhookServerUrl } from '../../common/github/webhook_client.js';
import { formatWebhookIngestErrors } from '../../common/github/webhook_ingest.js';
import { hasGitHubCredentials } from '../../common/github/credentials.js';
import { getGitHubUsername } from '../../common/github/user.js';
import { refreshProjectPrs } from '../../common/github/project_pr_service.js';
import {
  parseOwnerRepoFromRepositoryId,
  fetchOpenPullRequests,
  postPullRequestComment,
  resolveReviewThread,
} from '../../common/github/pull_requests.js';
import {
  refreshPrStatus,
  syncPlanPrLinks,
  type RefreshedPrStatusDetail,
} from '../../common/github/pr_status_service.js';
import { fetchPrIssueComments } from '../../common/github/pr_status.js';
import {
  getChangesRequestedReviewers,
  isChangesRequested,
  isPrApproved,
} from '../../common/github/review_requests.js';
import { groupPrsIntoStacks } from '../../lib/utils/pr_shepherd.js';
import { ingestWebhookEventsWithInbox } from '../../lib/server/webhook_ingest_orchestrator.js';
import { error, log, warn } from '../../logging.js';
import { getLoggerAdapter } from '../../logging/adapter.js';
import { HeadlessAdapter } from '../../logging/headless_adapter.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { Database } from 'bun:sqlite';
import { listRunningJobsForPrUrls } from '../db/job.js';
import { isProcessAlive } from '../db/workspace_lock.js';
import { SHEPHERD_BOT_FIX_COMMANDS } from '../shepherd_bot/fix_commands.js';
import { getDatabase } from '../db/database.js';
import { getProject, getProjectById, listProjects, type Project } from '../db/project.js';
import {
  cleanOrphanedPrStatus,
  getLinkedPlansByPrUrl,
  getPrStatusForPlan,
  getPrStatusByUrl,
  type PrCheckRunRow,
  type PrReviewThreadDetail,
  type PrReviewRow,
  type PrStatusDetail,
  type PrStatusRow,
} from '../db/pr_status.js';
import { formatPrFixSourceKey } from '../db/pr_fix_item.js';
import {
  describeMissingServerLocation,
  requestManualDraftPreparation,
  requestPreparationFromServer,
} from '../draft_preparation/request.js';
import type { PlanSchema } from '../planSchema.js';
import { getPlanServer } from '../plan_server/mode.js';
import {
  parsePlanIdFromCliArg,
  resolvePlanByNumericId,
  resolvePlanByUuid,
  writePlanFile,
} from '../plans.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import { getWorkspaceInfoByPath, touchWorkspaceInfo } from '../workspace/workspace_info.js';
import { setupWorkspace } from '../workspace/workspace_setup.js';
import {
  materializePlansForExecution,
  prepareWorkspaceRoundTrip,
  runPostExecutionWorkspaceSync,
  runPreExecutionWorkspaceSync,
} from '../workspace/workspace_roundtrip.js';
import {
  buildExecutorAndLog,
  DEFAULT_EXECUTOR,
  defaultModelForExecutor,
} from '../executors/index.js';
import type { ExecutorCommonOptions } from '../executors/types.js';
import {
  ClaudeCodeExecutorName,
  CodexCliExecutorName,
  type ClaudeCodeReasoningEffort,
  type CodexReasoningLevel,
} from '../executors/schemas.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import {
  getCurrentHeadlessJobId,
  runWithHeadlessAdapterIfEnabled,
  updateHeadlessSessionInfo,
} from '../headless.js';
import { ensureMaterializeDir, TMP_DIR } from '../plan_materialize.js';
import { LifecycleManager } from '../lifecycle.js';
import { isShuttingDown } from '../shutdown_state.js';
import { gatherPrContext, resolvePrUrl } from '../utils/pr_context_gathering.js';
import { watchPlanFile } from '../plan_file_watcher.js';
import { savePlanFileAfterRun } from '../plan_run_save.js';
import { refreshBeforeRead } from '../plan_server/activation.js';
import { refreshPrState, savePlanPrLinks } from '../results/pr_state.js';
import {
  buildJjBookmarkConflictInstructions,
  buildRebaseInstructions,
  detectPrFixRebaseStatus,
  findKnownStackedBranches,
  buildPushAfterRebaseDeferredRule,
  buildPushRebasedBranchesInstructions,
  buildRestackDescendantsInstructions,
  RESTACK_AFTER_CHANGE_RULE,
  type PrFixRebaseStatus,
} from './pr_fix_rebase.js';
import {
  getIssueCommentSourceKey,
  getIssueCommentUpdatedAt,
  getPrFixAuthorType,
  getPrFixThreadAuthorType,
  getPrFixThreadUpdatedAt,
  getReviewSourceKey,
  refreshPrsWithNewDecisions,
  selectPrFixWork,
  type PrAdditionalFeedback,
  type PrFixMode,
  type PrFixWork,
} from './pr_fix_items.js';
import {
  buildPrFixModeSections,
  buildReviewReplyInstructions,
  type PrFixRecordTarget,
} from './pr_fix_mode_prompt.js';
import { prepareStackedBranches } from './pr_rebase.js';
import type { StackedBranch } from '../shepherd_bot/stack.js';

interface RootCommandLike {
  parent?: RootCommandLike;
  opts?: () => {
    config?: string;
  };
}

interface PrStatusCommandOptions {
  forceRefresh?: boolean;
}

export interface PrFixCommandOptions {
  pr?: string;
  stack?: boolean;
  plan?: string | number;
  current?: boolean;
  branch?: string;
  executor?: string;
  orchestrator?: string;
  model?: string;
  effort?: string;
  autoWorkspace?: boolean;
  workspace?: string;
  newWorkspace?: boolean;
  workspaceSync?: boolean;
  nonInteractive?: boolean;
  terminalInput?: boolean;
  /**
   * Handle the clear items, record the unclear items as open decisions, and end. No one answers
   * questions during the session. Implies `nonInteractive`.
   */
  unattended?: boolean;
}

export interface PlanPrFixTarget {
  kind: 'plan';
  planId: number;
  plan: PlanSchema;
  planPath: string | null;
  repoRoot: string;
  prStatuses: RefreshedPrStatusDetail[];
}

export interface PullRequestFixTarget {
  kind: 'pr';
  repoRoot: string;
  canonicalPrUrl: string;
  prNumber: number;
  owner: string;
  repo: string;
  title?: string;
  author?: string;
  baseBranch: string;
  headBranch: string;
  headSha: string;
  prStatus: RefreshedPrStatusDetail;
}

export type PrFixTarget = PlanPrFixTarget | PullRequestFixTarget;

export type PrFixTargetIntent =
  | { mode: 'plan'; planId?: number }
  | { mode: 'pr'; prUrlOrNumber: string };

type PrRefreshTarget = Project | 'all';

function getRootCommand(command: RootCommandLike): RootCommandLike {
  let cursor = command;
  while (cursor.parent) {
    cursor = cursor.parent;
  }
  return cursor;
}

function getPrFixExecutorKey(executorName: string): 'claude' | 'codex' | undefined {
  if (executorName === ClaudeCodeExecutorName || executorName === 'claude') {
    return 'claude';
  }
  if (executorName === CodexCliExecutorName || executorName === 'codex') {
    return 'codex';
  }
  return undefined;
}

async function resolvePrRefreshTarget(target: string | undefined): Promise<PrRefreshTarget> {
  const db = getDatabase();
  if (!target) {
    const repository = await getRepositoryIdentity();
    const project = getProject(db, repository.repositoryId);
    if (!project) {
      throw new Error(
        `No tim project found for current repository ${repository.repositoryId}. Run from a registered project checkout or pass a project id.`
      );
    }
    return project;
  }

  if (target === 'all') {
    return 'all';
  }

  const projectId = Number(target);
  if (!Number.isInteger(projectId) || projectId <= 0 || String(projectId) !== target) {
    throw new Error(`Expected a numeric project id or "all", got "${target}".`);
  }

  const project = getProjectById(db, projectId);
  if (!project) {
    throw new Error(`Project ${projectId} not found.`);
  }
  return project;
}

function formatRefreshProjectLabel(project: Project): string {
  return `project ${project.id} (${project.repository_id})`;
}

export async function handlePrRefreshCommand(
  target: string | undefined,
  command: RootCommandLike
): Promise<void> {
  if (!hasGitHubCredentials()) {
    throw new Error('GITHUB_TOKEN environment variable is required for PR refresh commands');
  }

  const rootCommand = getRootCommand(command);
  const globalOpts = typeof rootCommand?.opts === 'function' ? rootCommand.opts() : {};
  const config = await loadEffectiveConfig(globalOpts.config);
  const username = await getGitHubUsername({ githubUsername: config.githubUsername });
  if (!username) {
    throw new Error('Could not resolve GitHub username');
  }

  const db = getDatabase();
  const resolvedTarget = await resolvePrRefreshTarget(target);
  const projects = resolvedTarget === 'all' ? listProjects(db) : [resolvedTarget];

  let refreshedProjectCount = 0;
  let refreshedPrCount = 0;
  let newLinkCount = 0;

  for (const project of projects) {
    try {
      const result = await refreshProjectPrs(db, project.id, username);
      refreshedProjectCount += 1;
      refreshedPrCount += result.refreshed.length;
      newLinkCount += result.newLinks.length;
      log(
        `Refreshed ${formatRefreshProjectLabel(project)}: ${result.refreshed.length} open PR${result.refreshed.length === 1 ? '' : 's'}, ${result.newLinks.length} new plan link${result.newLinks.length === 1 ? '' : 's'}.`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (resolvedTarget === 'all') {
        log(chalk.yellow(`Skipping ${formatRefreshProjectLabel(project)}: ${message}`));
        continue;
      }
      throw err;
    }
  }

  log(
    chalk.green(
      `PR refresh complete: ${refreshedProjectCount} project${refreshedProjectCount === 1 ? '' : 's'}, ${refreshedPrCount} open PR${refreshedPrCount === 1 ? '' : 's'}, ${newLinkCount} new plan link${newLinkCount === 1 ? '' : 's'}.`
    )
  );
}

export function buildPrFixExecutorOptions(
  executorName: string,
  effort: string | undefined,
  config: Awaited<ReturnType<typeof loadEffectiveConfig>>
): Record<string, unknown> | undefined {
  if (!effort) {
    return undefined;
  }

  const executorKey = getPrFixExecutorKey(executorName);
  if (executorKey === 'claude') {
    return { reasoningEffort: effort as ClaudeCodeReasoningEffort };
  }

  if (executorKey === 'codex') {
    const codexExecutorOptions = config.executors?.[CodexCliExecutorName];
    const existingReasoning =
      codexExecutorOptions && 'reasoning' in codexExecutorOptions
        ? codexExecutorOptions.reasoning
        : undefined;
    return {
      reasoning: {
        ...(existingReasoning &&
        typeof existingReasoning === 'object' &&
        !Array.isArray(existingReasoning)
          ? existingReasoning
          : {}),
        default: effort as CodexReasoningLevel,
      },
    };
  }

  return undefined;
}

function resolveStringOption(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function getRootOptions(command: RootCommandLike | undefined): { config?: string } {
  let current = command;
  while (current?.parent) {
    current = current.parent;
  }

  return current?.opts?.() ?? {};
}

function isNumericIdentifier(value: string): boolean {
  return /^\d+$/.test(value.trim());
}

function isUnambiguousPrIdentifier(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.includes('github.com') || trimmed.includes('/') || trimmed.includes('#');
}

export function resolvePrFixTargetIntent(
  positionalArg: string | number | undefined,
  options: PrFixCommandOptions
): PrFixTargetIntent {
  if (options.current === true) {
    throw new Error(
      'tim pr fix requires unresolved GitHub PR review threads and does not support --current. Use tim review --current for current-checkout review work.'
    );
  }

  const branch = resolveStringOption(options.branch);
  if (branch) {
    throw new Error(
      'tim pr fix requires unresolved GitHub PR review threads and does not support --branch. Use tim review --branch for branch review work.'
    );
  }

  const prOption = resolveStringOption(options.pr);
  if (prOption) {
    return { mode: 'pr', prUrlOrNumber: prOption };
  }

  if (options.plan !== undefined) {
    return { mode: 'plan', planId: parsePlanIdFromCliArg(String(options.plan)) };
  }

  const positional =
    typeof positionalArg === 'number' ? String(positionalArg) : resolveStringOption(positionalArg);
  if (!positional) {
    return { mode: 'plan' };
  }

  if (isNumericIdentifier(positional)) {
    return { mode: 'plan', planId: parsePlanIdFromCliArg(positional) };
  }

  if (isUnambiguousPrIdentifier(positional)) {
    return { mode: 'pr', prUrlOrNumber: positional };
  }

  throw new Error(
    `Could not resolve PR fix target "${positional}". Use "tim pr fix <planId>", "tim pr fix --plan <planId>", or "tim pr fix --pr <pr-url-or-number>". URL-like positional PR identifiers such as GitHub URLs or owner/repo#123 are also supported.`
  );
}

function getWorkspacePlanReference(cwd: string): number | null {
  let currentDir = cwd;

  while (true) {
    const workspaceInfo = getWorkspaceInfoByPath(currentDir);
    if (workspaceInfo) {
      if (!workspaceInfo.planId) {
        return null;
      }
      try {
        return parsePlanIdFromCliArg(workspaceInfo.planId);
      } catch (error) {
        log(
          chalk.yellow(
            `Warning: workspace at ${currentDir} has invalid plan_id "${workspaceInfo.planId}": ${(error as Error).message}`
          )
        );
        return null;
      }
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return null;
    }

    currentDir = parentDir;
  }
}

async function resolvePlanForCommand(
  planId: number | undefined,
  command: RootCommandLike | undefined
): Promise<{ plan: PlanSchema; planPath: string | null; repoRoot: string }> {
  const effectivePlanId = planId ?? getWorkspacePlanReference(process.cwd()) ?? undefined;

  if (!effectivePlanId) {
    throw new Error(
      'Please provide a plan ID or run this command from a workspace linked to a plan'
    );
  }

  const globalOpts = getRootOptions(command);
  const repoRoot = await resolveRepoRoot(globalOpts.config, process.cwd());
  const resolved = await resolvePlanByNumericId(effectivePlanId, repoRoot);
  return { ...resolved, repoRoot };
}

function requirePlanUuid(plan: PlanSchema, planPath: string): string {
  if (!plan.uuid) {
    throw new Error(`Plan ${planPath} is missing a UUID and cannot be linked to pull requests`);
  }

  return plan.uuid;
}

function logWebhookIngestWarnings(errors: string[]): void {
  const message = formatWebhookIngestErrors(errors);
  if (message) {
    log(chalk.yellow(message));
  }
}

/** Update pullRequest URLs in the plan file. Returns true if the file was modified. */
async function persistPlanPullRequests(
  repoRoot: string,
  planPath: string | null,
  currentPlan: PlanSchema,
  updatePullRequests: (pullRequests: string[]) => string[]
): Promise<boolean> {
  // Re-read from DB for freshest state. Small TOCTOU window between read and write
  // is acceptable for a CLI tool — much smaller than the old window that spanned API calls.
  const resolved = currentPlan.uuid
    ? await resolvePlanByUuid(currentPlan.uuid, repoRoot)
    : await resolvePlanByNumericId(currentPlan.id, repoRoot);
  const freshPlan = resolved.plan;

  const currentPullRequests = freshPlan.pullRequest ?? [];
  const nextPullRequests = updatePullRequests(currentPullRequests);

  // Skip write if nothing changed
  if (
    nextPullRequests.length === currentPullRequests.length &&
    nextPullRequests.every((url, i) => url === currentPullRequests[i])
  ) {
    return false;
  }

  const updatedPlan = { ...freshPlan, pullRequest: nextPullRequests };
  await writePlanFile(planPath, updatedPlan, { cwdForIdentity: repoRoot });
  return true;
}

function normalizeStoredPullRequests(pullRequests: string[]): string[] {
  return [
    ...new Set(
      pullRequests.map((pullRequest) => {
        try {
          return canonicalizePrUrl(pullRequest);
        } catch {
          return pullRequest;
        }
      })
    ),
  ];
}

/** Look up a GitHub PR URL by matching the plan's branch name against open PRs. */
export async function findPrUrlForBranch(branch: string, cwd?: string): Promise<string | null> {
  const repoInfo = await getGitRepository(cwd);
  if (!repoInfo) {
    return null;
  }

  const [owner, repo] = repoInfo.split('/');
  if (!owner || !repo) {
    return null;
  }

  const openPrs = await fetchOpenPullRequests(owner, repo);
  const matching = openPrs.filter((pr) => pr.headRefName === branch);

  if (matching.length === 1) {
    const pr = matching[0];
    log(`Found PR #${pr.number} (${pr.title}) for branch "${branch}"`);
    return `https://github.com/${owner}/${repo}/pull/${pr.number}`;
  }

  if (matching.length > 1) {
    log(
      chalk.yellow(
        `Found ${matching.length} PRs for branch "${branch}": ${matching.map((pr) => `#${pr.number}`).join(', ')}. Please specify a PR URL explicitly.`
      )
    );
  }

  return null;
}

function isUrlIdentifier(identifier: string): boolean {
  try {
    new URL(identifier);
    return true;
  } catch {
    return false;
  }
}

function formatLifecycleState(status: PrStatusRow): string {
  if (status.draft === 1) {
    return chalk.yellow('draft');
  }

  switch (status.state) {
    case 'open':
      return chalk.green('open');
    case 'merged':
      return chalk.magenta('merged');
    case 'closed':
      return chalk.gray('closed');
    default:
      return chalk.white(status.state);
  }
}

function formatRollupState(state: string | null): string {
  if (!state) {
    return chalk.gray('none');
  }

  switch (state) {
    case 'success':
      return chalk.green('success');
    case 'failure':
    case 'error':
      return chalk.red(state);
    case 'pending':
    case 'expected':
      return chalk.yellow(state);
    default:
      return chalk.white(state);
  }
}

function formatMergeableState(mergeable: string | null): string {
  if (!mergeable) {
    return chalk.gray('unknown');
  }

  switch (mergeable) {
    case 'MERGEABLE':
      return chalk.green('mergeable');
    case 'CONFLICTING':
      return chalk.red('conflicting');
    case 'UNKNOWN':
      return chalk.yellow('unknown');
    default:
      return chalk.white(mergeable.toLowerCase());
  }
}

function getCheckLineColor(check: PrCheckRunRow): (text: string) => string {
  if (check.status !== 'completed') {
    return chalk.yellow;
  }

  switch (check.conclusion) {
    case 'success':
      return chalk.green;
    case 'failure':
    case 'timed_out':
    case 'action_required':
    case 'startup_failure':
    case 'stale':
    case 'error':
      return chalk.red;
    case 'cancelled':
    case 'neutral':
    case 'skipped':
      return chalk.gray;
    default:
      return chalk.white;
  }
}

function getCheckIcon(check: PrCheckRunRow): string {
  if (check.status !== 'completed') {
    return '●';
  }

  switch (check.conclusion) {
    case 'success':
      return '✓';
    case 'failure':
    case 'timed_out':
    case 'action_required':
    case 'startup_failure':
    case 'stale':
    case 'error':
      return '✗';
    case 'cancelled':
    case 'neutral':
    case 'skipped':
      return '○';
    default:
      return '•';
  }
}

function formatCheckStatus(check: PrCheckRunRow): string {
  if (check.status !== 'completed') {
    return check.status;
  }

  return check.conclusion ? `${check.status}/${check.conclusion}` : check.status;
}

export function formatReviewSummary(reviews: PrReviewRow[], reviewDecision: string | null): string {
  if (reviews.length === 0) {
    // An approval needs a stored non-bot approval, so APPROVED with no reviews is not shown.
    if (reviewDecision === 'CHANGES_REQUESTED') {
      return chalk.red('changes requested');
    }
    if (reviewDecision === 'REVIEW_REQUIRED') {
      return chalk.yellow('review required');
    }

    return chalk.gray('no reviews');
  }

  const counts = new Map<string, number>();
  for (const review of reviews) {
    counts.set(review.state, (counts.get(review.state) ?? 0) + 1);
  }

  const parts: string[] = [];
  const pushCount = (state: string, color: (text: string) => string, label: string): void => {
    const count = counts.get(state);
    if (count) {
      parts.push(color(`${count} ${label}`));
    }
  };

  pushCount('APPROVED', chalk.green, 'approved');
  pushCount('CHANGES_REQUESTED', chalk.red, 'changes requested');
  pushCount('COMMENTED', chalk.gray, 'commented');
  pushCount('DISMISSED', chalk.gray, 'dismissed');
  pushCount('PENDING', chalk.yellow, 'pending');

  if (parts.length === 0) {
    return chalk.gray(`${reviews.length} reviews`);
  }

  return parts.join(chalk.gray(', '));
}

export function getMergeReadiness(detail: PrStatusDetail): string {
  const { status } = detail;

  if (status.state === 'merged') {
    return chalk.green('merged');
  }

  if (status.state !== 'open') {
    return chalk.gray('not open');
  }

  if (status.draft === 1) {
    return chalk.yellow('draft');
  }

  if (status.mergeable === 'CONFLICTING') {
    return chalk.red('blocked by conflicts');
  }

  if (status.review_decision === 'CHANGES_REQUESTED') {
    return chalk.red('changes requested');
  }

  if (status.check_rollup_state === 'failure' || status.check_rollup_state === 'error') {
    return chalk.red('failing checks');
  }

  if (status.mergeable === 'UNKNOWN') {
    return chalk.yellow('mergeability unknown');
  }

  if (!isPrApproved(detail)) {
    return chalk.yellow('awaiting review');
  }

  if (status.check_rollup_state === 'pending' || status.check_rollup_state === 'expected') {
    return chalk.yellow('checks pending');
  }

  if (status.mergeable === 'MERGEABLE') {
    return chalk.green('ready');
  }

  return chalk.yellow('not ready');
}

function logPrStatus(detail: PrStatusDetail): void {
  const { status, checks, reviews, labels } = detail;
  const title = status.title ?? '(untitled)';

  log(chalk.bold(`${status.owner}/${status.repo}#${status.pr_number}: ${title}`));
  log(`  State: ${formatLifecycleState(status)}`);
  log(`  Checks: ${formatRollupState(status.check_rollup_state)}`);
  log(`  Reviews: ${formatReviewSummary(reviews, status.review_decision)}`);
  log(`  Mergeable: ${formatMergeableState(status.mergeable)}`);
  log(`  Merge readiness: ${getMergeReadiness(detail)}`);

  if (labels.length > 0) {
    log(`  Labels: ${labels.map((label) => label.name).join(', ')}`);
  }

  if (checks.length === 0) {
    log(`  Check runs: ${chalk.gray('none')}`);
  } else {
    log('  Check runs:');
    for (const check of checks) {
      const color = getCheckLineColor(check);
      const detailsSuffix = check.details_url ? chalk.dim(` ${check.details_url}`) : '';
      const sourceSuffix =
        check.source === 'status_context' ? chalk.dim(' [status]') : chalk.dim(' [check]');
      log(
        color(
          `    ${getCheckIcon(check)} ${check.name}${sourceSuffix} ${formatCheckStatus(check)}`
        ) + detailsSuffix
      );
    }
  }

  if (reviews.length === 0) {
    log(`  Review entries: ${chalk.gray('none')}`);
  } else {
    log('  Review entries:');
    for (const review of reviews) {
      let reviewState = review.state.toLowerCase().replaceAll('_', ' ');
      if (review.state === 'APPROVED') {
        reviewState = chalk.green(reviewState);
      } else if (review.state === 'CHANGES_REQUESTED') {
        reviewState = chalk.red(reviewState);
      } else if (review.state === 'PENDING') {
        reviewState = chalk.yellow(reviewState);
      } else {
        reviewState = chalk.gray(reviewState);
      }

      log(`    ${review.author}: ${reviewState}`);
    }
  }
}

export async function handlePrStatusCommand(
  planId: number | undefined,
  options: Record<string, unknown>,
  command: RootCommandLike
): Promise<void> {
  const { plan, planPath, repoRoot } = await resolvePlanForCommand(planId, command);
  let prUrls = plan.pullRequest ?? [];
  const explicitPrUrls = [...prUrls];
  const { forceRefresh = false } = options as PrStatusCommandOptions;
  const db = getDatabase();
  if (plan.uuid) {
    await refreshPrState(db, { prUrls: explicitPrUrls, planUuids: [plan.uuid] });
  }
  // The webhook processing can start automatic actions. The server does this, so on a remote host the
  // state comes from GitHub.
  const useWebhookFirst =
    Boolean(getWebhookServerUrl()) && !forceRefresh && getPlanServer(db) === null;
  const hasGitHubToken = hasGitHubCredentials();

  // Ingest webhook events early so auto-linked PRs are available for junction checks
  if (useWebhookFirst) {
    const ingestResult = await ingestWebhookEventsWithInbox(db);
    logWebhookIngestWarnings(ingestResult.errors);

    if (plan.uuid) {
      try {
        const cachedExplicitUrls = explicitPrUrls.filter(
          (url) => getPrStatusByUrl(db, url) !== null
        );
        await syncPlanPrLinks(db, plan.uuid, cachedExplicitUrls);
      } catch (err) {
        log(chalk.yellow(`Warning: failed to sync PR cache junctions: ${(err as Error).message}`));
      }
      cleanOrphanedPrStatus(db);
    }
  }

  if (plan.uuid) {
    const autoLinkedPrUrls = getPrStatusForPlan(db, plan.uuid, []).map(
      (detail) => detail.status.pr_url
    );
    if (autoLinkedPrUrls.length > 0) {
      prUrls = [...new Set([...prUrls, ...autoLinkedPrUrls])];
    }
  }

  if (prUrls.length === 0 && !plan.branch) {
    log(`Plan ${plan.id} has no linked pull requests and no branch to look up.`);
    return;
  }

  if (!useWebhookFirst && !hasGitHubToken) {
    throw new Error('GITHUB_TOKEN environment variable is required for PR status commands');
  }

  // If no PRs linked, try to find one from the plan's branch via GitHub API
  // Skip in webhook mode (auto-linking is handled by webhook event handlers)
  if (prUrls.length === 0 && plan.branch && !useWebhookFirst) {
    const foundUrl = hasGitHubToken ? await findPrUrlForBranch(plan.branch) : null;
    if (foundUrl) {
      // Auto-link the discovered PR to the plan
      const planUuid = plan.uuid;
      await persistPlanPullRequests(repoRoot, planPath, plan, (pullRequests) => {
        const normalized = normalizeStoredPullRequests(pullRequests);
        return normalized.includes(foundUrl) ? normalized : [...normalized, foundUrl];
      });
      if (planUuid) {
        const detail = await refreshPrStatus(db, foundUrl);
        try {
          await savePlanPrLinks(db, planUuid, {
            link: [{ prUrl: detail.status.pr_url, source: 'explicit' }],
            unlink: [],
          });
        } catch (err) {
          log(
            chalk.yellow(
              `Warning: could not link ${detail.status.pr_url}. Run \`tim pr link ${plan.id} ${detail.status.pr_url}\` to link it: ${(err as Error).message}`
            )
          );
        }
      }
      prUrls = [foundUrl];
    }

    if (prUrls.length === 0) {
      log(`Plan ${plan.id} has no linked pull requests.`);
      return;
    }
  }

  if (prUrls.length === 0) {
    log(`Plan ${plan.id} has no linked pull requests.`);
    return;
  }

  // Canonicalize and deduplicate PR URLs before fetching
  const { valid: uniquePrUrls, invalid: invalidUrls } = deduplicatePrUrls(prUrls);
  for (const url of invalidUrls) {
    log(chalk.yellow(`Warning: skipping invalid PR URL: ${url}`));
  }

  const details: PrStatusDetail[] = [];
  const successfulUrls: string[] = [];
  const errors: Array<{ url: string; error: Error }> = [];
  for (const prUrl of uniquePrUrls) {
    try {
      let detail: PrStatusDetail;
      if (useWebhookFirst) {
        // In webhook mode, read from DB cache (webhook ingestion already ran above)
        const cached = getPrStatusByUrl(db, prUrl);
        if (!cached) {
          errors.push({ url: prUrl, error: new Error('No cached data available') });
          continue;
        }
        detail = cached;
      } else {
        detail = await refreshPrStatus(db, prUrl);
      }
      details.push(detail);
      successfulUrls.push(prUrl);
    } catch (err) {
      errors.push({ url: prUrl, error: err as Error });
    }
  }

  // Display results before junction sync (so partial results are always shown)
  for (const detail of details) {
    logPrStatus(detail);
    log('');
  }

  for (const { url, error } of errors) {
    log(chalk.red(`Failed to fetch status for ${url}: ${error.message}`));
  }

  // Remote hosts add only missing links. A local status refresh still replaces the full explicit set.
  if (plan.uuid && !useWebhookFirst) {
    const successfulExplicitUrls = explicitPrUrls.filter((url) => successfulUrls.includes(url));
    if (getPlanServer(db)) {
      try {
        await saveMissingExplicitPlanPrLinks(db, plan.uuid, successfulExplicitUrls);
      } catch (err) {
        log(chalk.yellow(`Warning: failed to sync PR links: ${(err as Error).message}`));
      }
    } else {
      try {
        await syncPlanPrLinks(db, plan.uuid, explicitPrUrls);
      } catch {
        try {
          await syncPlanPrLinks(db, plan.uuid, successfulExplicitUrls);
        } catch (err) {
          log(
            chalk.yellow(`Warning: failed to sync PR cache junctions: ${(err as Error).message}`)
          );
        }
      }
    }
    cleanOrphanedPrStatus(db);
  }

  if (errors.length > 0 && details.length === 0) {
    throw new Error('Failed to fetch status for all linked pull requests');
  }
}

function isExplicitPlanPrLinked(
  db: ReturnType<typeof getDatabase>,
  planUuid: string,
  prUrl: string
): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM plan_pr pp
         INNER JOIN pr_status ps ON ps.id = pp.pr_status_id
         WHERE pp.plan_uuid = ? AND pp.source = 'explicit' AND ps.pr_url = ?`
      )
      .get(planUuid, canonicalizePrUrl(prUrl))
  );
}

async function saveMissingExplicitPlanPrLinks(
  db: ReturnType<typeof getDatabase>,
  planUuid: string,
  prUrls: string[]
): Promise<void> {
  const missing = [...new Set(prUrls.map(canonicalizePrUrl))].filter(
    (prUrl) => !isExplicitPlanPrLinked(db, planUuid, prUrl)
  );
  if (missing.length > 0) {
    await savePlanPrLinks(db, planUuid, {
      link: missing.map((prUrl) => ({ prUrl, source: 'explicit' as const })),
      unlink: [],
    });
  }
}

export async function handlePrCommentCommand(prIdentifier: string, body: string): Promise<void> {
  if (!hasGitHubCredentials()) {
    throw new Error('GITHUB_TOKEN environment variable is required to comment on pull requests');
  }

  const parsed = await parsePrOrIssueNumber(prIdentifier);
  if (!parsed) {
    throw new Error(`Could not parse pull request identifier: ${prIdentifier}`);
  }

  const comment = await postPullRequestComment(parsed.owner, parsed.repo, parsed.number, body);
  const location = comment.htmlUrl ? `: ${comment.htmlUrl}` : '';
  log(chalk.green(`Commented on ${parsed.owner}/${parsed.repo}#${parsed.number}${location}`));
}

export async function handlePrResolveCommand(threadId: string): Promise<void> {
  const success = await resolveReviewThread(threadId);

  if (!success) {
    throw new Error(`Failed to resolve review thread ${threadId}`);
  }

  // Update local DB cache to match GitHub state
  try {
    const db = getDatabase();
    db.run('UPDATE pr_review_thread SET is_resolved = 1 WHERE thread_id = ?', [threadId]);
  } catch (err) {
    log(
      chalk.yellow(`Warning: Failed to update local DB cache for resolved thread: ${err as Error}`)
    );
  }

  log(chalk.green(`Resolved review thread ${threadId}`));
}

export function formatNullableLine(
  label: string,
  value: string | number | null | undefined
): string {
  return `- ${label}: ${value ?? 'n/a'}`;
}

function formatReviewThreadLocation(thread: PrReviewThreadDetail): string {
  const startLine = thread.thread.start_line ?? thread.thread.original_start_line;
  const endLine = thread.thread.line ?? thread.thread.original_line;

  if (startLine && endLine && startLine !== endLine) {
    return `${thread.thread.path}:${startLine}-${endLine}`;
  }

  const line = endLine ?? startLine;
  return line ? `${thread.thread.path}:${line}` : thread.thread.path;
}

export function indentBlock(value: string, spaces: number): string {
  const prefix = ' '.repeat(spaces);
  return value
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');
}

function hasFeedback(entry: PrAdditionalFeedback): boolean {
  return entry.reviewSummaries.length > 0 || entry.issueComments.length > 0;
}

function hasAdditionalFeedback(feedback: PrAdditionalFeedback[]): boolean {
  return feedback.some(hasFeedback);
}

function formatAdditionalFeedbackForPrompt(feedback: PrAdditionalFeedback[]): string[] {
  const lines = [
    '## PR Review Summaries and Conversation Comments',
    '',
    'These are PR-level review summary bodies and conversation comments that are not attached to a specific review thread. A single comment may enumerate several distinct issues. Treat each listed issue as actionable unless a later comment indicates it was already addressed, resolved, or withdrawn.',
    '',
  ];

  if (!hasAdditionalFeedback(feedback)) {
    lines.push('No PR review summaries or conversation comments were provided.', '');
    return lines;
  }

  lines.push(...formatFeedbackEntries(feedback));
  return lines;
}

function formatFeedbackEntries(feedback: PrAdditionalFeedback[], labelPrefix = ''): string[] {
  const lines: string[] = [];
  feedback.forEach((entry) => {
    if (entry.reviewSummaries.length === 0 && entry.issueComments.length === 0) {
      return;
    }

    lines.push(`### ${entry.prUrl}`, '');

    entry.reviewSummaries.forEach((review, reviewIndex) => {
      lines.push(
        `#### ${labelPrefix}Review Summary ${reviewIndex + 1}`,
        '',
        formatNullableLine('Author', review.author),
        formatNullableLine('Author type', getPrFixAuthorType(review.author)),
        formatNullableLine('State', review.state),
        formatNullableLine('Submitted at', review.submitted_at),
        formatNullableLine('Source key', getReviewSourceKey(review)),
        formatNullableLine('Updated at', review.submitted_at),
        '',
        'Body:',
        '',
        indentBlock(review.body ?? '(empty)', 2),
        ''
      );
    });

    entry.issueComments.forEach((comment, commentIndex) => {
      lines.push(
        `#### ${labelPrefix}Conversation Comment ${commentIndex + 1}`,
        '',
        formatNullableLine('Author', comment.author),
        formatNullableLine('Author type', getPrFixAuthorType(comment.author)),
        formatNullableLine('Created at', comment.createdAt),
        formatNullableLine('URL', comment.url),
        formatNullableLine('Source key', getIssueCommentSourceKey(comment)),
        formatNullableLine('Updated at', getIssueCommentUpdatedAt(comment)),
        '',
        'Body:',
        '',
        indentBlock(comment.body ?? '(empty)', 2),
        ''
      );
    });
  });

  return lines;
}

/** Feedback that the agent can read, but must not handle. Empty when there is none. */
function formatContextOnlySection(context: PrFixWork['context']): string[] {
  if (context.threads.length === 0 && !hasAdditionalFeedback(context.feedback)) {
    return [];
  }
  return [
    '## Feedback for Context Only',
    '',
    'An earlier session already handled the feedback in this section, or it is a reply of an agent. The unresolved threads in this section wait for a decision of the user, which the user makes in a different session. Use this section only to understand the other feedback. Do not act on it, do not reply to it, do not resolve it, and do not record it.',
    '',
    ...context.threads.flatMap((thread, index) =>
      formatReviewThreadForPrompt(thread, index, 'Context Thread')
    ),
    ...formatFeedbackEntries(context.feedback, 'Context '),
  ];
}

function formatReviewThreadForPrompt(
  item: { thread: PrReviewThreadDetail; prUrl: string },
  index: number,
  label = 'Thread'
): string[] {
  const { thread, prUrl } = item;
  const lines = [
    `### ${label} ${index + 1}: ${formatReviewThreadLocation(thread)}`,
    '',
    formatNullableLine('PR', prUrl),
    formatNullableLine('PRRT thread ID', thread.thread.thread_id),
    formatNullableLine('File', thread.thread.path),
    formatNullableLine('Line', thread.thread.line),
    formatNullableLine('Original line', thread.thread.original_line),
    formatNullableLine('Start line', thread.thread.start_line),
    formatNullableLine('Original start line', thread.thread.original_start_line),
    formatNullableLine('Outdated', thread.thread.is_outdated ? 'yes' : 'no'),
    formatNullableLine('Author type', getPrFixThreadAuthorType(thread)),
    formatNullableLine(
      'Source key',
      formatPrFixSourceKey({ kind: 'thread', threadId: thread.thread.thread_id })
    ),
    formatNullableLine('Updated at', getPrFixThreadUpdatedAt(thread)),
    '',
    'Related comments in this review thread:',
  ];

  if (thread.comments.length === 0) {
    lines.push('- No comments were returned for this thread.', '');
    return lines;
  }

  thread.comments.forEach((comment, commentIndex) => {
    lines.push(
      '',
      `#### Comment ${commentIndex + 1}`,
      '',
      formatNullableLine('Comment ID', comment.comment_id),
      formatNullableLine('Database ID', comment.database_id),
      formatNullableLine('Author', comment.author),
      formatNullableLine('Created at', comment.created_at),
      formatNullableLine('State', comment.state),
      '',
      'Body:',
      '',
      indentBlock(comment.body ?? '(empty)', 2)
    );

    if (comment.diff_hunk) {
      lines.push('', 'Diff hunk:', '', '```diff', comment.diff_hunk, '```');
    }
  });

  lines.push('');
  return lines;
}

export function buildReviewThreadFixPrompt(
  planData: PlanSchema,
  threads: Array<{ thread: PrReviewThreadDetail; prUrl: string }>,
  additionalFeedback: PrAdditionalFeedback[] = [],
  rebaseStatus?: PrFixRebaseStatus,
  knownStackedBranches?: StackedBranch[],
  options: ReviewThreadFixPromptOptions = {}
): string {
  const prUrls = [
    ...new Set([...threads, ...additionalFeedback.filter(hasFeedback)].map(({ prUrl }) => prUrl)),
  ];
  const branch = planData.branch?.trim() || 'Current working branch';
  const prompt = [
    '# Address Pull Request Review Comments',
    '',
    options.stack
      ? 'You are addressing review comments across an open pull request stack.'
      : 'You are addressing review comments on a pull request for the current branch.',
    '',
    'The PR branch, PR URLs, unresolved review threads, related review-thread comments, review summaries, and conversation comments are already provided below; do not spend time auto-discovering or re-fetching them before starting.',
    '',
    '## Plan Context',
    '',
    `**Plan ID:** ${planData.id}`,
    `**Title:** ${planData.title}`,
    `**Goal:** ${planData.goal ?? 'No goal provided'}`,
    `**Branch:** ${branch}`,
    '',
  ];

  if (planData.details) {
    prompt.push('**Details:**', planData.details, '');
  }

  if (prUrls.length > 0) {
    prompt.push('## Pull Request URLs', '');
    for (const prUrl of prUrls) {
      prompt.push(`- ${prUrl}`);
    }
    prompt.push('');
  }

  prompt.push(
    ...buildReviewThreadFixInstructions(
      threads,
      additionalFeedback,
      rebaseStatus,
      knownStackedBranches,
      options
    )
  );

  return prompt.join('\n');
}

export function buildPrReviewThreadFixPrompt(
  target: PullRequestFixTarget,
  threads: Array<{ thread: PrReviewThreadDetail; prUrl: string }>,
  additionalFeedback: PrAdditionalFeedback[] = [],
  rebaseStatus?: PrFixRebaseStatus,
  knownStackedBranches?: StackedBranch[],
  options: ReviewThreadFixPromptOptions = {}
): string {
  const prompt = [
    '# Address Pull Request Review Comments',
    '',
    options.stack
      ? 'You are addressing review comments across an open pull request stack.'
      : 'You are addressing review comments on a pull request for the current branch.',
    '',
    'The PR branch, PR URLs, unresolved review threads, related review-thread comments, review summaries, and conversation comments are already provided below; do not spend time auto-discovering or re-fetching them before starting.',
    '',
    '## Pull Request Context',
    '',
    `**PR URL:** ${target.canonicalPrUrl}`,
    `**PR Number:** ${target.prNumber}`,
    `**Repository:** ${target.owner}/${target.repo}`,
    `**Title:** ${target.title ?? 'No title provided'}`,
  ];

  if (target.author) {
    prompt.push(`**Author:** ${target.author}`);
  }

  prompt.push(
    `**Base Branch:** ${target.baseBranch}`,
    `**Head Branch:** ${target.headBranch}`,
    `**Head SHA:** ${target.headSha}`,
    '',
    'No tim plan is associated with this run; do not update plan files, plan tasks, plan status, or plan assignments.',
    ''
  );

  prompt.push(
    ...buildReviewThreadFixInstructions(
      threads,
      additionalFeedback,
      rebaseStatus,
      knownStackedBranches,
      options
    )
  );

  return prompt.join('\n');
}

export interface ReviewThreadFixPromptOptions {
  stack?: PrFixStack;
  /** Default: `interactive`. */
  mode?: PrFixMode;
  /** Feedback that the agent must not handle. */
  context?: PrFixWork['context'];
  /** Where the agent records the items of each PR. */
  recordTargets?: readonly PrFixRecordTarget[];
  /** Set when the agent has the `EndTimSession` tool. */
  endSessionTool?: boolean;
  /**
   * Set when no review thread is unresolved but a reviewer still requests changes. The prompt
   * then asks the agent to find out what is left from the resolved threads and the reviews.
   */
  changesRequested?: ChangesRequestedContext;
}

export interface ChangesRequestedContext {
  /** The reviewers whose latest review requests changes. Can be empty when only GitHub's review decision says so. */
  reviewers: string[];
  /** Resolved review threads, given as context. */
  resolvedThreads: Array<{ thread: PrReviewThreadDetail; prUrl: string }>;
}

/** At most this many resolved threads are put in a changes-requested prompt. */
const MAX_CHANGES_REQUESTED_CONTEXT_THREADS = 40;

function latestCommentTime(thread: PrReviewThreadDetail): string {
  return thread.comments.reduce(
    (latest, comment) =>
      (comment.created_at ?? '') > latest ? (comment.created_at ?? '') : latest,
    ''
  );
}

/**
 * The context for a PR fix when no review thread is unresolved but changes are still requested.
 * Returns null when no PR has a change request. The resolved threads that the requesting
 * reviewers took part in are given; when there are none, all resolved threads are given. Only the
 * most recently active threads are kept.
 */
export function getChangesRequestedContext(
  prStatuses: PrStatusDetail[]
): ChangesRequestedContext | null {
  const requestingPrs = prStatuses.filter((prStatus) => isChangesRequested(prStatus));
  if (requestingPrs.length === 0) {
    return null;
  }

  const reviewers = [
    ...new Set(requestingPrs.flatMap((prStatus) => getChangesRequestedReviewers(prStatus.reviews))),
  ].sort((a, b) => a.localeCompare(b));
  const reviewerKeys = new Set(reviewers.map((reviewer) => reviewer.toLowerCase()));

  const resolved = requestingPrs.flatMap((prStatus) =>
    (prStatus.reviewThreads ?? [])
      .filter((thread) => thread.thread.is_resolved)
      .map((thread) => ({ thread, prUrl: prStatus.status.pr_url }))
  );
  const byReviewers = resolved.filter(({ thread }) =>
    thread.comments.some((comment) => reviewerKeys.has((comment.author ?? '').toLowerCase()))
  );
  const resolvedThreads = (byReviewers.length > 0 ? byReviewers : resolved)
    .toSorted((a, b) => latestCommentTime(b.thread).localeCompare(latestCommentTime(a.thread)))
    .slice(0, MAX_CHANGES_REQUESTED_CONTEXT_THREADS);

  return { reviewers, resolvedThreads };
}

function formatChangesRequestedSection(
  context: ChangesRequestedContext,
  doneInstructions: readonly string[]
): string[] {
  const reviewerText =
    context.reviewers.length > 0
      ? context.reviewers.map((reviewer) => `\`${reviewer}\``).join(', ')
      : 'a reviewer (GitHub reports the review decision as "changes requested")';
  const lines = [
    '## Changes Requested Without Unresolved Threads',
    '',
    `The PR has no unresolved review threads, but ${reviewerText} still requests changes. Your job is to find out what is still left to do, and to do it. These are the possible causes:`,
    '',
    '- A resolved thread was resolved without a fix, or the fix is not complete. Examine each resolved thread below and verify in the current code that the issue is really fixed. Treat each issue that is not fixed as an actionable item.',
    '- A review summary or a conversation comment (see above) asks for changes that are not done yet. Treat each such request as an actionable item.',
    '- All of the requested changes are done, and the reviewer only needs to review the PR again. GitHub keeps the "changes requested" state until the reviewer submits a new review.',
    '',
    'For this session, the rules below about resolved items are different: do not skip a resolved thread only because it is resolved. Use the resolved threads to find out what the reviewer asked for and whether it was done. Do not report a resolved thread whose fix you verified, except in a short summary line.',
    '',
    'When you fix an issue from a resolved thread, reply on that thread with what you changed. The thread is already resolved, so you do not need to resolve it again.',
    '',
    ...doneInstructions,
    '',
    '## Resolved Review Threads (Context)',
    '',
  ];

  if (context.resolvedThreads.length === 0) {
    lines.push('No resolved review threads were found.', '');
    return lines;
  }

  lines.push(
    'These threads are resolved. They are the most recently active resolved threads, with the threads that the reviewers who request changes took part in first.',
    ''
  );
  context.resolvedThreads.forEach((thread, index) => {
    lines.push(...formatReviewThreadForPrompt(thread, index, 'Resolved Thread'));
  });
  return lines;
}

export function buildReviewThreadFixInstructions(
  threads: Array<{ thread: PrReviewThreadDetail; prUrl: string }>,
  additionalFeedback: PrAdditionalFeedback[] = [],
  rebaseStatus?: PrFixRebaseStatus,
  knownStackedBranches?: StackedBranch[],
  options: ReviewThreadFixPromptOptions = {}
): string[] {
  const mode = options.mode ?? 'interactive';
  const sections = buildPrFixModeSections({
    mode,
    endSessionTool: options.endSessionTool === true,
    recordTargets: options.recordTargets ?? [],
  });
  const prompt = [
    '## Unresolved Review Threads',
    '',
    'Each thread below includes the PRRT thread ID and all comments currently linked to that review thread.',
  ];

  if (threads.length === 0) {
    prompt.push('', 'No unresolved review threads were provided.', '');
  } else {
    prompt.push('');
    threads.forEach((thread, index) => {
      prompt.push(...formatReviewThreadForPrompt(thread, index));
    });
  }

  prompt.push(...formatAdditionalFeedbackForPrompt(additionalFeedback));

  if (options.context) {
    prompt.push(...formatContextOnlySection(options.context));
  }

  if (options.changesRequested) {
    prompt.push(
      ...formatChangesRequestedSection(options.changesRequested, sections.changesRequestedDone)
    );
  }

  prompt.push(
    '## Additional PR Feedback',
    '',
    ...sections.additionalFeedback,
    '',
    'Do not use standalone PR comments for review-thread replies. Use GraphQL review-thread replies for review threads, and `tim pr comment` only for feedback that is not represented as a review thread.',
    ''
  );

  if (options.stack) {
    const { branches } = options.stack;
    prompt.push(
      '## Pull Request Stack',
      '',
      `The workspace starts on the root branch \`${branches[0].headBranch}\`. The list gives each PR, its branch, and its base in order from the root up:`,
      '',
      ...branches.map(
        ({ headBranch, baseBranch, prUrl }) =>
          `- ${prUrl} — \`${headBranch}\` (based on \`${baseBranch}\`)`
      ),
      '',
      'Evaluate the feedback against the branch of its source PR. Apply each fix on the branch that owns the code, then restack its descendants, including sibling paths above a changed ancestor. Apply changes from the root up so later fixes use the updated code. For each restack, preserve the old base so that you replay only the commits belonging to that branch.',
      'Publish all changed branches together. With Git, use one atomic push with explicit branch refs and force-with-lease for rewritten branches. With jj, use one push with an explicit list of changed bookmarks. If a conflict blocks a restack, keep the affected branches local and report the conflict.',
      'Group replies, resolutions, and item records by the source PR even when a fix belongs on another branch. Before posting replies or marking items fixed, publish the corresponding branch changes.',
      ''
    );
  }

  if (rebaseStatus) {
    prompt.push(...buildRebaseInstructions(rebaseStatus, 'review', mode));
  }

  prompt.push(
    '## Triage',
    '',
    'Before you change code, find the actionable items in the review threads, review summaries, and conversation comments above. A single comment can contain several distinct issues; treat each issue as its own item. Ignore purely informational items that are not actual review feedback, for example status updates, acknowledgements, or automated notices.',
    '',
    'You can ignore the review guide comment from `tim-task-implementation-machine[bot]`. Do not report it, reply to it, or act on it, unless it points to a real problem that you have verified in the code. In that case, treat that problem as an actionable item.',
    '',
    'Skip items that were already resolved. This includes resolved review threads, and issues in review summaries or conversation comments that a later comment shows were already fixed, resolved, or withdrawn. The only exception is an issue that was resolved but then raised again, for example in a newer comment or review; handle that issue, and say in the report that it was raised again.',
    '',
    ...sections.tiers,
    '',
    ...sections.workflow,
    '## Stacked Branches',
    '',
    'This PR branch can have other branches stacked on top of it. Before you evaluate the feedback, check for descendant branches. With jj, use `jj log -r "descendants(<PR bookmark>) & bookmarks()"`. With git, use `git branch --contains <PR branch>`. If these commands do not show descendant branches, stacked branches can still exist on an older version of this branch. See "Restacking Descendant Branches" below for how to find them. If stacked branches exist, consider their changes when you evaluate and fix each issue:',
    '',
    '- Code, exports, parameters, or features that appear unused in this PR can be used by a branch further up the stack. Before you agree that something is unused or should be removed, search the stacked branches for uses. If a stacked branch uses it, keep it, and say so in your reply.',
    '- A fix in this branch can affect the code in the stacked branches. For example, a renamed or changed function signature, changed behavior, or moved code can break callers or cause conflicts upstack. Choose the correct fix, even if it is not compatible with the stacked branches. It is easy to change the code upstack, but you must make sure that it gets changed. When a fix requires changes upstack, say in the report which branches and code are affected. After you commit the fix, rebase the stacked branches onto it, update the affected upstack code so that it continues to work, and run the checks on those branches. When you push this branch, also push each stacked branch that you rebased or changed.',
    `- ${RESTACK_AFTER_CHANGE_RULE}`,
    `- ${buildPushAfterRebaseDeferredRule(mode)}`,
    '',
    ...buildRestackDescendantsInstructions(knownStackedBranches),
    ...buildPushRebasedBranchesInstructions({ reviewFixMode: mode }),
    ...buildJjBookmarkConflictInstructions(mode),
    '## Responsibilities',
    '',
    '1. Read the fetched PR comments, review comments, review threads, and reviews, then identify the actionable AI feedback. A single comment may enumerate several distinct issues; treat each listed issue as its own actionable item.',
    '2. Inspect the surrounding code to understand the intent behind each comment. When additional context is needed, diff against the base branch, which is probably `main`.',
    '   When a comment lists one or more issues, scan all later comments on the same thread and PR to determine whether each issue was already addressed (for example, acknowledged as fixed, resolved, or withdrawn in a subsequent comment). Skip issues that later comments indicate were already handled, and address the remaining issues that no later comment resolves.',
    ...sections.responsibilities,
    '',
    ...buildReviewReplyInstructions(),
    ...sections.resolving,
    '',
    'Do not update the status of the issue or PR.',
    'Do not request or re-request reviews.',
    '',
    'Block comments can apply to multiple lines of code. Single-line comments can also apply to multiple lines; infer the intended scope from the comment and surrounding code.',
    '',
    'When done, print the GitHub URL for the PR, but use `https://linear.review` as the domain instead of `https://github.com`.'
  );

  return prompt;
}

/**
 * Get the single base branch shared by the plan's PRs that have work, or null when there is none
 * or several.
 */
function getPlanPrFixBaseBranch(
  prStatuses: PrStatusDetail[],
  prUrlsWithWork: ReadonlySet<string>
): string | null {
  const baseBranches = new Set(
    prStatuses
      .filter((detail) => prUrlsWithWork.has(detail.status.pr_url))
      .map((detail) => detail.status.base_branch)
      .filter((branch): branch is string => Boolean(branch))
  );
  return baseBranches.size === 1 ? [...baseBranches][0] : null;
}

const PR_FIX_FETCH_CONCURRENCY = 4;

async function refreshPrFixStatuses(
  db: ReturnType<typeof getDatabase>,
  planUuid: string,
  prUrls: string[] | undefined
): Promise<RefreshedPrStatusDetail[]> {
  const cachedStatuses = getPrStatusForPlan(db, planUuid, prUrls, {
    includeReviewThreads: true,
  });
  const urlsToRefresh = [
    ...new Set([...(prUrls ?? []), ...cachedStatuses.map((detail) => detail.status.pr_url)]),
  ];

  if (urlsToRefresh.length === 0) {
    return cachedStatuses;
  }

  const queue = new PQueue({ concurrency: PR_FIX_FETCH_CONCURRENCY });
  const results = await Promise.allSettled(
    urlsToRefresh.map((url) => queue.add(() => refreshPrStatus(db, url)))
  );
  const refreshedStatuses: RefreshedPrStatusDetail[] = [];
  const errors: string[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      refreshedStatuses.push(result.value);
    } else {
      errors.push(`${urlsToRefresh[index]}: ${(result.reason as Error).message}`);
    }
  }

  if (errors.length > 0 && refreshedStatuses.length === 0) {
    throw new Error(`Failed to fetch PR review data: ${errors.join('; ')}`);
  }

  for (const errorMessage of errors) {
    log(chalk.yellow(`Warning: failed to fetch PR review data for ${errorMessage}`));
  }

  return refreshedStatuses;
}

export function validatePrMatchesCurrentRepository(
  target: { canonicalPrUrl: string; owner: string; repo: string },
  repositoryId: string
): void {
  const parsedRepositoryId = parseOwnerRepoFromRepositoryId(repositoryId);
  if (!parsedRepositoryId) {
    throw new Error(
      `Cannot validate repository identity: ${repositoryId} is not a recognized GitHub repository. This command only works with GitHub PRs.`
    );
  }

  if (
    parsedRepositoryId.owner.toLowerCase() !== target.owner.toLowerCase() ||
    parsedRepositoryId.repo.toLowerCase() !== target.repo.toLowerCase()
  ) {
    throw new Error(
      `PR ${target.canonicalPrUrl} belongs to ${target.owner}/${target.repo}, but the current repository is ${parsedRepositoryId.owner}/${parsedRepositoryId.repo}. Run this command from inside the matching repository.`
    );
  }
}

/** Use comments from the status refresh, or fetch them when the refresh had none available. */
async function collectPrAdditionalFeedback(
  prStatuses: RefreshedPrStatusDetail[]
): Promise<PrAdditionalFeedback[]> {
  const queue = new PQueue({ concurrency: PR_FIX_FETCH_CONCURRENCY });
  return Promise.all(
    prStatuses.map(async (prStatus): Promise<PrAdditionalFeedback> => {
      const { owner, repo, pr_number: prNumber, pr_url: prUrl } = prStatus.status;
      const reviewSummaries = prStatus.reviews.filter((review) => review.body?.trim());
      let issueComments = prStatus.issueComments;
      if (issueComments === undefined) {
        try {
          issueComments = await queue.add(() => fetchPrIssueComments(owner, repo, prNumber));
        } catch (err) {
          warn(
            `Warning: failed to fetch PR conversation comments for ${prUrl}: ${(err as Error).message}`
          );
        }
      }
      return { prUrl, reviewSummaries, issueComments: issueComments ?? [] };
    })
  );
}

export async function handlePrPrepareCommand(
  identifier: string | undefined,
  command: RootCommandLike
): Promise<void> {
  const { config: configPath } = getRootOptions(command);
  const repoRoot = await resolveRepoRoot(configPath, process.cwd());
  const config = await loadEffectiveConfig(configPath, { cwd: repoRoot });
  if (config.developmentWorkflow === 'squash-rebase') {
    throw new Error('Draft preparation is unavailable for the squash-rebase workflow.');
  }

  const db = getDatabase();
  const branch = identifier === undefined ? await getCurrentBranchName(repoRoot) : null;
  const prUrl =
    identifier === undefined
      ? branch && (await findPrUrlForBranch(branch, repoRoot))
      : await resolvePrUrl({ db, cwd: repoRoot, prUrlOrNumber: identifier });
  if (!prUrl) {
    throw new Error(
      'No open PR was found for the current branch. Use tim pr prepare <pr-url-or-number>.'
    );
  }

  const parsed = await parsePrOrIssueNumber(prUrl);
  if (!parsed) {
    throw new Error(`Invalid GitHub pull request identifier: ${prUrl}`);
  }
  const { repositoryId } = await getRepositoryIdentity({ cwd: repoRoot });
  validatePrMatchesCurrentRepository(
    { canonicalPrUrl: prUrl, owner: parsed.owner, repo: parsed.repo },
    repositoryId
  );
  const project = getProject(db, repositoryId);
  if (!project) {
    throw new Error('The current repository has no tim project.');
  }

  const server = getPlanServer(db);
  let queued: boolean;
  let note = '';
  if (server) {
    const answer = await requestPreparationFromServer(db, server, {
      projectUuid: project.uuid,
      prUrls: [prUrl],
      planUuid: null,
      manual: true,
    });
    queued = answer.count > 0;
    note = describeMissingServerLocation(answer);
  } else {
    queued = await requestManualDraftPreparation(db, project.id, prUrl);
  }
  log(
    (queued
      ? `Queued draft preparation for ${prUrl}.`
      : `Draft preparation already exists for ${prUrl}.`) + note
  );
}

export async function resolvePrFixTarget(
  intent: PrFixTargetIntent,
  command: RootCommandLike | undefined
): Promise<PrFixTarget> {
  const globalOptions = getRootOptions(command);
  const repoRoot = await resolveRepoRoot(globalOptions.config, process.cwd());
  const db = getDatabase();

  if (intent.mode === 'plan') {
    const {
      plan,
      planPath,
      repoRoot: planRepoRoot,
    } = await resolvePlanForCommand(intent.planId, command);
    const planUuid = requirePlanUuid(plan, planPath ?? `plan ${plan.id}`);
    const dedupedUrls = plan.pullRequest?.length
      ? deduplicatePrUrls(plan.pullRequest).valid
      : undefined;
    const prUrls = dedupedUrls?.length ? dedupedUrls : undefined;
    await refreshPrState(db, {
      prUrls: prUrls ?? [],
      planUuids: [planUuid],
    });
    const prStatuses = await refreshPrFixStatuses(db, planUuid, prUrls);
    return {
      kind: 'plan',
      planId: intent.planId ?? plan.id,
      plan,
      planPath,
      repoRoot: planRepoRoot,
      prStatuses,
    };
  }

  // Force a fresh PR status fetch so unresolved review threads reflect the current
  // state of the PR, matching the plan-backed path's unconditional refresh. `pr fix`
  // acts on currently-unresolved threads, so acting on stale cached threads risks
  // replying to already-resolved threads or missing new ones.
  const prContext = await gatherPrContext({
    db,
    prUrlOrNumber: intent.prUrlOrNumber,
    cwd: repoRoot,
    maxStatusAgeMs: 0,
  });
  await refreshPrState(db, { prUrls: [prContext.prUrl], planUuids: [] });
  const repoIdentity = await getRepositoryIdentity({ cwd: repoRoot });
  validatePrMatchesCurrentRepository(
    {
      canonicalPrUrl: prContext.prUrl,
      owner: prContext.owner,
      repo: prContext.repo,
    },
    repoIdentity.repositoryId
  );
  const prStatus = getPrStatusByUrl(db, prContext.prUrl, { includeReviewThreads: true });
  if (!prStatus) {
    throw new Error(`Failed to load PR review data for ${prContext.prUrl}.`);
  }

  return {
    kind: 'pr',
    repoRoot,
    canonicalPrUrl: prContext.prUrl,
    prNumber: prContext.prNumber,
    owner: prContext.owner,
    repo: prContext.repo,
    title: prStatus.status.title ?? undefined,
    author: prStatus.status.author ?? undefined,
    baseBranch: prContext.baseBranch,
    headBranch: prContext.headBranch,
    headSha: prContext.headSha,
    prStatus: { ...prStatus, issueComments: prContext.issueComments },
  };
}

/** Two sessions that change the same stack at the same time would make its branches diverge. */
export function assertStackNotBusy(
  db: Database,
  stackUrls: readonly string[],
  commandName: string
): void {
  const ownJobId = getCurrentHeadlessJobId();
  const job = listRunningJobsForPrUrls(db, stackUrls, SHEPHERD_BOT_FIX_COMMANDS).find(
    (candidate) =>
      candidate.id !== ownJobId && candidate.pid !== null && isProcessAlive(candidate.pid)
  );
  if (job) {
    throw new Error(
      `A ${job.job_type} session for ${job.pr_url} already runs in this stack. End that session first, and then run ${commandName} again.`
    );
  }
}

interface PrFixStack {
  prs: RefreshedPrStatusDetail[];
  branches: (StackedBranch & { prUrl: string })[];
}

async function loadPrFixStack(target: PrFixTarget): Promise<PrFixStack> {
  const linked = target.kind === 'pr' ? [target.prStatus] : target.prStatuses;
  const anchors = linked.filter(({ status }) => status.state === 'open');
  if (anchors.length === 0) {
    throw new Error('tim pr fix --stack requires an open PR.');
  }
  const { owner, repo, pr_number } = anchors[0].status;
  const openPrs = await fetchOpenPullRequests(owner, repo);
  const stacks = groupPrsIntoStacks(
    openPrs.map((pr) => ({
      url: pr.html_url,
      isCrossRepository: pr.isCrossRepository,
      status: {
        owner,
        repo,
        pr_number: pr.number,
        head_branch: pr.headRefName,
        base_branch: pr.baseRefName ?? null,
      },
    }))
  );
  const stack = stacks.find((group) => group.some(({ pr }) => pr.status.pr_number === pr_number));
  if (!stack) {
    throw new Error(`PR #${pr_number} is no longer open.`);
  }
  const urls = new Set(stack.map(({ pr }) => pr.url.toLowerCase()));
  if (anchors.some(({ status }) => !urls.has(status.pr_url.toLowerCase()))) {
    throw new Error(
      'The open PRs linked to the plan must belong to one stack. Select a PR with --pr.'
    );
  }

  const db = getDatabase();
  for (const { pr } of stack) {
    if (pr.isCrossRepository) {
      throw new Error(`tim pr fix --stack cannot update the fork PR ${pr.url}.`);
    }
  }
  const queue = new PQueue({ concurrency: PR_FIX_FETCH_CONCURRENCY });
  const results = await Promise.allSettled(
    stack.map(({ pr }) => queue.add(() => refreshPrStatus(db, pr.url)))
  );
  const prs: RefreshedPrStatusDetail[] = [];
  const branches: PrFixStack['branches'] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
    const { pr } = stack[index];
    const detail = result.value;
    const { state, head_branch: headBranch, base_branch: baseBranch } = detail.status;
    if (
      state !== 'open' ||
      !headBranch ||
      !baseBranch ||
      headBranch !== pr.status.head_branch ||
      baseBranch !== pr.status.base_branch
    ) {
      throw new Error(
        `The branch data for ${pr.url} changed or is incomplete. Run tim pr fix --stack again.`
      );
    }
    if (!detail.reviewThreads) {
      throw new Error(`Could not refresh review threads for ${pr.url}.`);
    }
    prs.push(detail);
    branches.push({ headBranch, baseBranch, prUrl: detail.status.pr_url });
  }
  if (
    new Set(branches.map(({ headBranch }) => headBranch)).size !== branches.length ||
    branches.some(({ baseBranch }, index) =>
      branches.slice(index).some(({ headBranch }) => headBranch === baseBranch)
    )
  ) {
    throw new Error('The open PRs do not have a valid stack order.');
  }
  return { prs, branches };
}

export async function handlePrFixCommand(
  positionalArg: string | number | undefined,
  options: PrFixCommandOptions,
  command: RootCommandLike
): Promise<void> {
  const intent = resolvePrFixTargetIntent(positionalArg, options);

  if (!hasGitHubCredentials()) {
    throw new Error('GITHUB_TOKEN environment variable is required for PR status commands');
  }

  const target = await resolvePrFixTarget(intent, command);
  const globalOptions = getRootOptions(command);
  const config = await loadEffectiveConfig(globalOptions.config);
  const unattended = options.unattended === true;
  const noninteractive = unattended || options.nonInteractive === true;
  const terminalInputEnabled =
    !noninteractive &&
    process.stdin.isTTY === true &&
    options.terminalInput !== false &&
    config.terminalInput !== false;

  await runWithHeadlessAdapterIfEnabled({
    enabled: !isTunnelActive(),
    command: 'pr-fix',
    interactive: !noninteractive,
    plan:
      target.kind === 'plan'
        ? {
            id: target.plan.id,
            uuid: target.plan.uuid,
            title: target.plan.title,
          }
        : undefined,
    sessionInfo:
      target.kind === 'pr'
        ? {
            linkedPrUrl: target.canonicalPrUrl,
            linkedPrNumber: target.prNumber,
            linkedPrTitle: target.title,
          }
        : undefined,
    callback: async () => {
      const stack = options.stack ? await loadPrFixStack(target) : undefined;
      if (stack) {
        if (target.kind === 'plan') {
          const { status } = stack.prs[0];
          updateHeadlessSessionInfo({
            linkedPrUrl: status.pr_url,
            linkedPrNumber: status.pr_number,
            linkedPrTitle: status.title ?? undefined,
          });
        }
        assertStackNotBusy(
          getDatabase(),
          stack.branches.map(({ prUrl }) => prUrl),
          'tim pr fix --stack'
        );
      }
      const startedAt = new Date();
      try {
        await executePrFixCommand({
          stack,
          target,
          options,
          config,
          mode: unattended ? 'unattended' : 'interactive',
          noninteractive,
          terminalInputEnabled,
        });
      } finally {
        // Do this also after an error, because the session can fail after it recorded items.
        if (unattended) {
          await refreshDecisionsAfterSession(
            stack?.prs ?? (target.kind === 'plan' ? target.prStatuses : [target.prStatus]),
            startedAt
          );
        }
      }
    },
  });
}

/** Refresh PRs with new open decisions. A failure must not hide the result of the session. */
async function refreshDecisionsAfterSession(
  prStatuses: PrStatusDetail[],
  startedAt: Date
): Promise<void> {
  try {
    await refreshPrsWithNewDecisions(
      getDatabase(),
      prStatuses.map((detail) => detail.status.pr_url),
      startedAt
    );
  } catch (err) {
    warn(`Could not refresh the PRs with new open decisions: ${err as Error}`);
  }
}

export interface PrFixHeadBranchValidationDependencies {
  remoteBranchExists?: (repoRoot: string, headBranch: string) => Promise<boolean>;
}

export async function ensurePrFixHeadBranchPushableOnOrigin(
  target: Pick<PullRequestFixTarget, 'canonicalPrUrl' | 'repoRoot' | 'headBranch'>,
  deps: PrFixHeadBranchValidationDependencies = {}
): Promise<void> {
  // Use the jj-aware dispatcher so the fork check works in non-colocated jj repos,
  // where the plain `git ls-remote` path cannot reach the backing store.
  const branchExists = await (deps.remoteBranchExists ?? remoteBranchExists)(
    target.repoRoot,
    target.headBranch
  );

  if (!branchExists) {
    throw new Error(
      `tim pr fix cannot safely mutate fork PR ${target.canonicalPrUrl}: head branch "${target.headBranch}" is not present on origin, so changes cannot be pushed back. Fork PR fix support is not implemented yet.`
    );
  }
}

export interface PrFixBaseBranchFetchDependencies {
  fetchRemoteBranch?: (workspacePath: string, baseBranch: string) => Promise<boolean>;
}

export async function fetchPrFixBaseBranch(
  workspacePath: string,
  baseBranch: string,
  deps: PrFixBaseBranchFetchDependencies = {}
): Promise<void> {
  const fetched = await (deps.fetchRemoteBranch ?? fetchRemoteBranch)(workspacePath, baseBranch);
  if (!fetched) {
    throw new Error(`Failed to fetch base branch "${baseBranch}" for PR fix.`);
  }
}

function updatePrFixHeadlessSessionInfo(
  db: ReturnType<typeof getDatabase>,
  target: PullRequestFixTarget,
  workspacePath: string
): void {
  const linkedPlan = getLinkedPlansByPrUrl(db, [target.canonicalPrUrl]).get(
    target.canonicalPrUrl
  )?.[0];

  updateHeadlessSessionInfo({
    linkedPrUrl: target.canonicalPrUrl,
    linkedPrNumber: target.prNumber,
    linkedPrTitle: target.title,
    linkedPlanId: linkedPlan?.planId,
    linkedPlanUuid: linkedPlan?.planUuid,
    linkedPlanTitle: linkedPlan?.title ?? undefined,
    workspacePath,
  });
}

/** The executor, model, and effort from the command line options and the `prFix` config. */
export function resolvePrFixExecutorSettings(
  options: Pick<PrFixCommandOptions, 'executor' | 'orchestrator' | 'model' | 'effort'>,
  config: Awaited<ReturnType<typeof loadEffectiveConfig>>
): { executorName: string; model: string | undefined; effort: string | undefined } {
  const configured = config.prFix;
  const executorName =
    resolveStringOption(options.executor) ??
    resolveStringOption(options.orchestrator) ??
    configured?.executor ??
    config.defaultExecutor ??
    DEFAULT_EXECUTOR;
  // A configured prFix model belongs to the configured prFix executor, so do not apply it
  // when the caller picked a different executor.
  const configuredModel =
    !configured?.executor || configured.executor === executorName ? configured?.model : undefined;
  return {
    executorName,
    model:
      resolveStringOption(options.model) ??
      configuredModel ??
      config.models?.execution ??
      defaultModelForExecutor(executorName, 'execution'),
    effort: resolveStringOption(options.effort) ?? configured?.effort,
  };
}

async function executePrFixCommand({
  stack,
  target,
  options,
  config,
  mode,
  noninteractive,
  terminalInputEnabled,
}: {
  stack?: PrFixStack;
  target: PrFixTarget;
  options: PrFixCommandOptions;
  config: Awaited<ReturnType<typeof loadEffectiveConfig>>;
  mode: PrFixMode;
  noninteractive: boolean;
  terminalInputEnabled: boolean;
}): Promise<void> {
  const prStatuses = stack?.prs ?? (target.kind === 'plan' ? target.prStatuses : [target.prStatus]);
  const hasUnresolvedThreads = prStatuses.some((detail) =>
    detail.reviewThreads?.some((thread) => !thread.thread.is_resolved)
  );
  const additionalFeedback = await collectPrAdditionalFeedback(prStatuses);
  const work = selectPrFixWork(getDatabase(), prStatuses, additionalFeedback, mode);

  // Without unresolved threads, still run when a reviewer requests changes: the resolved
  // threads and the reviews then show what is left to do.
  const changesRequested = hasUnresolvedThreads ? null : getChangesRequestedContext(prStatuses);
  if (!work.hasWork && !changesRequested) {
    const label = target.kind === 'plan' ? `Plan ${target.plan.id}` : `PR ${target.canonicalPrUrl}`;
    log(
      hasUnresolvedThreads
        ? `${label} has no review feedback to handle. All ${work.context.threads.length} unresolved review threads wait for a decision of the user.`
        : `${label} has no unresolved PR review threads, and no comments or review summaries that are not handled.`
    );
    return;
  }
  if (changesRequested) {
    const who =
      changesRequested.reviewers.length > 0 ? changesRequested.reviewers.join(', ') : 'a reviewer';
    log(
      `No review threads are unresolved, but ${who} still requests changes. Giving the agent ${changesRequested.resolvedThreads.length} resolved threads as context.`
    );
  }

  const stackRoot = stack?.branches[0];
  if (stack) {
    for (const branch of stack.branches) {
      await ensurePrFixHeadBranchPushableOnOrigin({
        repoRoot: target.repoRoot,
        canonicalPrUrl: branch.prUrl,
        headBranch: branch.headBranch,
      });
    }
  } else if (target.kind === 'pr') {
    await ensurePrFixHeadBranchPushableOnOrigin(target);
  }

  if (target.kind === 'pr') {
    // Patch PR identity into the headless session as early as possible (before
    // workspace setup) so `hasActiveSessionForPr` can detect this run immediately.
    // Otherwise a slow workspace setup could outlast the launch lock and let a
    // duplicate launch slip past both guards. workspacePath is patched in later.
    updateHeadlessSessionInfo({
      linkedPrUrl: target.canonicalPrUrl,
      linkedPrNumber: target.prNumber,
      linkedPrTitle: target.title,
    });
  }

  const unattended = mode === 'unattended';
  const repoRoot = target.repoRoot;
  const { executorName, model, effort } = resolvePrFixExecutorSettings(options, config);

  let currentBaseDir = repoRoot;
  let currentPlanFile = target.kind === 'plan' ? (target.planPath ?? '') : '';
  let touchedWorkspacePath: string | null = null;
  let roundTripContext: Awaited<ReturnType<typeof prepareWorkspaceRoundTrip>> = null;
  let planWatcher: ReturnType<typeof watchPlanFile> | undefined;
  let lifecycleManager: LifecycleManager | undefined;
  let executionError: unknown;
  let executorStarted = false;

  try {
    const workspaceMode =
      options.workspace !== undefined ||
      options.autoWorkspace === true ||
      options.newWorkspace === true;
    const shouldUseWorkspace = target.kind === 'pr' || stack !== undefined || workspaceMode;

    if (target.kind === 'pr' && !workspaceMode) {
      log(
        'Selecting a managed workspace for PR fix because mutating a PR branch must not use the current checkout.'
      );
    }

    if (shouldUseWorkspace) {
      const workspaceResult = await setupWorkspace(
        target.kind === 'plan'
          ? {
              workspace: resolveStringOption(options.workspace),
              autoWorkspace:
                (stack !== undefined && resolveStringOption(options.workspace) === undefined) ||
                options.autoWorkspace === true,
              newWorkspace: options.newWorkspace === true,
              nonInteractive: noninteractive,
              planId: target.plan.id,
              planUuid: target.plan.uuid,
              branchName: stackRoot?.headBranch,
              skipBaseTracking: stack !== undefined,
              checkoutBranch: stackRoot?.headBranch ?? target.plan.branch,
              createBranch: false,
              allowPrimaryWorkspaceWhenLocked: true,
            }
          : {
              workspace: resolveStringOption(options.workspace),
              // PR fix must always run in a managed workspace so it never mutates the
              // user's current checkout. Force auto-selection unless an explicit
              // workspace name was given (which routes through the named-workspace path).
              // This also covers `--new-workspace` alone, which otherwise would not
              // satisfy setupWorkspace's `workspace || autoWorkspace` guard.
              autoWorkspace:
                resolveStringOption(options.workspace) === undefined
                  ? true
                  : options.autoWorkspace === true,
              newWorkspace: options.newWorkspace === true,
              nonInteractive: noninteractive,
              branchName: stackRoot?.headBranch ?? target.headBranch,
              checkoutBranch: stackRoot?.headBranch ?? target.headBranch,
              createBranch: false,
              allowPrimaryWorkspaceWhenLocked: true,
            },
        currentBaseDir,
        currentPlanFile || undefined,
        config,
        'tim pr fix'
      );

      currentBaseDir = workspaceResult.baseDir;
      currentPlanFile = workspaceResult.planFile;
      touchedWorkspacePath = currentBaseDir;

      if (stackRoot) {
        await fetchPrFixBaseBranch(currentBaseDir, stackRoot.baseBranch);
      } else if (target.kind === 'pr') {
        await fetchPrFixBaseBranch(currentBaseDir, target.baseBranch);
      }
      if (target.kind === 'pr') {
        updatePrFixHeadlessSessionInfo(getDatabase(), target, currentBaseDir);
      }

      if (path.resolve(currentBaseDir) !== path.resolve(repoRoot)) {
        roundTripContext = await prepareWorkspaceRoundTrip({
          workspacePath: currentBaseDir,
          workspaceSyncEnabled: options.workspaceSync !== false,
          branchCreatedDuringSetup: workspaceResult.branchCreatedDuringSetup,
        });
      }

      if (roundTripContext) {
        await runPreExecutionWorkspaceSync(roundTripContext);

        if (target.kind === 'plan') {
          const materializedPlanFile = await materializePlansForExecution(
            currentBaseDir,
            target.plan.id
          );
          if (materializedPlanFile) {
            currentPlanFile = materializedPlanFile;
          }
        }
      }
    }

    if (stack) {
      const descendants = stack.branches.slice(1);
      const prepared = await prepareStackedBranches(
        currentBaseDir,
        descendants,
        await getUsingJj(currentBaseDir),
        { createGitBranches: true }
      );
      if (prepared.length !== descendants.length) {
        throw new Error('Could not prepare all branches in the PR stack. See the warnings above.');
      }
    }
    await trackJjStackBookmarks(
      currentBaseDir,
      stackRoot?.headBranch ?? (target.kind === 'pr' ? target.headBranch : target.plan.branch)
    );

    const timEnvironment = buildTimWorkspaceCommandEnvironmentOptionsForPath(
      config,
      currentBaseDir,
      target.kind === 'plan'
        ? {
            planId: target.plan.id,
            planUuid: target.plan.uuid,
            planFilePath: currentPlanFile || undefined,
            branch: target.plan.branch,
          }
        : null,
      repoRoot
    );
    if (config.lifecycle?.commands && config.lifecycle.commands.length > 0 && !isShuttingDown()) {
      const workspaceInfo = getWorkspaceInfoByPath(currentBaseDir);
      lifecycleManager = new LifecycleManager(
        config.lifecycle.commands,
        currentBaseDir,
        workspaceInfo?.workspaceType,
        'pr-fix',
        undefined,
        { timEnvironment }
      );
      await lifecycleManager.startup();
    }

    const sharedExecutorOptions: ExecutorCommonOptions = {
      baseDir: currentBaseDir,
      model,
      noninteractive: noninteractive ? true : undefined,
      terminalInput: terminalInputEnabled,
      // An unattended session has one turn. It must end also when the agent does not call a tool
      // for that, and when the agent stops to respond.
      closeTerminalInputOnResult: unattended,
      endSessionTool: !unattended,
      disableInactivityTimeout: !unattended,
      timEnvironment,
    };

    const loggerAdapter = getLoggerAdapter();
    if (target.kind === 'plan' && currentPlanFile && loggerAdapter instanceof HeadlessAdapter) {
      planWatcher = watchPlanFile(currentPlanFile, ({ content, tasks }) => {
        loggerAdapter.sendPlanContent(content, tasks);
      });
    }

    const executor = buildExecutorAndLog(
      executorName,
      sharedExecutorOptions,
      config,
      buildPrFixExecutorOptions(executorName, effort, config)
    );

    const prUrlsWithWork = new Set(
      [...work.threads, ...work.feedback.filter(hasFeedback)].map(({ prUrl }) => prUrl)
    );
    let rebaseStatus: PrFixRebaseStatus | undefined;
    if (stackRoot) {
      rebaseStatus = await detectPrFixRebaseStatus(currentBaseDir, stackRoot.baseBranch);
    } else if (target.kind === 'pr') {
      // The base branch was already fetched during workspace setup.
      rebaseStatus = await detectPrFixRebaseStatus(currentBaseDir, target.baseBranch);
    } else {
      const planBaseBranch = getPlanPrFixBaseBranch(target.prStatuses, prUrlsWithWork);
      if (planBaseBranch && (await fetchRemoteBranch(currentBaseDir, planBaseBranch))) {
        rebaseStatus = await detectPrFixRebaseStatus(currentBaseDir, planBaseBranch);
      }
    }

    const knownStackedBranches =
      stack?.branches.slice(1) ??
      findKnownStackedBranches(
        getDatabase(),
        target.kind === 'plan' ? target.prStatuses : [target.prStatus]
      );
    if (!shouldUseWorkspace) {
      // Workspace setup does this for workspaces. It keeps the record files out of commits.
      await ensureMaterializeDir(currentBaseDir);
    }
    const jobId = getCurrentHeadlessJobId();
    const promptOptions: ReviewThreadFixPromptOptions = {
      mode,
      stack,
      context: work.context,
      recordTargets: prStatuses.map(({ status }) => ({
        prUrl: status.pr_url,
        inputPath: path.join(
          currentBaseDir,
          TMP_DIR,
          `pr-fix-items-${status.pr_number}-${jobId ?? process.pid}.json`
        ),
        jobId,
      })),
      endSessionTool: !unattended,
      changesRequested: changesRequested ?? undefined,
    };
    const fixPrompt =
      target.kind === 'plan'
        ? buildReviewThreadFixPrompt(
            target.plan,
            work.threads,
            work.feedback,
            rebaseStatus,
            knownStackedBranches,
            promptOptions
          )
        : buildPrReviewThreadFixPrompt(
            target,
            work.threads,
            work.feedback,
            rebaseStatus,
            knownStackedBranches,
            promptOptions
          );

    executorStarted = true;
    if (target.kind === 'plan') {
      await executor.execute(fixPrompt, {
        planId: String(target.plan.id ?? target.planId),
        planTitle: target.plan.title || `Plan ${target.plan.id ?? target.planId}`,
        planFilePath: currentPlanFile,
        executionMode: 'planning',
      });
    } else {
      await executor.execute(fixPrompt, {
        planId: `pr-${target.prNumber}`,
        planTitle: target.title || `PR #${target.prNumber}`,
        executionMode: 'planning',
      });
    }
  } catch (err) {
    executionError = err;
  } finally {
    let roundTripError: unknown;
    let lifecycleShutdownError: unknown;
    await planWatcher?.closeAndFlush();

    if (lifecycleManager) {
      try {
        await lifecycleManager.shutdown();
      } catch (err) {
        lifecycleShutdownError = err;
      }
    }

    // Save the plan file before the workspace sync deletes it, also when the executor failed.
    let planSaveError: unknown;
    if (executorStarted && currentPlanFile && target.kind === 'plan') {
      try {
        await refreshBeforeRead();
        await savePlanFileAfterRun(target.plan.id, currentBaseDir, { config });
      } catch (err) {
        planSaveError = err;
      }
    }

    if (roundTripContext) {
      try {
        // The agent pushes its own fixes (after it handles all of the feedback) before it replies
        // to review threads, so do not push again here. Leftover changes are committed locally and stay in the workspace.
        await runPostExecutionWorkspaceSync(roundTripContext, 'PR review fixes', {
          skipPush: true,
        });
      } catch (err) {
        roundTripError = err;
      }
    }

    if (touchedWorkspacePath) {
      try {
        touchWorkspaceInfo(touchedWorkspacePath);
      } catch (err) {
        warn(`Failed to update workspace last used time: ${err as Error}`);
      }
    }

    if (executionError) {
      if (planSaveError) {
        error((planSaveError as Error).message);
      }
      if (lifecycleShutdownError) {
        warn(`Lifecycle shutdown failed after PR fix error: ${lifecycleShutdownError as Error}`);
      }
      if (roundTripError) {
        warn(`Workspace sync failed after PR fix error: ${roundTripError as Error}`);
      }
      throw executionError;
    }

    if (planSaveError) {
      if (lifecycleShutdownError) {
        warn(`Lifecycle shutdown failed after plan save error: ${lifecycleShutdownError as Error}`);
      }
      if (roundTripError) {
        warn(`Workspace sync failed after plan save error: ${roundTripError as Error}`);
      }
      throw planSaveError;
    }

    if (lifecycleShutdownError) {
      throw lifecycleShutdownError;
    }

    if (roundTripError) {
      throw roundTripError;
    }
  }
}

export async function handlePrLinkCommand(
  planId: number,
  prUrl: string | undefined,
  _options: Record<string, unknown>,
  command: RootCommandLike
): Promise<void> {
  if (!hasGitHubCredentials()) {
    throw new Error('GITHUB_TOKEN environment variable is required for PR status commands');
  }

  const { plan, planPath, repoRoot } = await resolvePlanForCommand(planId, command);
  const planUuid = requirePlanUuid(plan, planPath ?? `plan ${plan.id}`);

  // Resolve the PR URL: could be a URL, short-form (owner/repo#123), branch name, or omitted
  let effectivePrUrl = prUrl;
  if (effectivePrUrl) {
    // Check if it looks like a PR identifier (URL or owner/repo#N) vs a branch name
    const parsedAsIdentifier = await parsePrOrIssueNumber(effectivePrUrl);
    if (!parsedAsIdentifier) {
      // Treat as a branch name
      const foundUrl = await findPrUrlForBranch(effectivePrUrl);
      if (!foundUrl) {
        throw new Error(
          `No open PR found for branch "${effectivePrUrl}". Please specify a PR URL explicitly.`
        );
      }
      effectivePrUrl = foundUrl;
    }
  } else {
    // No argument provided, try to find one from the plan's branch
    const branch = plan.branch;
    if (branch) {
      const foundUrl = await findPrUrlForBranch(branch);
      if (!foundUrl) {
        throw new Error(
          `No open PR found for branch "${branch}". Please specify a PR URL explicitly.`
        );
      }
      effectivePrUrl = foundUrl;
    }
  }

  if (!effectivePrUrl) {
    throw new Error(
      'No PR URL provided and the plan has no branch to look up. Please specify a PR URL.'
    );
  }

  const normalizedInput = canonicalizePrUrl(effectivePrUrl);
  const parsed = await parsePrOrIssueNumber(normalizedInput);

  if (!parsed) {
    throw new Error(`Invalid GitHub pull request identifier: ${normalizedInput}`);
  }

  // For URL inputs, canonicalizePrUrl already returns the canonical form.
  // For non-URL inputs (e.g. owner/repo#123), construct the canonical URL from parsed components.
  const canonicalUrl = isUrlIdentifier(normalizedInput)
    ? normalizedInput
    : `https://github.com/${parsed.owner}/${parsed.repo}/pull/${parsed.number}`;

  // Validate with GitHub first - don't modify plan file if PR doesn't exist
  const db = getDatabase();
  const detail = await refreshPrStatus(db, canonicalUrl);

  // Persist the plan URL, then write the link to the server before the local junction.
  await persistPlanPullRequests(repoRoot, planPath, plan, (pullRequests) => {
    const normalizedPullRequests = normalizeStoredPullRequests(pullRequests);
    return normalizedPullRequests.includes(canonicalUrl)
      ? normalizedPullRequests
      : [...normalizedPullRequests, canonicalUrl];
  });
  await savePlanPrLinks(db, planUuid, {
    link: [{ prUrl: detail.status.pr_url, source: 'explicit' }],
    unlink: [],
  });

  log(
    `Linked ${chalk.cyan(`${parsed.owner}/${parsed.repo}#${parsed.number}`)} to plan ${chalk.bold(String(plan.id))}`
  );
}

export async function handlePrUnlinkCommand(
  planId: number,
  prUrl: string,
  _options: Record<string, unknown>,
  command: RootCommandLike
): Promise<void> {
  const { plan, planPath, repoRoot } = await resolvePlanForCommand(planId, command);
  const planUuid = requirePlanUuid(plan, planPath ?? `plan ${plan.id}`);

  const normalizedInput = canonicalizePrUrl(prUrl);
  const parsed = await parsePrOrIssueNumber(normalizedInput);
  const canonicalUrl =
    parsed && !isUrlIdentifier(normalizedInput)
      ? `https://github.com/${parsed.owner}/${parsed.repo}/pull/${parsed.number}`
      : normalizedInput;

  // Remove from plan (writes DB, then re-materializes file if present)
  let removed = false;
  await persistPlanPullRequests(repoRoot, planPath, plan, (pullRequests) => {
    const normalizedPullRequests = normalizeStoredPullRequests(pullRequests);
    const filtered = normalizedPullRequests.filter(
      (existingPrUrl) => existingPrUrl !== canonicalUrl
    );
    removed = filtered.length < normalizedPullRequests.length;
    return filtered;
  });

  const db = getDatabase();
  await savePlanPrLinks(db, planUuid, { link: [], unlink: [canonicalUrl] });
  if (getPrStatusByUrl(db, canonicalUrl)) cleanOrphanedPrStatus(db);

  if (removed) {
    log(`Unlinked ${chalk.cyan(canonicalUrl)} from plan ${chalk.bold(String(plan.id))}`);
  } else {
    log(`${chalk.yellow(canonicalUrl)} was not linked to plan ${chalk.bold(String(plan.id))}`);
  }
}
