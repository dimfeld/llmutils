import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { $ } from 'bun';
import type { Database } from 'bun:sqlite';
import {
  getGitInfoExcludePath,
  getMergeBase,
  getGitRoot,
  getTrunkBranch,
  isIgnoredByGitSharedExcludes,
} from '../../common/git.js';
import { parseOwnerRepoFromRepositoryId } from '../../common/github/pull_requests.js';
import { parseLineRange } from '../../common/review_line_range.js';
export { parseLineRange };
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { log, warn } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { createReview, type ReviewIssueRow } from '../db/review.js';
import { getLinkedPlansByPrUrl } from '../db/pr_status.js';
import { runWithHeadlessAdapterIfEnabled, updateHeadlessSessionInfo } from '../headless.js';
import { MATERIALIZED_DIR, materializeRelatedPlans } from '../plan_materialize.js';
import {
  type LinkedPlanReviewMetadata,
  type PrReviewMetadata,
  type RelatedPlanMetadata,
} from './review_pr_prompt.js';
import {
  loadCustomReviewInstructions,
  loadReviewGuideDiffCatalog,
  resolveProjectContextForRepo,
  runReviewGuideWorkflow,
} from './review_workflow.js';
export { buildReviewGuideDiffCatalog, expandReviewGuideDiffReferences } from './review_workflow.js';
import { getPlanServer } from '../plan_server/mode.js';
import { refreshPrState } from '../results/pr_state.js';
import type { ReviewGuideIssue } from '../review_guides/lookup.js';
import { getReviewGuide } from '../review_guides/source.js';
import { sendResultsInBackground } from '../results/send.js';
import { resolveReviewExecutorSelection } from '../review_runner.js';
import { gatherPrContext, checkoutPrBranch, resolvePrUrl } from '../utils/pr_context_gathering.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { WorkspaceAutoSelector } from '../workspace/workspace_auto_selector.js';
import { resetReusedWorkspaceToRemote } from '../workspace/workspace_manager.js';
import { WorkspaceLock } from '../workspace/workspace_lock.js';
import { getSignalExitCode, isShuttingDown, setDeferSignalExit } from '../shutdown_state.js';
import { gatherPlanSiblingContext } from '../utils/context_gathering.js';

interface RootCommandLike {
  parent?: RootCommandLike;
  opts?: () => {
    config?: string;
  };
}

export interface ReviewGuideCommandOptions {
  plan?: number;
  executor?: string;
  autoWorkspace?: boolean;
  model?: string;
  terminalInput?: boolean;
  nonInteractive?: boolean;
  verbose?: boolean;
  guideOnly?: boolean;
}

interface MaterializeCommandOptions {
  // Currently no options; placeholder for future extension.
}

const REVIEW_GUIDE_FILENAME = 'review-guide.md';
const MATERIALIZED_REVIEWS_DIR = path.join('.tim', 'reviews');

const SEVERITY_ORDER: ReviewIssueRow['severity'][] = ['critical', 'major', 'minor', 'info', 'note'];

function getRootOptions(command: RootCommandLike | undefined): { config?: string } {
  let current = command;
  while (current?.parent) {
    current = current.parent;
  }

  return current?.opts?.() ?? {};
}

function buildPrMetadata(
  context: Awaited<ReturnType<typeof gatherPrContext>>,
  baseSha: string = context.baseSha,
  linkedPlans: LinkedPlanReviewMetadata[] = []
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
    linkedPlans,
  };
}

async function loadLinkedPlanReviewMetadata(
  db: Database,
  prUrl: string,
  baseDir: string,
  globalOpts: { config?: string }
): Promise<LinkedPlanReviewMetadata[]> {
  const linkedPlans = getLinkedPlansByPrUrl(db, [prUrl]).get(prUrl) ?? [];
  const metadata: LinkedPlanReviewMetadata[] = [];
  const materializedRoot = await getGitRoot(baseDir);

  for (const linkedPlan of linkedPlans) {
    try {
      const context = await gatherPlanSiblingContext(
        linkedPlan.planId,
        { cwd: baseDir },
        globalOpts
      );
      if (context.siblingPlans.length > 0) {
        await materializeRelatedPlans(linkedPlan.planId, materializedRoot);
      }
      const toRelatedPlan = (
        plan: typeof context.planData,
        order?: 'earlier' | 'later'
      ): RelatedPlanMetadata => ({
        planId: plan.id,
        title: plan.title ?? `(plan ${plan.id})`,
        ...(order ? { order } : {}),
      });

      metadata.push({
        ...toRelatedPlan(context.planData),
        siblingPlans: context.siblingPlans.map((plan) =>
          toRelatedPlan(plan, plan.id > context.planData.id ? 'later' : 'earlier')
        ),
        siblingPlanDirectory:
          context.siblingPlans.length > 0
            ? path.join(materializedRoot, MATERIALIZED_DIR)
            : undefined,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warn(
        `Warning: Could not load sibling plan context for plan #${linkedPlan.planId} linked to ${prUrl}: ${message}`
      );
    }
  }

  return metadata;
}

function updateReviewGuideSessionInfo(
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

async function resolveReviewedShaAfterCheckout(
  baseDir: string,
  fallbackReviewedSha: string
): Promise<string> {
  const result = await $`git rev-parse HEAD`.cwd(baseDir).quiet().nothrow();
  const sha = result.stdout.toString().trim();
  return result.exitCode === 0 && sha ? sha : fallbackReviewedSha;
}

async function resolveReviewGuideBaseSha(
  baseDir: string,
  baseBranch: string,
  baseSha: string
): Promise<string> {
  const baseCommitResult = await $`git cat-file -e ${baseSha}^{commit}`
    .cwd(baseDir)
    .quiet()
    .nothrow();
  if (baseCommitResult.exitCode === 0) {
    return baseSha;
  }

  const remoteBaseRef = `origin/${baseBranch}`;
  const gitResult = await $`git merge-base HEAD ${remoteBaseRef}`.cwd(baseDir).quiet().nothrow();
  const gitBaseSha = gitResult.stdout.toString().trim();
  if (gitResult.exitCode === 0 && gitBaseSha) {
    return gitBaseSha;
  }

  const trunkBranch = await getTrunkBranch(baseDir);
  const fallbackBaseSha = await getMergeBase(baseDir, trunkBranch, 'HEAD');
  if (fallbackBaseSha) {
    log(
      `Resolved PR review diff base with repository merge-base fallback for ${trunkBranch}: ${fallbackBaseSha}.`
    );
    return fallbackBaseSha;
  }

  const gitError = gitResult.stderr.toString().trim();
  throw new Error(
    `Failed to resolve PR review diff base from ${remoteBaseRef}: ${gitError || 'git merge-base failed.'}`
  );
}

async function ensureReviewsDirExcluded(repoRoot: string): Promise<void> {
  const infoExcludePath = await getGitInfoExcludePath(repoRoot);
  if (!infoExcludePath) {
    return;
  }

  const isIgnored = await isIgnoredByGitSharedExcludes(
    repoRoot,
    path.join(MATERIALIZED_REVIEWS_DIR, '__tim_review_probe__')
  );
  if (isIgnored) {
    return;
  }

  let existing = '';
  try {
    existing = await fs.readFile(infoExcludePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  const lines = existing
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.includes(MATERIALIZED_REVIEWS_DIR)) {
    return;
  }

  const suffix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  await fs.writeFile(infoExcludePath, `${existing}${suffix}${MATERIALIZED_REVIEWS_DIR}\n`);
}

function formatIssueLocation(issue: Pick<ReviewIssueRow, 'file' | 'line' | 'start_line'>): string {
  if (!issue.file) {
    return '(no file)';
  }

  if (issue.start_line && issue.line) {
    return `${issue.file}:${issue.start_line}-${issue.line}`;
  }

  if (issue.line) {
    return `${issue.file}:${issue.line}`;
  }

  return issue.file;
}

export function formatReviewIssuesMarkdown(issues: ReviewGuideIssue[]): string {
  const sections: string[] = ['# Review Issues', ''];

  for (const severity of SEVERITY_ORDER) {
    const severityIssues = issues.filter((issue) => issue.severity === severity);
    if (severityIssues.length === 0) {
      continue;
    }

    sections.push(`## ${severity[0].toUpperCase()}${severity.slice(1)} (${severityIssues.length})`);
    sections.push('');

    severityIssues.forEach((issue, index) => {
      sections.push(`### ${index + 1}. ${issue.content}`);
      sections.push(`- Category: ${issue.category}`);
      sections.push(`- Location: ${formatIssueLocation(issue)}`);
      if (issue.suggestion) {
        sections.push(`- Suggestion: ${issue.suggestion}`);
      }
      if (issue.source) {
        sections.push(`- Source: ${issue.source}`);
      }
      sections.push(`- Resolved: ${issue.resolved === 1 ? 'yes' : 'no'}`);
      sections.push('');
    });
  }

  if (sections.length === 2) {
    sections.push('No issues were stored for this review.');
  }

  return sections.join('\n').trimEnd() + '\n';
}

export async function handleReviewGuideCommand(
  prArg: string | undefined,
  options: ReviewGuideCommandOptions,
  command: RootCommandLike
): Promise<void> {
  if (!prArg && options.plan === undefined) {
    throw new Error('Provide a PR URL/number or use --plan <id>.');
  }

  const globalOpts = getRootOptions(command);
  const db = getDatabase();
  const initialRepoRoot = await getGitRoot(process.cwd());
  const config = await loadEffectiveConfig(globalOpts.config, { cwd: initialRepoRoot });
  const tunnelActive = isTunnelActive();

  // Review sessions can accept follow-up input from three channels:
  // terminal stdin, tunnel forwarding, or the headless adapter. TTY presence
  // only controls terminal input availability; it should not force the whole
  // review into noninteractive mode when forwarded input is still available.
  const reviewInteractive = options.nonInteractive !== true;

  const effectiveTerminalInput =
    options.terminalInput !== false &&
    config.terminalInput !== false &&
    reviewInteractive &&
    process.stdin.isTTY === true;

  const reviewSelection = resolveReviewExecutorSelection(options.executor, config);

  let baseDir = initialRepoRoot;

  try {
    // Allow SIGTERM/SIGINT to be captured while this command finishes async cleanup.
    // The tim CLI will exit using the stored signal code once the callback completes.
    setDeferSignalExit(true);

    await runWithHeadlessAdapterIfEnabled({
      enabled: !tunnelActive,
      command: 'review-guide',
      interactive: reviewInteractive,
      callback: async () => {
        const prContext = await gatherPrContext({
          db,
          prUrlOrNumber: prArg,
          plan: options.plan,
          cwd: baseDir,
        });
        await refreshPrState(db, { prUrls: [prContext.prUrl], planUuids: [] });
        updateReviewGuideSessionInfo(db, prContext);

        const { projectId, repoRoot } = await resolveProjectContextForRepo(db, baseDir, {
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

        if (options.autoWorkspace === true) {
          const selector = new WorkspaceAutoSelector(baseDir, config);
          const taskId = `pr-review-${prContext.prNumber}-${Date.now()}`;
          const selectedWorkspace = await selector.selectWorkspace(taskId, undefined, {
            interactive: options.nonInteractive !== true,
            createBranch: false,
          });
          if (!selectedWorkspace) {
            throw new Error('Failed to select or create a workspace for PR review.');
          }

          const lockInfo = await WorkspaceLock.acquireLock(
            selectedWorkspace.workspace.workspacePath,
            'tim pr review-guide',
            {
              type: 'pid',
              ...(selectedWorkspace.isNew ? { allowPersistentToPidTransition: true } : {}),
            }
          );
          WorkspaceLock.setupCleanupHandlers(
            selectedWorkspace.workspace.workspacePath,
            lockInfo.type
          );

          baseDir = selectedWorkspace.workspace.workspacePath;
          // A reused "auto" workspace can hold leftover changes from an earlier task, which
          // would make the PR checkout fail. Start it from the remote state.
          if (!selectedWorkspace.isNew && selectedWorkspace.workspace.workspaceType === 'auto') {
            await resetReusedWorkspaceToRemote(baseDir);
          }
          updateHeadlessSessionInfo({ workspacePath: baseDir });
        }

        await checkoutPrBranch({
          branch: prContext.headBranch,
          baseBranch: prContext.baseBranch,
          prNumber: prContext.prNumber,
          baseSha: prContext.baseSha,
          skipDirtyCheck: options.autoWorkspace === true,
          cwd: baseDir,
        });

        // checkoutPrBranch uses Git fetch/checkout even for colocated jj repositories so review
        // diffs should resolve against the Git refs that checkout just fetched.
        const reviewedSha = await resolveReviewedShaAfterCheckout(baseDir, prContext.headSha);
        const baseSha = await resolveReviewGuideBaseSha(
          baseDir,
          prContext.baseBranch,
          prContext.baseSha
        );
        const linkedPlanMetadata = await loadLinkedPlanReviewMetadata(
          db,
          prContext.prUrl,
          baseDir,
          globalOpts
        );
        const metadata = buildPrMetadata(prContext, baseSha, linkedPlanMetadata);
        const diffCatalog = await loadReviewGuideDiffCatalog({
          baseDir,
          baseSha,
          reviewedSha,
        });
        const customInstructions = await loadCustomReviewInstructions(config, baseDir);

        const review = createReview(db, {
          projectId,
          prStatusId: prContext.prStatus.id,
          prUrl: prContext.prUrl,
          branch: prContext.headBranch,
          baseBranch: prContext.baseBranch,
          status: 'in_progress',
        });
        void sendResultsInBackground(db);

        await runReviewGuideWorkflow({
          db,
          config,
          baseDir,
          review,
          metadata,
          baseSha,
          reviewedSha,
          diffCatalog,
          executorSelection: reviewSelection,
          executorTerminalInput: effectiveTerminalInput,
          executorNoninteractive: !reviewInteractive,
          customInstructions,
          verbose: options.verbose,
          model: options.model,
          filesReviewed: prContext.prStatus.changed_files ?? 0,
          completionLabel: prContext.prUrl,
          guideOnly: options.guideOnly,
        });
      },
    });
  } finally {
    setDeferSignalExit(false);
    if (isShuttingDown()) {
      process.exit(getSignalExitCode() ?? 1);
    }
  }
}

export async function handleMaterializeCommand(
  prArg: string,
  _options: MaterializeCommandOptions,
  command: RootCommandLike
): Promise<void> {
  const globalOpts = getRootOptions(command);
  const db = getDatabase();
  const initialRepoRoot = await getGitRoot(process.cwd());
  await loadEffectiveConfig(globalOpts.config, { cwd: initialRepoRoot });

  const canonicalPrUrl = await resolvePrUrl({
    db,
    prUrlOrNumber: prArg,
    cwd: process.cwd(),
  });
  // On a remote host, the review comes from the server, so this needs no local project.
  const { repoRoot, projectId } = getPlanServer(db)
    ? await resolveProjectContextForRepo(db, process.cwd())
    : await resolveProjectContextForRepo(db, process.cwd(), { create: { origin: 'discovered' } });
  const { review, issues } = await getReviewGuide(
    db,
    { prUrl: canonicalPrUrl, projectId },
    'complete'
  );
  if (!review) {
    throw new Error(
      `No completed review found for ${canonicalPrUrl}. Run 'tim pr review-guide ${prArg}' first.`
    );
  }

  const reviewsDir = path.join(repoRoot, MATERIALIZED_REVIEWS_DIR);
  await fs.mkdir(reviewsDir, { recursive: true });
  await ensureReviewsDirExcluded(repoRoot);

  const guidePath = path.join(reviewsDir, REVIEW_GUIDE_FILENAME);
  const issuesPath = path.join(reviewsDir, 'review-issues.md');

  const guideContent = review.reviewGuide?.trim().length
    ? review.reviewGuide
    : '# Review Guide\n\nNo review guide was stored for this run.\n';
  await fs.writeFile(guidePath, guideContent, 'utf8');
  await fs.writeFile(issuesPath, formatReviewIssuesMarkdown(issues), 'utf8');

  log(`Materialized review artifacts:`);
  log(`  ${guidePath}`);
  log(`  ${issuesPath}`);
}
