import type { Database } from 'bun:sqlite';
import { log } from '../../logging.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { getDatabase } from '../db/database.js';
import { getPlanServer } from '../plan_server/mode.js';
import { resolveProjectForPlanWrite } from '../plan_server/project.js';
import { parsePlanIdFromCliArg } from '../plans.js';
import {
  getResolvableReviewIssue,
  noReviewGuideMessage,
  type ReviewGuideIssue,
  type ReviewGuideLookup,
  type ReviewGuideTarget,
} from '../review_guides/lookup.js';
import { getReviewGuide, setReviewIssueResolved } from '../review_guides/source.js';
import { resolvePrUrl } from '../utils/pr_context_gathering.js';
import { resolveProjectContextForRepo } from './review_workflow.js';

export interface ReviewGuideListIssuesOptions {
  all?: boolean;
}

export interface ReviewGuideResolveIssueOptions {
  unresolved?: boolean;
}

function tryParsePlanId(value: string): number | null {
  try {
    return parsePlanIdFromCliArg(value);
  } catch {
    return null;
  }
}

/**
 * Makes a target from a PR URL, a plan ID, or a branch. This does only the parts that need the
 * checkout. The lookup of the target can be on the server.
 */
export async function resolveReviewGuideTarget(
  db: Database,
  targetArg: string,
  cwd: string
): Promise<ReviewGuideTarget> {
  const context = await resolveProjectContextForRepo(db, cwd);
  if (/^https?:\/\//.test(targetArg)) {
    const prUrl = await resolvePrUrl({ db, prUrlOrNumber: targetArg, cwd: context.repoRoot });
    return { prUrl, projectId: context.projectId };
  }

  let { projectId } = context;
  if (getPlanServer(db)) {
    // The local project row can be a record that the server does not know. This finds the project of
    // the server, or throws an error that names the server. On a remote host it creates no project.
    const identity = await getRepositoryIdentity({ cwd: context.repoRoot, db });
    projectId = (await resolveProjectForPlanWrite(db, identity)).id;
  }
  if (projectId === null) {
    throw new Error(
      `No stored review guide found for "${targetArg}": the current repository has no tim project.`
    );
  }

  const planId = tryParsePlanId(targetArg);
  return planId === null ? { projectId, branch: targetArg } : { projectId, planId };
}

function formatIssueLocation(issue: ReviewGuideIssue): string {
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

function formatReviewIssue(issue: ReviewGuideIssue): string {
  const status = issue.resolved === 1 ? 'resolved' : 'open';
  const source = issue.source ? ` source=${issue.source}` : '';
  const sections = [
    `#${issue.id} [${status}] ${issue.severity}/${issue.category} ${formatIssueLocation(issue)}${source}`,
    `  ${issue.content}`,
  ];
  const suggestion = issue.suggestion?.trim();
  if (suggestion) {
    sections.push(`  Suggestion: ${suggestion}`);
  }
  return sections.join('\n');
}

export function formatReviewGuideIssues(
  { label, linkedSummary, review, issues: allIssues }: ReviewGuideLookup,
  options: ReviewGuideListIssuesOptions = {}
): string {
  if (!review) {
    throw new Error(noReviewGuideMessage(label));
  }

  const issues = allIssues
    .filter((issue) => issue.severity !== 'note')
    .filter((issue) => options.all === true || issue.resolved === 0);
  const header = [
    label,
    `Review #${review.id}: ${review.unresolvedCount} unresolved / ${review.issueCount} total issue(s)`,
    linkedSummary,
  ].filter(Boolean);

  if (issues.length === 0) {
    return `${header.join('\n')}\nNo ${options.all === true ? '' : 'unresolved '}issues found.`;
  }

  return `${header.join('\n')}\n\n${issues.map(formatReviewIssue).join('\n\n')}`;
}

export async function handleReviewGuideListIssuesCommand(
  targetArg: string,
  options: ReviewGuideListIssuesOptions
): Promise<void> {
  const db = getDatabase();
  const target = await resolveReviewGuideTarget(db, targetArg, process.cwd());
  log(formatReviewGuideIssues(await getReviewGuide(db, target, 'guide'), options));
}

export async function handleReviewGuideResolveIssueCommand(
  issueIdArg: string,
  targetArg: string | undefined,
  options: ReviewGuideResolveIssueOptions
): Promise<void> {
  const issueId = Number(issueIdArg);
  if (!Number.isInteger(issueId) || issueId <= 0) {
    throw new Error(`Expected a positive numeric review issue ID, got "${issueIdArg}".`);
  }

  const db = getDatabase();
  // Show a problem of the issue before a problem of the target. On a remote host, the ID is an ID of
  // the server, so only the server can check it.
  if (!getPlanServer(db)) getResolvableReviewIssue(db, issueId);
  const target = targetArg
    ? await resolveReviewGuideTarget(db, targetArg, process.cwd())
    : undefined;
  const issue = await setReviewIssueResolved(db, {
    issueId,
    resolved: options.unresolved !== true,
    target,
  });

  log(`Issue #${issueId} marked ${issue.resolved === 1 ? 'resolved' : 'unresolved'}.`);
}
