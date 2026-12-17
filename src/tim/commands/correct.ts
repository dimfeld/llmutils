import type { Database } from 'bun:sqlite';
import chalk from 'chalk';

import { log, runWithLogger, warn, writeStdout } from '../../logging.js';
import { stderrLogger } from '../../logging/stderr.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import {
  collectFindings,
  resolveCorrectAuthors,
  type CorrectFinding,
} from '../correct/findings.js';
import {
  acceptClass,
  completeClass,
  completeFinishedClasses,
  findProjectCheckout,
  isProjectCheckout,
  rejectClass,
  setClassContext,
} from '../correct/decisions.js';
import { ACCEPT_AS, type AcceptAs } from '../correct/plan_template.js';
import {
  DEFAULT_PROPOSAL_LIMIT,
  getCurrentProposal,
  parseStoredProposal,
  type ProposalCandidate,
} from '../correct/propose.js';
import {
  buildReportClass,
  formatLinkedPlan,
  getLinkedPlan,
  isReported,
  renderClass,
} from '../correct/report.js';
import { CORRECT_REVIEW_TITLE, prepareCorrectReview } from '../correct/review_prompt.js';
import {
  createCorrectModels,
  createPlanLookup,
  executeCorrectRun,
  loadPreparedClasses,
  type CorrectModels,
  type CorrectRunResult,
} from '../correct/run.js';
import {
  finishCorrectRun,
  getActiveCorrectRun,
  getCorrectRun,
  getLatestCorrectReportRun,
  heartbeatCorrectRun,
  startCorrectRun,
  upsertCorrectFindings,
  type CorrectRunRow,
} from '../db/correct.js';
import { getDatabase } from '../db/database.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import { sendNotification } from '../notifications.js';
import { getDeadRunReason } from '../run_liveness.js';
import { toPlainLine } from '../utils/markdown.js';
import { resolveProjectIdOption } from '../utils/project_option.js';
import { handleChatCommand } from './chat.js';

const DEFAULT_SINCE = '30d';
const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_REASON_LENGTH = 160;

const MS_PER_UNIT: Readonly<Record<string, number>> = {
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};

export interface CorrectRunCommandOptions {
  since?: string;
  project?: string;
  author?: string[];
  collectOnly?: boolean;
  limit?: string;
  json?: boolean;
  /** A run row that the web server created. */
  runId?: string;
}

/** Parse an age such as `30d`, `2w`, or `12h`, or a date such as `2026-11-01`. */
export function parseSince(value: string, now: Date = new Date()): Date {
  const age = value.trim().match(/^(\d+)([hdw])$/);
  const since = age
    ? new Date(now.getTime() - Number(age[1]) * MS_PER_UNIT[age[2]])
    : new Date(/^\d{4}-\d{2}-\d{2}/.test(value.trim()) ? value.trim() : NaN);
  if (Number.isNaN(since.getTime())) {
    throw new Error(`Invalid --since value: ${value}. Use an age such as 30d, or a date.`);
  }
  return since;
}

function formatCounts(
  title: string,
  findings: readonly CorrectFinding[],
  getValue: (finding: CorrectFinding) => string
): string {
  const counts = [...Map.groupBy(findings, getValue)]
    .map(([value, group]) => ({ value, count: group.length }))
    .toSorted((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  return [
    chalk.bold(title),
    ...counts.map(({ value, count }) => `  ${String(count).padStart(5)}  ${value}`),
  ].join('\n');
}

function toOneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > MAX_REASON_LENGTH ? `${line.slice(0, MAX_REASON_LENGTH - 1)}…` : line;
}

/** The counts of the collected findings, and the findings that were not applied. */
export function formatFindingCounts(findings: readonly CorrectFinding[]): string {
  const prCount = new Set(findings.map((finding) => finding.occurrenceKey)).size;
  const sections = [`${findings.length} findings in ${prCount} PRs or plans`];
  if (findings.length > 0) {
    sections.push(
      formatCounts('Source', findings, (finding) => finding.source),
      formatCounts('Reviewer', findings, (finding) => finding.reviewer),
      formatCounts('Origin', findings, (finding) => finding.origin),
      formatCounts('Outcome', findings, (finding) => finding.outcome)
    );
  }
  const declined = findings.filter((finding) => finding.outcome === 'declined');
  if (declined.length > 0) {
    sections.push(
      [
        chalk.bold('Not applied'),
        ...declined.map(
          (finding) =>
            `  ${finding.url ?? finding.occurrenceKey} ${toOneLine(finding.outcomeReason ?? '(no reason)')}`
        ),
      ].join('\n')
    );
  }
  return sections.join('\n\n');
}

export interface CorrectGlobalOptions {
  config?: string;
}

async function collectOnly(options: CorrectRunCommandOptions, configPath?: string): Promise<void> {
  const since = parseSince(options.since ?? DEFAULT_SINCE);
  const config = await loadEffectiveConfig(configPath);
  const authors = resolveCorrectAuthors(options.author, config);
  const db = getDatabase();
  const projectId = await resolveProjectIdOption(db, options.project);

  const findings = collectFindings(db, projectId, { since, authors });
  const stored = await retryOnSqliteBusy(() => upsertCorrectFindings(db, projectId, findings), {
    label: 'store review findings',
  });

  log(formatFindingCounts(findings));
  log(
    `\nStored: ${stored.added} new, ${stored.changed} changed, ${stored.unchanged} unchanged. Authors: ${authors.join(', ')}. Since: ${since.toISOString()}.`
  );
}

function parseLimit(value: string | undefined): number {
  const limit = value === undefined ? DEFAULT_PROPOSAL_LIMIT : Number(value);
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`Invalid --limit value: ${value}. Use 0 or a larger whole number.`);
  }
  return limit;
}

function parseId(value: string, name: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Invalid ${name} ID: ${value}`);
  }
  return id;
}

/** A run that the web server created. The command that it starts must use this row. */
function getPreparedRun(db: Database, runIdArg: string): CorrectRunRow {
  const runId = parseId(runIdArg, 'run');
  const run = getCorrectRun(db, runId);
  if (!run) {
    throw new Error(`Run ${runId} not found`);
  }
  if (run.status !== 'running') {
    throw new Error(`Run ${runId} is already ${run.status}`);
  }
  return run;
}

function startManualRun(db: Database, projectId: number, since: Date): CorrectRunRow {
  const active = getActiveCorrectRun(db, projectId);
  const deadReason = active && getDeadRunReason(active);
  if (active && deadReason) {
    // The process was stopped before it could record the end of the run.
    warn(`Run ${active.id} stopped before it completed. It is now marked as interrupted.`);
    finishCorrectRun(db, active.id, 'interrupted', { error: deadReason });
  }
  const runId = startCorrectRun(db, { projectId, reason: 'manual', since });
  if (runId === null) {
    const current = getActiveCorrectRun(db, projectId);
    throw new Error(
      `Run ${current?.id} is already active for project ${projectId}. It started at ${current?.started_at}.`
    );
  }
  return getCorrectRun(db, runId)!;
}

async function failRun(db: Database, runId: number, err: unknown): Promise<void> {
  try {
    await retryOnSqliteBusy(
      () =>
        finishCorrectRun(db, runId, 'failed', {
          error: err instanceof Error ? err.message : String(err),
        }),
      { label: `fail correct run ${runId}` }
    );
  } catch (finishErr) {
    warn(`Could not mark run ${runId} as failed: ${finishErr as Error}`);
  }
}

/**
 * Do a full run. With `--json`, all progress goes to stderr, so that stdout has only the report
 * data. `createModels` is replaced in tests.
 */
export async function handleCorrectRunCommand(
  options: CorrectRunCommandOptions,
  globalOpts: CorrectGlobalOptions = {},
  createModels: (config: TimConfig, baseDir: string) => CorrectModels = createCorrectModels
): Promise<void> {
  if (options.collectOnly) {
    if (options.json || options.runId !== undefined) {
      throw new Error('--collect-only cannot be used with --json or --run-id');
    }
    return collectOnly(options, globalOpts.config);
  }
  const result = options.json
    ? await runWithLogger(stderrLogger, () => runAnalysis(options, globalOpts, createModels))
    : await runAnalysis(options, globalOpts, createModels);
  if (options.json) {
    writeJson(result.report);
  }
}

/** The report is already stored, so a failure here must not change the result of the run. */
async function notifyUser(config: TimConfig, result: CorrectRunResult): Promise<void> {
  if (result.notice === null) {
    return;
  }
  try {
    await sendNotification(config, {
      command: 'correct',
      event: 'correct_report',
      status: 'success',
      message: `tim correct: ${result.report.repository}: ${result.notice}`,
    });
  } catch (err) {
    warn(`Could not send the notification: ${err as Error}`);
  }
}

async function runAnalysis(
  options: CorrectRunCommandOptions,
  globalOpts: CorrectGlobalOptions,
  createModels: (config: TimConfig, baseDir: string) => CorrectModels
): Promise<CorrectRunResult> {
  const db = getDatabase();
  let run: CorrectRunRow;
  if (options.runId !== undefined) {
    run = getPreparedRun(db, options.runId);
  } else {
    // Find wrong options before there is a run.
    parseLimit(options.limit);
    const since = parseSince(options.since ?? DEFAULT_SINCE);
    resolveCorrectAuthors(options.author, await loadEffectiveConfig(globalOpts.config));
    run = startManualRun(db, await resolveProjectIdOption(db, options.project), since);
  }

  heartbeatCorrectRun(db, run.id, process.pid);
  const heartbeat = setInterval(() => {
    try {
      heartbeatCorrectRun(db, run.id);
    } catch (err) {
      warn(`Heartbeat failed for run ${run.id}: ${err as Error}`);
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  try {
    const limit = parseLimit(options.limit);
    const config = await loadEffectiveConfig(globalOpts.config);
    const authors = resolveCorrectAuthors(options.author, config);
    const result = await runWithHeadlessAdapterIfEnabled({
      enabled: !isTunnelActive(),
      command: 'correct',
      interactive: false,
      callback: async () => {
        const result = await executeCorrectRun(db, {
          run,
          authors,
          limit,
          models: createModels(config, process.cwd()),
          configPath: globalOpts.config,
        });
        log(`\n${result.markdown}`);
        if (!result.isStored) {
          warn(`Run ${run.id} had already ended, so its report was not stored.`);
        }
        return result;
      },
    });
    // After the session has ended. In the session, an open web page stops the notification command,
    // because the browser shows its own notification. But it shows none for this session.
    await notifyUser(config, result);
    return result;
  } catch (err) {
    await failRun(db, run.id, err);
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}

// ---------------------------------------------------------------------------
// Stored results

export interface CorrectReadCommandOptions {
  project?: string;
  json?: boolean;
}

function writeJson(value: unknown): void {
  writeStdout(`${JSON.stringify(value, null, 2)}\n`);
}

/** The classes of the project with the counts of all stored findings. */
async function loadAllClasses(
  options: CorrectReadCommandOptions,
  globalOpts: CorrectGlobalOptions
): Promise<{ db: Database; projectId: number; classes: ProposalCandidate[] }> {
  const config = await loadEffectiveConfig(globalOpts.config, { quiet: true });
  const authors = resolveCorrectAuthors(undefined, config);
  const db = getDatabase();
  const projectId = await resolveProjectIdOption(db, options.project);
  await completeFinishedClasses(db, projectId);
  const classes = loadPreparedClasses(
    db,
    projectId,
    authors,
    { since: new Date(0) },
    { useReportedKind: true }
  );
  return { db, projectId, classes };
}

export interface CorrectListCommandOptions extends CorrectReadCommandOptions {
  all?: boolean;
}

/** List the classes that wait for a decision, or with `--all` every class of the project. */
export async function handleCorrectListCommand(
  options: CorrectListCommandOptions,
  globalOpts: CorrectGlobalOptions = {}
): Promise<void> {
  const { db, classes } = await loadAllClasses(options, globalOpts);
  const getPlan = createPlanLookup(db);
  const items = classes
    .filter((item) => options.all || isReported(item))
    .map(({ row, ranked, visibility }) => ({
      classId: row.id,
      title: row.title,
      kind: ranked.kind,
      state: row.state,
      permanent: row.permanent === 1,
      status: visibility.status,
      prCount: ranked.evidence.length,
      score: ranked.score,
      level: row.prevention_level,
      hasProposal: row.proposal !== null,
      reason: row.decision_reason,
      ...getLinkedPlan(row, getPlan),
    }));
  if (options.json) {
    writeJson(items);
    return;
  }
  if (items.length === 0) {
    const hint = options.all
      ? 'Use tim correct run to find them.'
      : 'Use --all to see all classes.';
    writeStdout(`No class ${options.all ? 'is stored' : 'waits for a decision'}. ${hint}\n`);
    return;
  }
  const lines = items.map((item) => {
    const state =
      item.status === 'hidden'
        ? `${item.state}${item.permanent ? ' permanently' : ''}`
        : item.status;
    const facts = [
      state,
      item.kind,
      `${item.prCount} ${item.prCount === 1 ? 'PR' : 'PRs'}`,
      item.level,
      item.planUuid === null ? null : formatLinkedPlan(item),
    ].filter((fact) => fact !== null);
    const reason = item.reason ? `\n       Reason: ${toPlainLine(item.reason)}` : '';
    return `${String(item.classId).padStart(5)}  ${toPlainLine(item.title)}\n       ${facts.join(', ')}${reason}`;
  });
  writeStdout(`${lines.join('\n')}\n`);
}

async function loadClass(
  classIdArg: string,
  options: CorrectReadCommandOptions,
  globalOpts: CorrectGlobalOptions
): Promise<{ db: Database; item: ProposalCandidate }> {
  const classId = parseId(classIdArg, 'class');
  const { db, projectId, classes } = await loadAllClasses(options, globalOpts);
  const item = classes.find(({ row }) => row.id === classId);
  if (!item) {
    throw new Error(`Class ${classId} not found in project ${projectId}`);
  }
  return { db, item };
}

/** Show one class with all its findings, in any state. */
export async function handleCorrectShowCommand(
  classIdArg: string,
  options: CorrectReadCommandOptions,
  globalOpts: CorrectGlobalOptions = {}
): Promise<void> {
  const { db, item } = await loadClass(classIdArg, options, globalOpts);
  // This shows an out-of-date proposal also, because the user can still decide on it.
  const proposal = parseStoredProposal(item.row)?.proposal ?? null;
  const reportClass = buildReportClass(
    item,
    proposal,
    'No run made a proposal for this class.',
    createPlanLookup(db)
  );
  if (options.json) {
    writeJson(reportClass);
    return;
  }
  writeStdout(`${renderClass(reportClass, { headingLevel: 1, showAll: true })}\n`);
  if (proposal && isReported(item) && !getCurrentProposal(item)) {
    writeStdout('\nThis proposal is out of date. The next run can make a new one.\n');
  }
}

/** Print a stored report: the given one, or the latest one. */
export async function handleCorrectReportCommand(
  runIdArg: string | undefined,
  options: CorrectReadCommandOptions
): Promise<void> {
  const runId = runIdArg === undefined ? null : parseId(runIdArg, 'run');
  const db = getDatabase();
  const projectId = await resolveProjectIdOption(db, options.project);
  const run = runId === null ? getLatestCorrectReportRun(db, projectId) : getCorrectRun(db, runId);
  if (!run || run.project_id !== projectId) {
    throw new Error(
      runId === null
        ? `Project ${projectId} has no report. Use tim correct run to make one.`
        : `Run ${runId} not found in project ${projectId}`
    );
  }
  if (run.report === null || run.report_data === null) {
    const detail = run.error ? `: ${run.error}` : '';
    throw new Error(`Run ${run.id} has no report. Its status is ${run.status}${detail}`);
  }
  if (options.json) {
    writeJson(JSON.parse(run.report_data));
  } else {
    writeStdout(run.report);
  }
}

// ---------------------------------------------------------------------------
// Decisions

export interface CorrectDecisionCommandOptions {
  project?: string;
}

export interface CorrectAcceptCommandOptions extends CorrectDecisionCommandOptions {
  context?: string;
  as?: AcceptAs;
}

/** Accept a class, and create its plan. A second call gives the same plan. */
export async function handleCorrectAcceptCommand(
  classIdArg: string,
  options: CorrectAcceptCommandOptions,
  globalOpts: CorrectGlobalOptions = {}
): Promise<void> {
  if (options.as !== undefined && !ACCEPT_AS.includes(options.as)) {
    throw new Error(`Invalid --as value: ${options.as as string}. Use ${ACCEPT_AS.join(', ')}.`);
  }
  const { db, item } = await loadClass(classIdArg, options, globalOpts);
  const { planId, isNewPlan, wasAccepted } = await acceptClass(db, item, {
    acceptAs: options.as,
    context: options.context,
    configPath: globalOpts.config,
  });
  writeStdout(
    isNewPlan
      ? `Accepted class ${item.row.id}. Created plan ${planId}.\n`
      : `Class ${item.row.id} uses plan ${planId}, which existed before. Its text was not changed.\n`
  );
  const ignored = [
    options.context !== undefined && '--context',
    options.as !== undefined && '--as',
  ].filter((name) => name !== false);
  if (wasAccepted && ignored.length > 0) {
    writeStdout(
      `Not applied, because the class was accepted before: ${ignored.join(', ')}. Use \`tim correct context ${item.row.id} <text>\` to change the context of the class, and edit plan ${planId} to change the work.\n`
    );
  }
}

export interface CorrectRejectCommandOptions extends CorrectDecisionCommandOptions {
  reason: string;
  permanent?: boolean;
}

export async function handleCorrectRejectCommand(
  classIdArg: string,
  options: CorrectRejectCommandOptions,
  globalOpts: CorrectGlobalOptions = {}
): Promise<void> {
  const { db, item } = await loadClass(classIdArg, options, globalOpts);
  const permanent = options.permanent === true;
  await rejectClass(db, item, { reason: options.reason, permanent });
  writeStdout(
    permanent
      ? `Rejected class ${item.row.id} permanently.\n`
      : `Rejected class ${item.row.id}. It is hidden until there is new evidence from two more PRs.\n`
  );
  if (item.row.state === 'accepted') {
    const plan = getLinkedPlan(item.row, createPlanLookup(db));
    if (plan.planId !== null && plan.planStatus !== 'cancelled') {
      writeStdout(`Plan ${plan.planId} still exists. Cancel it if you do not need it.\n`);
    }
  }
}

export async function handleCorrectContextCommand(
  classIdArg: string,
  context: string,
  options: CorrectDecisionCommandOptions,
  globalOpts: CorrectGlobalOptions = {}
): Promise<void> {
  const { db, item } = await loadClass(classIdArg, options, globalOpts);
  await setClassContext(db, item, context);
  const { id, state, proposal } = item.row;
  writeStdout(`${context.trim() ? 'Stored' : 'Removed'} the context of class ${id}.\n`);
  if (state === 'accepted') {
    writeStdout('The plan of this class was not changed. Change it if it needs this context.\n');
  } else if (isReported(item) && proposal !== null) {
    const isCurrent = getCurrentProposal({
      ...item,
      row: { ...item.row, user_context: context.trim() || null },
    });
    if (!isCurrent) {
      writeStdout('Its proposal is now out of date. The next run can make a new one.\n');
    }
  }
}

export async function handleCorrectCompleteCommand(
  classIdArg: string,
  options: CorrectDecisionCommandOptions,
  globalOpts: CorrectGlobalOptions = {}
): Promise<void> {
  const { db, item } = await loadClass(classIdArg, options, globalOpts);
  await completeClass(db, item);
  writeStdout(
    `Class ${item.row.id} is completed. It is shown again if the mistake occurs in a new PR.\n`
  );
}

// ---------------------------------------------------------------------------
// Review session

/** Start a chat in which an agent goes through the classes with the user. */
export async function handleCorrectReviewCommand(
  options: CorrectDecisionCommandOptions,
  globalOpts: CorrectGlobalOptions = {},
  startChat: typeof handleChatCommand = handleChatCommand
): Promise<void> {
  const db = getDatabase();
  const projectId = await resolveProjectIdOption(db, options.project);
  const review = await prepareCorrectReview(db, projectId);
  if ('problem' in review) {
    writeStdout(`${review.problem}\n`);
    return;
  }
  // The chat uses the repository of the current directory.
  if (!(await isProjectCheckout(db, projectId, process.cwd()))) {
    process.chdir(await findProjectCheckout(db, projectId));
  }
  await startChat(
    review.prompt,
    { trunk: true, title: CORRECT_REVIEW_TITLE },
    { config: globalOpts.config }
  );
}
