import type { Database } from 'bun:sqlite';
import * as z from 'zod';

import { compileCheckNamePatterns } from '../../common/github/check_name_patterns.js';
import { parseOwnerRepoFromRepositoryId } from '../../common/github/pull_requests.js';
import { getEffectiveReviewDecision } from '../../common/github/review_requests.js';
import { classifyCheckRun } from '../../common/github/required_check_rollup.js';
import { evaluatePrShepherd, PR_SHEPHERD_STATUS_LABELS } from '../../lib/utils/pr_shepherd.js';
import { listJobsForPrUrls, type JobRow } from '../db/job.js';
import { getHeldThreadIds } from '../db/pr_fix_item.js';
import { getActivePrShepherdsByPrStatusIds } from '../db/pr_shepherd.js';
import { getLinkedPlansByPrUrl } from '../db/pr_status.js';
import { loadCachedProofSummary, loadProofSummary } from '../proof/display.js';
import { PROOF_OVERALL_LABELS } from '../proof/outcome.js';
import type { ProofResultSummary } from '../proof/summary.js';
import { getProjectById } from '../db/project.js';
import {
  listRecentShepherdBotActions,
  type ShepherdBotActionRow,
  type ShepherdBotTriggerRow,
} from '../db/shepherd_bot.js';
import type { ShepherdBotState, ShepherdBotStatePaths } from './settings.js';
import { formatMergeQueueRemovalReason, getActiveMergeQueueRemoval } from './snapshot.js';
import { loadOpenStacksForRepo, type StackPr } from './stack.js';

const RECENT_ACTION_LIMIT = 25;
const RECENT_JOB_LIMIT = 40;
const RECENT_JOB_WINDOW_MS = 48 * 60 * 60 * 1000;
const THREAD_COMMENT_PREVIEW_CHARS = 300;
const MAX_THREADS_PER_PR = 10;

export interface ShepherdBotStackEntry {
  pr: StackPr;
  depth: number;
  botEnabled: boolean;
  /** The unresolved review threads that wait for a decision of the user. */
  openDecisionThreadIds: ReadonlySet<string>;
  /** The newest proof result of each linked plan with a result. */
  proof: Array<{ planId: number; summary: ProofResultSummary }>;
}

export interface ShepherdBotContext {
  projectId: number;
  repository: string;
  triggers: ShepherdBotTriggerRow[];
  stacks: ShepherdBotStackEntry[][];
  actions: ShepherdBotActionRow[];
  jobs: JobRow[];
}

/** Load everything the bot needs to know from the DB. */
export function loadShepherdBotContext(
  db: Database,
  projectId: number,
  triggers: ShepherdBotTriggerRow[],
  now: Date = new Date(),
  options: {
    /** The project's `ciFix.ignoredChecks` patterns. */
    ignoredCheckPatterns?: readonly string[];
  } = {}
): ShepherdBotContext {
  const project = getProjectById(db, projectId);
  if (!project) {
    throw new Error(`Project ${projectId} not found`);
  }
  const ownerRepo = parseOwnerRepoFromRepositoryId(project.repository_id);
  if (!ownerRepo) {
    throw new Error(`Project ${projectId} is not a GitHub repository`);
  }

  const groups = loadOpenStacksForRepo(db, ownerRepo.owner, ownerRepo.repo);
  const shepherds = getActivePrShepherdsByPrStatusIds(
    db,
    groups.flatMap((group) => group.map((entry) => entry.pr.status.id))
  );
  const linkedPlans = getLinkedPlansByPrUrl(
    db,
    groups.flatMap((group) => group.map((entry) => entry.pr.status.pr_url))
  );
  const stacks = groups
    .map((group) =>
      group.map(
        (entry): ShepherdBotStackEntry => ({
          pr: { ...entry.pr, ignoredCheckPatterns: options.ignoredCheckPatterns ?? [] },
          depth: entry.depth,
          botEnabled: shepherds.get(entry.pr.status.id)?.bot_enabled_at != null,
          openDecisionThreadIds: getHeldThreadIds(db, entry.pr),
          proof: (linkedPlans.get(entry.pr.status.pr_url) ?? []).flatMap((plan) => {
            const summary =
              plan.proof?.kind === 'result'
                ? loadCachedProofSummary(db, plan.planUuid, entry.pr.status.head_sha)
                : null;
            return summary ? [{ planId: plan.planId, summary }] : [];
          }),
        })
      )
    )
    .filter((group) => group.some((entry) => entry.botEnabled));

  const prUrls = stacks.flatMap((group) => group.map((entry) => entry.pr.status.pr_url));
  const triggerUrls = triggers.flatMap((trigger) => (trigger.pr_url ? [trigger.pr_url] : []));
  const jobs = listJobsForPrUrls(
    db,
    [...new Set([...prUrls, ...triggerUrls])],
    new Date(now.getTime() - RECENT_JOB_WINDOW_MS).toISOString(),
    RECENT_JOB_LIMIT
  );

  return {
    projectId,
    repository: `${ownerRepo.owner}/${ownerRepo.repo}`,
    triggers,
    stacks,
    actions: listRecentShepherdBotActions(db, projectId, RECENT_ACTION_LIMIT),
    jobs,
  };
}

/**
 * Compare the proof results in the context with the PR heads. The bot runs in its own process,
 * which has no cache of the web server. An error keeps the result without a currency.
 */
export async function withCurrentProof(
  db: Database,
  context: ShepherdBotContext
): Promise<ShepherdBotContext> {
  const stacks = await Promise.all(
    context.stacks.map((group) =>
      Promise.all(
        group.map(async (entry): Promise<ShepherdBotStackEntry> => {
          const linked = getLinkedPlansByPrUrl(db, [entry.pr.status.pr_url]).get(
            entry.pr.status.pr_url
          );
          const proof = await Promise.all(
            entry.proof.map(async (item) => {
              const plan = linked?.find((candidate) => candidate.planId === item.planId);
              if (!plan) return item;
              try {
                const summary = await loadProofSummary(db, {
                  planUuid: plan.planUuid,
                  prUrl: entry.pr.status.pr_url,
                });
                return summary ? { ...item, summary } : item;
              } catch {
                return item;
              }
            })
          );
          return { ...entry, proof };
        })
      )
    )
  );
  return { ...context, stacks };
}

// ---------------------------------------------------------------------------
// Output

const prNumberSchema = z.number().int().positive();

export const shepherdBotActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ci_fix'), pr: prNumberSchema, reason: z.string() }),
  z.object({ type: z.literal('pr_fix'), pr: prNumberSchema, reason: z.string() }),
  z.object({ type: z.literal('pr_rebase'), pr: prNumberSchema, reason: z.string() }),
  z.object({ type: z.literal('notify'), pr: prNumberSchema, message: z.string().min(1) }),
  z.object({
    type: z.literal('recheck'),
    afterMinutes: z
      .number()
      .int()
      .min(1)
      .max(24 * 60),
    reason: z.string(),
  }),
]);

export type ShepherdBotAction = z.infer<typeof shepherdBotActionSchema>;

export const shepherdBotOutputSchema = z.object({
  summary: z.string(),
  stateMarkdown: z.string(),
  stateJson: z.record(z.string(), z.unknown()),
  actions: z.array(shepherdBotActionSchema),
});

export type ShepherdBotOutput = z.infer<typeof shepherdBotOutputSchema>;

function extractJsonCandidates(text: string): string[] {
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fenced = [...trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((match) =>
    match[1].trim()
  );
  candidates.push(...fenced.reverse());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) {
    candidates.push(trimmed.slice(first, last + 1));
  }
  return candidates;
}

/** Parse the bot's final message. Throws when no valid output object is found. */
export function parseShepherdBotOutput(text: string): ShepherdBotOutput {
  let lastError: unknown = null;
  for (const candidate of extractJsonCandidates(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch (err) {
      lastError = err;
      continue;
    }
    const result = shepherdBotOutputSchema.safeParse(parsed);
    if (result.success) {
      return result.data;
    }
    lastError = result.error;
  }
  throw new Error(
    `The shepherd bot did not return a valid output object: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`
  );
}

// ---------------------------------------------------------------------------
// Prompt

function formatTrigger(trigger: ShepherdBotTriggerRow, stacks: ShepherdBotStackEntry[][]): string {
  const prNumber = trigger.pr_url ? trigger.pr_url.split('/').at(-1) : null;
  const label = prNumber ? `PR #${prNumber}` : 'all stacks';
  let details: Record<string, unknown> = {};
  try {
    details = trigger.details ? (JSON.parse(trigger.details) as Record<string, unknown>) : {};
  } catch {
    details = {};
  }

  switch (trigger.kind) {
    case 'pr_changed': {
      const changes = Array.isArray(details.changes) ? (details.changes as string[]) : [];
      return `- ${trigger.created_at} ${label} changed:\n${changes.map((change) => `  - ${change}`).join('\n')}`;
    }
    case 'session_ended':
      return `- ${trigger.created_at} A \`${String(details.command)}\` session for ${label} ended (outcome: ${String(details.outcome)}).`;
    case 'recheck':
      return `- ${trigger.created_at} You asked to check again: ${typeof details.reason === 'string' ? details.reason : ''}`;
    case 'bot_started': {
      const prCount = stacks.reduce(
        (count, group) => count + group.filter((entry) => entry.botEnabled).length,
        0
      );
      return `- ${trigger.created_at} The user started the bot. Review all ${prCount} watched PRs. Changes that happened while the bot was stopped are not listed separately.`;
    }
    case 'prs_added': {
      const numbers = Array.isArray(details.prNumbers) ? (details.prNumbers as number[]) : [];
      return `- ${trigger.created_at} The user added PRs to the bot: ${numbers.map((n) => `#${n}`).join(', ')}.`;
    }
    default:
      return `- ${trigger.created_at} ${String(trigger.kind)} for ${label}`;
  }
}

function truncate(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine.length > maxChars ? `${singleLine.slice(0, maxChars)}...` : singleLine;
}

function uniqueSorted(names: Iterable<string>): string[] {
  return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

/**
 * Lines that describe a PR's checks, split into required and optional checks, so that the
 * bot can ignore failures of checks that do not block the merge.
 */
export function formatPrCheckLines(pr: StackPr): string[] {
  const required = new Set(pr.requiredCheckNames);
  const hasRequiredConfig = required.size > 0;
  const namesWith = (classification: 'failing' | 'pending'): string[] =>
    uniqueSorted(
      pr.checks.filter((check) => classifyCheckRun(check) === classification).map((c) => c.name)
    );
  const isIgnored = compileCheckNamePatterns(pr.ignoredCheckPatterns ?? []);
  const allFailing = namesWith('failing');
  const failing = allFailing.filter((name) => !isIgnored(name));
  const pending = namesWith('pending');
  const rollup = pr.status.check_rollup_state ?? 'none';
  const lines: string[] = [];
  const pushIgnoredFailingLine = (ignored: string[]): void => {
    if (ignored.length > 0) {
      lines.push(
        `Failing checks that ci_fix ignores (do not start ci_fix for these; they still block the merge): ${ignored.join(', ')}`
      );
    }
  };

  if (!hasRequiredConfig) {
    lines.push(
      'Required checks: none are configured for this branch, so every check counts as required'
    );
    lines.push(`Checks: ${rollup}`);
    if (failing.length > 0) {
      lines.push(`Failing checks: ${failing.join(', ')}`);
    }
    pushIgnoredFailingLine(allFailing.filter(isIgnored));
    if (pending.length > 0) {
      lines.push(`Checks still running: ${pending.join(', ')}`);
    }
    return lines;
  }

  const source =
    pr.requiredChecksBranch && pr.requiredChecksBranch !== pr.status.base_branch
      ? `from \`${pr.requiredChecksBranch}\`, the trunk branch of this stack, because the base branch has no rules`
      : `from the rules of \`${pr.requiredChecksBranch ?? pr.status.base_branch ?? '?'}\``;
  lines.push(`Required checks: ${[...required].sort().join(', ')} (${source})`);
  lines.push(`Required checks state: ${rollup}`);

  const reported = new Set(pr.checks.map((check) => check.name));
  const failingRequired = failing.filter((name) => required.has(name));
  const failingOptional = failing.filter((name) => !required.has(name));
  const pendingRequired = pending.filter((name) => required.has(name));
  const pendingOptional = pending.filter((name) => !required.has(name));
  const missingRequired = [...required].filter((name) => !reported.has(name)).sort();

  if (failingRequired.length > 0) {
    lines.push(`Failing required checks: ${failingRequired.join(', ')}`);
  }
  pushIgnoredFailingLine(allFailing.filter((name) => required.has(name) && isIgnored(name)));
  if (pendingRequired.length > 0) {
    lines.push(`Required checks still running: ${pendingRequired.join(', ')}`);
  }
  if (missingRequired.length > 0) {
    lines.push(`Required checks with no result yet: ${missingRequired.join(', ')}`);
  }
  if (failingOptional.length > 0) {
    lines.push(`Failing optional checks (ignore these): ${failingOptional.join(', ')}`);
  }
  if (pendingOptional.length > 0) {
    lines.push(`Optional checks still running (do not wait for these): ${pendingOptional.length}`);
  }
  return lines;
}

interface StackShape {
  parentOf: Map<ShepherdBotStackEntry, ShepherdBotStackEntry>;
  childrenOf: Map<ShepherdBotStackEntry, ShepherdBotStackEntry[]>;
  roots: ShepherdBotStackEntry[];
}

/** The parent and child links of a stack, found from the base and head branches. */
function getStackShape(group: readonly ShepherdBotStackEntry[]): StackShape {
  const byHead = new Map<string, ShepherdBotStackEntry>();
  for (const entry of group) {
    if (entry.pr.status.head_branch) {
      byHead.set(entry.pr.status.head_branch, entry);
    }
  }
  const parentOf = new Map<ShepherdBotStackEntry, ShepherdBotStackEntry>();
  const childrenOf = new Map<ShepherdBotStackEntry, ShepherdBotStackEntry[]>();
  const roots: ShepherdBotStackEntry[] = [];
  for (const entry of group) {
    const baseBranch = entry.pr.status.base_branch;
    const parent = baseBranch ? byHead.get(baseBranch) : undefined;
    if (parent && parent !== entry) {
      parentOf.set(entry, parent);
      const children = childrenOf.get(parent) ?? [];
      children.push(entry);
      childrenOf.set(parent, children);
    } else {
      roots.push(entry);
    }
  }
  // A branch cycle has no root. The group starts at its first entry in that case.
  if (roots.length === 0 && group.length > 0) {
    roots.push(group[0]);
  }
  return { parentOf, childrenOf, roots };
}

/** A tree drawing of the stack, one line for each PR. */
function formatStackTree(group: readonly ShepherdBotStackEntry[], shape: StackShape): string[] {
  const lines: string[] = [];
  const seen = new Set<ShepherdBotStackEntry>();
  const walk = (entry: ShepherdBotStackEntry, prefix: string, connector: string): void => {
    if (seen.has(entry)) {
      return;
    }
    seen.add(entry);
    const { status } = entry.pr;
    const base = shape.parentOf.has(entry) ? '' : ` (on \`${status.base_branch ?? '?'}\`)`;
    const watched = entry.botEnabled ? '' : ' [not watched]';
    lines.push(`${prefix}${connector}#${status.pr_number}${base}${watched}`);
    const children = shape.childrenOf.get(entry) ?? [];
    const childPrefix =
      connector === '' ? prefix : `${prefix}${connector === '├─ ' ? '│  ' : '   '}`;
    children.forEach((child, index) => {
      walk(child, childPrefix, index === children.length - 1 ? '└─ ' : '├─ ');
    });
  };
  for (const root of shape.roots) {
    walk(root, '', '');
  }
  // Entries that the walk did not reach (only possible with odd branch data).
  for (const entry of group) {
    walk(entry, '', '');
  }
  return lines;
}

function formatStackHeader(group: readonly ShepherdBotStackEntry[], shape: StackShape): string {
  const numbers = group.map((entry) => `#${entry.pr.status.pr_number}`);
  if (group.length === 1) {
    return `### Single PR ${numbers[0]}`;
  }
  const branched = [...shape.childrenOf.values()].some((children) => children.length > 1);
  return branched
    ? `### Stack: ${numbers.join(', ')} (branched)`
    : `### Stack: ${numbers.join(' → ')}`;
}

function formatStackSessions(
  group: readonly ShepherdBotStackEntry[],
  runningJobsByUrl: Map<string, JobRow[]>
): string {
  const running = group.flatMap((entry) =>
    (runningJobsByUrl.get(entry.pr.status.pr_url) ?? []).map(
      (job) => `\`${job.job_type}\` on #${entry.pr.status.pr_number} since ${job.started_at}`
    )
  );
  const subject = group.length === 1 ? 'this PR' : 'this stack';
  return running.length > 0
    ? `Running sessions in ${subject}: ${running.join('; ')}. Do not start another session in ${subject}.`
    : `Running sessions in ${subject}: none. You can start one session in ${subject}.`;
}

function formatStack(
  group: readonly ShepherdBotStackEntry[],
  runningJobsByUrl: Map<string, JobRow[]>
): string {
  const shape = getStackShape(group);
  const lines = [formatStackHeader(group, shape), '', formatStackSessions(group, runningJobsByUrl)];
  if (group.length > 1) {
    lines.push('', '```', ...formatStackTree(group, shape), '```');
  }
  lines.push('');
  for (const entry of group) {
    lines.push(
      formatPr(
        entry,
        shape.parentOf.get(entry) ?? null,
        shape.childrenOf.get(entry) ?? [],
        runningJobsByUrl.get(entry.pr.status.pr_url) ?? []
      )
    );
  }
  return lines.join('\n');
}

/** One line with the proof result of a linked plan, for information only. */
export function formatProofLine(planId: number, summary: ProofResultSummary): string {
  const parts = [
    `Proof result of plan ${planId}: ${PROOF_OVERALL_LABELS[summary.overall]}, from ${summary.createdAt}`,
  ];
  const { currency } = summary;
  if (currency?.state === 'stale') {
    parts.push(`stale (changed after proof: ${currency.changedFiles.join(', ')})`);
  } else if (currency?.state === 'current') {
    parts.push('current for the head commit');
  }
  parts.push(`${summary.openGaps} open ${summary.openGaps === 1 ? 'gap' : 'gaps'}`);
  return parts.join(', ');
}

function formatPr(
  entry: ShepherdBotStackEntry,
  parent: ShepherdBotStackEntry | null,
  children: readonly ShepherdBotStackEntry[],
  runningJobs: JobRow[]
): string {
  const { pr } = entry;
  const { status } = pr;
  const evaluation = evaluatePrShepherd(pr);
  const unresolved = (pr.reviewThreads ?? []).filter((thread) => !thread.thread.is_resolved);

  const lines = [`- #${status.pr_number} ${status.title ?? 'Untitled'}`];
  const indent = '  ';
  const field = (text: string): void => {
    lines.push(`${indent}- ${text}`);
  };
  field(`Watched by the bot: ${entry.botEnabled ? 'yes' : 'no (do not act on this PR)'}`);
  field(`Branch: \`${status.head_branch ?? '?'}\` -> \`${status.base_branch ?? '?'}\``);
  field(
    parent
      ? `Stacked on: #${parent.pr.status.pr_number}`
      : `Stacked on: no PR (bottom of the stack, targets \`${status.base_branch ?? '?'}\`)`
  );
  if (children.length > 0) {
    field(
      `PRs stacked on this PR: ${children.map((child) => `#${child.pr.status.pr_number}`).join(', ')}`
    );
  }
  field(`Head SHA: ${status.head_sha ?? 'unknown'}${status.draft ? ' (draft)' : ''}`);
  field(
    `Status: ${PR_SHEPHERD_STATUS_LABELS[evaluation.status]}${
      evaluation.attention.length > 0
        ? ` (${evaluation.attention.map((item) => item.label).join('; ')})`
        : ''
    }`
  );
  for (const line of formatPrCheckLines(pr)) {
    field(line);
  }
  field(`Mergeable: ${status.mergeable ?? 'unknown'}`);
  field(`Review decision: ${getEffectiveReviewDecision(pr) ?? 'none'}`);
  if (status.merge_queue_enqueued_at) {
    field(`In the merge queue since ${status.merge_queue_enqueued_at}`);
  }
  if (status.auto_merge_enabled_at && !status.merge_queue_enqueued_at) {
    field(
      `Auto-merge on since ${status.auto_merge_enabled_at}${status.auto_merge_method ? ` (${status.auto_merge_method})` : ''}. GitHub merges it when it meets the merge requirements.`
    );
  }
  const removal = getActiveMergeQueueRemoval(status);
  if (removal) {
    field(
      `Removed from the merge queue without merging at ${removal.at} (${formatMergeQueueRemovalReason(removal)}). It is not in the queue now.`
    );
  }
  for (const { planId, summary } of entry.proof) {
    field(formatProofLine(planId, summary));
  }
  for (const job of runningJobs) {
    field(`A \`${job.job_type}\` session is reported as running since ${job.started_at}`);
  }
  if (unresolved.length > 0) {
    const decisionCount = entry.openDecisionThreadIds.size;
    field(
      `Unresolved review threads: ${unresolved.length}${
        decisionCount > 0 ? ` (${decisionCount} open for a decision of the user)` : ''
      }`
    );
    for (const thread of unresolved.slice(0, MAX_THREADS_PER_PR)) {
      const decision = entry.openDecisionThreadIds.has(thread.thread.thread_id)
        ? '[open decision] '
        : '';
      const first = thread.comments[0];
      const location = `${thread.thread.path}${thread.thread.line ? `:${thread.thread.line}` : ''}`;
      lines.push(
        `${indent}  - ${decision}${location} (${first?.author ?? 'unknown'}, ${thread.comments.length} comment${
          thread.comments.length === 1 ? '' : 's'
        }): ${truncate(first?.body ?? '', THREAD_COMMENT_PREVIEW_CHARS)}`
      );
    }
    if (unresolved.length > MAX_THREADS_PER_PR) {
      lines.push(`${indent}  - ...and ${unresolved.length - MAX_THREADS_PER_PR} more`);
    }
  }
  return lines.join('\n');
}

function formatAction(action: ShepherdBotActionRow): string {
  const target = action.pr_number ? ` #${action.pr_number}` : '';
  const sha = action.head_sha ? ` at ${action.head_sha.slice(0, 8)}` : '';
  const result = action.result ? ` -- ${action.result}` : '';
  const reason = action.reason ? ` (reason: ${truncate(action.reason, 200)})` : '';
  return `- ${action.created_at} ${action.kind}${target}${sha}: ${action.status}${result}${reason}`;
}

function formatJob(job: JobRow): string {
  const end = job.finished_at ? `, finished ${job.finished_at}` : '';
  return `- #${job.pr_number ?? '?'} \`${job.job_type}\`: ${job.status}, started ${job.started_at}${end}`;
}

export function buildShepherdBotPrompt(
  context: ShepherdBotContext,
  state: ShepherdBotState,
  paths: ShepherdBotStatePaths
): string {
  const runningJobsByUrl = new Map<string, JobRow[]>();
  for (const job of context.jobs) {
    if (job.status === 'running' && job.pr_url) {
      const list = runningJobsByUrl.get(job.pr_url) ?? [];
      list.push(job);
      runningJobsByUrl.set(job.pr_url, list);
    }
  }

  const stacksText =
    context.stacks.length === 0
      ? 'No open PRs are watched by the bot now.'
      : context.stacks.map((group) => formatStack(group, runningJobsByUrl)).join('\n\n');

  return `You are the PR shepherd bot for the GitHub repository ${context.repository}. You watch the user's open pull requests and start fix sessions so that the PRs get to a mergeable state. The user stays in control: your job is to remove routine work from them, not to push PRs through as fast as possible.

This is one short run. You do not wait for anything during the run. You read the state below, decide what to do, and return one JSON object. The system starts the sessions that you ask for, and wakes you again when something changes or when a session ends.

Do not change files in the repository, run git or jj commands, or push. Use only the information in this prompt. You may use read-only commands such as \`gh pr view\` or \`gh run view\` if you need more detail about a failure, but most of the time the information here is sufficient.

## What woke you up

${context.triggers.map((trigger) => formatTrigger(trigger, context.stacks)).join('\n') || '- Nothing specific. Review the current state.'}

These lines can name optional checks. Use the "Watched stacks" section to find out whether a check is required.

## Watched stacks

A stack is a set of PRs that are connected through their branches: the base branch of a PR is the head branch of the PR that it is stacked on. A stack can branch, when two or more PRs are stacked on the same PR. All PRs of a branched stack are one stack. Each stack below has:

- A header that names all PRs in the stack.
- A line that tells you if a session is running in the stack.
- For a stack with more than one PR, a tree drawing. Each PR in the drawing is stacked on the PR above it at one less indent level.
- The details of each PR, from the bottom of the stack to the tip. The "Stacked on" line of each PR gives the PR that it is stacked on.

A session in one stack does not block a session in a different stack.

### Stacks change between runs

Stacks have no fixed name or ID. Before each run, the system calculates the stacks again from the open PRs. When a PR at the bottom of a stack merges, the stack gets a new bottom PR. When a PR that has two or more PRs stacked on it merges, the stack becomes two or more stacks. The user can also add PRs to a stack, or change the base branch of a PR.

Thus, use only this prompt to find which PRs are in a stack. Do not use stack membership from your saved state or from your recent actions. In your summary, your saved state, and your action reasons, refer to PRs by number. Do not use names such as "Stack 1". To refer to a stack, name its PRs, for example "the stack with #12 and #13".

### Required and optional checks

Only required checks block a merge. Branch protection rules or rulesets on the target branch make a check required. All other checks are optional. Each PR below lists its required checks, and puts each failing or running check in the required group or the optional group:

- A PR in a stack eventually merges into the trunk branch. Thus, when its base branch has no rules, the PR uses the required checks of the trunk branch.
- The status and the required checks state of a PR count only the required checks. A PR with failing optional checks and passing required checks has passing checks.
- When no branch has required checks, every check counts as required.
- The project can configure checks that \`ci_fix\` ignores, because another session (such as \`pr_fix\`) handles them. A PR lists them as "Failing checks that ci_fix ignores". They still block the merge, so a PR with such a failing check is not ready to merge.

${stacksText}

## Your recent actions

${context.actions.map(formatAction).join('\n') || 'None.'}

## Recent sessions for these PRs (last 48 hours, newest first)

${context.jobs.map(formatJob).join('\n') || 'None.'}

## Your saved state

Your state from the previous run follows. The files are at \`${paths.markdown}\` and \`${paths.json}\`, but you do not write them yourself: return the complete new contents in \`stateMarkdown\` and \`stateJson\`, and the system saves them. Keep the state short. Write one entry for each PR, by PR number, and do not use stack names: the stacks can be different on the next run. Remove entries for PRs that merged or that are no longer watched.

### state.md

${state.markdown.trim() || '(empty)'}

### state.json

${state.json.trim() || '{}'}

## Available actions

- \`ci_fix\`: start a CI fix session for a PR with failing required checks. The session reads the CI logs, fixes the code, and pushes. Do not start \`ci_fix\` when only optional checks fail, or when the only failing required checks are checks that \`ci_fix\` ignores. In the \`reason\`, name the failing required checks. A cancelled check is not a failing check. The system reruns cancelled required checks by itself, at most twice for each head SHA, so do not start \`ci_fix\` for them. If a required check is still cancelled after the system reran it twice, tell the user with \`notify\`.
- \`pr_fix\`: start a review-comment fix session for a PR with unresolved review threads. The session does not ask the user. It fixes or declines the clear items, and records each item that needs a decision as an open decision. The user decides these items in tim, and the system tells the user about them. A thread with an open decision stays unresolved and has the mark "[open decision]" below its PR. Do not \`notify\` the user about open decisions.
- \`pr_rebase\`: start a session that rebases a PR onto the latest version of its base branch, resolves merge conflicts, and pushes. The session also rebases and pushes the PRs stacked on top of that PR. When the PR is stacked on other PRs and the stack is behind the trunk branch, the session rebases the whole stack onto the trunk branch. When the PR already contains the latest base branch and has no conflicts, the session does nothing. The system accepts \`pr_rebase\` only when the PR has merge conflicts, is behind its base branch, or was removed from the merge queue without merging.
- \`notify\`: write a message to the user about a PR. It shows in the bot's activity list on the Shepherd page. Use this when a problem needs a human decision, when you stop retrying something, or when you see a problem that you cannot fix with the other actions.
- \`recheck\`: ask to be woken again after some minutes, for example to look again at checks that are still running. You are woken anyway when a watched PR changes or a session ends, so do not schedule a recheck only to wait for that.

## Rules

1. Act only on PRs that are watched by the bot. You can use the other PRs in a stack as context.
2. Work from the bottom of the stack up. A failure in a lower PR often causes the same failure in the PRs above it, because they contain its commits. When a lower PR has failing required checks and a PR above it fails the same checks, fix only the lower PR and wait. After the lower PR is fixed, the PRs above it usually need a restack before their CI can pass. Restacking is not one of your actions, so tell the user with \`notify\` when PRs above a fixed PR need a restack.
3. Start at most one session for each stack. If a session for any PR in a stack is running, do not start another one in that stack. The system also rejects such actions. Use the "Running sessions" line of each stack to find out if the stack has a running session. A running session in a different stack does not block the stack.
4. Ignore failing optional checks. Do not start a session for them, do not \`notify\` the user about them, and do not let them stop you from telling the user that a stack is ready to merge.
5. Running checks delay only \`ci_fix\`. Do not start \`ci_fix\` while required checks are still running or have no result yet, unless a required check already failed and the failure is clear. Do not wait for optional checks. All other actions do not wait for the checks, because the checks cannot change what those actions are for. For example, start \`pr_fix\` for unresolved review threads and \`pr_rebase\` for merge conflicts without waiting for the checks to finish.
6. Do not start the same fix for the same head SHA more than twice. If a fix did not work twice, stop and \`notify\` the user. The system also enforces this limit.
7. Start \`pr_fix\` only for review threads that a previous \`pr_fix\` did not already handle. The system rejects a \`pr_fix\` for the same set of unresolved threads. Threads with the mark "[open decision]" wait for the user. When all unresolved threads of a PR have this mark, do not start \`pr_fix\` for it. When a person adds a comment to such a thread, the mark goes away, and \`pr_fix\` can handle the thread again.
8. Never merge PRs or add them to the merge queue. Tell the user with \`notify\` when a stack is ready to merge, but only once for each stack state: use your saved state to remember what you already told the user.
9. Ignore PRs that are drafts, unless the user added them on purpose and they have a clear problem to fix.
10. When a PR was removed from the merge queue without merging, find out why, and try to make it ready to merge again. See "PRs removed from the merge queue" below.
11. If nothing needs to happen, return an empty \`actions\` array. That is a normal result.

## PRs removed from the merge queue

A PR that has the line "Removed from the merge queue without merging" was in the merge queue, and GitHub or a person removed it. Diagnose the cause before you act:

- If the reason shows that a person removed the PR on purpose (for example \`MANUAL\`), do not act. Record it in your saved state.
- The merge queue runs its checks on a temporary branch named \`gh-readonly-queue/<base branch>/pr-<number>-<sha>\`, with the PR on top of the latest base branch and the PRs ahead of it in the queue. These checks are not the checks of the PR. Thus, the checks in this prompt and \`ci_fix\` do not show merge queue failures. Use read-only commands to find the failure, for example \`gh run list --event merge_group --limit 20\` and \`gh run view <run id> --log-failed\`.
- When a PR in a stack fails in the queue, GitHub usually also removes the PRs of the stack that were queued after it. Find the lowest PR in the stack that was removed, and diagnose that PR first. The PRs above it usually fail only because of it.
- Usually the PR is behind the trunk branch, and the failure comes from changes on the trunk branch. Start \`pr_rebase\` for the lowest removed PR, so that the stack gets the latest trunk branch. Put your diagnosis in the \`reason\`. After the push, the checks of the PRs run again on the rebased code. If they fail, use \`ci_fix\` as usual.
- If the PR already has the latest trunk branch, or the rebased PRs pass their checks but you expect the failure to happen again in the queue, \`notify\` the user with your diagnosis. Include the failing check, the cause that you found, and a link to the failed run.
- A PR that the queue removed because of a failure is not ready to merge until that failure is fixed. Do not tell the user that it is ready to merge only because its own checks pass: its own checks ran on older code than the queue. Tell the user that it is ready only after a rebase or a fix changed the PR, and its checks passed again. If the system rejected your action, read the result in "Your recent actions" and choose a different action, or \`notify\` the user that the queue failure is still not fixed.
- You never add PRs to the merge queue. When the stack is fixed and ready to merge, \`notify\` the user so that they can add it to the queue again.
- Record the diagnosis and what you did in your saved state, so that you do not diagnose the same removal again on the next run.

## Output

Return only one JSON object, with no other text, in this format:

\`\`\`json
{
  "summary": "One or two sentences about what you saw and what you did.",
  "stateMarkdown": "The full new content of state.md.",
  "stateJson": {},
  "actions": [
    { "type": "ci_fix", "pr": 123, "reason": "Why this fix, and why now." },
    { "type": "pr_fix", "pr": 123, "reason": "..." },
    { "type": "pr_rebase", "pr": 123, "reason": "..." },
    { "type": "notify", "pr": 123, "message": "What the user should know or do." },
    { "type": "recheck", "afterMinutes": 15, "reason": "..." }
  ]
}
\`\`\`
`;
}
