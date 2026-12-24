import { ghExecutable } from '../runner/managed_github.js';
import { BoardflowApi } from '../../common/boardflow/api.js';
import { getBoardflowCredentials } from '../../common/boardflow/credentials.js';
import { projectUsesIssueTracker } from '../../common/issue_tracker/routing.js';
import {
  applyExistingClosingPullRequests,
  getBoardflowPlanIssues,
  resolveBoardflowPrLinks,
  type BoardflowPrLink,
} from '../boardflow_plan_links.js';
import {
  ensureJjPublishedCommitsHaveDescriptions,
  fetchRemoteBranch,
  getMergeBase,
  getUsingJj,
  isBranchBehindRemoteBase,
  remoteBranchExists,
} from '../../common/git.js';
import { log, warn } from '../../logging.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { getDatabase } from '../db/database.js';
import { syncPlanPrLinks } from '../../common/github/pr_status_service.js';
import { getPlanServer } from '../plan_server/mode.js';
import { savePlanPrLinks } from '../results/pr_state.js';
import { PlanServerRefusedError, PlanServerUnavailableError } from '../plan_server/client.js';
import { getProject } from '../db/project.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { buildExecutorAndLog } from '../executors/index.js';
import type { ExecutorCommonOptions } from '../executors/types.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import { getLegacyAwareSearchDir } from '../path_resolver.js';
import { materializeRelatedPlans } from '../plan_materialize.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import type { PlanSchema } from '../planSchema.js';
import { loadPlansFromDb } from '../plans_db.js';
import { resolvePlanByNumericId, writePlanFile } from '../plans.js';
import {
  resolveEffectivePlanBase,
  resolveEffectivePlanBaseWithSource,
} from '../plans/base_plan_resolution.js';
import { updateProofResultInPr } from '../proof/pr_body_update.js';
import { setupWorkspace } from '../workspace/workspace_setup.js';
import { squashPlanBranch } from '../workspace/squash_plan_branch.js';
import { commitPrWorkspaceChanges, readPrComparison, type PrComparison } from './pr_comparison.js';
import { tryCleanStackRebase, verifyPrCreationRebase } from './pr_stack_rebase.js';
import { pushWorkspaceRefToRemote } from './workspace.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { resolveSmallTaskExecutor, type SmallTaskExecutorName } from '../small_task_executor.js';

interface RootCommandLike {
  parent?: RootCommandLike;
  opts?: () => {
    config?: string;
  };
}

export interface PrCreationPromptOptions {
  vcsType: 'git' | 'jj';
  baseBranch: string;
  comparison: PrComparison;
  planTitle?: string;
  planId?: number;
  planDetails?: string;
  issueRef?: string;
  prCreationConfig?: {
    draft?: boolean;
    titlePrefix?: string;
  };
  siblingPlans?: PlanScopeSummary[];
  /**
   * Boardflow issues that the PR links to. When this is not set, a Boardflow `issueRef`
   * gives one closing link.
   */
  boardflowLinks?: BoardflowPrLink[];
}

export interface PlanScopeSummary {
  id: number;
  title: string;
  status?: string;
  goal?: string;
}

export interface AutoCreatePrOptions {
  model?: string;
  executor?: string;
  baseDir: string;
  repoPath?: string;
  config: TimConfig;
  terminalInput?: boolean;
}

interface CreatePrCommandOptions {
  model?: string;
  executor?: string;
  workspace?: string;
  autoWorkspace?: boolean;
  nonInteractive?: boolean;
  terminalInput?: boolean;
}

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const CREATE_PR_ALLOWED_BASH_TOOLS = [
  'Bash(gh pr create:*)',
  'Bash(gh pr edit:*)',
  'Bash(gh pr list:*)',
  'Bash(gh pr view:*)',
  'Bash(jj bookmark track:*)',
  'Bash(jj bookmark list:*)',
  'Bash(jj git push --branch:*)',
];
const CLAUDE_CODE_EXECUTOR_NAME = 'claude-code';

function parseSmallTaskExecutorOverride(
  executor: string | undefined
): SmallTaskExecutorName | undefined {
  if (executor === undefined || executor === 'claude-code' || executor === 'codex-cli') {
    return executor;
  }

  throw new Error(`Unsupported PR creation executor: ${executor}`);
}

function getRootOptions(command: RootCommandLike | undefined): { config?: string } {
  let current = command;
  while (current?.parent) {
    current = current.parent;
  }

  return current?.opts?.() ?? {};
}

function appendPlanContext(prompt: string[], options: PrCreationPromptOptions): void {
  const issueRef = options.issueRef?.trim();
  const planDetails = options.planDetails?.trim();
  const planContext: string[] = [];

  if (options.planId != null) {
    planContext.push(`Plan ID: ${options.planId}`);
  }
  if (options.planTitle?.trim()) {
    planContext.push(`Plan title: ${options.planTitle.trim()}`);
  }
  if (issueRef) {
    planContext.push(`Issue reference: ${issueRef}`);
  }
  const boardflowLinks =
    options.boardflowLinks ??
    (issueRef ? getBoardflowPlanIssues({ issue: [issueRef] }) : []).map(
      (issue): BoardflowPrLink => ({ ...issue, relation: 'closing', source: 'plan' })
    );
  for (const link of boardflowLinks) {
    planContext.push(
      link.relation === 'closing'
        ? `This PR completes Boardflow issue ${link.identifier}. Put \`Closes ${link.identifier}\` in the PR body, so that Boardflow links the PR as the closing PR of the issue.`
        : `This PR is one part of Boardflow issue ${link.identifier}, which other plans also work on. Put \`Related to ${link.identifier}\` in the PR body. Do not put a closing keyword (such as Closes, Fixes, or Resolves) before ${link.identifier}, because this PR does not complete the issue.`
    );
  }
  if (planDetails) {
    planContext.push(`Plan details:\n${planDetails}`);
  }
  if (options.siblingPlans && options.siblingPlans.length > 0) {
    planContext.push(
      [
        'Sibling plans that may own adjacent or follow-up scope:',
        ...options.siblingPlans.map((sibling) => {
          const status = sibling.status?.trim() ? ` [${sibling.status.trim()}]` : '';
          const goal = sibling.goal?.trim() ? ` - ${sibling.goal.trim()}` : '';
          return `- Plan ${sibling.id}: ${sibling.title}${status}${goal}`;
        }),
      ].join('\n')
    );
  }

  if (planContext.length > 0) {
    prompt.push('## Plan Context', '', ...planContext, '');
  }
}

/**
 * The scope of a pull request body.
 * - `plan`: the PR delivers the whole plan, so plan-wide sections such as
 *   the out-of-scope work apply.
 * - `slice`: the PR is one slice of a split stack, so only sections that
 *   describe the slice's own changes apply.
 */
export type PrBodyScope = 'plan' | 'slice';

/**
 * Returns the bullet lines that describe the required sections of a PR body.
 * `tim pr create` and the PR split share these so their PRs look the same.
 */
export function buildPrBodySectionGuidance(scope: PrBodyScope): string[] {
  const changeSubject =
    scope === 'plan' ? 'the changes on this branch' : 'the changes in this slice';
  const lines = ['- Summary section with bullet points'];
  if (scope === 'plan') {
    lines.push(
      '- In the Summary section, include an "Out of scope" subsection. It must describe anything explicitly out of scope in the plan and any adjacent work assigned to sibling plans from the Plan Context. If nothing is out of scope and no sibling-plan scope is listed, write "None identified."'
    );
  }
  lines.push(
    `- Changes section with a detailed report of what ${changeSubject} do`,
    `- Decisions section that notes any decisions made in ${changeSubject} where other choices were possible, such as business logic choices, how ambiguity was handled, and similar judgment calls. If there were no such decisions, write "None identified."`
  );
  return lines;
}

/** tim writes the proof result in the PR body, so an agent must not write or change it. */
export const PR_BODY_PROOF_GUIDANCE =
  'Do not write a section for acceptance scenarios, manual testing runbooks, or proof results, and do not copy them from the plan. tim adds the proof result to the PR body. If an existing body contains text between a `<!-- tim:proof-...:start -->` marker and its `<!-- tim:proof-...:end -->` marker, keep the markers and the text between them unchanged.';

/**
 * Returns the rules for publishing a PR body safely: no attribution lines, no proof
 * result from the agent, and a check that line breaks are real newlines. `viewCommand` is the command that
 * prints the published body.
 */
export function buildPrBodyPublishingGuidance(viewCommand: string): string[] {
  return [
    `After creating or editing a PR, verify the published body with \`${viewCommand}\`.`,
    'Be very careful with shell quoting and backslash escaping when you create or update the body. Markdown line breaks must be real newline characters, not the two literal characters `\\n`.',
    'If the verification shows literal `\\n` text where line breaks should be, immediately rewrite the body with a body file or stdin that contains real newlines, then verify the body again. Do not finish until this check passes.',
    PR_BODY_PROOF_GUIDANCE,
    'Do not include generated-by or co-author lines in PR titles, bodies, or commit messages.',
  ];
}

export function buildPrCreationPrompt(options: PrCreationPromptOptions): string {
  const createAsDraft = options.prCreationConfig?.draft !== false;
  const titlePrefix = options.prCreationConfig?.titlePrefix?.trim();
  const { base: baseRef, head: headRef, branch, changedFiles } = options.comparison;
  const diffCommand =
    options.vcsType === 'jj'
      ? `jj diff --from '${baseRef}' --to '${headRef}'`
      : `git diff ${baseRef} ${headRef}`;
  const historyCommand =
    options.vcsType === 'jj'
      ? `jj log -r '${baseRef}..${headRef}' --summary`
      : `git log --oneline ${baseRef}..${headRef}`;
  const pushCommand =
    options.vcsType === 'jj'
      ? 'jj bookmark track <branch-name> --remote origin && jj git push --branch <branch-name>'
      : 'git push -u origin <branch-name>';
  const draftFlag = createAsDraft ? '--draft ' : '';
  const titlePrefixLine = titlePrefix
    ? `- Prefix the PR title with: ${titlePrefix}`
    : '- No title prefix is required unless it improves clarity.';
  const trimmedPlanTitle = options.planTitle?.trim();
  const planTitleForPrompt = trimmedPlanTitle ?? '(see Plan Context section)';
  const prTitleInstruction = [
    `Determine the PR title from the plan title: "${planTitleForPrompt}".`,
    '- If the plan title already describes the change that was made (e.g. "Add rate limiting to login endpoint"), use it verbatim as the PR title.',
    '- If the plan title instead describes a symptom or problem being fixed (e.g. "I can see other users in high-privacy mode"), rewrite it as a present-tense action that fixes that symptom (e.g. "Hide other users in high-privacy mode") and use that as the PR title.',
    'If a title prefix is required, prepend it to the resulting title.',
  ].join('\n');

  const prompt: string[] = [
    'Please do the following:',
    '',
    'Important: do not ask for confirmation at any point. Push the branch and create the PR directly.',
    '',
    '## Step 1: Examine Branch History',
    '',
    `Use \`${branch}\` as \`<branch-name>\`.`,
    `Base branch is \`${options.baseBranch}\` and comparison base is \`${baseRef}\`.`,
    '',
    `Check the commit history on the branch: run \`${historyCommand}\``,
    '',
    '## Step 2: Examine Changes',
    '',
    `tim verified the comparison from \`${baseRef}\` to \`${headRef}\`. These are the changed files:`,
    '',
    '~~~~text',
    changedFiles,
    '~~~~',
    '',
    'Describe the changes in this comparison. Use sibling plans for context when describing scope. Group the files by functional area and examine each file diff carefully. Use per-file diff commands as needed. Do not run any lint or tests, you are only trying to figure out what the changes do.',
    `For each file, use \`${diffCommand} -- <file>\`.`,
    'If you find an issue tracker reference in plan files or code comments, include it in the PR title/body where appropriate.',
    '',
    '## Step 3: Push Changes Without Confirmation',
    '',
    `Push with: \`${pushCommand}\``,
    '',
    '## Step 4: Create or Update Pull Request',
    '',
    '4a. Check whether a PR already exists:',
    '```bash',
    'gh pr list --head <branch-name>',
    '```',
    '',
    '4b. If a PR exists, inspect and update it with `gh pr edit` only when title/body are stale.',
    'Preserve any existing issue-closing tags in the body.',
    prTitleInstruction,
    '',
    `4c. If no PR exists, create one directly with \`gh pr create ${draftFlag}--head <branch-name> --base ${options.baseBranch}\` and include:`,
    ...buildPrBodySectionGuidance('plan'),
    `- PR title: ${prTitleInstruction.replace(/\n/g, ' ')}`,
    titlePrefixLine,
    '- Include issue references when available (for Linear keep the full key, e.g. DF-123)',
    '',
    '4d. Publishing rules:',
    ...buildPrBodyPublishingGuidance('gh pr view <branch-name> --json body --jq .body'),
    '',
    'Do not make any changes to the code. You are only creating the PR right now.',
  ];

  appendPlanContext(prompt, options);
  return prompt.join('\n');
}

async function runCommand(args: string[], cwd: string): Promise<CommandResult> {
  const proc = Bun.spawn(args, {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
  ]);

  return {
    exitCode,
    stdout: stdout.trim(),
    stderr: stderr.trim(),
  };
}

export async function detectExistingPrUrl(branch: string, baseDir: string): Promise<string | null> {
  const result = await runCommand(
    [ghExecutable(), 'pr', 'list', '--head', branch, '--json', 'url'],
    baseDir
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || 'Failed to query PR list with gh');
  }

  const parsed = JSON.parse(result.stdout || '[]') as Array<{ url?: string }>;
  const url = parsed.find((p) => p.url?.trim())?.url?.trim();
  return url && url.length > 0 ? url : null;
}

/**
 * Persist a PR URL in the plan file and plan_pr junction table.
 * Re-reads the plan from DB/file to avoid overwriting concurrent changes.
 */
async function persistPrUrl(
  planId: number | undefined,
  planUuid: string | undefined,
  planPath: string | null,
  prUrl: string,
  baseDir: string
): Promise<void> {
  if (!planUuid) {
    throw new Error(`Plan ${planId ?? '(unknown)'} is missing UUID and cannot sync plan_pr links`);
  }

  if (planId == null) {
    throw new Error(`Plan ${planUuid ?? '(unknown)'} is missing a numeric ID`);
  }

  let desiredPrUrls: string[] = [];
  // Other tim processes can hold the write lock for longer than busy_timeout.
  // The PR already exists at this point, so retry instead of losing the link.
  try {
    await retryOnSqliteBusy(
      async () => {
        const { plan: freshPlan, planPath: freshPlanPath } = await resolvePlanByNumericId(
          planId,
          baseDir
        );

        const actualPlanPath = freshPlanPath ?? planPath;
        desiredPrUrls = [...new Set([...(freshPlan.pullRequest ?? []), prUrl])];
        const updatedPlan: PlanSchema = {
          ...freshPlan,
          pullRequest: desiredPrUrls,
        };
        if (actualPlanPath) {
          await writePlanFile(actualPlanPath, updatedPlan, { cwdForIdentity: baseDir });
        }
      },
      { label: `persist PR URL for plan ${planId}` }
    );
  } catch (err) {
    const db = getDatabase();
    if (
      getPlanServer(db) &&
      (err instanceof PlanServerUnavailableError || err instanceof PlanServerRefusedError)
    ) {
      warn(
        `The PR was created, but tim could not save its plan link. Run tim pr link ${planId} ${prUrl} after the server is available.`
      );
      return;
    }
    throw err;
  }

  const db = getDatabase();
  try {
    if (getPlanServer(db)) {
      await savePlanPrLinks(db, planUuid, { link: [{ prUrl, source: 'explicit' }], unlink: [] });
    } else {
      await syncPlanPrLinks(db, planUuid, desiredPrUrls);
    }
  } catch (err) {
    if (
      getPlanServer(db) &&
      (err instanceof PlanServerUnavailableError || err instanceof PlanServerRefusedError)
    ) {
      warn(
        `The PR was created, but tim could not link ${prUrl} on the server. Run tim pr link ${planId} ${prUrl} to link it.`
      );
      return;
    }
    throw err;
  }
}

export async function detectAndStorePrUrl(
  planId: number | undefined,
  planUuid: string | undefined,
  planPath: string | null,
  branch: string,
  baseDir: string
): Promise<string | null> {
  const prUrl = await detectExistingPrUrl(branch, baseDir);
  if (!prUrl) {
    return null;
  }

  await persistPrUrl(planId, planUuid, planPath, prUrl, baseDir);
  return prUrl;
}

export async function resolveEffectivePrBase(
  plan: PlanSchema,
  baseDir: string,
  config: TimConfig
): Promise<string> {
  return resolveEffectivePlanBase({ plan, baseDir, config });
}

/** All plans of the repository, by plan ID. Empty when they cannot be loaded. */
export async function loadRepositoryPlans(
  baseDir: string,
  repoPath?: string
): Promise<Map<number, PlanSchema>> {
  try {
    const { gitRoot, repositoryId } = await getRepositoryIdentity({ cwd: baseDir });
    const searchDir = getLegacyAwareSearchDir(gitRoot, repoPath ?? baseDir);
    return loadPlansFromDb(searchDir, repositoryId).plans;
  } catch (err) {
    warn(`Could not load the plans of the repository for the PR prompt: ${err as Error}`);
    return new Map();
  }
}

export function collectSiblingPlanScope(
  plan: PlanSchema,
  plans: ReadonlyMap<number, PlanSchema>
): PlanScopeSummary[] {
  if (!plan.id || !plan.parent) {
    return [];
  }
  return Array.from(plans.values())
    .filter(
      (candidate): candidate is PlanSchema & { id: number } =>
        typeof candidate.id === 'number' &&
        candidate.id !== plan.id &&
        candidate.parent === plan.parent
    )
    .toSorted((a, b) => (a.id ?? 0) - (b.id ?? 0))
    .map((candidate) => ({
      id: candidate.id,
      title: candidate.title || `Plan ${candidate.id}`,
      status: candidate.status,
      goal: candidate.goal,
    }));
}

/**
 * Set the Boardflow links of a PR by hand, so that they do not depend on the text that the
 * agent wrote in the PR body. Failures only log a warning.
 */
export async function linkPrToBoardflowIssues(
  prUrl: string,
  links: readonly BoardflowPrLink[],
  options: { config: TimConfig; baseDir: string; createApi?: () => Promise<BoardflowApi | null> }
): Promise<void> {
  if (links.length === 0 || !projectUsesIssueTracker(options.config, 'boardflow')) {
    return;
  }
  try {
    const api = options.createApi
      ? await options.createApi()
      : await createBoardflowApiForRepo(options.baseDir);
    if (!api) {
      warn('Boardflow is not configured, so tim did not link the PR to the Boardflow issue.');
      return;
    }
    for (const link of links) {
      try {
        await api.setIssuePullRequest(link.identifier, prUrl, link.relation);
        log(`Linked the PR to Boardflow issue ${link.identifier} as ${link.relation}.`);
      } catch (err) {
        warn(`Could not link the PR to Boardflow issue ${link.identifier}: ${err as Error}`);
      }
    }
  } catch (err) {
    warn(`Could not link the PR to Boardflow issues: ${err as Error}`);
  }
}

/**
 * The Boardflow links of the plan's PR. A closing link to an ancestor's issue becomes related
 * when another PR already closes that issue.
 */
export async function resolveBoardflowLinksForPr(
  plan: Pick<PlanSchema, 'id' | 'parent' | 'issue' | 'pullRequest'>,
  plansById: ReadonlyMap<number, PlanSchema>,
  baseDir: string,
  createApi: () => Promise<BoardflowApi | null> = () => createBoardflowApiForRepo(baseDir)
): Promise<BoardflowPrLink[]> {
  const links = resolveBoardflowPrLinks(plan, plansById);
  if (!links.some((link) => link.source === 'ancestor' && link.relation === 'closing')) {
    return links;
  }
  try {
    const api = await createApi();
    if (!api) {
      return links;
    }
    return await Promise.all(
      links.map(async (link) =>
        link.source === 'ancestor' && link.relation === 'closing'
          ? applyExistingClosingPullRequests(
              link,
              await api.getIssuePullRequests(link.identifier),
              plan.pullRequest ?? []
            )
          : link
      )
    );
  } catch (err) {
    warn(`Could not read the PRs of the Boardflow issue: ${err as Error}`);
    return links;
  }
}

async function createBoardflowApiForRepo(baseDir: string): Promise<BoardflowApi | null> {
  const { repositoryId } = await getRepositoryIdentity({ cwd: baseDir });
  const projectId = getProject(getDatabase(), repositoryId)?.id;
  const credentials = await getBoardflowCredentials(projectId);
  return credentials ? new BoardflowApi(credentials) : null;
}

/**
 * Squash the plan branch into one commit before its PR is created, and push the result when the
 * branch is already on the remote. Failures only log a warning, so that PR creation continues
 * with the original commits.
 */
async function squashPlanBranchBeforePublish(
  plan: PlanSchema,
  baseDir: string,
  baseRevision: string,
  missingBaseBranch: string | undefined
): Promise<void> {
  const branch = plan.branch;
  if (!branch) {
    return;
  }

  if (missingBaseBranch) {
    // The base plan branch is gone from the remote, usually because its PR merged. The plan
    // branch can still contain the base plan's commits, so a squash would mix them in.
    log(
      `Not squashing "${branch}": base branch "${missingBaseBranch}" is not on the remote, so the branch can contain its commits.`
    );
    return;
  }

  try {
    const existsOnRemote = await remoteBranchExists(baseDir, branch);
    const result = await squashPlanBranch({
      workspacePath: baseDir,
      refName: branch,
      baseRevision,
      title: plan.title?.trim() || `Plan ${plan.id}`,
    });
    if (!result.squashed) {
      log(`Not squashing "${branch}": ${result.reason}`);
      return;
    }

    if (existsOnRemote) {
      await pushWorkspaceRefToRemote({
        workspacePath: baseDir,
        refName: branch,
        remoteName: 'origin',
        forceWithLease: true,
      });
    }
  } catch (err) {
    warn(`Failed to squash plan branch "${branch}" before publish: ${err as Error}`);
  }
}

/** If origin rewrote the base, keep the recorded prerequisite commits out of the rebase. */
async function findPreviousPrBase(
  baseDir: string,
  remoteBase: string,
  head: string,
  recordedBase?: string
): Promise<string | undefined> {
  if (!recordedBase) {
    return undefined;
  }
  const sharedWithHead = await getMergeBase(baseDir, recordedBase, head, { useRemoteRef: false });
  if (sharedWithHead !== recordedBase) {
    return undefined;
  }
  const sharedWithRemote = await getMergeBase(baseDir, remoteBase, recordedBase);
  return sharedWithRemote === recordedBase ? undefined : recordedBase;
}

async function runPrCreationExecutor(
  plan: PlanSchema,
  planPath: string | null,
  options: AutoCreatePrOptions,
  squashBeforePublish: boolean
): Promise<BoardflowPrLink[]> {
  const usingJj = await getUsingJj(options.baseDir);
  if (usingJj) {
    await ensureJjPublishedCommitsHaveDescriptions(options.baseDir);
  }
  let missingBaseBranch: string | undefined;
  const baseResolution = await resolveEffectivePlanBaseWithSource({
    plan,
    baseDir: options.baseDir,
    config: options.config,
    fetchBasePlanRemote: !usingJj,
    onMissingBasePlanBranch: (branchName) => {
      missingBaseBranch = branchName;
    },
  });
  const baseBranch = baseResolution.baseBranch;
  const branch = plan.branch;
  if (!branch) {
    throw new Error(`Plan ${plan.id ?? '(unknown)'} has no PR branch.`);
  }
  if (branch === baseBranch) {
    throw new Error(`PR head and base both refer to "${branch}".`);
  }
  if (baseResolution.source === 'trunk' || baseResolution.source === 'plan') {
    if (!(await remoteBranchExists(options.baseDir, baseBranch))) {
      throw new Error(`PR base branch "${baseBranch}" does not exist on origin.`);
    }
    if (!usingJj && !(await fetchRemoteBranch(options.baseDir, baseBranch))) {
      throw new Error(`Failed to fetch PR base branch "${baseBranch}" from origin.`);
    }
  }

  const smallTaskExecutor = resolveSmallTaskExecutor(options.config, {
    executor: parseSmallTaskExecutorOverride(options.executor),
    model: options.model,
  });
  const executorName = smallTaskExecutor.executorName;
  const sharedExecutorOptions: ExecutorCommonOptions = {
    baseDir: options.baseDir,
    model: smallTaskExecutor.model,
    terminalInput: options.terminalInput ?? false,
    disableInactivityTimeout: true,
    timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(
      options.config,
      options.baseDir,
      {
        planId: plan.id,
        planUuid: plan.uuid,
        planFilePath: planPath,
        branch: plan.branch,
      },
      options.repoPath ?? options.baseDir
    ),
  };
  const executorOptions =
    executorName === CLAUDE_CODE_EXECUTOR_NAME
      ? {
          allowedTools: [
            ...new Set([
              ...((options.config.executors as Record<string, any>)?.[CLAUDE_CODE_EXECUTOR_NAME]
                ?.allowedTools ?? []),
              ...CREATE_PR_ALLOWED_BASH_TOOLS,
            ]),
          ],
        }
      : {};
  let executor: ReturnType<typeof buildExecutorAndLog> | undefined;
  const getExecutor = (): ReturnType<typeof buildExecutorAndLog> => {
    executor ??= buildExecutorAndLog(
      executorName,
      sharedExecutorOptions,
      options.config,
      executorOptions
    );
    return executor;
  };

  const remoteBase = usingJj ? `${baseBranch}@origin` : baseBranch;
  const headRef = usingJj ? JSON.stringify(branch) : `refs/heads/${branch}`;
  const behind = await isBranchBehindRemoteBase(options.baseDir, baseBranch, headRef);
  if (behind === null) {
    throw new Error(`Could not compare "${branch}" with PR base "${baseBranch}" on origin.`);
  }
  await commitPrWorkspaceChanges(
    options.baseDir,
    usingJj,
    branch,
    plan.title?.trim() || `Plan ${plan.id}`
  );
  if (behind && !missingBaseBranch) {
    const previousBaseCommit = await findPreviousPrBase(
      options.baseDir,
      remoteBase,
      headRef,
      plan.baseCommit
    );
    log(`Rebasing "${branch}" onto "${baseBranch}" from origin.`);
    const result = await tryCleanStackRebase(
      options.baseDir,
      { headBranch: branch, baseBranch, previousBaseCommit },
      [],
      usingJj
    );
    if (result.status === 'needs_agent') {
      log(`Starting an agent to resolve the rebase. ${result.reason}.`);
      const rebaseCommand = usingJj
        ? previousBaseCommit
          ? `jj rebase -r '${previousBaseCommit}..${JSON.stringify(branch)}' -d '${baseBranch}@origin' --skip-emptied`
          : `jj rebase -b '${branch}' -d '${baseBranch}@origin' --skip-emptied`
        : previousBaseCommit
          ? `git rebase --onto 'origin/${baseBranch}' '${previousBaseCommit}'`
          : `git rebase 'origin/${baseBranch}'`;
      await getExecutor().execute(
        `Rebase branch ${JSON.stringify(branch)} onto the fetched base ${JSON.stringify(baseBranch)}. The first attempt was restored: ${result.reason}.\n\nRun ${rebaseCommand}, then resolve all conflicts. Examine both sides and preserve their intent. For Git, continue the rebase until it finishes. For jj, check all commits in the rebased branch for conflicts and resolve them. Run checks appropriate to the changes. Do not push or create a PR; the calling command will do that. If you cannot resolve a conflict safely, stop and report it.`,
        {
          planId: plan.id != null ? String(plan.id) : (plan.uuid ?? 'pr-create'),
          planTitle: plan.title || 'Rebase for PR creation',
          planFilePath: planPath ?? '',
          executionMode: 'bare',
        }
      );
      if (
        !(await verifyPrCreationRebase(
          options.baseDir,
          { headBranch: branch, baseBranch },
          usingJj
        ))
      ) {
        throw new Error(
          `The rebase of "${branch}" onto "${baseBranch}" did not finish successfully.`
        );
      }
    }
  }

  const mergeBase = await getMergeBase(options.baseDir, remoteBase, headRef);
  if (!mergeBase) {
    throw new Error(
      `Failed to resolve merge base for "${branch}" against "${baseBranch}" on origin.`
    );
  }
  if (squashBeforePublish) {
    await squashPlanBranchBeforePublish(plan, options.baseDir, mergeBase, missingBaseBranch);
  }
  const comparison = await readPrComparison(options.baseDir, usingJj, branch, headRef, mergeBase);
  const issueRef = plan.issue?.[0];
  if (planPath && plan.id) {
    const planId = plan.id;
    await retryOnSqliteBusy(() => materializeRelatedPlans(planId, options.baseDir), {
      label: `materialize plans related to ${planId}`,
    });
  }
  const plansById = await loadRepositoryPlans(options.baseDir, options.repoPath);
  const siblingPlans = collectSiblingPlanScope(plan, plansById);
  const boardflowLinks = projectUsesIssueTracker(options.config, 'boardflow')
    ? await resolveBoardflowLinksForPr(plan, plansById, options.baseDir)
    : undefined;
  const prPrompt = buildPrCreationPrompt({
    vcsType: usingJj ? 'jj' : 'git',
    baseBranch,
    comparison,
    planTitle: plan.title,
    planId: plan.id,
    planDetails: plan.details,
    issueRef,
    prCreationConfig: options.config.prCreation,
    siblingPlans,
    boardflowLinks,
  });

  await getExecutor().execute(prPrompt, {
    planId: plan.id != null ? String(plan.id) : (plan.uuid ?? 'pr-create'),
    planTitle: plan.title || 'Create PR',
    planFilePath: planPath ?? '',
    executionMode: 'bare',
  });
  return boardflowLinks ?? [];
}

/**
 * Create or update a PR for a plan. Always runs the executor which handles
 * both creating new PRs and updating existing ones.
 * Used by the `tim pr create` CLI command.
 */
export async function createOrUpdatePrForPlan(
  plan: PlanSchema,
  planPath: string | null,
  options: AutoCreatePrOptions
): Promise<string | null> {
  if (!plan.branch) {
    warn(`Plan ${plan.id ?? '(unknown)'} has no branch, cannot create PR`);
    return null;
  }

  if (!plan.uuid) {
    warn(`Plan ${plan.id ?? '(unknown)'} is missing UUID, cannot persist PR URL`);
    return null;
  }

  // Squash only when no PR exists yet. After a PR exists, reviewers depend on the commit history.
  let squashBeforePublish = false;
  try {
    squashBeforePublish = (await detectExistingPrUrl(plan.branch, options.baseDir)) === null;
  } catch (err) {
    warn(`Could not check for an existing PR, so the branch is not squashed: ${err as Error}`);
  }

  const boardflowLinks = await runPrCreationExecutor(plan, planPath, options, squashBeforePublish);
  const prUrl = await detectAndStorePrUrl(
    plan.id,
    plan.uuid,
    planPath,
    plan.branch,
    options.baseDir
  );
  if (prUrl) {
    await linkPrToBoardflowIssues(prUrl, boardflowLinks, options);
    await updateProofResultInPr(plan);
  }
  return prUrl;
}

/**
 * Auto-create a PR for a plan if one doesn't already exist.
 * Checks for existing PR first and only invokes the executor when needed.
 * Used by the agent completion auto-create hook.
 */
export async function autoCreatePrForPlan(
  plan: PlanSchema,
  planPath: string | null,
  options: AutoCreatePrOptions
): Promise<string | null> {
  if (!plan.branch) {
    return null;
  }

  if (!plan.uuid) {
    warn(`Plan ${plan.id} is missing UUID, cannot persist PR URL`);
    return null;
  }

  // Check if PR already exists — if so, just store the URL and return
  const existingPrUrl = await detectExistingPrUrl(plan.branch, options.baseDir);
  if (existingPrUrl) {
    await persistPrUrl(plan.id, plan.uuid, planPath, existingPrUrl, options.baseDir);
    return existingPrUrl;
  }

  // No PR exists, so squash the branch and create one
  const boardflowLinks = await runPrCreationExecutor(plan, planPath, options, true);
  const prUrl = await detectAndStorePrUrl(
    plan.id,
    plan.uuid,
    planPath,
    plan.branch,
    options.baseDir
  );
  if (prUrl) {
    await linkPrToBoardflowIssues(prUrl, boardflowLinks, options);
  }
  return prUrl;
}

export async function handleCreatePrCommand(
  planId: number,
  options: Record<string, unknown>,
  command: RootCommandLike
): Promise<void> {
  const { model, executor, workspace, autoWorkspace, nonInteractive, terminalInput } =
    options as CreatePrCommandOptions;

  const globalOpts = getRootOptions(command);
  const repoRoot = await resolveRepoRoot(globalOpts.config, process.cwd());
  const config = await loadEffectiveConfig(globalOpts.config, { cwd: repoRoot });

  const effectiveTerminalInput =
    terminalInput !== false &&
    config.terminalInput !== false &&
    nonInteractive !== true &&
    process.stdin.isTTY;
  const { plan, planPath } = await resolvePlanByNumericId(planId, repoRoot);

  if (!plan.branch) {
    throw new Error(
      `Plan ${plan.id ?? planId} does not have a branch. Create one before PR creation.`
    );
  }

  let prUrl: string | null = null;

  await runWithHeadlessAdapterIfEnabled({
    enabled: !isTunnelActive(),
    command: 'pr-create',
    interactive: effectiveTerminalInput,
    plan: {
      id: plan.id,
      uuid: plan.uuid,
      title: plan.title,
    },
    callback: async () => {
      let currentBaseDir = repoRoot;
      let currentPlanFile = planPath ?? '';

      const workspaceMode = workspace !== undefined || autoWorkspace === true;
      if (workspaceMode) {
        const workspaceResult = await setupWorkspace(
          {
            workspace,
            autoWorkspace,
            nonInteractive,
            planId: plan.id,
            planUuid: plan.uuid,
            checkoutBranch: plan.branch,
            createBranch: false,
            allowPrimaryWorkspaceWhenLocked: true,
          },
          currentBaseDir,
          currentPlanFile || undefined,
          config,
          'tim pr create'
        );

        currentBaseDir = workspaceResult.baseDir;
        currentPlanFile = workspaceResult.planFile;
      }

      prUrl = await createOrUpdatePrForPlan(plan, currentPlanFile || null, {
        baseDir: currentBaseDir,
        model,
        executor,
        config,
        terminalInput: effectiveTerminalInput,
        repoPath: repoRoot,
      });
    },
  });

  if (prUrl === null) {
    throw new Error('No PR was found or created for this plan branch.');
  }

  log('PR available:', prUrl);
}
