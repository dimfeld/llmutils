import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import {
  getCorrectSetting,
  getDefaultSince,
  startCorrectReviewChat,
  startCorrectRunForProject,
  type StartCorrectReviewResult,
  type StartCorrectRunResult,
} from '$lib/server/correct.js';
import { getServerContext } from '$lib/server/init.js';
import { CORRECT_SETTING_KEY } from '$tim/correct/settings.js';
import {
  getCorrectRun,
  getLatestCorrectReportRun,
  getLatestCorrectRun,
  type CorrectRunRow,
} from '$tim/db/correct.js';
import { getProjectById } from '$tim/db/project.js';
import { getProjectSettingWithMetadata } from '$tim/db/project_settings.js';

const projectTargetSchema = z.object({
  projectId: z.number().int().positive(),
});

export interface CorrectRunSummary {
  id: number;
  status: CorrectRunRow['status'];
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
  error: string | null;
}

export interface CorrectOverview {
  refreshIntervalDays: number | null;
  settingRevision: number;
  latestRun: CorrectRunSummary | null;
  /** The latest run with a report. A newer run can be active, or can have failed. */
  reportRun: CorrectRunSummary | null;
}

function toRunSummary(run: CorrectRunRow | null): CorrectRunSummary | null {
  return (
    run && {
      id: run.id,
      status: run.status,
      startedAt: run.started_at,
      finishedAt: run.finished_at,
      summary: run.summary,
      error: run.error,
    }
  );
}

async function requireProject(
  projectId: number
): Promise<Awaited<ReturnType<typeof getServerContext>>['db']> {
  const { db } = await getServerContext();
  if (!getProjectById(db, projectId)) {
    error(404, 'Project not found');
  }
  return db;
}

/** The state of the runs. The page polls it, so the report text has its own query. */
export const getCorrectOverview = query(
  projectTargetSchema,
  async ({ projectId }): Promise<CorrectOverview> => {
    const db = await requireProject(projectId);
    return {
      refreshIntervalDays: getCorrectSetting(db, projectId).refreshIntervalDays ?? null,
      settingRevision:
        getProjectSettingWithMetadata(db, projectId, CORRECT_SETTING_KEY)?.revision ?? 0,
      latestRun: toRunSummary(getLatestCorrectRun(db, projectId)),
      reportRun: toRunSummary(getLatestCorrectReportRun(db, projectId)),
    };
  }
);

/** The Markdown report of a run. A stored report does not change. */
export const getCorrectReport = query(
  projectTargetSchema.extend({ runId: z.number().int().positive() }),
  async ({ projectId, runId }): Promise<string> => {
    const db = await requireProject(projectId);
    const run = getCorrectRun(db, runId);
    if (run?.project_id !== projectId || run.report === null) {
      error(404, 'Report not found');
    }
    return run.report;
  }
);

export const runCorrect = command(
  projectTargetSchema,
  async ({ projectId }): Promise<StartCorrectRunResult> => {
    const db = await requireProject(projectId);
    try {
      return await startCorrectRunForProject(db, projectId, {
        reason: 'manual',
        since: getDefaultSince(),
      });
    } catch (err) {
      error(500, err instanceof Error ? err.message : String(err));
    }
  }
);

/** Start a chat about the latest report. The server builds the prompt. */
export const startCorrectReview = command(
  projectTargetSchema.extend({
    executor: z.enum(['claude', 'codex', 'claude-code', 'codex-cli']),
    model: z.string().min(1).optional(),
  }),
  async ({ projectId, executor, model }): Promise<StartCorrectReviewResult> => {
    const db = await requireProject(projectId);
    try {
      return await startCorrectReviewChat(db, projectId, { executor, model });
    } catch (err) {
      error(500, err instanceof Error ? err.message : String(err));
    }
  }
);
