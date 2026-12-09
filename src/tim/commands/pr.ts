import path from 'node:path';

import chalk from 'chalk';
import {
  canonicalizePrUrl,
  deduplicatePrUrls,
  parsePrOrIssueNumber,
} from '../../common/github/identifiers.js';
import { fetchRemoteBranch, getGitRepository, remoteBranchExists } from '../../common/git.js';
import { getWebhookServerUrl } from '../../common/github/webhook_client.js';
import { formatWebhookIngestErrors } from '../../common/github/webhook_ingest.js';
import { resolveGitHubToken } from '../../common/github/token.js';
import { getGitHubUsername } from '../../common/github/user.js';
import { refreshProjectPrs } from '../../common/github/project_pr_service.js';
import {
  parseOwnerRepoFromRepositoryId,
  fetchOpenPullRequests,
  postPullRequestComment,
  resolveReviewThread,
} from '../../common/github/pull_requests.js';
import { refreshPrStatus, syncPlanPrLinks } from '../../common/github/pr_status_service.js';
import { fetchPrIssueComments, type PrIssueComment } from '../../common/github/pr_status.js';
import {
  getChangesRequestedReviewers,
  isChangesRequested,
  isPrApproved,
} from '../../common/github/review_requests.js';
import { ingestWebhookEventsWithInbox } from '../../lib/server/webhook_ingest_orchestrator.js';
import { log, warn } from '../../logging.js';
import { getLoggerAdapter } from '../../logging/adapter.js';
import { HeadlessAdapter } from '../../logging/headless_adapter.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { getProject, getProjectById, listProjects, type Project } from '../db/project.js';
import {
  cleanOrphanedPrStatus,
  getLinkedPlansByPrUrl,
  getPrStatusForPlan,
  getPrStatusByUrl,
  linkPlanToPr,
  unlinkPlanFromPr,
  type PrCheckRunRow,
  type PrReviewThreadDetail,
  type PrReviewRow,
  type PrStatusDetail,
  type PrStatusRow,
} from '../db/pr_status.js';
import type { PlanSchema } from '../planSchema.js';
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
import { runWithHeadlessAdapterIfEnabled, updateHeadlessSessionInfo } from '../headless.js';
import { LifecycleManager } from '../lifecycle.js';
import { isShuttingDown } from '../shutdown_state.js';
import { gatherPrContext } from '../utils/pr_context_gathering.js';
import { watchPlanFile } from '../plan_file_watcher.js';
import {
  buildEndSessionInstructions,
  buildJjBookmarkConflictInstructions,
  buildRebaseInstructions,
  detectPrFixRebaseStatus,
  findKnownStackedBranches,
  buildPushRebasedBranchesInstructions,
  buildRestackDescendantsInstructions,
  PUSH_AFTER_REBASE_DEFERRED_RULE,
  RESTACK_AFTER_CHANGE_RULE,
  type PrFixRebaseStatus,
} from './pr_fix_rebase.js';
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
}

export interface PlanPrFixTarget {
  kind: 'plan';
  planId: number;
  plan: PlanSchema;
  planPath: string | null;
  repoRoot: string;
  prStatuses: PrStatusDetail[];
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
  prStatus: PrStatusDetail;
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
  if (!resolveGitHubToken()) {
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

function buildPrFixExecutorOptions(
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
async function findPrUrlForBranch(branch: string): Promise<string | null> {
  const repoInfo = await getGitRepository();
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
  const webhookServerUrl = getWebhookServerUrl();
  const useWebhookFirst = Boolean(webhookServerUrl) && !forceRefresh;
  const hasGitHubToken = Boolean(resolveGitHubToken());
  const db = getDatabase();

  // Ingest webhook events early so auto-linked PRs are available for junction checks
  if (useWebhookFirst) {
    const ingestResult = await ingestWebhookEventsWithInbox(db);
    logWebhookIngestWarnings(ingestResult.errors);

    if (plan.uuid) {
      const cachedExplicitUrls = explicitPrUrls.filter((url) => getPrStatusByUrl(db, url) !== null);
      try {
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
        linkPlanToPr(db, planUuid, detail.status.id);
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

  // Sync explicit plan_pr junctions after GitHub-refresh mode fetches (best-effort, skip if no UUID).
  // Try full explicit URLs first to preserve links for previously-cached PRs that failed to refresh.
  // If that fails (uncached PR can't be fetched), fall back to just successful explicit URLs.
  if (plan.uuid && !useWebhookFirst) {
    const successfulExplicitUrls = explicitPrUrls.filter((url) => successfulUrls.includes(url));
    try {
      await syncPlanPrLinks(db, plan.uuid, explicitPrUrls);
    } catch {
      try {
        await syncPlanPrLinks(db, plan.uuid, successfulExplicitUrls);
      } catch (err) {
        log(chalk.yellow(`Warning: failed to sync PR cache junctions: ${(err as Error).message}`));
      }
    }
    cleanOrphanedPrStatus(db);
  }

  if (errors.length > 0 && details.length === 0) {
    throw new Error('Failed to fetch status for all linked pull requests');
  }
}

export async function handlePrCommentCommand(prIdentifier: string, body: string): Promise<void> {
  if (!resolveGitHubToken()) {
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

function formatNullableLine(label: string, value: string | number | null | undefined): string {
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

function indentBlock(value: string, spaces: number): string {
  const prefix = ' '.repeat(spaces);
  return value
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');
}

/**
 * PR-level feedback that is not represented as a review thread: review summary
 * bodies and conversation (issue) comments. These are fetched at fix time and
 * embedded in the prompt so the agent can act on issues raised there too.
 */
export interface PrAdditionalFeedback {
  prUrl: string;
  reviewSummaries: PrReviewRow[];
  issueComments: PrIssueComment[];
}

function hasAdditionalFeedback(feedback: PrAdditionalFeedback[]): boolean {
  return feedback.some(
    (entry) => entry.reviewSummaries.length > 0 || entry.issueComments.length > 0
  );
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

  feedback.forEach((entry) => {
    if (entry.reviewSummaries.length === 0 && entry.issueComments.length === 0) {
      return;
    }

    lines.push(`### ${entry.prUrl}`, '');

    entry.reviewSummaries.forEach((review, reviewIndex) => {
      lines.push(
        `#### Review Summary ${reviewIndex + 1}`,
        '',
        formatNullableLine('Author', review.author),
        formatNullableLine('State', review.state),
        formatNullableLine('Submitted at', review.submitted_at),
        '',
        'Body:',
        '',
        indentBlock(review.body ?? '(empty)', 2),
        ''
      );
    });

    entry.issueComments.forEach((comment, commentIndex) => {
      lines.push(
        `#### Conversation Comment ${commentIndex + 1}`,
        '',
        formatNullableLine('Author', comment.author),
        formatNullableLine('Created at', comment.createdAt),
        formatNullableLine('URL', comment.url),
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
  const prUrls = [...new Set(threads.map(({ prUrl }) => prUrl))];
  const branch = planData.branch?.trim() || 'Current working branch';
  const prompt = [
    '# Address Pull Request Review Comments',
    '',
    'You are addressing review comments on a pull request for the current branch.',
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
    'You are addressing review comments on a pull request for the current branch.',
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

function formatChangesRequestedSection(context: ChangesRequestedContext): string[] {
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
    'If you find that all of the requested changes are done, say so in the report, and give the evidence for each reviewer request. Then add a **Needs decision** item that recommends to request a new review from the reviewers who requested changes. If the user agrees, request the review with `gh pr edit <PR URL> --add-reviewer <login>`. Do not request a review without the agreement of the user.',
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

  if (options.changesRequested) {
    prompt.push(...formatChangesRequestedSection(options.changesRequested));
  }

  prompt.push(
    '## Additional PR Feedback',
    '',
    'The review summaries and conversation comments above, plus the review threads, are the feedback to act on. When you address or decide not to fix feedback that is not represented as a review thread, leave a standalone PR comment using:',
    '   `tim pr comment <PR URL or owner/repo#number> "explanation of fix or reason for not fixing"`',
    '',
    'Do not use standalone PR comments for review-thread replies. Use GraphQL review-thread replies for review threads, and `tim pr comment` only for feedback that is not represented as a review thread.',
    ''
  );

  if (rebaseStatus) {
    prompt.push(...buildRebaseInstructions(rebaseStatus));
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
    'Different items often report the same issue, for example when several reviewers reviewed the PR. When two or more items describe the same underlying issue, treat them as one item. In the report, show each source of the item with its author, file, and line. When you reply about a duplicated issue, reply on each of the duplicate threads or comments.',
    '',
    'Research each item before you decide about it: read the referenced code, trace the relevant call paths, check the stacked branches (see "Stacked Branches" below), and check related code or history as needed. Then put each item into one of these tiers:',
    '',
    '- **Auto-fix**: You are confident that the item is correct, and the fix is clear and local. There is only one reasonable way to fix it. Examples: a real bug with an obvious fix, a missing null or error check, a typo, an incorrect comment or doc, a small naming or style nit, a missing test for code that this PR adds, a formatting or lint issue.',
    '- **Auto-decline**: You are confident that the item is incorrect or does not apply, and you can give a specific reason that you verified. Examples: the reported bug cannot occur and you verified why, code that the comment calls unused is used by a stacked branch, the issue is already fixed in the current code, the suggestion would break a requirement that the PR description or plan states.',
    '- **Needs decision**: All other items. Always use this tier when one of these conditions is true:',
    '  - The fix changes a public API, a data format, a database schema, configuration, or user-visible behavior in a way that the reviewer did not specify exactly.',
    '  - There are two or more reasonable ways to fix the item, or the item is about design, architecture, scope, or a trade-off.',
    '  - The fix is large, or it changes code outside of the changes in this PR.',
    '  - A human reviewer (not a bot) wrote the item and you do not agree with it, or the item is a question to the author.',
    '  - You are not confident about the tier.',
    '',
    'When you are not sure which tier is correct, use **Needs decision**. If the user already gave clear instructions about an item, follow those instructions instead of the tiers.',
    '',
    '## Automatic Items',
    '',
    'Before you change code for the automatic items, write a short message that lists each auto-fix and auto-decline item. For each item, first state the problem that you are responding to, then the action. Give enough detail that the user can identify the item without other context:',
    '',
    '- The source: the author and `<file>:<line>` (or "PR comment" or "review summary" when the item has no file).',
    '- The problem: what the reviewer reported, in specific terms. Name the function, variable, or behavior, and the condition that causes the problem. Quote a short part of the original complaint when it helps. Do not write only a general label such as "fix null check" or "address review comment".',
    '- The action: the change that you will make, or the reason that you decline the item.',
    '',
    'For example: "`src/foo.ts:42` (reviewer-bot): `parseConfig` throws when `options.path` is undefined, because it calls `path.resolve` before the check. Fix: move the undefined check before the call." Do the same when you start work on each item, so that the progress messages also say which problem each change responds to.',
    '',
    'Handle the auto-fix and auto-decline items first, without asking the user. Fix the auto-fix items, run the checks, and commit. Do not push yet, and do not reply to or resolve review threads yet. Then write the report. If there are no automatic items, go directly to the report.',
    '',
    'Do not push anything until all of the review feedback is handled. This includes the PR branch, the stacked branches, and branches that you rebased. Push only one time, as described in "Pushing the Fixes" below.',
    '',
    'If a fix that you thought was automatic turns out to be not clear, larger than expected, or it breaks other code, stop that fix, undo it, and move the item to **Needs decision**.',
    '',
    '## Report',
    '',
    'After you handle the automatic items, write one report message for the user with these sections:',
    '',
    '### Done automatically',
    '',
    'Do not use a markdown table for these items. Give each item its own heading section, and use the same format for every item.',
    '',
    'Put the items in this order, in separate groups with a `####` heading for each group: first the auto-fix items with `Behavior change: no`, then the auto-decline items, and last the auto-fix items with `Behavior change: yes`. Show the behavior-change group last so that the user can examine those fixes in more detail. Do not show an empty group.',
    '',
    'In each group, give each item a `#####` heading with a short title for the issue. Under the heading, use this format:',
    '',
    '```',
    '##### <short title of the issue>',
    '',
    '- **Source:** <author>, `<file>:<line>` (one line for each source if several items report the same issue)',
    '- **Reviewer said:**',
    '  > <quote of the original complaint>',
    '- **Fixed:** <what you changed>  OR  **Declined:** <the specific reason>',
    '- **Behavior change:** yes | no  (auto-fix items only)',
    '- **Before:** <what the code did before the fix>  (behavior-change items only)',
    '- **Now:** <what the code does now>  (behavior-change items only)',
    '```',
    '',
    'Quote the original complaint of the reviewer. If the original text is long, quote the sentences that state the problem. Do not replace the complaint with only your summary or with only the action that you took: the user must be able to see what the reviewer asked for and compare it with what you did.',
    '',
    'A fix that changes what the code does at runtime, for example a bug fix or new error handling, is a behavior change. A change to comments, docs, names, formatting, types only, or tests only is not a behavior change.',
    '',
    'If there are no automatic items, say so in one line.',
    '',
    'If there are items that need a decision, also say in the report that the automatic fixes are committed locally, and that you will push them and post the replies after the user decides.',
    '',
    '### Needs your decision',
    '',
    'Do not use a markdown table for these items. Give each item its own `####` heading with its number and a short title, for example `#### 1. <short title>`. Under the heading, use the same format for every item:',
    '',
    '1. Show the whole original text of the item, unchanged, with its author, file, and line.',
    '2. If your research found information that is necessary to make the decision, put it under a separate label such as "**Additional context (from research):**". Do not mix your findings into the original text.',
    '3. List the options, with letters (A, B, ...). Usually the options are to fix the item in a specific way, or not to fix it with a reason.',
    '4. Give your recommendation, for example `Recommendation: A`, with a short reason.',
    '',
    'At the end of the report, tell the user that they can reply "lgtm" to accept all of your recommendations, or give an answer for each item by its number. If there are no items that need a decision, say so in one line and do not ask the user a question.',
    '',
    '## After the User Decides',
    '',
    'Wait for the answer of the user before you change code for an item that needs a decision. Then apply the decisions as described in "Responsibilities" below. When all decisions are applied and committed, push and publish the replies, as described in "Pushing the Fixes" below.',
    '',
    '## Pushing the Fixes',
    '',
    'Push only after all of the review feedback is handled:',
    '',
    '- If the report has no items that need a decision, push after you write the report.',
    '- If the report has items that need a decision, push after the user decides and you apply and commit all of the decisions.',
    '',
    'Then push the PR branch together with each stacked branch that you rebased or changed, in one step. After the push, reply to every handled item (the automatic items and the decided items) and resolve their review threads, as described in "Responsibilities" below.',
    '',
    'Always reply to and resolve every outstanding issue, unless the user explicitly tells you to leave a specific issue unresolved. When the user says to "ignore", "skip", or "not fix" an issue, that does not mean to leave it alone. It means that you do not change the code for that issue, but you still reply that it will not be fixed, give the reason, and resolve the thread. If the user does not give a reason, use the reason that you can infer from the conversation, for example that the user chose not to address it.',
    '',
    'A reply alone is not sufficient. After you publish the replies for the decided items, you must also run `tim pr resolve <PRRT thread ID>` for each of those review threads. This applies to items that you fixed and to items that the user chose not to fix. Before you finish, examine each review thread from the "Needs your decision" section and make sure that it is resolved.',
    '',
    ...(options.endSessionTool
      ? buildEndSessionInstructions([
          'The report has no items that need a decision, or the user already decided all of them and you applied the decisions.',
          'One of these is true: every fix that you made without a decision from the user has `Behavior change: no`, or the report had items that needed a decision and the user answered them. In the second case, the user saw the behavior-changing automatic fixes in the same report when they gave their decisions, so those fixes do not prevent you from ending the session. Auto-decline items also do not prevent you from ending the session.',
          'You pushed all of the fixes (see "Pushing the Fixes" above).',
          'Every review thread that you replied to is resolved (see "Resolving Review Threads" below), unless the user told you to leave it unresolved.',
          'The user is not in a conversation with you that is still continuing.',
        ])
      : []),
    '## Stacked Branches',
    '',
    'This PR branch can have other branches stacked on top of it. Before you evaluate the feedback, check for descendant branches. With jj, use `jj log -r "descendants(<PR bookmark>) & bookmarks()"`. With git, use `git branch --contains <PR branch>`. If these commands do not show descendant branches, stacked branches can still exist on an older version of this branch. See "Restacking Descendant Branches" below for how to find them. If stacked branches exist, consider their changes when you evaluate and fix each issue:',
    '',
    '- Code, exports, parameters, or features that appear unused in this PR can be used by a branch further up the stack. Before you agree that something is unused or should be removed, search the stacked branches for uses. If a stacked branch uses it, keep it, and say so in your reply.',
    '- A fix in this branch can affect the code in the stacked branches. For example, a renamed or changed function signature, changed behavior, or moved code can break callers or cause conflicts upstack. Choose the correct fix, even if it is not compatible with the stacked branches. It is easy to change the code upstack, but you must make sure that it gets changed. When a fix requires changes upstack, tell the user which branches and code are affected. After you commit the fix, rebase the stacked branches onto it, update the affected upstack code so that it continues to work, and run the checks on those branches. When you push this branch, also push each stacked branch that you rebased or changed.',
    `- ${RESTACK_AFTER_CHANGE_RULE}`,
    `- ${PUSH_AFTER_REBASE_DEFERRED_RULE}`,
    '',
    ...buildRestackDescendantsInstructions(knownStackedBranches),
    ...buildPushRebasedBranchesInstructions({ deferUntilFeedbackHandled: true }),
    ...buildJjBookmarkConflictInstructions(),
    '## Responsibilities',
    '',
    '1. Read the fetched PR comments, review comments, review threads, and reviews, then identify the actionable AI feedback. A single comment may enumerate several distinct issues; treat each listed issue as its own actionable item.',
    '2. Inspect the surrounding code to understand the intent behind each comment. When additional context is needed, diff against the base branch, which is probably `main`.',
    '   When a comment lists one or more issues, scan all later comments on the same thread and PR to determine whether each issue was already addressed (for example, acknowledged as fixed, resolved, or withdrawn in a subsequent comment). Skip issues that later comments indicate were already handled, and address the remaining issues that no later comment resolves.',
    '3. Put each item into a tier, as described in "Triage" above. Do steps 4 to 6 for the automatic items before the report, and again for the items that the user decided after the report. Do steps 7 to 11 only one time, after all of the items are handled (see "Pushing the Fixes" above).',
    '4. Apply focused changes that resolve the raised concerns without altering unrelated code.',
    "5. Run the repository's formatter, type checking, linting, tests, and any other checks that CI runs, as appropriate to the files you changed. Make sure all of them pass before you commit, so the push does not fail CI. Add tests only when necessary to cover the fixes.",
    '6. Commit the code changes. If the repository uses jj, update the current bookmark to the commit you created before pushing, for example `jj bookmark set <current-bookmark> -r @-` after `jj commit` creates the new empty working-copy commit.',
    '7. When all of the items are handled, push the branch/bookmark changes to the PR before replying to review comments. At the same time, push any stacked branches that you rebased or changed (see "Stacked Branches" above). Do not push before all of the items are handled.',
    '8. Reply to each addressed review thread (automatic and decided items) with a concise explanation of what changed using one pending GraphQL review per PR, then submit that pending review with event `COMMENT`.',
    '9. For addressed feedback that was not a review-thread comment, leave an appropriate PR comment describing the change using:',
    '   `tim pr comment <PR URL or owner/repo#number> "explanation of fix"`',
    '10. For each actionable issue that you decide not to fix, or that the user tells you not to fix, also leave a reply that gives the reason. Use the same pending GraphQL review for review threads, and `tim pr comment` for other feedback. Give the specific reason, for example: the suggestion is incorrect, the behavior is intentional, the issue is out of scope for this PR, or the user chose to defer it. When one comment lists several issues, a single reply can cover both the fixed issues and the issues not fixed. You do not need to reply about issues that later comments show were already handled, or about purely informational items.',
    '11. After the replies are published, resolve each review thread that you replied to, but only when every issue in that thread was actually fixed or was intentionally not fixed (with the reason given in your reply). Do not resolve a thread when any of its issues is still open, for example because you are waiting for the user to decide, or because a fix failed or was not pushed. See "Resolving Review Threads" below.',
    '12. Before finishing, make sure you have reviewed all provided AI comments, that each actionable issue has a reply that says it was fixed or why it was not fixed, and that each fully handled review thread is resolved. Do this check for the automatic items and for the items that the user decided. A thread that has a reply but is not resolved is not finished.',
    '',
    'Every comment posted to the PR, including review-thread replies and standalone PR comments, must start with `AI Response: ` so it is clear the message came from the bot and not the actual user.',
    '',
    '## GraphQL Review Reply Workflow',
    '',
    'Batch review-thread replies through GitHub GraphQL instead of a tim CLI command:',
    '',
    '1. Group the threads that need a reply (addressed threads and threads with issues you decided not to fix) by PR URL.',
    '2. For each PR, get its PR node ID. You can query the PR by owner/repo/number from the PR URL:',
    "   `gh api graphql -f query='query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){id}}}' -f owner=OWNER -f repo=REPO -F number=NUMBER`",
    '3. Create one pending review for that PR and save the returned `pullRequestReview.id`:',
    '   `mutation($pr:ID!){addPullRequestReview(input:{pullRequestId:$pr}){pullRequestReview{id}}}`',
    '4. Add each thread reply to that pending review with the provided PRRT thread ID:',
    '   `mutation($review:ID!,$thread:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewId:$review,pullRequestReviewThreadId:$thread,body:$body}){comment{id url}}}`',
    '5. Submit the pending review so the replies are published:',
    '   `mutation($review:ID!){submitPullRequestReview(input:{pullRequestReviewId:$review,event:COMMENT}){pullRequestReview{id url state}}}`',
    '',
    'Do not leave a pending review unsubmitted. If a GraphQL mutation fails, report the failing PR URL, thread ID, and mutation step.',
    '',
    '## Resolving Review Threads',
    '',
    'After the pending review is submitted, resolve each fully handled review thread with its PRRT thread ID:',
    '   `tim pr resolve <PRRT thread ID>`',
    '',
    'Resolve a thread only after its reply was published successfully. Do not resolve threads that you did not reply to. Do not stop after the reply: each fully handled thread that you replied to must also be resolved, including threads for items that the user decided. PR-level review summaries and conversation comments are not review threads and cannot be resolved.',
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

/** Get the single base branch shared by the plan's PRs, or null when there is none or several. */
function getPlanPrFixBaseBranch(prStatuses: PrStatusDetail[]): string | null {
  const baseBranches = new Set(
    prStatuses
      .filter((detail) => detail.reviewThreads?.some((t) => !t.thread.is_resolved))
      .map((detail) => detail.status.base_branch)
      .filter((branch): branch is string => Boolean(branch))
  );
  return baseBranches.size === 1 ? [...baseBranches][0] : null;
}

async function refreshPrFixStatuses(
  db: ReturnType<typeof getDatabase>,
  planUuid: string,
  prUrls: string[] | undefined
): Promise<PrStatusDetail[]> {
  const cachedStatuses = getPrStatusForPlan(db, planUuid, prUrls, {
    includeReviewThreads: true,
  });
  const urlsToRefresh = [
    ...new Set([...(prUrls ?? []), ...cachedStatuses.map((detail) => detail.status.pr_url)]),
  ];

  if (urlsToRefresh.length === 0) {
    return cachedStatuses;
  }

  const refreshedStatuses: PrStatusDetail[] = [];
  const errors: string[] = [];
  for (const prUrl of urlsToRefresh) {
    try {
      refreshedStatuses.push(await refreshPrStatus(db, prUrl));
    } catch (err) {
      errors.push(`${prUrl}: ${(err as Error).message}`);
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

function validatePrMatchesCurrentRepository(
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

/**
 * Gathers PR-level feedback that lives outside review threads: review summary
 * bodies (already fetched onto each status) and conversation/issue comments
 * (fetched live here). Conversation comments are not persisted, so a fetch
 * failure for one PR is logged and that PR contributes no comments rather than
 * aborting the whole fix run.
 */
async function collectPrAdditionalFeedback(
  prStatuses: PrStatusDetail[]
): Promise<PrAdditionalFeedback[]> {
  const feedback: PrAdditionalFeedback[] = [];
  for (const prStatus of prStatuses) {
    const reviewSummaries = prStatus.reviews.filter((review) => review.body?.trim());

    let issueComments: PrIssueComment[] = [];
    try {
      issueComments = await fetchPrIssueComments(
        prStatus.status.owner,
        prStatus.status.repo,
        prStatus.status.pr_number
      );
    } catch (err) {
      warn(
        `Warning: failed to fetch PR conversation comments for ${prStatus.status.pr_url}: ${(err as Error).message}`
      );
    }

    feedback.push({ prUrl: prStatus.status.pr_url, reviewSummaries, issueComments });
  }
  return feedback;
}

function getUnresolvedReviewThreads(
  prStatuses: PrStatusDetail[]
): Array<{ thread: PrReviewThreadDetail; prUrl: string }> {
  const unresolvedThreads: Array<{ thread: PrReviewThreadDetail; prUrl: string }> = [];
  for (const prStatus of prStatuses) {
    for (const reviewThread of prStatus.reviewThreads ?? []) {
      if (!reviewThread.thread.is_resolved) {
        unresolvedThreads.push({ thread: reviewThread, prUrl: prStatus.status.pr_url });
      }
    }
  }
  return unresolvedThreads;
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
    prStatus,
  };
}

export async function handlePrFixCommand(
  positionalArg: string | number | undefined,
  options: PrFixCommandOptions,
  command: RootCommandLike
): Promise<void> {
  const intent = resolvePrFixTargetIntent(positionalArg, options);

  if (!resolveGitHubToken()) {
    throw new Error('GITHUB_TOKEN environment variable is required for PR status commands');
  }

  const target = await resolvePrFixTarget(intent, command);
  const globalOptions = getRootOptions(command);
  const config = await loadEffectiveConfig(globalOptions.config);
  const noninteractive = options.nonInteractive === true;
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
      await executePrFixCommand({
        target,
        options,
        config,
        noninteractive,
        terminalInputEnabled,
      });
    },
  });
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

async function executePrFixCommand({
  target,
  options,
  config,
  noninteractive,
  terminalInputEnabled,
}: {
  target: PrFixTarget;
  options: PrFixCommandOptions;
  config: Awaited<ReturnType<typeof loadEffectiveConfig>>;
  noninteractive: boolean;
  terminalInputEnabled: boolean;
}): Promise<void> {
  const prStatuses = target.kind === 'plan' ? target.prStatuses : [target.prStatus];
  const unresolvedThreads = getUnresolvedReviewThreads(prStatuses);

  // Without unresolved threads, still run when a reviewer requests changes: the resolved
  // threads and the reviews then show what is left to do.
  const changesRequested =
    unresolvedThreads.length === 0 ? getChangesRequestedContext(prStatuses) : null;
  if (unresolvedThreads.length === 0 && !changesRequested) {
    if (target.kind === 'plan') {
      log(`Plan ${target.plan.id} has no unresolved PR review threads.`);
    } else {
      log(`PR ${target.canonicalPrUrl} has no unresolved PR review threads.`);
    }
    return;
  }
  if (changesRequested) {
    const who =
      changesRequested.reviewers.length > 0 ? changesRequested.reviewers.join(', ') : 'a reviewer';
    log(
      `No review threads are unresolved, but ${who} still requests changes. Giving the agent ${changesRequested.resolvedThreads.length} resolved threads as context.`
    );
  }

  const additionalFeedback = await collectPrAdditionalFeedback(prStatuses);

  if (target.kind === 'pr') {
    await ensurePrFixHeadBranchPushableOnOrigin(target);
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

  const repoRoot = target.repoRoot;
  const configuredPrFix = config.prFix;

  const executorName =
    resolveStringOption(options.executor) ??
    resolveStringOption(options.orchestrator) ??
    configuredPrFix?.executor ??
    config.defaultExecutor ??
    DEFAULT_EXECUTOR;
  // A configured prFix model belongs to the configured prFix executor, so do not apply it
  // when the caller picked a different executor.
  const configuredPrFixModel =
    !configuredPrFix?.executor || configuredPrFix.executor === executorName
      ? configuredPrFix?.model
      : undefined;
  const model =
    resolveStringOption(options.model) ??
    configuredPrFixModel ??
    config.models?.execution ??
    defaultModelForExecutor(executorName, 'execution');
  const effort = resolveStringOption(options.effort) ?? configuredPrFix?.effort;

  let currentBaseDir = repoRoot;
  let currentPlanFile = target.kind === 'plan' ? (target.planPath ?? '') : '';
  let touchedWorkspacePath: string | null = null;
  let roundTripContext: Awaited<ReturnType<typeof prepareWorkspaceRoundTrip>> = null;
  let planWatcher: ReturnType<typeof watchPlanFile> | undefined;
  let lifecycleManager: LifecycleManager | undefined;
  let executionError: unknown;

  try {
    const workspaceMode =
      options.workspace !== undefined ||
      options.autoWorkspace === true ||
      options.newWorkspace === true;
    const shouldUseWorkspace = target.kind === 'pr' || workspaceMode;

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
              autoWorkspace: options.autoWorkspace === true,
              newWorkspace: options.newWorkspace === true,
              nonInteractive: noninteractive,
              planId: target.plan.id,
              planUuid: target.plan.uuid,
              checkoutBranch: target.plan.branch,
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
              branchName: target.headBranch,
              checkoutBranch: target.headBranch,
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

      if (target.kind === 'pr') {
        await fetchPrFixBaseBranch(currentBaseDir, target.baseBranch);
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
      closeTerminalInputOnResult: false,
      endSessionTool: true,
      disableInactivityTimeout: true,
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

    let rebaseStatus: PrFixRebaseStatus | undefined;
    if (target.kind === 'pr') {
      // The base branch was already fetched during workspace setup.
      rebaseStatus = await detectPrFixRebaseStatus(currentBaseDir, target.baseBranch);
    } else {
      const planBaseBranch = getPlanPrFixBaseBranch(target.prStatuses);
      if (planBaseBranch && (await fetchRemoteBranch(currentBaseDir, planBaseBranch))) {
        rebaseStatus = await detectPrFixRebaseStatus(currentBaseDir, planBaseBranch);
      }
    }

    const knownStackedBranches = findKnownStackedBranches(
      getDatabase(),
      target.kind === 'plan' ? target.prStatuses : [target.prStatus]
    );
    const fixPrompt =
      target.kind === 'plan'
        ? buildReviewThreadFixPrompt(
            target.plan,
            unresolvedThreads,
            additionalFeedback,
            rebaseStatus,
            knownStackedBranches,
            { endSessionTool: true, changesRequested: changesRequested ?? undefined }
          )
        : buildPrReviewThreadFixPrompt(
            target,
            unresolvedThreads,
            additionalFeedback,
            rebaseStatus,
            knownStackedBranches,
            { endSessionTool: true, changesRequested: changesRequested ?? undefined }
          );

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
      if (lifecycleShutdownError) {
        warn(`Lifecycle shutdown failed after PR fix error: ${lifecycleShutdownError as Error}`);
      }
      if (roundTripError) {
        warn(`Workspace sync failed after PR fix error: ${roundTripError as Error}`);
      }
      throw executionError;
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
  if (!resolveGitHubToken()) {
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

  // Now persist to plan file (source of truth) and create DB junction
  await persistPlanPullRequests(repoRoot, planPath, plan, (pullRequests) => {
    const normalizedPullRequests = normalizeStoredPullRequests(pullRequests);
    return normalizedPullRequests.includes(canonicalUrl)
      ? normalizedPullRequests
      : [...normalizedPullRequests, canonicalUrl];
  });
  linkPlanToPr(db, planUuid, detail.status.id);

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

  // Best-effort DB cleanup - PR status may not be cached yet (lazy population)
  const db = getDatabase();
  const detail = getPrStatusByUrl(db, canonicalUrl);
  if (detail) {
    unlinkPlanFromPr(db, planUuid, detail.status.id);
    cleanOrphanedPrStatus(db);
  }

  if (removed) {
    log(`Unlinked ${chalk.cyan(canonicalUrl)} from plan ${chalk.bold(String(plan.id))}`);
  } else {
    log(`${chalk.yellow(canonicalUrl)} was not linked to plan ${chalk.bold(String(plan.id))}`);
  }
}
