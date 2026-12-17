import type { Database } from 'bun:sqlite';
import PQueue from 'p-queue';
import * as z from 'zod/v4';

import { log, warn } from '../../logging.js';
import {
  listCorrectClasses,
  listCorrectClassMembers,
  listCorrectFindings,
  saveCorrectGroups,
  setCorrectFindingLabel,
  type CorrectClassMember,
  type CorrectClassRow,
  type CorrectFindingLabelInput,
  type CorrectGroup,
  type StoredCorrectFinding,
} from '../db/correct.js';
import { countJobsByPrUrl } from '../db/job.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { parseJsonOutput } from '../utils/json_output.js';
import type { ModelFunction } from './model.js';
import { FINDING_OUTCOMES } from './outcome.js';
import { buildClusterPrompt, buildLabelPrompt } from './prompts.js';
import { rankClasses, type RankedClass, type TimeRange } from './rank.js';

export const LABEL_BATCH_SIZE = 50;
const LABEL_CONCURRENCY = 4;
/** About 100,000 tokens, so that the prompt and the answer fit in a context of 200,000 tokens. */
const MAX_CLUSTER_PROMPT_LENGTH = 400_000;
const MAX_LABEL_LENGTH = 200;
const PR_FIX_JOB_TYPE = 'pr-fix';

/** The findings that a run analyzes. */
export interface AnalysisScope {
  since: Date;
  until?: Date | null;
  authors: readonly string[];
}

const oneLine = z
  .string()
  .transform((text) => text.replace(/\s+/g, ' ').trim())
  .pipe(z.string().min(1));
const findingId = z.coerce.number().int();

/** The valid items of a model output list. One invalid item must not lose the others. */
function parseItems<T>(items: readonly unknown[], schema: z.ZodType<T>): T[] {
  return items.flatMap((item) => {
    const result = schema.safeParse(item);
    return result.success ? [result.data] : [];
  });
}

// ---------------------------------------------------------------------------
// Labels

const labelOutputSchema = z.object({ findings: z.array(z.unknown()) });

const labelItemSchema = z
  .object({
    id: findingId,
    isFinding: z.boolean(),
    label: oneLine.nullish(),
    outcome: z.enum(FINDING_OUTCOMES).nullish(),
    outcomeReason: z.string().nullish(),
    origin: z.enum(['human', 'agent']).nullish(),
  })
  .refine((item) => !item.isFinding || item.label, 'A finding must have a label');

export interface LabelResult {
  /** Findings in the scope that already had a label. */
  reused: number;
  labeled: number;
  /** Findings without a valid label. The next run tries them again. */
  unlabeled: number;
}

function parseLabels(
  text: string,
  batch: readonly StoredCorrectFinding[]
): CorrectFindingLabelInput[] {
  const output = parseJsonOutput(text, labelOutputSchema, 'The label model');
  const remaining = new Map(batch.map((finding) => [finding.id, finding]));
  return parseItems(output.findings, labelItemSchema).flatMap((item) => {
    const finding = remaining.get(item.id);
    if (!finding) {
      return [];
    }
    remaining.delete(item.id);
    // Without a reply or a reason there is nothing that can show an outcome.
    const hasEvidence = finding.replies.length > 0 || finding.outcomeReason !== null;
    return [
      {
        findingId: finding.id,
        contentHash: finding.contentHash,
        isFinding: item.isFinding,
        label: item.isFinding ? item.label!.slice(0, MAX_LABEL_LENGTH) : null,
        // `unknown` keeps the result of the rules, such as the fallback `declined`.
        outcome:
          item.outcome && item.outcome !== 'unknown' && hasEvidence
            ? { value: item.outcome, reason: item.outcomeReason?.trim() || null }
            : undefined,
        origin: item.origin ?? undefined,
      },
    ];
  });
}

/**
 * Label the findings of the scope that are new or that changed. Each batch is stored when it
 * completes, so a run that stops can continue later.
 */
export async function labelFindings(
  db: Database,
  projectId: number,
  scope: AnalysisScope,
  runModel: ModelFunction
): Promise<LabelResult> {
  const findings = listCorrectFindings(db, projectId, scope);
  const pending = findings.filter((finding) => finding.isFinding === null);
  const reused = findings.length - pending.length;
  const batchCount = Math.ceil(pending.length / LABEL_BATCH_SIZE);
  log(`Labels: ${reused} used again, ${pending.length} new findings in ${batchCount} batches`);

  let labeled = 0;
  const labelBatch = async (index: number): Promise<void> => {
    const batch = pending.slice(index * LABEL_BATCH_SIZE, (index + 1) * LABEL_BATCH_SIZE);
    let labels: CorrectFindingLabelInput[];
    try {
      labels = parseLabels(await runModel(buildLabelPrompt(batch)), batch);
    } catch (err) {
      warn(
        `Label batch ${index + 1} of ${batchCount} failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }
    const stored = await retryOnSqliteBusy(
      () =>
        db
          .transaction(
            (): number => labels.filter((label) => setCorrectFindingLabel(db, label)).length
          )
          .immediate(),
      { label: 'store finding labels' }
    );
    labeled += stored;
  };
  const queue = new PQueue({ concurrency: LABEL_CONCURRENCY });
  await queue.addAll(Array.from({ length: batchCount }, (_, index) => () => labelBatch(index)));

  const unlabeled = pending.length - labeled;
  if (unlabeled > 0) {
    warn(`${unlabeled} findings have no label. The next run will try them again.`);
  }
  return { reused, labeled, unlabeled };
}

// ---------------------------------------------------------------------------
// Classes

const clusterOutputSchema = z.object({
  existingClasses: z.array(z.unknown()).default([]),
  newClasses: z.array(z.unknown()).default([]),
  repeats: z.array(z.unknown()).default([]),
});
const existingClassSchema = z.object({ classId: findingId, findings: z.array(z.unknown()) });
const newClassSchema = z.object({
  title: oneLine,
  description: z.string().trim().nullish(),
  findings: z.array(z.unknown()),
});
const repeatSchema = z.object({ finding: findingId, repeatOf: findingId });

export interface ClusterInput {
  /** Labeled findings without a class. */
  findings: readonly StoredCorrectFinding[];
  groupedFindings: ReadonlyArray<{ finding: StoredCorrectFinding; classId: number }>;
  classIds: ReadonlySet<number>;
  /** The stored members of all classes. */
  members: readonly CorrectClassMember[];
}

/**
 * Turn the model output into groups to store. Unknown IDs are dropped, the first class wins for a
 * repeated ID, and a new class must have separate defects on at least two PRs.
 */
export function parseClusterOutput(text: string, input: ClusterInput): CorrectGroup[] {
  const output = parseJsonOutput(text, clusterOutputSchema, 'The cluster model');
  const available = new Map(input.findings.map((finding) => [finding.id, finding]));
  const takeFindings = (ids: readonly unknown[]): StoredCorrectFinding[] =>
    parseItems(ids, findingId).flatMap((id) => {
      const finding = available.get(id);
      available.delete(id);
      return finding ?? [];
    });

  const drafts: Array<{ target: CorrectGroup['target']; findings: StoredCorrectFinding[] }> = [];
  for (const { classId, findings } of parseItems(output.existingClasses, existingClassSchema)) {
    if (input.classIds.has(classId)) {
      drafts.push({ target: { classId }, findings: takeFindings(findings) });
    }
  }
  for (const item of parseItems(output.newClasses, newClassSchema)) {
    drafts.push({
      target: { title: item.title, description: item.description || null },
      findings: takeFindings(item.findings),
    });
  }

  // The class of each finding. An existing class is its ID, and a new class is its draft.
  const classOf = new Map<number, unknown>();
  const occurrenceOf = new Map<number, string>();
  for (const { finding, classId } of input.groupedFindings) {
    classOf.set(finding.id, classId);
    occurrenceOf.set(finding.id, finding.occurrenceKey);
  }
  for (const draft of drafts) {
    for (const finding of draft.findings) {
      classOf.set(finding.id, 'classId' in draft.target ? draft.target.classId : draft);
      occurrenceOf.set(finding.id, finding.occurrenceKey);
    }
  }

  const repeatOf = new Map(
    input.members.map((member) => [member.findingId, member.repeatOfFindingId])
  );
  const isRepeatedBy = (id: number, ancestor: number): boolean => {
    for (let next: number | null = id; next !== null; next = repeatOf.get(next) ?? null) {
      if (next === ancestor) {
        return true;
      }
    }
    return false;
  };
  const newIds = new Set(drafts.flatMap((draft) => draft.findings.map((finding) => finding.id)));
  for (const repeat of parseItems(output.repeats, repeatSchema)) {
    if (
      newIds.has(repeat.finding) &&
      !repeatOf.has(repeat.finding) &&
      occurrenceOf.has(repeat.repeatOf) &&
      classOf.get(repeat.finding) === classOf.get(repeat.repeatOf) &&
      occurrenceOf.get(repeat.finding) !== occurrenceOf.get(repeat.repeatOf) &&
      !isRepeatedBy(repeat.repeatOf, repeat.finding)
    ) {
      repeatOf.set(repeat.finding, repeat.repeatOf);
    }
  }

  return drafts
    .map(
      ({ target, findings }): CorrectGroup => ({
        target,
        members: findings.map(({ id }) => ({
          findingId: id,
          repeatOfFindingId: repeatOf.get(id) ?? null,
        })),
      })
    )
    .filter(({ target, members }) => {
      if ('classId' in target) {
        return members.length > 0;
      }
      const separate = members.filter((member) => member.repeatOfFindingId === null);
      return new Set(separate.map((member) => occurrenceOf.get(member.findingId))).size >= 2;
    });
}

/** True when a new finding can be a repeat: it is in the same file, or the PRs are stacked. */
function canRepeat(finding: StoredCorrectFinding, earlier: StoredCorrectFinding): boolean {
  return (
    finding.occurrenceKey !== earlier.occurrenceKey &&
    ((finding.path !== null && finding.path === earlier.path) ||
      (finding.baseBranch !== null && finding.baseBranch === earlier.headBranch) ||
      (finding.headBranch !== null && finding.headBranch === earlier.baseBranch))
  );
}

interface ClusterChunk {
  prompt: string;
  input: ClusterInput;
}

/** Build the prompt for as many of the first pending findings as fit in the length limit. */
function buildClusterChunk(
  db: Database,
  projectId: number,
  labeled: readonly StoredCorrectFinding[],
  pending: readonly StoredCorrectFinding[],
  maxPromptLength: number
): ClusterChunk {
  const members = listCorrectClassMembers(db, projectId);
  const classes = listCorrectClasses(db, projectId);
  const classByFinding = new Map(members.map((member) => [member.findingId, member.classId]));

  for (let count = pending.length; ; ) {
    const findings = pending.slice(0, count);
    const groupedFindings = labeled.flatMap((finding) => {
      const classId = classByFinding.get(finding.id);
      return classId !== undefined && findings.some((item) => canRepeat(item, finding))
        ? [{ finding, classId }]
        : [];
    });
    const prompt = buildClusterPrompt({ findings, groupedFindings, classes });
    if (prompt.length <= maxPromptLength || count === 1) {
      const classIds = new Set(classes.map((item) => item.id));
      return { prompt, input: { findings, groupedFindings, classIds, members } };
    }
    const estimate = Math.floor((count * maxPromptLength) / prompt.length);
    count = Math.max(1, Math.min(count - 1, estimate));
  }
}

/**
 * Put the labeled findings of the scope that have no class into classes. A finding that has a
 * class keeps it. A finding that fits no class stays without one, and the next run tries it again
 * while it is in the time range.
 *
 * Findings that do not fit in one prompt are split into chunks. Each chunk is stored before the
 * next one starts, so a later chunk can add to the classes of an earlier one. Known limit: two
 * single findings of one mistake that are in different chunks are not joined. The order by
 * category and path makes this less frequent.
 */
export async function clusterFindings(
  db: Database,
  projectId: number,
  scope: AnalysisScope,
  runModel: ModelFunction,
  options: { maxPromptLength?: number } = {}
): Promise<void> {
  const labeled = listCorrectFindings(db, projectId, scope).filter((finding) => finding.isFinding);
  const classified = new Set(
    listCorrectClassMembers(db, projectId).map((member) => member.findingId)
  );
  let pending = labeled
    .filter((finding) => !classified.has(finding.id))
    .toSorted(
      (a, b) =>
        (a.category ?? '').localeCompare(b.category ?? '') ||
        (a.path ?? '').localeCompare(b.path ?? '') ||
        a.id - b.id
    );
  log(`Classes: ${labeled.length - pending.length} findings have one, ${pending.length} do not`);

  let chunkCount = 0;
  while (pending.length > 0) {
    const { prompt, input } = buildClusterChunk(
      db,
      projectId,
      labeled,
      pending,
      options.maxPromptLength ?? MAX_CLUSTER_PROMPT_LENGTH
    );
    pending = pending.slice(input.findings.length);
    chunkCount++;
    log(
      `Grouping chunk ${chunkCount}: ${input.findings.length} findings, ${pending.length} left for later chunks`
    );
    const groups = parseClusterOutput(await runModel(prompt), input);
    await retryOnSqliteBusy(() => saveCorrectGroups(db, projectId, groups), {
      label: 'store mistake classes',
    });
  }
  if (chunkCount > 0) {
    log(`Grouped the findings in ${chunkCount} ${chunkCount === 1 ? 'chunk' : 'chunks'}`);
  }
}

/** A finding with its place in a class. */
export type ClassFinding = StoredCorrectFinding & { repeatOfFindingId: number | null };

export interface ProjectClass {
  row: CorrectClassRow;
  /** All stored findings of the class from the selected authors, at any time. */
  findings: ClassFinding[];
}

export function loadProjectClasses(
  db: Database,
  projectId: number,
  authors: readonly string[]
): ProjectClass[] {
  const findings = new Map(
    listCorrectFindings(db, projectId, { authors }).map((finding) => [finding.id, finding])
  );
  const membersByClass = Map.groupBy(
    listCorrectClassMembers(db, projectId),
    (member) => member.classId
  );
  return listCorrectClasses(db, projectId).map((row) => ({
    row,
    findings: (membersByClass.get(row.id) ?? []).flatMap((member) => {
      const finding = findings.get(member.findingId);
      return finding ? [{ ...finding, repeatOfFindingId: member.repeatOfFindingId }] : [];
    }),
  }));
}

/**
 * Rank classes for a time range, most important first. A class that waits for its first decision
 * gets its kind from the findings. A decided class keeps the kind that the user decided on.
 *
 * With `useReportedKind`, a class also keeps the kind from the latest report. This is for a list of
 * all findings, because the kind depends on the time range.
 */
export function rankProjectClasses(
  db: Database,
  classes: readonly ProjectClass[],
  range: TimeRange,
  options: { useReportedKind?: boolean } = {}
): RankedClass[] {
  const prUrls = classes.flatMap((item) => item.findings.flatMap((finding) => finding.prUrl ?? []));
  const fixSessions = countJobsByPrUrl(db, [...new Set(prUrls)], PR_FIX_JOB_TYPE, range);
  return rankClasses(
    classes.map(({ row, findings }) => ({
      id: row.id,
      kind:
        row.state !== 'proposed' || (options.useReportedKind && row.first_run_id !== null)
          ? row.kind
          : undefined,
      findings,
    })),
    range,
    fixSessions
  );
}
