import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '$lib/server/init.js';
import {
  getTriageBotSetting,
  getTriageItemDetail as getTriageItemDetailOnServer,
  prepareTriageWork,
  startTriageBotRunForProject,
  type StartTriageWorkResult,
  type TriageItemDetail,
} from '$lib/server/triage_bot.js';
import { getProjectById } from '$tim/db/project.js';
import { getProjectSettingWithMetadata } from '$tim/db/project_settings.js';
import {
  deferTriageItem as deferTriageItemInDb,
  getActiveTriageBotRun,
  getLatestTriageBotRun,
  ignoreTriageItem as ignoreTriageItemInDb,
  getTriageCandidate,
  listTriageCandidates,
  listTriageDeferredItems,
  listTriageIgnoredItems,
  undeferTriageItem as undeferTriageItemInDb,
  unignoreTriageItem as unignoreTriageItemInDb,
  type TriageBotRunRow,
  type TriageItemSource,
} from '$tim/db/triage_bot.js';
import { TRIAGE_BOT_SETTING_KEY, type TriageBotSetting } from '$tim/triage_bot/settings.js';

export type { TriageItemDetail };

const projectTargetSchema = z.object({
  projectId: z.number().int().positive(),
});

const itemTargetSchema = projectTargetSchema.extend({
  source: z.enum(['tim', 'github', 'linear', 'boardflow']),
  itemKey: z.string().min(1),
});

export interface TriageRunSummary {
  id: number;
  status: TriageBotRunRow['status'];
  reason: string | null;
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
  error: string | null;
}

export interface TriageCandidateSummary {
  source: TriageItemSource;
  itemKey: string;
  url: string | null;
  title: string;
  rank: number;
  reason: string | null;
  details: Record<string, unknown>;
}

export interface TriageIgnoredSummary {
  source: TriageItemSource;
  itemKey: string;
  url: string | null;
  title: string | null;
  note: string | null;
  createdAt: string;
}

export interface TriageDeferredSummary {
  source: TriageItemSource;
  itemKey: string;
  url: string | null;
  title: string;
  /** The bot's reason from when the item was a candidate. */
  reason: string | null;
  details: Record<string, unknown>;
  note: string | null;
  createdAt: string;
}

export interface TriageBotOverview {
  setting: TriageBotSetting;
  settingRevision: number;
  activeRun: TriageRunSummary | null;
  latestRun: TriageRunSummary | null;
  candidates: TriageCandidateSummary[];
  ignored: TriageIgnoredSummary[];
  deferred: TriageDeferredSummary[];
}

function toRunSummary(run: TriageBotRunRow): TriageRunSummary {
  return {
    id: run.id,
    status: run.status,
    reason: run.reason,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
    summary: run.summary,
    error: run.error,
  };
}

function parseDetails(value: string | null): Record<string, unknown> {
  if (!value) {
    return {};
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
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

function toHttpError(err: unknown, status = 400): never {
  error(status, err instanceof Error ? err.message : String(err));
}

export const getTriageBotOverview = query(
  projectTargetSchema,
  async ({ projectId }): Promise<TriageBotOverview> => {
    const db = await requireProject(projectId);
    const activeRun = getActiveTriageBotRun(db, projectId);
    const latestRun = getLatestTriageBotRun(db, projectId);
    return {
      setting: getTriageBotSetting(db, projectId),
      settingRevision:
        getProjectSettingWithMetadata(db, projectId, TRIAGE_BOT_SETTING_KEY)?.revision ?? 0,
      activeRun: activeRun ? toRunSummary(activeRun) : null,
      latestRun: latestRun ? toRunSummary(latestRun) : null,
      candidates: listTriageCandidates(db, projectId).map((row) => ({
        source: row.source,
        itemKey: row.item_key,
        url: row.url,
        title: row.title,
        rank: row.rank,
        reason: row.reason,
        details: parseDetails(row.details),
      })),
      ignored: listTriageIgnoredItems(db, projectId).map((row) => ({
        source: row.source,
        itemKey: row.item_key,
        url: row.url,
        title: row.title,
        note: row.note,
        createdAt: row.created_at,
      })),
      deferred: listTriageDeferredItems(db, projectId).map((row) => ({
        source: row.source,
        itemKey: row.item_key,
        url: row.url,
        title: row.title,
        reason: row.reason,
        details: parseDetails(row.details),
        note: row.note,
        createdAt: row.created_at,
      })),
    };
  }
);

export const runTriageBot = command(projectTargetSchema, async ({ projectId }) => {
  const db = await requireProject(projectId);
  try {
    return await startTriageBotRunForProject(db, projectId, 'manual');
  } catch (err) {
    toHttpError(err, 500);
  }
});

export const ignoreTriageItem = command(
  itemTargetSchema.extend({
    url: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    note: z.string().max(2000).nullable().optional(),
  }),
  async ({ projectId, source, itemKey, url, title, note }) => {
    const db = await requireProject(projectId);
    ignoreTriageItemInDb(db, {
      projectId,
      source,
      itemKey,
      url: url ?? null,
      title: title ?? null,
      note: note?.trim() || null,
    });
    void getTriageBotOverview({ projectId }).refresh();
  }
);

export const unignoreTriageItem = command(
  itemTargetSchema,
  async ({ projectId, source, itemKey }) => {
    const db = await requireProject(projectId);
    unignoreTriageItemInDb(db, projectId, source, itemKey);
    void getTriageBotOverview({ projectId }).refresh();
  }
);

/**
 * Defer an item: the bot leaves it out, and the page keeps showing it until the user starts
 * work on it, ignores it, or undefers it. The display details
 * are copied from the candidate, so the item keeps them after the next run.
 */
export const deferTriageItem = command(
  itemTargetSchema.extend({
    url: z.string().nullable().optional(),
    title: z.string().min(1),
    note: z.string().max(2000).nullable().optional(),
  }),
  async ({ projectId, source, itemKey, url, title, note }) => {
    const db = await requireProject(projectId);
    const candidate = getTriageCandidate(db, projectId, source, itemKey);
    deferTriageItemInDb(db, {
      projectId,
      source,
      itemKey,
      url: url ?? candidate?.url ?? null,
      title,
      reason: candidate?.reason ?? null,
      details: candidate ? parseDetails(candidate.details) : null,
      note: note?.trim() || null,
    });
    void getTriageBotOverview({ projectId }).refresh();
  }
);

/** Stop deferring an item, so that the bot can recommend it again. */
export const undeferTriageItem = command(
  itemTargetSchema,
  async ({ projectId, source, itemKey }) => {
    const db = await requireProject(projectId);
    undeferTriageItemInDb(db, projectId, source, itemKey);
    void getTriageBotOverview({ projectId }).refresh();
  }
);

export const getTriageItemDetail = command(
  itemTargetSchema,
  async ({ projectId, source, itemKey }): Promise<TriageItemDetail> => {
    const db = await requireProject(projectId);
    try {
      return await getTriageItemDetailOnServer(db, projectId, source, itemKey);
    } catch (err) {
      toHttpError(err);
    }
  }
);

export const prepareTriageItemWork = command(
  itemTargetSchema.extend({
    title: z.string().min(1),
    content: z.string(),
    additionalContext: z.string().optional(),
    simple: z.boolean(),
  }),
  async (input): Promise<StartTriageWorkResult> => {
    const db = await requireProject(input.projectId);
    try {
      const result = await prepareTriageWork(db, input);
      void getTriageBotOverview({ projectId: input.projectId }).refresh();
      return result;
    } catch (err) {
      toHttpError(err);
    }
  }
);
