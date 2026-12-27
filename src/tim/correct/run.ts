import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';

import { parseOwnerRepoFromRepositoryId } from '../../common/github/pull_requests.js';
import { warn } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import {
  completeCorrectRun,
  getLatestCorrectReportRun,
  upsertCorrectFindings,
  type CorrectRunRow,
} from '../db/correct.js';
import { getPlanByUuid } from '../db/plan.js';
import { getProjectById } from '../db/project.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { getPrimaryWorkspacePath } from '../db/workspace.js';
import { resolveSmallTaskExecutor } from '../small_task_executor.js';
import {
  clusterFindings,
  labelFindings,
  loadProjectClasses,
  rankProjectClasses,
  type ProjectClass,
} from './analyze.js';
import { completeFinishedClasses } from './decisions.js';
import { collectFindings } from './findings.js';
import {
  createRepositoryModel,
  createTextModel,
  resolveCorrectExecutor,
  type ModelFunction,
} from './model.js';
import {
  createProposals,
  getCurrentProposal,
  getReviewerInstructionFiles,
  type ProposalCandidate,
  type ProposalResults,
  type ProposalWorkspace,
} from './propose.js';
import type { TimeRange } from './rank.js';
import {
  buildAcceptedClass,
  buildReportClass,
  describeChanges,
  isReported,
  prepareClass,
  renderReport,
  type CorrectReport,
  type PlanLookup,
} from './report.js';

export interface CorrectModels {
  label: ModelFunction;
  cluster: ModelFunction;
  /** A model that can read the repository in `workspacePath`, with the config of that workspace. */
  propose: (workspacePath: string, workspaceConfig: TimConfig) => ModelFunction;
}

export function createCorrectModels(config: TimConfig, baseDir: string): CorrectModels {
  const selection = resolveCorrectExecutor(config);
  return {
    label: createTextModel(
      resolveSmallTaskExecutor(config),
      config,
      baseDir,
      'Label review findings'
    ),
    cluster: createTextModel(selection, config, baseDir, 'Group review findings'),
    propose: (workspacePath, workspaceConfig) =>
      createRepositoryModel(selection, workspaceConfig, workspacePath, 'Propose a prevention'),
  };
}

export interface CorrectRunInput {
  run: CorrectRunRow;
  authors: string[];
  /** The maximum number of new proposals. */
  limit: number;
  models: CorrectModels;
  /** The value of the global `--config` option. */
  configPath?: string;
}

export interface CorrectRunResult {
  report: CorrectReport;
  markdown: string;
  /** False when the run had already ended, for example because it was marked as interrupted. */
  isStored: boolean;
  /** The news of a scheduled run for the user. Null when the user must not be told. */
  notice: string | null;
}

export function createPlanLookup(db: Database): PlanLookup {
  return (planUuid) => getPlanByUuid(db, planUuid);
}

/** Load the classes of a project, most important first. */
export function loadPreparedClasses(
  db: Database,
  projectId: number,
  authors: readonly string[],
  range: TimeRange,
  options: { useReportedKind?: boolean } = {}
): ProposalCandidate[] {
  const classes = new Map<number, ProjectClass>(
    loadProjectClasses(db, projectId, authors).map((item) => [item.row.id, item])
  );
  return rankProjectClasses(db, [...classes.values()], range, options).map((ranked) =>
    prepareClass(classes.get(ranked.classId)!, ranked)
  );
}

/** Returns a text with the problem when the proposals cannot be made. */
async function openProposalWorkspace(
  db: Database,
  { run, models, configPath }: CorrectRunInput
): Promise<ProposalWorkspace | string> {
  const workspacePath = getPrimaryWorkspacePath(db, run.project_id);
  if (workspacePath === null) {
    return 'The project has no primary workspace, so the run could not make proposals.';
  }
  try {
    await fs.access(workspacePath);
    const config = await loadEffectiveConfig(configPath, { cwd: workspacePath, quiet: true });
    return {
      path: workspacePath,
      instructionFiles: await getReviewerInstructionFiles(config, workspacePath),
      runModel: models.propose(workspacePath, config),
    };
  } catch (err) {
    return `The run could not make proposals in the primary workspace ${workspacePath}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function formatWaiting(report: CorrectReport): string {
  const total = report.classes.length;
  return `${total} ${total === 1 ? 'class waits' : 'classes wait'} for a decision`;
}

function formatSummary(report: CorrectReport): string {
  return `${formatWaiting(report)}: ${report.newClassIds.length} new, ${report.returnedClassIds.length} returned.`;
}

/** Only a scheduled run tells the user. The user who starts a run sees its result. */
function getNotice(db: Database, run: CorrectRunRow, report: CorrectReport): string | null {
  if (run.reason !== 'interval') {
    return null;
  }
  const previous = getLatestCorrectReportRun(db, run.project_id);
  const changes = describeChanges(
    report,
    previous?.report_data ? (JSON.parse(previous.report_data) as CorrectReport) : null
  );
  return changes && `Repeated review mistakes: ${changes}`;
}

/** Do all steps of a run, and store the report on the run. */
export async function executeCorrectRun(
  db: Database,
  input: CorrectRunInput
): Promise<CorrectRunResult> {
  const { run, authors, limit, models } = input;
  const projectId = run.project_id;
  const project = getProjectById(db, projectId);
  if (!project) {
    throw new Error(`Project ${projectId} not found`);
  }
  const scope = {
    since: new Date(run.since),
    until: run.until === null ? null : new Date(run.until),
    authors,
  };

  await completeFinishedClasses(db, projectId);
  const findings = collectFindings(db, projectId, { ...scope, until: scope.until ?? undefined });
  await retryOnSqliteBusy(() => upsertCorrectFindings(db, projectId, findings), {
    label: 'store review findings',
  });
  const labels = await labelFindings(db, projectId, scope, models.label);
  await clusterFindings(db, projectId, scope, models.cluster);

  const classes = loadPreparedClasses(db, projectId, authors, scope);
  const reported = classes.filter(isReported);
  const current = new Map(reported.map((item) => [item.row.id, getCurrentProposal(item)]));
  const withoutProposal = reported.filter((item) => !current.get(item.row.id));
  const selected = withoutProposal.slice(0, limit);

  const notes: string[] = [];
  let results: ProposalResults = { created: new Map(), failed: new Map() };
  if (selected.length > 0) {
    const workspace = await openProposalWorkspace(db, input);
    if (typeof workspace === 'string') {
      warn(workspace);
      notes.push(workspace);
      results.failed = new Map(
        selected.map((item) => [item.row.id, 'See the note at the start of the report.'])
      );
    } else {
      results = await createProposals(db, selected, workspace);
    }
  }

  const getPlan = createPlanLookup(db);
  const ownerRepo = parseOwnerRepoFromRepositoryId(project.repository_id);
  const report: CorrectReport = {
    runId: run.id,
    projectId,
    repository: ownerRepo ? `${ownerRepo.owner}/${ownerRepo.repo}` : project.repository_id,
    createdAt: new Date().toISOString(),
    since: run.since,
    until: run.until,
    authors,
    findingCount: labels.reused + labels.labeled + labels.unlabeled,
    unlabeledCount: labels.unlabeled,
    notes,
    newClassIds: reported
      .filter((item) => item.row.first_run_id === null)
      .map((item) => item.row.id),
    returnedClassIds: reported
      .filter((item) => item.visibility.status === 'returned')
      .map((item) => item.row.id),
    classes: reported.map((item) => {
      const classId = item.row.id;
      return buildReportClass(
        item,
        current.get(classId) ?? results.created.get(classId) ?? null,
        results.failed.get(classId) ??
          `The run makes at most ${limit} new proposals (--limit). The next run continues with this class.`,
        getPlan
      );
    }),
    accepted: classes
      .filter((item) => item.visibility.status === 'accepted')
      .map((item) => buildAcceptedClass(item.row, getPlan)),
  };
  const markdown = renderReport(report);
  const notice = getNotice(db, run, report);
  const isStored = await retryOnSqliteBusy(
    () =>
      completeCorrectRun(db, run.id, {
        summary: formatSummary(report),
        report: markdown,
        reportData: report,
        classes: report.classes,
        proposalCount: results.created.size,
        ...(notice && {
          inboxItem: {
            kind: 'correct_report',
            projectId,
            repo: report.repository,
            prTitle: notice,
            summary: formatWaiting(report),
          },
        }),
      }),
    { label: `complete correct run ${run.id}` }
  );
  return { report, markdown, isStored, notice: isStored ? notice : null };
}
