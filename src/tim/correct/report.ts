import {
  PREVENTION_LEVELS,
  type CorrectClassKind,
  type CorrectClassRow,
  type CorrectClassState,
} from '../db/correct.js';
import type { PlanRow } from '../db/plan.js';
import { escapeMarkdown, formatMarkdownField, formatMarkdownLink } from '../utils/markdown.js';
import type { ClassFinding, ProjectClass } from './analyze.js';
import type { FindingOrigin } from './findings.js';
import type { FindingOutcome } from './outcome.js';
import { spreadByPr, type CorrectProposal, type ProposalCandidate } from './propose.js';
import { isEvidence, type RankedClass } from './rank.js';
import { getClassVisibility, type ClassVisibilityStatus } from './visibility.js';

/** The Markdown report shows at most this many sources in each list. The data has all of them. */
const MAX_SOURCES = 10;

export interface ReportFinding {
  id: number;
  /** The PR URL, or `plan:<uuid>` when there is no PR. */
  occurrenceKey: string;
  /** The comment on GitHub. */
  url: string | null;
  prUrl: string | null;
  prNumber: number | null;
  /** The plan, for a finding that has no PR. */
  planId: number | null;
  path: string | null;
  line: string | null;
  reviewer: string;
  origin: FindingOrigin;
  outcome: FindingOutcome;
  outcomeReason: string | null;
  text: string;
  createdAt: string;
  /** The finding that reported the same defect before, on another PR of the stack. */
  repeatOfFindingId: number | null;
}

export interface ReportClass {
  classId: number;
  title: string;
  description: string | null;
  kind: CorrectClassKind;
  status: ClassVisibilityStatus;
  /** No earlier report has this class. */
  isNew: boolean;
  missedByReviewBots: boolean;
  userContext: string | null;
  /** The PRs, or plans without a PR, that count for the class in the time range. */
  prCount: number;
  /** PRs with a finding that was fixed, deferred, or has no known outcome. */
  occurrencePrCount: number;
  incorrectPrCount: number;
  declinedPrCount: number;
  score: number;
  fixSessions: number;
  /** The decision of the user, when there is one. */
  decision:
    | ({
        state: CorrectClassState;
        reason: string | null;
        permanent: boolean;
        decidedAt: string | null;
        completedAt: string | null;
      } & LinkedPlan)
    | null;
  /** The PRs that became evidence after the rejection or the completion. */
  newEvidence: string[];
  /** Best sources first, with each PR once before a PR is repeated. Then the repeats. */
  findings: ReportFinding[];
  proposal: CorrectProposal | null;
  /** The past example of the proposal. It can be older than the time range. */
  example: ReportFinding | null;
  /** Why there is no proposal. */
  noProposalReason: string | null;
}

export interface AcceptedClass extends LinkedPlan {
  classId: number;
  title: string;
}

/** The report of one run. `correct_run.report_data` and `--json` have this object. */
export interface CorrectReport {
  runId: number;
  projectId: number;
  repository: string;
  createdAt: string;
  since: string;
  until: string | null;
  authors: string[];
  findingCount: number;
  /** Findings that the label step could not handle. No class can have them. */
  unlabeledCount: number;
  /** Problems that made the report incomplete. */
  notes: string[];
  /** Classes that no earlier report has. */
  newClassIds: number[];
  /** Classes that occur again after their check was added. */
  returnedClassIds: number[];
  /** The classes that wait for a decision, most important first. */
  classes: ReportClass[];
  accepted: AcceptedClass[];
}

/** Find a plan by its UUID. Returns null when the plan was deleted. */
export type PlanLookup = (planUuid: string) => Pick<PlanRow, 'plan_id' | 'status'> | null;

/** The linked plan of a class. */
export interface LinkedPlan {
  planUuid: string | null;
  /** Null when there is no plan, or when it was deleted. */
  planId: number | null;
  planStatus: PlanRow['status'] | null;
}

export function getLinkedPlan(
  { plan_uuid: planUuid }: Pick<CorrectClassRow, 'plan_uuid'>,
  getPlan: PlanLookup
): LinkedPlan {
  const plan = planUuid === null ? null : getPlan(planUuid);
  return { planUuid, planId: plan?.plan_id ?? null, planStatus: plan?.status ?? null };
}

/** The plan of a class as text, such as `plan 45, cancelled`. */
export function formatLinkedPlan(plan: LinkedPlan): string {
  if (plan.planId === null) {
    return plan.planUuid === null ? 'no plan' : 'the plan was deleted';
  }
  return `plan ${plan.planId}${plan.planStatus === 'cancelled' ? ', cancelled' : ''}`;
}

/**
 * The visibility of a class, and the findings to show: those in the time range, and the new
 * evidence after a decision, which can be older than the range.
 */
export function prepareClass(
  { row, findings }: ProjectClass,
  ranked: RankedClass
): ProposalCandidate {
  const visibility = getClassVisibility(row, findings);
  const shownIds = new Set(ranked.findingIds);
  const newEvidence = new Set(visibility.newEvidence);
  return {
    row,
    ranked,
    visibility,
    allFindings: findings,
    findings: findings.filter(
      (finding) =>
        shownIds.has(finding.id) ||
        (finding.isFinding !== false && newEvidence.has(finding.occurrenceKey))
    ),
  };
}

/** True when a report must show the class as one that waits for a decision. */
export function isReported({ ranked, visibility }: ProposalCandidate): boolean {
  switch (visibility.status) {
    case 'proposed':
      return ranked.reportable;
    case 'returned':
    case 'shown-again':
      return true;
    case 'accepted':
    case 'hidden':
      return false;
  }
}

function toReportFinding(finding: ClassFinding, getPlan: PlanLookup): ReportFinding {
  return {
    id: finding.id,
    occurrenceKey: finding.occurrenceKey,
    url: finding.url,
    prUrl: finding.prUrl,
    prNumber: finding.prNumber,
    planId: finding.planUuid === null ? null : (getPlan(finding.planUuid)?.plan_id ?? null),
    path: finding.path,
    line: finding.line,
    reviewer: finding.reviewer,
    origin: finding.origin,
    outcome: finding.outcome,
    outcomeReason: finding.outcomeReason,
    text: finding.text,
    createdAt: finding.createdAt,
    repeatOfFindingId: finding.repeatOfFindingId,
  };
}

export function buildReportClass(
  { row, ranked, visibility, findings, allFindings }: ProposalCandidate,
  proposal: CorrectProposal | null,
  noProposalReason: string | null,
  getPlan: PlanLookup
): ReportClass {
  const main = spreadByPr(findings);
  const mainIds = new Set(main.map((finding) => finding.id));
  const repeats = findings.filter((finding) => !mainIds.has(finding.id));
  const example = allFindings.find((finding) => finding.id === proposal?.exampleFindingId);
  return {
    classId: row.id,
    title: row.title,
    description: row.description,
    kind: ranked.kind,
    status: visibility.status,
    isNew: row.first_run_id === null,
    missedByReviewBots: ranked.missedByReviewBots,
    userContext: row.user_context,
    prCount: ranked.evidence.length,
    occurrencePrCount: ranked.occurrences.length,
    incorrectPrCount: ranked.incorrectPrs.length,
    declinedPrCount: ranked.declinedPrs.length,
    score: ranked.score,
    fixSessions: ranked.fixSessions,
    decision:
      row.state === 'proposed'
        ? null
        : {
            state: row.state,
            reason: row.decision_reason,
            permanent: row.permanent === 1,
            decidedAt: row.decided_at,
            completedAt: row.completed_at,
            ...getLinkedPlan(row, getPlan),
          },
    newEvidence: visibility.newEvidence,
    findings: [...main, ...repeats].map((finding) => toReportFinding(finding, getPlan)),
    proposal,
    example: example ? toReportFinding(example, getPlan) : null,
    noProposalReason: proposal ? null : noProposalReason,
  };
}

/**
 * The classes that the user did not see before, as text such as `2 new, 1 returned`. Returns null
 * when there is none.
 *
 * A returned or shown-again class stays in each report until the user decides on it. It counts only
 * when the previous report does not have it in the same status after the same decision.
 */
export function describeChanges(
  report: CorrectReport,
  previous: CorrectReport | null
): string | null {
  const earlier = new Map(previous?.classes.map((item) => [item.classId, item]));
  const wasShown = ({ classId, status, decision }: ReportClass): boolean => {
    const before = earlier.get(classId);
    return (
      before?.status === status &&
      before.decision?.decidedAt === decision?.decidedAt &&
      before.decision?.completedAt === decision?.completedAt
    );
  };
  const changed = (status: ClassVisibilityStatus): number =>
    report.classes.filter((item) => !item.isNew && item.status === status && !wasShown(item))
      .length;

  const parts = [
    { count: report.newClassIds.length, text: 'new' },
    { count: changed('returned'), text: 'returned' },
    { count: changed('shown-again'), text: 'shown again' },
  ].filter((part) => part.count > 0);
  return parts.length === 0 ? null : parts.map((part) => `${part.count} ${part.text}`).join(', ');
}

export function buildAcceptedClass(row: CorrectClassRow, getPlan: PlanLookup): AcceptedClass {
  return {
    classId: row.id,
    title: row.title,
    ...getLinkedPlan(row, getPlan),
  };
}

// ---------------------------------------------------------------------------
// Markdown

function count(value: number, singular: string, plural: string = `${singular}s`): string {
  return `${value} ${value === 1 ? singular : plural}`;
}

function formatDate(value: string): string {
  return value.slice(0, 10);
}

/** A link to the comment, or to the PR when the comment has no link. */
function formatSourceLink(finding: ReportFinding): string {
  const label =
    finding.prNumber !== null
      ? `PR #${finding.prNumber}`
      : finding.planId !== null
        ? `Plan ${finding.planId}`
        : 'Source';
  return formatMarkdownLink(label, finding.url ?? finding.prUrl);
}

export function formatSource(finding: ReportFinding): string {
  const location = [finding.path, finding.line].filter((part) => part !== null).join(':');
  const reason = finding.outcomeReason ? `: ${escapeMarkdown(finding.outcomeReason)}` : '';
  const repeat = finding.repeatOfFindingId === null ? '' : ' (repeat in a stack)';
  return `${formatSourceLink(finding)}${location ? ` ${escapeMarkdown(location)}` : ''}, ${finding.outcome}${repeat}${reason}`;
}

function formatSources(
  title: string,
  findings: readonly ReportFinding[],
  classId: number,
  limit: number
): string | null {
  if (findings.length === 0) {
    return null;
  }
  const lines = findings.slice(0, limit).map((finding) => `- ${formatSource(finding)}`);
  if (findings.length > limit) {
    lines.push(
      `- ${findings.length - limit} more. Use \`tim correct show ${classId}\` to see all of them.`
    );
  }
  return `**${title}:**\n\n${lines.join('\n')}`;
}

function formatAllSources(item: ReportClass, limit: number): Array<string | null> {
  const sources = (title: string, findings: readonly ReportFinding[]): string | null =>
    formatSources(title, findings, item.classId, limit);
  // A report shows only the findings that count. `show` has no limit, and shows the others also.
  const others =
    limit === Infinity ? item.findings.filter((finding) => !isEvidence(finding, item.kind)) : [];
  const evidence = item.findings.filter((finding) => isEvidence(finding, item.kind));
  if (item.kind === 'needs-decision') {
    return [
      sources(
        'Fixed, or not declined',
        evidence.filter((finding) => finding.outcome !== 'declined')
      ),
      sources(
        'Declined',
        evidence.filter((finding) => finding.outcome === 'declined')
      ),
      sources('Other findings', others),
    ];
  }
  return [
    sources(item.kind === 'review-rule' ? 'Incorrect findings' : 'Sources', evidence),
    sources('Other findings', others),
  ];
}

export function formatProposal(item: ReportClass): string[] {
  const { proposal } = item;
  if (!proposal) {
    return [formatMarkdownField('No proposal', item.noProposalReason ?? 'No run made one.')];
  }
  const exampleLine = item.example ? `**Past example:** ${formatSource(item.example)}` : null;
  if (proposal.type === 'review-rule') {
    return [
      `**Proposed change to the reviewer instructions:** ${escapeMarkdown(proposal.file)}`,
      formatMarkdownField('Reason', proposal.reason),
      proposal.existingRule && formatMarkdownField('Existing rule', proposal.existingRule),
      formatMarkdownField('Change', proposal.change),
      exampleLine,
    ].filter((part) => part !== null);
  }
  const whyNotHigher = PREVENTION_LEVELS.flatMap((level) => {
    const reason = proposal.whyNotHigher[level];
    return reason ? [`- ${level}: ${escapeMarkdown(reason)}`] : [];
  });
  const { reviewerInstruction } = proposal;
  return [
    `**Proposed prevention:** ${proposal.level}`,
    formatMarkdownField('Reason', proposal.reason),
    whyNotHigher.length > 0 ? `**Why not a stronger level:**\n\n${whyNotHigher.join('\n')}` : null,
    formatMarkdownField('Change', proposal.change),
    proposal.errorMessage && formatMarkdownField('Error message', proposal.errorMessage),
    proposal.existingCheck && formatMarkdownField('Existing check', proposal.existingCheck),
    `**Current violations:** approximately ${proposal.currentViolations}`,
    proposal.baseline && formatMarkdownField('Baseline', proposal.baseline),
    reviewerInstruction &&
      formatMarkdownField(
        'Reviewer instruction',
        `${reviewerInstruction.file}: ${reviewerInstruction.change}`
      ),
    exampleLine,
    proposal.scopeQuestion && formatMarkdownField('Question for you', proposal.scopeQuestion),
  ].filter((part) => part !== null);
}

function formatDecision(item: ReportClass): string | null {
  const { decision } = item;
  if (!decision) {
    return null;
  }
  const reason = decision.reason ? `: ${escapeMarkdown(decision.reason)}` : '.';
  const evidenceLinks = item.newEvidence
    .slice(0, MAX_SOURCES)
    .map((occurrenceKey) => formatEvidenceLink(item, occurrenceKey));
  if (item.newEvidence.length > MAX_SOURCES) {
    evidenceLinks.push(`and ${item.newEvidence.length - MAX_SOURCES} more`);
  }
  const newEvidence =
    evidenceLinks.length > 0
      ? `\n\n**New evidence on ${count(item.newEvidence.length, 'PR')} after that:** ${evidenceLinks.join(', ')}`
      : '';
  if (decision.state === 'completed') {
    const plan = decision.planId === null ? '' : ` by plan ${decision.planId}`;
    const date = decision.completedAt === null ? '' : ` on ${formatDate(decision.completedAt)}`;
    return `**Check added**${plan}${date}.${newEvidence}`;
  }
  if (decision.state === 'accepted') {
    return `**Accepted** (${formatLinkedPlan(decision)})${reason}`;
  }
  const date = decision.decidedAt === null ? '' : ` on ${formatDate(decision.decidedAt)}`;
  return `**Rejected${decision.permanent ? ' permanently' : ' before'}**${date}${reason}${newEvidence}`;
}

function formatEvidenceLink(item: ReportClass, occurrenceKey: string): string {
  const finding = item.findings.find((candidate) => candidate.occurrenceKey === occurrenceKey);
  return finding ? formatSourceLink(finding) : escapeMarkdown(occurrenceKey);
}

/** Show one class. Without `showAll`, long lists of sources are cut. */
export function renderClass(
  item: ReportClass,
  options: { headingLevel?: number; showAll?: boolean } = {}
): string {
  const marks = [
    item.isNew && 'new',
    item.status === 'returned' && 'returned',
    item.status === 'shown-again' && 'rejected before',
    item.missedByReviewBots && 'missed by the review bots',
  ].filter((mark) => mark !== false);
  const facts = [
    `Class ${item.classId}`,
    count(item.prCount, 'PR'),
    item.kind !== 'review-rule' && item.incorrectPrCount > 0
      ? `incorrect in ${item.incorrectPrCount}`
      : null,
    item.kind !== 'review-rule' && item.declinedPrCount > 0
      ? `declined in ${item.declinedPrCount}`
      : null,
    `score ${item.score}`,
    `${count(item.fixSessions, 'fix session')} on these PRs`,
    marks.length > 0 ? `**${marks.join(', ')}**` : null,
  ];
  return [
    `${'#'.repeat(options.headingLevel ?? 3)} ${escapeMarkdown(item.title)}`,
    facts.filter((fact) => fact !== null).join(' · '),
    item.description && escapeMarkdown(item.description),
    formatDecision(item),
    item.userContext && formatMarkdownField('Your context', item.userContext),
    ...formatAllSources(item, options.showAll ? Infinity : MAX_SOURCES),
    ...formatProposal(item),
  ]
    .filter(Boolean)
    .join('\n\n');
}

const KIND_SECTIONS: ReadonlyArray<{ kind: CorrectClassKind; title: string; intro: string }> = [
  {
    kind: 'mistake',
    title: 'Mistakes',
    intro: 'The same mistake occurs in different PRs.',
  },
  {
    kind: 'needs-decision',
    title: 'Classes that need a decision',
    intro:
      'The finding was declined in some places, so the rule can matter in some places and not in others.',
  },
  {
    kind: 'review-rule',
    title: 'Review rules',
    intro: 'Reviewers report these repeatedly, but most of the findings are incorrect.',
  },
];

export function renderReport(report: CorrectReport): string {
  const parts = [
    `# Repeated review findings: ${escapeMarkdown(report.repository)}`,
    `Run ${report.runId}, ${formatDate(report.createdAt)}. ${count(report.findingCount, 'finding')} from ${formatDate(report.since)} to ${formatDate(report.until ?? report.createdAt)}. PR authors: ${report.authors.map(escapeMarkdown).join(', ')}.`,
  ];
  if (report.unlabeledCount > 0) {
    const verb = report.unlabeledCount === 1 ? 'has' : 'have';
    parts.push(
      `**${count(report.unlabeledCount, 'finding')} ${verb} no label**, so this report does not include them. The next run tries them again.`
    );
  }
  parts.push(...report.notes.map((note) => `**Note:** ${escapeMarkdown(note)}`));

  const addSection = (title: string, intro: string, classes: readonly ReportClass[]): void => {
    if (classes.length > 0) {
      parts.push(`## ${title}`, intro, ...classes.map((item) => renderClass(item)));
    }
  };
  addSection(
    'Returned',
    'These mistakes occurred again after a check was added. A PR can come from a branch that started before the check, so look at the links.',
    report.classes.filter((item) => item.status === 'returned')
  );
  for (const { kind, title, intro } of KIND_SECTIONS) {
    addSection(
      title,
      intro,
      report.classes.filter((item) => item.kind === kind && item.status !== 'returned')
    );
  }
  if (report.classes.length === 0) {
    parts.push('No class waits for a decision. No open mistake has evidence from two or more PRs.');
  }
  if (report.accepted.length > 0) {
    parts.push(
      '## Accepted',
      report.accepted
        .map(
          (item) =>
            `- Class ${item.classId}: ${escapeMarkdown(item.title)} (${formatLinkedPlan(item)})`
        )
        .join('\n')
    );
  }
  return `${parts.join('\n\n')}\n`;
}
