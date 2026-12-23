import { getGitRepository, getUsingJj } from '../../common/git.js';
import { fetchOpenPullRequests, type OpenPullRequest } from '../../common/github/pull_requests.js';
import { refreshPrStatus } from '../../common/github/pr_status_service.js';
import { projectUsesIssueTracker } from '../../common/issue_tracker/routing.js';
import { boldMarkdownHeaders, log, warn } from '../../logging.js';
import {
  buildPrBodyPublishingGuidance,
  buildPrBodySectionGuidance,
  linkPrToBoardflowIssues,
  loadRepositoryPlans,
  resolveBoardflowLinksForPr,
  resolveEffectivePrBase,
} from '../commands/create_pr.js';
import { normalizeBranchPrefix } from '../commands/branch.js';
import type { TimConfig } from '../configSchema.js';
import { getDatabase } from '../db/database.js';
import { getPrStatusByUrl } from '../db/pr_status.js';
import { getPlanServer } from '../plan_server/mode.js';
import { PlanServerRefusedError, PlanServerUnavailableError } from '../plan_server/client.js';
import { savePlanPrLinks } from '../results/pr_state.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import {
  buildExecutorAndLog,
  DEFAULT_EXECUTOR,
  defaultModelForExecutor,
} from '../executors/index.js';
import { buildAllowedToolsOptions } from '../executors/allowed_tools.js';
import type { ExecutorCommonOptions } from '../executors/types.js';
import type { PlanSchema } from '../planSchema.js';
import type { BoardflowPrLink } from '../boardflow_plan_links.js';
import { generateDiffForReview } from '../review_diff.js';
import { countChangedLines } from './changed_lines.js';

const PR_STACKING_ALLOWED_BASH_TOOLS = [
  'Bash(git:*)',
  'Bash(jj:*)',
  'Bash(gh pr create:*)',
  'Bash(gh pr edit:*)',
  'Bash(gh pr list:*)',
  'Bash(gh pr view:*)',
];

export interface PrStackingPlan {
  id?: number;
  uuid?: string;
  title?: string;
  goal?: string;
  details?: string;
  branch?: string;
  pullRequest?: string[];
  parent?: number;
  issue?: string[];
}

export interface RunPrStackingOptions {
  plan: PrStackingPlan;
  planFilePath: string;
  mainPrUrl: string;
  baseDir: string;
  repoPath?: string;
  config: TimConfig;
  terminalInput?: boolean;
  manual?: boolean;
  baseBranch?: string;
}

export interface PrStackingResult {
  ran: boolean;
  changedLines: number;
  reason?: 'not-configured' | 'no-changes' | 'below-threshold';
  /** The PRs of the split, from the original PR down. Only the original PR without a split. */
  prUrls: string[];
}

export interface PrStackingPromptOptions {
  plan: PrStackingPlan;
  vcsType: 'git' | 'jj';
  mainBranch: string;
  mainPrUrl: string;
  baseBranch: string;
  comparisonRef: string;
  changedLines: number;
  branchPrefix?: string;
  targetMaxChangedLines?: number;
  boardflowLinks?: BoardflowPrLink[];
}

export function buildPrStackingPrompt(options: PrStackingPromptOptions): string {
  const planGoal = options.plan.goal?.trim();
  const planDetails = options.plan.details?.trim();
  const planContext = [
    `Plan: ${options.plan.title ?? '(untitled plan)'}`,
    planGoal ? `Goal: ${planGoal}` : undefined,
    planDetails ? `Details:\n${planDetails}` : undefined,
  ].filter((part): part is string => part !== undefined);
  const sliceSizeGuidance =
    options.targetMaxChangedLines === undefined
      ? []
      : [
          `- When practical, keep each slice below ${options.targetMaxChangedLines} changed lines (additions plus deletions). Treat this as a review-size target, not a reason to create incoherent slices.`,
        ];
  const branchPrefixGuidance =
    options.branchPrefix !== undefined &&
    options.branchPrefix.length > 0 &&
    options.mainBranch.startsWith(options.branchPrefix)
      ? ` If the branch being split starts with the configured branch prefix \`${options.branchPrefix}\`, every new lower-slice branch name must also start with that branch prefix followed by the plan number.`
      : '';

  return [
    'The implementation and its main pull request are complete. Reorganize this branch into a stack of smaller vertical-slice pull requests when that produces a materially easier review.',
    '',
    'Do not ask for confirmation. The user has authorized commit-history rewrites, force pushes, branch creation, pull-request creation, and pull-request base/body edits for this task.',
    '',
    '## Fixed context',
    '',
    ...planContext,
    `Version control: ${options.vcsType}`,
    `Original branch: ${options.mainBranch}`,
    `Original pull request: ${options.mainPrUrl}`,
    `Stack base branch: ${options.baseBranch}`,
    `Comparison ref: ${options.comparisonRef}`,
    `Measured change size: ${options.changedLines} additions plus deletions`,
    '',
    '## Required outcome',
    '',
    `- Only split the commits in the original range from ${options.comparisonRef} (exclusive) through ${options.mainBranch} (inclusive). Resolve and record that range before editing history. The current working copy may be above the plan branch; do not use it as the range endpoint.`,
    '- Commits stacked above the original branch belong to other work. Do not change their content, squash, reorder, drop, or include them in the split. Rebases of those commits, including automatic descendant rebases in jj, are allowed. Their commit identifiers and branch or bookmark targets may change as a result of the rebase. Do not change their pull requests.',
    '- Before editing history, record the changes introduced by each commit stacked above the original branch and its final file tree. After the split and any descendant rebases, verify that each of those commits introduces the same changes and has the same final file tree as before. Keep their branches or bookmarks attached to the corresponding rebased commits. If you cannot preserve their content, leave the history and pull requests unchanged and report the reason.',
    `- Preserve the exact final file tree currently at ${options.mainBranch}. Apart from the minor CI-enabling changes to intermediate PRs described below, do not change source, test, documentation, generated, or plan file content.`,
    '- First record the final tree identifier. After all history edits, verify that the original branch has the same final tree. If it differs, repair the stack before you finish.',
    '- A single changed file may have its hunks distributed across several slices and branches. Do not require each slice to contain all changes to a file or to change a separate set of files.',
    '- Intermediate branches may contain new changes or a temporary version of a file. This is acceptable when the combined changes from all stack commits produce exactly the original final tree. Verify the combined result before you finish.',
    ...sliceSizeGuidance,
    '- A slice can be small, for example about 100 changed lines, when it is an obvious self-contained change that makes the rest of the stack easier to review, such as a preparatory refactor, a rename, or a shared helper that later slices use. This is permission, not a goal: most slices should stay substantial units of functionality, and do not make a slice smaller only to reduce its size. Each additional pull request adds review and merge overhead.',
    '- The plan details can contain a "PR Split Hints" section that the implementer wrote during implementation. Use it as input when you choose slice boundaries, but verify each hint against the actual diff. Later work can make a hint out of date, and the hints do not require a split.',
    '- Split the work only if you can make at least two coherent vertical slices. Give each slice a focused, reviewable scope with its necessary tests and documentation. Do not make horizontal layers such as "types", "implementation", and "tests" into separate slices.',
    '- After identifying the vertical slices, inspect every large candidate slice for further coherent splits. An intermediate PR does not need to contain the full end-to-end functionality of the larger slice; it may be a partial or enabling increment because the stack will normally merge together in a merge queue. Each PR must remain buildable and testable on its own, subject to failures that existed before the split.',
    "- After creating or updating each slice branch, run the repository's relevant validation commands on that branch, including linting, type checking, tests, builds, and other required checks as applicable. Do not validate only the combined stack. If a lower slice fails because it depends on changes that remain in a higher slice, move the required changes into the lower slice or revise the split to correct that failure.",
    '- If a check fails, compare the result with the original unsplit branch or the stack base before the split, as applicable. Use existing CI results or run the affected check on the relevant revision. Continue creating and publishing the stack when the only failures are confirmed pre-existing failures that the split did not make worse. Report those failures and the evidence that they existed before the split. Correct failures that the split introduces or makes worse before publishing.',
    '- You may make minor implementation changes in an intermediate PR when needed to make that PR pass CI. The PRs higher in the stack must account for those changes, and the complete stack must converge to exactly the original final file tree. Verify both conditions before you finish.',
    '- Use one commit per vertical slice. Order dependent slices from the stack base upward.',
    `- Keep ${options.mainBranch} and ${options.mainPrUrl} as the top and final slice of this plan's split stack. Existing work stacked above that branch remains outside this split. Never close or replace the original pull request.`,
    `- Create a unique, descriptive branch for every lower slice. Do not reuse or overwrite an unrelated local or remote branch.${branchPrefixGuidance} If the branch being split starts with the plan number, every new lower-slice branch name should also start with that plan number. Do not copy external issue-tracker IDs, such as a trailing Linear or Boardflow issue key (for example "-bf-12"), into new lower-slice branch names. Boardflow treats a branch that ends with an issue key as a PR that closes the issue. The existing top branch may retain those external IDs.`,
    `- The bottom slice must target ${options.baseBranch}. Each later slice must target the branch immediately below it. Change the base of ${options.mainPrUrl} to the branch immediately below ${options.mainBranch}.`,
    '- Push every slice branch. A history rewrite of the original branch can use a force-with-lease equivalent, but do not use an unguarded force push when a guarded form is available.',
    '- Create every new lower-slice pull request as a draft. Preserve the current draft/ready state of the original pull request.',
    '- Give each pull request a focused title and a detailed body for only its slice. Both the overall stack description and the current slice description must explain why the change is needed and how it works, not only what it changes. Use the plan context as a source for this explanation when helpful. In every pull-request description, explain the goal of the complete stack, how this pull request contributes to that goal, and what remains to be implemented in higher slices.',
    '- Every new lower-slice pull-request body must include these sections, written for that slice only:',
    ...buildPrBodySectionGuidance('slice').map((line) => `  ${line}`),
    '- Do not put plan-wide sections, such as the plan-level "Out of scope" subsection, or the proof result between the `<!-- tim:proof-` markers in lower-slice pull requests. Keep them in the original top pull request, because it completes the plan. In the original pull request, update the Summary, Changes, and Decisions sections so that they describe only its slice.',
    '- Add or update a clearly marked "Split" section in every pull-request body. It must list the complete stack in merge order, identify the current pull request, link the other pull requests, state each slice scope, and explain that reviewers should start at the bottom. If a previous "Stack" section lists this same split, rename that section to "Split". Preserve useful existing body content.',
    '- In every intermediate pull-request description, refer to related issues with language such as "Related to ISSUE". Do not use "Closes", "Fixes", or other issue-closing keywords in intermediate descriptions, so the issue stays open until the complete stack is merged.',
    ...(options.boardflowLinks?.length
      ? options.boardflowLinks.map((link) =>
          link.relation === 'closing'
            ? `- In the original top pull request, use \`Closes ${link.identifier}\` for this Boardflow issue.`
            : `- In the original top pull request, use \`Related to ${link.identifier}\` for this Boardflow issue. Remove closing keywords for this issue.`
        )
      : ['- The existing top pull request may keep its current issue-closing language.']),
    '- After all pull requests exist, verify each head branch, base branch, draft state, title, and body with `gh pr view`.',
    ...buildPrBodyPublishingGuidance('gh pr view <pr-url> --json body --jq .body').map(
      (line) => `- ${line}`
    ),
    '',
    '## Safe no-op',
    '',
    'If the change cannot be split into at least two coherent vertical slices without changing the final file tree, leave all commits, branches, and pull requests unchanged. Report why a split was not useful.',
    '',
    'Do not run unrelated implementation work or modify file content outside the minor CI-enabling adjustments allowed above. This phase changes commit history, branches, pull-request metadata, and, when needed, those intermediate-PR adjustments.',
  ].join('\n');
}

function areSamePullRequests(left: string, right: string): boolean {
  const normalize = (url: string): string =>
    url.replace(/\/pulls?\//, '/pull/').split(/[?#]/, 1)[0];
  return normalize(left) === normalize(right);
}

export function findStackPullRequests(
  openPullRequests: OpenPullRequest[],
  mainPrUrl: string,
  baseBranch: string
): OpenPullRequest[] {
  const mainPr = openPullRequests.find((pullRequest) =>
    areSamePullRequests(pullRequest.html_url, mainPrUrl)
  );
  if (!mainPr) {
    return [];
  }

  const pullRequestsByHeadBranch = new Map<string, OpenPullRequest[]>();
  for (const pullRequest of openPullRequests) {
    const matches = pullRequestsByHeadBranch.get(pullRequest.headRefName) ?? [];
    matches.push(pullRequest);
    pullRequestsByHeadBranch.set(pullRequest.headRefName, matches);
  }

  const stack = [mainPr];
  const seenUrls = new Set([mainPr.html_url]);
  let current = mainPr;
  while (current.baseRefName && current.baseRefName !== baseBranch) {
    const candidates = pullRequestsByHeadBranch.get(current.baseRefName) ?? [];
    const next = candidates.find((candidate) => !seenUrls.has(candidate.html_url));
    if (!next) {
      break;
    }

    stack.push(next);
    seenUrls.add(next.html_url);
    current = next;
  }

  return stack;
}

/** Associate the PRs of the split with the plan. Returns their URLs, the original PR first. */
async function linkStackPullRequests(options: {
  planUuid: string | undefined;
  planId: number | undefined;
  mainPrUrl: string;
  baseDir: string;
  baseBranch: string;
}): Promise<string[]> {
  if (!options.planUuid) {
    log('Cannot associate stacked pull requests: the plan has no UUID.');
    return [options.mainPrUrl];
  }

  const repository = await getGitRepository(options.baseDir);
  const [owner, repo] = repository.split('/');
  if (!owner || !repo) {
    log(`Cannot associate stacked pull requests: invalid GitHub repository "${repository}".`);
    return [options.mainPrUrl];
  }

  const openPullRequests = await fetchOpenPullRequests(owner, repo);
  const stackPullRequests = findStackPullRequests(
    openPullRequests,
    options.mainPrUrl,
    options.baseBranch
  );
  if (stackPullRequests.length === 0) {
    log(`Cannot associate stacked pull requests: could not find ${options.mainPrUrl} in GitHub.`);
    return [options.mainPrUrl];
  }

  const db = getDatabase();
  const prStatusIds: number[] = [];
  for (const pullRequest of stackPullRequests) {
    // The split changed the base branch of the original PR, so its cached state is old.
    const cached =
      pullRequest === stackPullRequests[0] ? null : getPrStatusByUrl(db, pullRequest.html_url);
    const detail = cached ?? (await refreshPrStatus(db, pullRequest.html_url));
    prStatusIds.push(detail.status.id);
  }

  const prUrls = stackPullRequests.map((pullRequest) => pullRequest.html_url);
  let linked = true;
  try {
    await savePlanPrLinks(db, options.planUuid, {
      link: prUrls.map((prUrl) => ({ prUrl, source: 'auto' })),
      unlink: [],
    });
  } catch (err) {
    if (
      getPlanServer(db) &&
      (err instanceof PlanServerUnavailableError || err instanceof PlanServerRefusedError)
    ) {
      linked = false;
      warn(
        `The split PRs were created, but tim could not link them on the server. Run these commands after the server is available:\n${prUrls.map((prUrl) => `tim pr link ${options.planId ?? '<plan>'} ${prUrl}`).join('\n')}`
      );
    } else {
      throw err;
    }
  }
  if (linked) {
    log(`Associated ${prStatusIds.length} stacked pull requests with plan ${options.planUuid}.`);
  }
  return prUrls;
}

export async function runPrStacking(options: RunPrStackingOptions): Promise<PrStackingResult> {
  const prUrls = [options.mainPrUrl];
  const stackingConfig = options.config.prStacking;
  const minChangedLines = stackingConfig?.minChangedLines;
  if (
    options.manual !== true &&
    (stackingConfig?.autoStack !== true || minChangedLines === undefined)
  ) {
    return { ran: false, changedLines: 0, reason: 'not-configured', prUrls };
  }
  if (!options.plan.branch) {
    throw new Error(`Plan ${options.plan.id ?? '(unknown)'} has no branch to split`);
  }

  let baseBranch = options.baseBranch;
  if (baseBranch === undefined) {
    if (options.plan.id === undefined) {
      throw new Error('A base branch is required when splitting a branch without a plan');
    }
    baseBranch = await resolveEffectivePrBase(
      options.plan as PlanSchema,
      options.baseDir,
      options.config
    );
  }
  const diffResult = await generateDiffForReview(options.baseDir, { baseBranch });
  if (!diffResult.mergeBaseCommit) {
    if (!diffResult.hasChanges) {
      log('Skipping PR split: no changes against the PR base.');
      return { ran: false, changedLines: 0, reason: 'no-changes', prUrls };
    }
    throw new Error(`Could not resolve the comparison ref for the PR split against ${baseBranch}`);
  }

  const usingJj = await getUsingJj(options.baseDir);
  const vcsType = usingJj ? 'jj' : 'git';
  const changedLines = await countChangedLines(
    options.baseDir,
    diffResult.mergeBaseCommit,
    vcsType
  );
  if (changedLines === 0) {
    log('Skipping PR split: no changed lines against the PR base.');
    return { ran: false, changedLines: 0, reason: 'no-changes', prUrls };
  }
  if (options.manual !== true && minChangedLines !== undefined && changedLines < minChangedLines) {
    log(
      `Skipping PR split: ${changedLines} changed lines is below the configured ${minChangedLines}-line threshold.`
    );
    return { ran: false, changedLines, reason: 'below-threshold', prUrls };
  }

  const boardflowLinks = projectUsesIssueTracker(options.config, 'boardflow')
    ? await resolveBoardflowLinksForPr(
        {
          ...options.plan,
          id: options.plan.id ?? 0,
          pullRequest: [...(options.plan.pullRequest ?? []), options.mainPrUrl],
        },
        await loadRepositoryPlans(options.baseDir, options.repoPath),
        options.baseDir
      )
    : undefined;
  const executorName =
    stackingConfig?.executor ?? options.config.defaultExecutor ?? DEFAULT_EXECUTOR;
  const model =
    stackingConfig?.model ??
    options.config.models?.execution ??
    defaultModelForExecutor(executorName, 'execution');
  const sharedExecutorOptions: ExecutorCommonOptions = {
    baseDir: options.baseDir,
    model,
    terminalInput: options.terminalInput ?? false,
    disableInactivityTimeout: true,
    timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(
      options.config,
      options.baseDir,
      {
        planId: options.plan.id,
        planUuid: options.plan.uuid,
        planFilePath: options.planFilePath,
        branch: options.plan.branch,
      },
      options.repoPath ?? options.baseDir
    ),
  };
  const executor = buildExecutorAndLog(
    executorName,
    sharedExecutorOptions,
    options.config,
    buildAllowedToolsOptions(executorName, options.config, PR_STACKING_ALLOWED_BASH_TOOLS)
  );
  const prompt = buildPrStackingPrompt({
    plan: options.plan,
    vcsType,
    mainBranch: options.plan.branch,
    mainPrUrl: options.mainPrUrl,
    baseBranch,
    comparisonRef: diffResult.mergeBaseCommit,
    changedLines,
    branchPrefix: normalizeBranchPrefix(options.config.branchPrefix),
    targetMaxChangedLines: minChangedLines,
    boardflowLinks,
  });

  log(boldMarkdownHeaders('\n## Splitting Pull Request into a Stack\n'));
  await executor.execute(prompt, {
    planId: options.plan.id?.toString() ?? options.plan.uuid ?? 'pr-stacking',
    planTitle: options.plan.title ?? 'Split Pull Request',
    planFilePath: options.planFilePath,
    executionMode: 'bare',
    captureOutput: 'none',
  });
  const splitPrUrls = await linkStackPullRequests({
    planUuid: options.plan.uuid,
    planId: options.plan.id,
    mainPrUrl: options.mainPrUrl,
    baseDir: options.baseDir,
    baseBranch,
  });
  for (const [index, prUrl] of splitPrUrls.entries()) {
    await linkPrToBoardflowIssues(
      prUrl,
      (boardflowLinks ?? []).map((link) => (index === 0 ? link : { ...link, relation: 'related' })),
      { config: options.config, baseDir: options.baseDir }
    );
  }
  return { ran: true, changedLines, prUrls: splitPrUrls };
}
