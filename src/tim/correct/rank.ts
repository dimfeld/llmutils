import type { CorrectClassKind, StoredCorrectFinding } from '../db/correct.js';
import type { FindingSeverity } from './comment_parsers.js';
import type { FindingOrigin } from './findings.js';
import type { FindingOutcome } from './outcome.js';

/** A class is reported only when it has evidence from at least this many PRs. */
export const MIN_EVIDENCE_PRS = 2;
const MIN_REVIEW_RULE_FINDINGS = 5;
const MIN_INCORRECT_PERCENT = 60;
const MIN_DECLINED_FINDINGS = 2;

const SEVERITY_WEIGHT: Readonly<Record<FindingSeverity, number>> = {
  critical: 8,
  major: 4,
  minor: 1,
  info: 0,
};
const UNKNOWN_SEVERITY_WEIGHT = 1;
const HUMAN_MULTIPLIER = 2;
const MIN_HUMAN_WEIGHT = 4;

/** The outcome of a defect is the first one in this list that one of its reports has. */
const OUTCOME_PRECEDENCE: readonly FindingOutcome[] = [
  'fixed',
  'deferred',
  'declined',
  'incorrect',
  'unknown',
];
const OCCURRENCE_OUTCOMES: ReadonlySet<FindingOutcome> = new Set(['fixed', 'deferred', 'unknown']);

export type RankFinding = Pick<
  StoredCorrectFinding,
  'id' | 'occurrenceKey' | 'origin' | 'severity' | 'outcome' | 'createdAt' | 'isFinding'
> & { repeatOfFindingId: number | null };

export interface TimeRange {
  /** Include findings that were created at or after this time. */
  since: Date;
  /** Exclude findings that were created at or after this time. */
  until?: Date | null;
}

/** One defect: a finding together with its repeats on other PRs of the stack. */
export interface Defect {
  /** The PR URL, or `plan:<uuid>`. A defect counts only for this one PR. */
  occurrenceKey: string;
  outcome: FindingOutcome;
  /** `human` when a person made at least one of the reports. */
  origin: FindingOrigin;
  weight: number;
  /** The report that gives the PR and the outcome. */
  findingId: number;
}

export interface ClassInput {
  id: number;
  /**
   * The kind of a class that the user already decided on. Without it, the findings in the time
   * range give the kind.
   */
  kind?: CorrectClassKind;
  /** All stored findings of the class, also those outside the time range. */
  findings: readonly RankFinding[];
}

export interface RankedClass {
  classId: number;
  kind: CorrectClassKind;
  /** PRs with a defect that was fixed, deferred, or has no known outcome. */
  occurrences: string[];
  incorrectPrs: string[];
  declinedPrs: string[];
  /** The PRs that count for the kind of the class. */
  evidence: string[];
  score: number;
  /** pr-fix jobs on the evidence PRs. One job can handle many findings. */
  fixSessions: number;
  missedByReviewBots: boolean;
  reportable: boolean;
  /** The findings in the time range, with the repeats. */
  findingIds: number[];
}

function isInRange(finding: RankFinding, range: TimeRange): boolean {
  const time = Date.parse(finding.createdAt);
  return time >= range.since.getTime() && (!range.until || time < range.until.getTime());
}

function groupByDefect(findings: readonly RankFinding[]): RankFinding[][] {
  const byId = new Map(findings.map((finding) => [finding.id, finding]));
  const rootId = (finding: RankFinding): number => {
    let id = finding.id;
    // The analysis step refuses cycles.
    for (let next = finding.repeatOfFindingId; next !== null; ) {
      id = next;
      next = byId.get(id)?.repeatOfFindingId ?? null;
    }
    return id;
  };
  return [
    ...Map.groupBy(
      findings.filter((finding) => finding.isFinding !== false),
      rootId
    ).values(),
  ];
}

function severityWeight(finding: RankFinding): number {
  return finding.severity ? SEVERITY_WEIGHT[finding.severity] : UNKNOWN_SEVERITY_WEIGHT;
}

function toDefect(reports: readonly RankFinding[]): Defect {
  const [main] = reports.toSorted(
    (a, b) =>
      OUTCOME_PRECEDENCE.indexOf(a.outcome) - OUTCOME_PRECEDENCE.indexOf(b.outcome) ||
      Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
      a.id - b.id
  );
  return {
    occurrenceKey: main.occurrenceKey,
    outcome: main.outcome,
    origin: reports.some((report) => report.origin === 'human') ? 'human' : 'agent',
    weight: Math.max(...reports.map(severityWeight)),
    findingId: main.id,
  };
}

/**
 * The defects that have a report in the time range. Only the reports in the range are used, so a
 * repeat still counts when its original is outside the range.
 */
export function defectsInRange(findings: readonly RankFinding[], range: TimeRange): Defect[] {
  return groupByDefect(findings)
    .map((reports) => reports.filter((report) => isInRange(report, range)))
    .filter((reports) => reports.length > 0)
    .map(toDefect);
}

/**
 * The defects that were first reported after a decision or a completion. A later repeat of an
 * older defect is not new.
 */
export function defectsAfter(findings: readonly RankFinding[], after: Date): Defect[] {
  return groupByDefect(findings)
    .filter((reports) => reports.every((report) => Date.parse(report.createdAt) > after.getTime()))
    .map(toDefect);
}

export function classifyKind(defects: readonly Defect[]): CorrectClassKind {
  const count = (outcome: FindingOutcome): number =>
    defects.filter((defect) => defect.outcome === outcome).length;
  const known = defects.length - count('unknown');
  if (
    defects.length >= MIN_REVIEW_RULE_FINDINGS &&
    known > 0 &&
    count('incorrect') * 100 >= known * MIN_INCORRECT_PERCENT
  ) {
    return 'review-rule';
  }
  return count('declined') >= MIN_DECLINED_FINDINGS ? 'needs-decision' : 'mistake';
}

/** True when a finding with this outcome counts for a class of this kind. */
export function isEvidence(
  { outcome }: Pick<StoredCorrectFinding, 'outcome'>,
  kind: CorrectClassKind
): boolean {
  switch (kind) {
    case 'mistake':
      return OCCURRENCE_OUTCOMES.has(outcome);
    case 'review-rule':
      return outcome === 'incorrect';
    case 'needs-decision':
      return OCCURRENCE_OUTCOMES.has(outcome) || outcome === 'declined';
  }
}

function uniquePrs(defects: readonly Defect[]): string[] {
  return [...new Set(defects.map((defect) => defect.occurrenceKey))];
}

/** The PRs (or plans without a PR) that count for a class of this kind. */
export function evidencePrs(defects: readonly Defect[], kind: CorrectClassKind): string[] {
  return uniquePrs(defects.filter((defect) => isEvidence(defect, kind)));
}

function prScore(defects: readonly Defect[]): number {
  const weight = Math.max(...defects.map((defect) => defect.weight));
  return defects.some((defect) => defect.origin === 'human')
    ? Math.max(weight * HUMAN_MULTIPLIER, MIN_HUMAN_WEIGHT)
    : weight;
}

function rankClass(
  input: ClassInput,
  range: TimeRange,
  fixSessionsByPr: ReadonlyMap<string, number>
): RankedClass {
  const findings = input.findings.filter(
    (finding) => finding.isFinding !== false && isInRange(finding, range)
  );
  const defects = defectsInRange(input.findings, range);
  const kind = input.kind ?? classifyKind(defects);
  const evidence = evidencePrs(defects, kind);
  const evidenceByPr = Map.groupBy(
    defects.filter((defect) => isEvidence(defect, kind)),
    (defect) => defect.occurrenceKey
  );
  const withOutcome = (outcome: FindingOutcome): string[] =>
    uniquePrs(defects.filter((defect) => defect.outcome === outcome));

  return {
    classId: input.id,
    kind,
    occurrences: evidencePrs(defects, 'mistake'),
    incorrectPrs: withOutcome('incorrect'),
    declinedPrs: withOutcome('declined'),
    evidence,
    score: [...evidenceByPr.values()].reduce((sum, group) => sum + prScore(group), 0),
    fixSessions: evidence.reduce((sum, pr) => sum + (fixSessionsByPr.get(pr) ?? 0), 0),
    missedByReviewBots:
      findings.length > 0 && findings.every((finding) => finding.origin === 'human'),
    reportable: evidence.length >= MIN_EVIDENCE_PRS,
    findingIds: findings.map((finding) => finding.id),
  };
}

/** Calculate the counts and the score of each class in the time range, most important first. */
export function rankClasses(
  classes: readonly ClassInput[],
  range: TimeRange,
  fixSessionsByPr: ReadonlyMap<string, number>
): RankedClass[] {
  return classes
    .map((input) => rankClass(input, range, fixSessionsByPr))
    .toSorted(
      (a, b) =>
        b.score - a.score ||
        b.occurrences.length - a.occurrences.length ||
        b.fixSessions - a.fixSessions ||
        a.classId - b.classId
    );
}
