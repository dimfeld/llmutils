import path from 'node:path';

import type { Database } from 'bun:sqlite';

import { getCurrentBranchName, getUsingJj } from '../../common/git.js';
import { parsePrOrIssueNumber } from '../../common/github/identifiers.js';
import { fetchPrIssueComments } from '../../common/github/pr_status.js';
import { hasGitHubCredentials } from '../../common/github/credentials.js';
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
import type { PrFixItemRef } from '../launch/action_spec.js';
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
import { refreshDecisionStatuses, refreshDecisionThreads } from './pr_decide_refresh.js';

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
  /** Like `itemIds`, from a different machine, where the database IDs are different. */
  itemRefs?: PrFixItemRef[];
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
  if (!hasGitHubCredentials()) {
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
  const start = performance.now();
  const elapsed = (): string => `${((performance.now() - start) / 1000).toFixed(1)}s`;
  try {
    await refreshDecisionStatuses(db, [pr]);
    log(`Refreshed selected PR status in ${elapsed()}.`);
  } catch (err) {
    warn(`Could not refresh ${pr.url}. The cached data is used: ${(err as Error).message}`);
  }
  const status = getPrStatusByUrl(db, pr.url)?.status;
  if (!status) throw new Error(`No data is available for the pull request ${pr.url}`);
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
  // Include resolved records too, because their threads may have reopened.
  const pathStatuses = getStackPathToPr(stack, pr.number).map((entry) => entry.status);
  const branches = new Set(pathStatuses.map((entry) => entry.head_branch));
  const pathUrls = new Set(pathStatuses.map((entry) => entry.pr_url));
  const records = db
    .prepare(`SELECT DISTINCT s.pr_url, s.owner, s.repo, s.pr_number, i.fix_branch FROM pr_fix_item i
    JOIN pr_status s ON s.pr_url = i.pr_url
    WHERE s.owner = ? AND s.repo = ? AND i.outcome = 'needs_decision'`)
    .all(pr.owner, pr.repo) as Array<{
    pr_url: string;
    owner: string;
    repo: string;
    pr_number: number;
    fix_branch: string;
  }>;
  const feedback = records.filter(
    (row) => branches.has(row.fix_branch) || pathUrls.has(row.pr_url)
  );
  const refs = new Map<string, DecidePr>();
  for (const s of pathStatuses)
    refs.set(s.pr_url, { url: s.pr_url, owner: s.owner, repo: s.repo, number: s.pr_number });
  for (const s of feedback)
    refs.set(s.pr_url, { url: s.pr_url, owner: s.owner, repo: s.repo, number: s.pr_number });
  const threadUrls = [...new Set(feedback.map((row) => row.pr_url))];
  refs.delete(pr.url);
  const batchStart = performance.now();
  const tasks = await Promise.allSettled([
    (async (): Promise<void> => {
      const started = performance.now();
      await refreshDecisionStatuses(db, [...refs.values()]);
      log(
        `Fetched ${refs.size} related PR statuses in ${((performance.now() - started) / 1000).toFixed(1)}s.`
      );
    })(),
    (async (): Promise<number> => {
      const started = performance.now();
      const count = await refreshDecisionThreads(db, threadUrls);
      log(
        `Fetched ${count} decision threads in ${((performance.now() - started) / 1000).toFixed(1)}s.`
      );
      return count;
    })(),
  ]);
  const seconds = ((performance.now() - batchStart) / 1000).toFixed(1);
  if (tasks[0].status === 'rejected')
    warn(`Could not refresh stack PR status. The cached data is used: ${String(tasks[0].reason)}`);
  if (tasks[1].status === 'rejected')
    warn(`Could not refresh decision threads. The cached data is used: ${String(tasks[1].reason)}`);
  log(
    `Refreshed ${refs.size} related PR statuses and ${tasks[1].status === 'fulfilled' ? tasks[1].value : 'available'} decision threads in ${seconds}s (total ${elapsed()}).`
  );
  const path = loadDecisionPath(db, {
    owner: status.owner,
    repo: status.repo,
    prNumber: status.pr_number,
  });
  return countDecisions(path) > 0 ? path : [];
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

/**
 * The local database IDs of the named items, in the same order. An item that is not open here gets a
 * placeholder, so that the items after it keep their numbers.
 */
function resolveItemRefs(
  decisionPath: readonly PrDecisionsEntry[],
  refs: readonly PrFixItemRef[]
): number[] {
  const items = decisionPath.flatMap(({ decisions }) => decisions.map(({ item }) => item));
  return refs.map((ref, index) => {
    const match = items.find(
      (item) =>
        item.source_key === ref.sourceKey &&
        item.item_number === ref.itemNumber &&
        item.pr_url.endsWith(`/pull/${ref.prNumber}`)
    );
    return match?.id ?? -(index + 1);
  });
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
    // One call for both groups, so that there is only one fetch.
    const prepared = await prepareStackedBranches(
      baseDir,
      [
        ...lowerBranches,
        ...getStackedBranchesOutsidePath(findOpenStackForPr(db, target.prStatus.status), pr.number),
      ],
      usingJj,
      prepareOptions
    );
    const lowerHeads = new Set(lowerBranches.map((branch) => branch.headBranch));
    if (prepared.filter((branch) => lowerHeads.has(branch.headBranch)).length < lowerHeads.size) {
      throw new Error(
        'A branch below the PR could not be prepared, so the decisions cannot be applied. See the warning above.'
      );
    }
    const otherBranches = prepared.filter((branch) => !lowerHeads.has(branch.headBranch));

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
      itemIds: options.itemRefs ? resolveItemRefs(decisionPath, options.itemRefs) : options.itemIds,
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
