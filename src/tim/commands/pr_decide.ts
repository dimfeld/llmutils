import path from 'node:path';

import type { Database } from 'bun:sqlite';
import PQueue from 'p-queue';

import { getCurrentBranchName, getUsingJj } from '../../common/git.js';
import { parsePrOrIssueNumber } from '../../common/github/identifiers.js';
import { fetchPrIssueComments } from '../../common/github/pr_status.js';
import { refreshPrStatus } from '../../common/github/pr_status_service.js';
import { resolveGitHubToken } from '../../common/github/token.js';
import { log, warn } from '../../logging.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { formatPrFixSourceKey, parsePrFixSourceKey } from '../db/pr_fix_item.js';
import {
  getLinkedPlansByPrUrl,
  getPrStatusByUrl,
  type PrReviewThreadDetail,
  type PrStatusDetail,
} from '../db/pr_status.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { getCurrentHeadlessJobId, runWithHeadlessAdapterIfEnabled } from '../headless.js';
import { LifecycleManager } from '../lifecycle.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import { TMP_DIR } from '../plan_materialize.js';
import {
  countDecisions,
  loadDecisionPath,
  type PrDecisionsEntry,
} from '../shepherd_bot/decisions.js';
import {
  findOpenStackForPr,
  getStackedBranchesOutsidePath,
  getStackPathToPr,
} from '../shepherd_bot/stack.js';
import { isShuttingDown } from '../shutdown_state.js';
import { resolvePrUrl } from '../utils/pr_context_gathering.js';
import { refreshPrState } from '../results/pr_state.js';
import { getWorkspaceInfoByPath, touchWorkspaceInfo } from '../workspace/workspace_info.js';
import {
  prepareWorkspaceRoundTrip,
  runPostExecutionWorkspaceSync,
  runPreExecutionWorkspaceSync,
} from '../workspace/workspace_roundtrip.js';
import { setupWorkspace } from '../workspace/workspace_setup.js';
import { updateCiFixHeadlessSessionInfo } from './ci_fix.js';
import {
  assertStackNotBusy,
  buildPrFixExecutorOptions,
  ensurePrFixHeadBranchPushableOnOrigin,
  fetchPrFixBaseBranch,
  findPrUrlForBranch,
  resolvePrFixExecutorSettings,
  validatePrMatchesCurrentRepository,
  type PullRequestFixTarget,
} from './pr.js';
import { buildPrDecidePrompt, getPathBranches } from './pr_decide_prompt.js';
import { getIssueCommentSourceKey, getReviewSourceKey } from './pr_fix_items.js';
import { prepareStackedBranches } from './pr_rebase.js';

interface RootCommandLike {
  parent?: RootCommandLike;
  opts?: () => {
    config?: string;
  };
}

type EffectiveConfig = Awaited<ReturnType<typeof loadEffectiveConfig>>;

export interface PrDecideCommandOptions {
  executor?: string;
  model?: string;
  effort?: string;
  /** What the user already decided, or other instructions for the session. */
  message?: string;
  /** The database IDs of the items in the order that the user saw, for the numbers in `message`. */
  itemIds?: number[];
  autoWorkspace?: boolean;
  workspace?: string;
  newWorkspace?: boolean;
  workspaceSync?: boolean;
  terminalInput?: boolean;
}

interface DecidePr {
  url: string;
  owner: string;
  repo: string;
  number: number;
}

const COMMAND_NAME = 'tim pr decide';
const PR_REFRESH_CONCURRENCY = 4;

async function resolveDecidePr(
  identifier: string | undefined,
  repoRoot: string
): Promise<DecidePr> {
  let url: string | null;
  if (identifier) {
    url = await resolvePrUrl({ db: getDatabase(), prUrlOrNumber: identifier, cwd: repoRoot });
  } else {
    const branch = await getCurrentBranchName();
    url = branch ? await findPrUrlForBranch(branch) : null;
    if (!url) {
      throw new Error(
        `No open PR was found for the current branch. Give the PR: ${COMMAND_NAME} <pr-url-or-number>`
      );
    }
  }

  const parsed = await parsePrOrIssueNumber(url);
  if (!parsed) {
    throw new Error(`Invalid GitHub pull request identifier: ${url}`);
  }
  const { owner, repo, number } = parsed;
  const { repositoryId } = await getRepositoryIdentity({ cwd: repoRoot });
  validatePrMatchesCurrentRepository({ canonicalPrUrl: url, owner, repo }, repositoryId);
  return { url, owner, repo, number };
}

export async function handlePrDecideCommand(
  identifier: string | undefined,
  options: PrDecideCommandOptions,
  command: RootCommandLike
): Promise<void> {
  if (!resolveGitHubToken()) {
    throw new Error(`GITHUB_TOKEN environment variable is required for ${COMMAND_NAME}`);
  }

  let root = command;
  while (root.parent) {
    root = root.parent;
  }
  const configPath = root.opts?.().config;
  const repoRoot = await resolveRepoRoot(configPath, process.cwd());
  const pr = await resolveDecidePr(identifier?.trim() || undefined, repoRoot);
  const db = getDatabase();
  await refreshPrState(db, { prUrls: [pr.url], planUuids: [] });
  const linkedPlan = getLinkedPlansByPrUrl(db, [pr.url]).get(pr.url)?.[0];
  const config = await loadEffectiveConfig(configPath);

  await runWithHeadlessAdapterIfEnabled({
    enabled: !isTunnelActive(),
    command: 'pr-decide',
    interactive: true,
    sessionInfo: {
      linkedPrUrl: pr.url,
      linkedPrNumber: pr.number,
      linkedPrTitle: getPrStatusByUrl(getDatabase(), pr.url)?.status.title ?? undefined,
      linkedPlanId: linkedPlan?.planId,
      linkedPlanUuid: linkedPlan?.planUuid,
      linkedPlanTitle: linkedPlan?.title ?? undefined,
    },
    callback: async () => {
      const path = await loadFreshDecisionPath(getDatabase(), pr);
      if (path.length === 0) {
        log(`PR #${pr.number} and the PRs below it have no open decisions.`);
        return;
      }
      log(
        `Found ${countDecisions(path)} open decisions for PR #${pr.number} and the PRs below it.`
      );
      await executePrDecideCommand({ pr, path, options, config, repoRoot });
    },
  });
}

/**
 * Get the status and the threads of the PRs from GitHub, and then collect the open decisions.
 * Returns an empty list when there are none.
 */
async function loadFreshDecisionPath(db: Database, pr: DecidePr): Promise<PrDecisionsEntry[]> {
  await refreshDecisionPr(db, pr.url);
  const status = getPrStatusByUrl(db, pr.url)?.status;
  if (!status) {
    throw new Error(`No data is available for the pull request ${pr.url}`);
  }
  if (status.state !== 'open') {
    throw new Error(
      `PR #${pr.number} is ${status.state}. ${COMMAND_NAME} works only with an open PR.`
    );
  }

  const stack = findOpenStackForPr(db, status);
  assertStackNotBusy(
    db,
    stack.map((entry) => entry.pr.status.pr_url),
    COMMAND_NAME
  );

  const prRef = { owner: status.owner, repo: status.repo, prNumber: status.pr_number };
  const urls = new Set([
    ...getStackPathToPr(stack, pr.number).map((entry) => entry.status.pr_url),
    ...getFeedbackPrUrls(loadDecisionPath(db, prRef)),
  ]);
  urls.delete(status.pr_url);
  const queue = new PQueue({ concurrency: PR_REFRESH_CONCURRENCY });
  await Promise.all([...urls].map((url) => queue.add(() => refreshDecisionPr(db, url))));

  const path = loadDecisionPath(db, prRef);
  return countDecisions(path) > 0 ? path : [];
}

async function refreshDecisionPr(db: Database, url: string): Promise<void> {
  log(`Refreshing ${url} from GitHub...`);
  const startedAt = performance.now();
  const elapsed = (): string => `${((performance.now() - startedAt) / 1000).toFixed(1)}s`;
  try {
    await refreshPrStatus(db, url);
    log(`Refreshed ${url} in ${elapsed()}.`);
  } catch (err) {
    warn(
      `Could not refresh ${url} after ${elapsed()}. The cached data is used: ${(err as Error).message}`
    );
  }
}

function getFeedbackPrUrls(path: readonly PrDecisionsEntry[]): string[] {
  return [...new Set(path.flatMap((entry) => entry.decisions.map(({ item }) => item.pr_url)))];
}

async function loadFeedbackBodies(
  detail: PrStatusDetail,
  sourceKeys: ReadonlySet<string>
): Promise<ReadonlyMap<string, string>> {
  const bodies = new Map<string, string>();
  const addBody = (key: string | null, body: string | null | undefined): void => {
    if (key && sourceKeys.has(key) && body?.trim()) {
      bodies.set(key, body);
    }
  };
  for (const { thread, comments } of detail.reviewThreads ?? []) {
    addBody(
      formatPrFixSourceKey({ kind: 'thread', threadId: thread.thread_id }),
      comments[0]?.body
    );
  }
  for (const review of detail.reviews) {
    addBody(getReviewSourceKey(review), review.body);
  }
  if ([...sourceKeys].some((key) => parsePrFixSourceKey(key)?.kind === 'comment')) {
    const { owner, repo, pr_number: prNumber, pr_url: url } = detail.status;
    try {
      for (const comment of await fetchPrIssueComments(owner, repo, prNumber)) {
        addBody(getIssueCommentSourceKey(comment), comment.body);
      }
    } catch (err) {
      warn(
        `Could not fetch conversation comments for ${url}. The recorded text is used: ${(err as Error).message}`
      );
    }
  }
  return bodies;
}

function toFixTarget(detail: PrStatusDetail, repoRoot: string): PullRequestFixTarget {
  const { status } = detail;
  if (!status.base_branch || !status.head_branch || !status.head_sha) {
    throw new Error(`The branch data of ${status.pr_url} is not complete.`);
  }
  return {
    kind: 'pr',
    repoRoot,
    canonicalPrUrl: status.pr_url,
    prNumber: status.pr_number,
    owner: status.owner,
    repo: status.repo,
    title: status.title ?? undefined,
    author: status.author ?? undefined,
    baseBranch: status.base_branch,
    headBranch: status.head_branch,
    headSha: status.head_sha,
    prStatus: detail,
  };
}

async function executePrDecideCommand({
  pr,
  path: decisionPath,
  options,
  config,
  repoRoot,
}: {
  pr: DecidePr;
  path: PrDecisionsEntry[];
  options: PrDecideCommandOptions;
  config: EffectiveConfig;
  repoRoot: string;
}): Promise<void> {
  const db = getDatabase();
  const target = toFixTarget(decisionPath[decisionPath.length - 1].pr, repoRoot);
  await ensurePrFixHeadBranchPushableOnOrigin(target);
  const { executorName, model, effort } = resolvePrFixExecutorSettings(options, config);

  let baseDir = repoRoot;
  let touchedWorkspacePath: string | null = null;
  let roundTripContext: Awaited<ReturnType<typeof prepareWorkspaceRoundTrip>> = null;
  let lifecycleManager: LifecycleManager | undefined;
  const errors: unknown[] = [];

  try {
    const workspaceName = options.workspace?.trim() || undefined;
    const workspaceResult = await setupWorkspace(
      {
        workspace: workspaceName,
        // The session changes branches, so it must never use the current checkout of the user.
        autoWorkspace: workspaceName === undefined || options.autoWorkspace === true,
        newWorkspace: options.newWorkspace === true,
        nonInteractive: false,
        branchName: target.headBranch,
        checkoutBranch: target.headBranch,
        createBranch: false,
        allowPrimaryWorkspaceWhenLocked: true,
      },
      baseDir,
      undefined,
      config,
      COMMAND_NAME
    );
    baseDir = workspaceResult.baseDir;
    touchedWorkspacePath = baseDir;
    updateCiFixHeadlessSessionInfo(db, target, baseDir);

    const usingJj = await getUsingJj(baseDir);
    const pathBranches = getPathBranches(decisionPath);
    await fetchPrFixBaseBranch(baseDir, pathBranches[0].baseBranch);
    const prepareOptions = { createGitBranches: true };
    const lowerBranches = pathBranches.slice(0, -1);
    const preparedLower = await prepareStackedBranches(
      baseDir,
      lowerBranches,
      usingJj,
      prepareOptions
    );
    if (preparedLower.length < lowerBranches.length) {
      throw new Error(
        'A branch below the PR could not be prepared, so the decisions cannot be applied. See the warning above.'
      );
    }
    const otherBranches = await prepareStackedBranches(
      baseDir,
      getStackedBranchesOutsidePath(findOpenStackForPr(db, target.prStatus.status), pr.number),
      usingJj,
      prepareOptions
    );

    if (path.resolve(baseDir) !== path.resolve(repoRoot)) {
      roundTripContext = await prepareWorkspaceRoundTrip({
        workspacePath: baseDir,
        workspaceSyncEnabled: options.workspaceSync !== false,
        branchCreatedDuringSetup: workspaceResult.branchCreatedDuringSetup,
      });
    }
    if (roundTripContext) {
      await runPreExecutionWorkspaceSync(roundTripContext);
    }

    const timEnvironment = buildTimWorkspaceCommandEnvironmentOptionsForPath(
      config,
      baseDir,
      null,
      repoRoot
    );
    if (config.lifecycle?.commands?.length && !isShuttingDown()) {
      // The session does the same work as `tim pr fix`, so it needs the same setup.
      lifecycleManager = new LifecycleManager(
        config.lifecycle.commands,
        baseDir,
        getWorkspaceInfoByPath(baseDir)?.workspaceType,
        'pr-fix',
        undefined,
        { timEnvironment }
      );
      await lifecycleManager.startup();
    }

    const executor = buildExecutorAndLog(
      executorName,
      {
        baseDir,
        model,
        terminalInput:
          process.stdin.isTTY === true &&
          options.terminalInput !== false &&
          config.terminalInput !== false,
        closeTerminalInputOnResult: false,
        endSessionTool: true,
        disableInactivityTimeout: true,
        timEnvironment,
      },
      config,
      buildPrFixExecutorOptions(executorName, effort, config)
    );

    const feedbackPrs = getFeedbackPrUrls(decisionPath).flatMap(
      (url) => getPrStatusByUrl(db, url, { includeReviewThreads: true }) ?? []
    );
    const threads = new Map<string, PrReviewThreadDetail>(
      feedbackPrs.flatMap((detail) =>
        (detail.reviewThreads ?? []).map((thread) => [thread.thread.thread_id, thread] as const)
      )
    );
    const sourceKeysByPr = new Map<string, Set<string>>();
    for (const { decisions } of decisionPath) {
      for (const { item } of decisions) {
        const keys = sourceKeysByPr.get(item.pr_url) ?? new Set<string>();
        keys.add(item.source_key);
        sourceKeysByPr.set(item.pr_url, keys);
      }
    }
    const feedbackBodies = new Map(
      await Promise.all(
        feedbackPrs.map(async (detail) => {
          const url = detail.status.pr_url;
          return [url, await loadFeedbackBodies(detail, sourceKeysByPr.get(url)!)] as const;
        })
      )
    );
    const jobId = getCurrentHeadlessJobId();
    const prompt = buildPrDecidePrompt({
      path: decisionPath,
      otherBranches,
      threads,
      feedbackBodies,
      recordTargets: feedbackPrs.map(({ status }) => ({
        prUrl: status.pr_url,
        inputPath: path.join(
          baseDir,
          TMP_DIR,
          `pr-decisions-${status.pr_number}-${jobId ?? process.pid}.json`
        ),
        jobId,
      })),
      usingJj,
      userMessage: options.message?.trim() || undefined,
      itemIds: options.itemIds,
    });
    await executor.execute(prompt, {
      planId: `pr-${pr.number}-decide`,
      planTitle: target.title || `PR #${pr.number}`,
      executionMode: 'planning',
    });
  } catch (err) {
    errors.push(err);
  }

  try {
    await lifecycleManager?.shutdown();
  } catch (err) {
    errors.push(err);
  }
  if (roundTripContext) {
    try {
      // The agent pushes the branches itself, so do not push again here.
      await runPostExecutionWorkspaceSync(roundTripContext, 'PR review decisions', {
        skipPush: true,
      });
    } catch (err) {
      errors.push(err);
    }
  }
  if (touchedWorkspacePath) {
    try {
      touchWorkspaceInfo(touchedWorkspacePath);
    } catch (err) {
      warn(`Failed to update workspace last used time: ${err as Error}`);
    }
  }

  // The first error is the cause. The others are problems of the cleanup.
  const [error, ...cleanupErrors] = errors;
  for (const cleanupError of cleanupErrors) {
    warn(`Cleanup failed after a ${COMMAND_NAME} error: ${cleanupError as Error}`);
  }
  if (error) {
    throw error;
  }
}
