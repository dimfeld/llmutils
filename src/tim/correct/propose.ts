import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import PQueue from 'p-queue';
import * as z from 'zod/v4';

import { getWorkingCopyStatus } from '../../common/git.js';
import { log, warn } from '../../logging.js';
import type { TimConfig } from '../configSchema.js';
import {
  PREVENTION_LEVELS,
  setCorrectClassProposal,
  type CorrectClassKind,
  type CorrectClassRow,
} from '../db/correct.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { parseJsonOutput } from '../utils/json_output.js';
import type { ClassFinding } from './analyze.js';
import type { ModelFunction } from './model.js';
import { buildProposalPrompt, type ReviewerInstructionFile } from './prompts.js';
import { isEvidence, type RankedClass } from './rank.js';
import type { ClassVisibility } from './visibility.js';

export const DEFAULT_PROPOSAL_LIMIT = 10;
const PROPOSAL_CONCURRENCY = 3;
const MAX_EXAMPLES = 8;

// ---------------------------------------------------------------------------
// Schema

const text = z.string().trim().min(1);
const optionalText = z
  .string()
  .nullish()
  .transform((value) => value?.trim() || null);

const reviewerInstructionSchema = z.object({ file: text, change: text });

const checkProposalSchema = z.object({
  level: z.enum(PREVENTION_LEVELS),
  reason: text,
  whyNotHigher: z.partialRecord(z.enum(PREVENTION_LEVELS), optionalText).default({}),
  change: text,
  errorMessage: optionalText,
  existingCheck: optionalText,
  currentViolations: z.number().int().nonnegative(),
  baseline: optionalText,
  exampleFindingId: z.coerce.number().int(),
  reviewerInstruction: reviewerInstructionSchema.nullish().transform((value) => value ?? null),
  scopeQuestion: optionalText,
});

const reviewRuleProposalSchema = z.object({
  reason: text,
  file: text,
  existingRule: optionalText,
  change: text,
  exampleFindingId: z.coerce.number().int(),
});

/** A check, or a different prevention in the code or the documents. */
export type CheckProposal = { type: 'check' } & z.output<typeof checkProposalSchema>;
/** A change to the instructions of the reviewers. */
export type ReviewRuleProposal = { type: 'review-rule' } & z.output<
  typeof reviewRuleProposalSchema
>;
export type CorrectProposal = CheckProposal | ReviewRuleProposal;

/** What a proposal depends on. When one of these changes, the proposal is out of date. */
export interface ProposalBasis {
  kind: CorrectClassKind;
  userContext: string | null;
  /** For a class that the user sees again, the time of the earlier decision or completion. */
  decidedAt: string | null;
}

/** The JSON in `correct_class.proposal`. */
export interface StoredProposal {
  basis: ProposalBasis;
  createdAt: string;
  proposal: CorrectProposal;
}

/** A class that can get a proposal. */
export interface ProposalCandidate {
  row: CorrectClassRow;
  ranked: RankedClass;
  visibility: ClassVisibility;
  /** The findings in the time range, and the new evidence after an earlier decision. */
  findings: readonly ClassFinding[];
  /** All stored findings of the class. */
  allFindings: readonly ClassFinding[];
}

export function parseStoredProposal(row: Pick<CorrectClassRow, 'proposal'>): StoredProposal | null {
  return row.proposal === null ? null : (JSON.parse(row.proposal) as StoredProposal);
}

function getProposalBasis({ row, ranked, visibility }: ProposalCandidate): ProposalBasis {
  return {
    kind: ranked.kind,
    userContext: row.user_context,
    decidedAt:
      visibility.status === 'returned'
        ? row.completed_at
        : visibility.status === 'shown-again'
          ? row.decided_at
          : null,
  };
}

/**
 * The stored proposal of a class, or null when there is none or it is out of date. A changed kind
 * or user context makes it out of date, and so does a return or a rejection, because the earlier
 * proposal did not work or was refused.
 */
export function getCurrentProposal(candidate: ProposalCandidate): CorrectProposal | null {
  const stored = parseStoredProposal(candidate.row);
  const basis = getProposalBasis(candidate);
  return stored &&
    stored.basis.kind === basis.kind &&
    stored.basis.userContext === basis.userContext &&
    stored.basis.decidedAt === basis.decidedAt
    ? stored.proposal
    : null;
}

// ---------------------------------------------------------------------------
// Examples

/** Findings that show the class, best first, with each PR once before a PR is used again. */
export function spreadByPr(findings: readonly ClassFinding[]): ClassFinding[] {
  const ids = new Set(findings.map((finding) => finding.id));
  const quality = (finding: ClassFinding): number =>
    (finding.outcome === 'fixed' ? 4 : 0) +
    (finding.diffHunk !== null ? 2 : 0) +
    (finding.reviewedSha !== null ? 1 : 0);
  const sorted = findings
    // A repeat shows the same defect again.
    .filter(({ repeatOfFindingId }) => repeatOfFindingId === null || !ids.has(repeatOfFindingId))
    .toSorted(
      (a, b) => quality(b) - quality(a) || b.createdAt.localeCompare(a.createdAt) || a.id - b.id
    );
  const byPr = [...Map.groupBy(sorted, (finding) => finding.occurrenceKey).values()];
  const rounds = Math.max(0, ...byPr.map((group) => group.length));
  return Array.from({ length: rounds }, (_, round) =>
    byPr.flatMap((group) => group[round] ?? [])
  ).flat();
}

/** Select the findings that the proposal prompt shows. */
export function selectExamples(
  findings: readonly ClassFinding[],
  kind: CorrectClassKind,
  limit: number = MAX_EXAMPLES
): ClassFinding[] {
  const evidence = findings.filter((finding) => isEvidence(finding, kind));
  if (kind !== 'needs-decision') {
    return spreadByPr(evidence).slice(0, limit);
  }
  const declined = spreadByPr(evidence.filter((finding) => finding.outcome === 'declined'));
  const applied = spreadByPr(
    // A fixed finding shows best where the rule matters.
    evidence.filter((finding) => finding.outcome !== 'declined')
  );
  const appliedCount = Math.min(applied.length, Math.max(limit / 2, limit - declined.length));
  return [...applied.slice(0, appliedCount), ...declined.slice(0, limit - appliedCount)];
}

// ---------------------------------------------------------------------------
// Output checks

/** Parse the output of the model, and refuse a proposal that does not agree with the class. */
export function parseProposal(
  output: string,
  input: {
    kind: CorrectClassKind;
    findings: readonly ClassFinding[];
    instructionFiles: readonly ReviewerInstructionFile[];
  }
): CorrectProposal {
  const proposal: CorrectProposal =
    input.kind === 'review-rule'
      ? {
          type: 'review-rule',
          ...parseJsonOutput(output, reviewRuleProposalSchema, 'The proposal model'),
        }
      : { type: 'check', ...parseJsonOutput(output, checkProposalSchema, 'The proposal model') };

  const example = input.findings.find((finding) => finding.id === proposal.exampleFindingId);
  if (!example) {
    throw new Error(`The example finding ${proposal.exampleFindingId} is not in the class`);
  }
  if (!isEvidence(example, input.kind)) {
    throw new Error(
      `The example finding ${example.id} has the outcome "${example.outcome}", which cannot show a ${input.kind} class`
    );
  }
  if (proposal.type === 'review-rule') {
    return { ...proposal, file: checkInstructionFile(proposal.file, input.instructionFiles) };
  }

  const higherLevels = PREVENTION_LEVELS.slice(0, PREVENTION_LEVELS.indexOf(proposal.level));
  const missing = higherLevels.filter((level) => !proposal.whyNotHigher[level]);
  if (missing.length > 0) {
    throw new Error(
      `The proposal has the level "${proposal.level}", but gives no reason against: ${missing.join(', ')}`
    );
  }
  if ((proposal.level === 'lint' || proposal.level === 'test') && !proposal.errorMessage) {
    throw new Error(`A proposal with the level "${proposal.level}" must have an error message`);
  }
  if (proposal.currentViolations > 0 && !proposal.baseline) {
    throw new Error(
      `The proposal has ${proposal.currentViolations} current violations, but no baseline`
    );
  }
  if (input.kind === 'needs-decision' && !proposal.scopeQuestion) {
    throw new Error('The proposal for a class that needs a decision has no scope question');
  }
  const { reviewerInstruction } = proposal;
  return {
    ...proposal,
    whyNotHigher: Object.fromEntries(
      higherLevels.map((level) => [level, proposal.whyNotHigher[level]])
    ),
    reviewerInstruction: reviewerInstruction && {
      ...reviewerInstruction,
      file: checkInstructionFile(reviewerInstruction.file, input.instructionFiles),
    },
  };
}

function checkInstructionFile(file: string, files: readonly ReviewerInstructionFile[]): string {
  const normalized = path.normalize(file);
  if (files.length > 0 && !files.some((item) => item.path === normalized)) {
    throw new Error(
      `The proposal changes ${file}, but the config selects: ${files.map((item) => item.path).join(', ')}`
    );
  }
  return normalized;
}

/** The reviewer instructions files that the config of a repository selects. */
export async function getReviewerInstructionFiles(
  config: Pick<TimConfig, 'agents' | 'review'>,
  baseDir: string
): Promise<ReviewerInstructionFile[]> {
  const selected = [
    config.agents?.reviewer?.instructions,
    config.review?.customInstructionsPath,
  ].flatMap((file) => file?.trim() || []);
  const resolved = new Set(selected.map((file) => path.resolve(baseDir, file)));
  return Promise.all(
    [...resolved].map(async (file): Promise<ReviewerInstructionFile> => {
      const relative = path.relative(baseDir, file);
      return {
        path: relative.startsWith('..') ? file : relative,
        exists: await fs.access(file).then(
          () => true,
          () => false
        ),
      };
    })
  );
}

// ---------------------------------------------------------------------------
// Run

/** Where and how the proposals are made. */
export interface ProposalWorkspace {
  /** The primary workspace of the project. */
  path: string;
  instructionFiles: readonly ReviewerInstructionFile[];
  runModel: ModelFunction;
}

export interface ProposalResults {
  /** The new proposals, by class ID. */
  created: Map<number, CorrectProposal>;
  /** The error of each failed proposal, by class ID. */
  failed: Map<number, string>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function createProposal(
  db: Database,
  candidate: ProposalCandidate,
  workspace: ProposalWorkspace
): Promise<CorrectProposal> {
  const { row, ranked, visibility, findings } = candidate;
  const { instructionFiles } = workspace;
  const status = visibility.status;
  const prompt = buildProposalPrompt({
    title: row.title,
    description: row.description,
    kind: ranked.kind,
    userContext: row.user_context,
    earlierDecision:
      status === 'returned' || status === 'shown-again'
        ? { status, reason: row.decision_reason }
        : null,
    counts: {
      prs: ranked.evidence.length,
      incorrectPrs: ranked.incorrectPrs.length,
      declinedPrs: ranked.declinedPrs.length,
    },
    missedByReviewBots: ranked.missedByReviewBots,
    examples: selectExamples(findings, ranked.kind),
    instructionFiles,
  });
  const output = await workspace.runModel(prompt);
  const proposal = parseProposal(output, { kind: ranked.kind, findings, instructionFiles });
  const stored: StoredProposal = {
    basis: getProposalBasis(candidate),
    createdAt: new Date().toISOString(),
    proposal,
  };
  const isStored = await retryOnSqliteBusy(
    () =>
      setCorrectClassProposal(db, row.id, {
        state: row.state,
        level: proposal.type === 'check' ? proposal.level : null,
        proposal: stored,
      }),
    { label: `store the proposal of class ${row.id}` }
  );
  if (!isStored) {
    throw new Error('The state of the class changed during the run');
  }
  return proposal;
}

/**
 * Make a proposal for each candidate, with one agent run for each. A failed proposal gives a
 * warning, and the others continue.
 */
export async function createProposals(
  db: Database,
  candidates: readonly ProposalCandidate[],
  workspace: ProposalWorkspace
): Promise<ProposalResults> {
  const results: ProposalResults = { created: new Map(), failed: new Map() };
  if (candidates.length === 0) {
    return results;
  }
  log(`Proposals: ${candidates.length} classes, in ${workspace.path}`);
  const before = await getWorkingCopyStatus(workspace.path);

  const queue = new PQueue({ concurrency: PROPOSAL_CONCURRENCY });
  await queue.addAll(
    candidates.map((candidate) => async (): Promise<void> => {
      const classId = candidate.row.id;
      try {
        results.created.set(classId, await createProposal(db, candidate, workspace));
        log(`Proposal for class ${classId} is ready`);
      } catch (err) {
        results.failed.set(classId, errorMessage(err));
        warn(`The proposal for class ${classId} failed: ${errorMessage(err)}`);
      }
    })
  );

  const after = await getWorkingCopyStatus(workspace.path);
  if (before.checkFailed || after.checkFailed) {
    warn(`Could not check if the proposal agents changed files in ${workspace.path}`);
  } else if (before.output !== after.output || before.diffHash !== after.diffHash) {
    warn(
      `Files in ${workspace.path} changed while the proposal agents ran. The agents must not change files, so check the working copy. Nothing was reverted.`
    );
  }
  return results;
}
