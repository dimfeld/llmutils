import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';

import { isTunnelActive } from '../../logging/tunnel_client.js';
import { log } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { upsertInboxItem } from '../db/inbox_item.js';
import { recordPrEvent } from '../db/project_event.js';
import { reconcileDeadJobs } from '../db/job.js';
import { isProcessAlive } from '../db/workspace_lock.js';
import {
  finishShepherdBotRun,
  getShepherdBotRun,
  heartbeatShepherdBotRun,
  insertShepherdBotAction,
  insertShepherdBotTrigger,
  listShepherdBotTriggersForRun,
  type ShepherdBotRunRow,
} from '../db/shepherd_bot.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import {
  buildShepherdBotPrompt,
  loadShepherdBotContext,
  parseShepherdBotOutput,
  withCurrentProof,
  type ShepherdBotContext,
  type ShepherdBotOutput,
  type ShepherdBotStackEntry,
} from '../shepherd_bot/prompt.js';
import {
  getShepherdBotStatePaths,
  readShepherdBotState,
  resolveShepherdBotSettings,
  writeShepherdBotState,
} from '../shepherd_bot/settings.js';

const HEARTBEAT_INTERVAL_MS = 30_000;

export interface ShepherdBotGlobalOptions {
  config?: string;
}

function findWatchedPr(
  context: ShepherdBotContext,
  prNumber: number
): ShepherdBotStackEntry | null {
  for (const group of context.stacks) {
    const entry = group.find((candidate) => candidate.pr.status.pr_number === prNumber);
    if (entry) {
      return entry;
    }
  }
  return null;
}

/**
 * Save the bot's state, record the actions that it asked for, and mark the run completed.
 * Fix sessions are only recorded as `requested` here; the web server checks the guardrails
 * and starts them.
 *
 * The database writes and the run completion are one transaction, so a run never records
 * its actions and then fails. Another tim process can hold the write lock for longer than
 * busy_timeout, so the transaction is retried on SQLITE_BUSY.
 *
 * Returns false when the run had already finished, for example because it was marked stale.
 */
export async function applyShepherdBotOutput(
  db: Database,
  run: Pick<ShepherdBotRunRow, 'id' | 'project_id'>,
  context: ShepherdBotContext,
  output: ShepherdBotOutput,
  now: Date = new Date()
): Promise<boolean> {
  await writeShepherdBotState(run.project_id, {
    markdown: output.stateMarkdown,
    json: output.stateJson,
  });

  return retryOnSqliteBusy(
    () =>
      db
        .transaction((): boolean => {
          if (!finishShepherdBotRun(db, run.id, 'completed', { summary: output.summary })) {
            return false;
          }
          recordShepherdBotActions(db, run, context, output, now);
          return true;
        })
        .immediate(),
    { label: `complete shepherd bot run ${run.id}` }
  );
}

function recordShepherdBotActions(
  db: Database,
  run: Pick<ShepherdBotRunRow, 'id' | 'project_id'>,
  context: ShepherdBotContext,
  output: ShepherdBotOutput,
  now: Date
): void {
  let recheckScheduled = false;
  for (const action of output.actions) {
    if (action.type === 'recheck') {
      // One recheck is enough. A trigger or a session end wakes the bot anyway.
      if (recheckScheduled) {
        continue;
      }
      recheckScheduled = true;
      insertShepherdBotTrigger(db, {
        projectId: run.project_id,
        kind: 'recheck',
        details: { reason: action.reason },
        dueAt: new Date(now.getTime() + action.afterMinutes * 60_000),
      });
      insertShepherdBotAction(db, {
        projectId: run.project_id,
        runId: run.id,
        kind: 'recheck',
        reason: action.reason,
        status: 'done',
        result: `in ${action.afterMinutes} minutes`,
      });
      continue;
    }

    const entry = findWatchedPr(context, action.pr);
    const target = entry?.pr.status;
    const common = {
      projectId: run.project_id,
      runId: run.id,
      kind: action.type,
      prStatusId: target?.id ?? null,
      prUrl: target?.pr_url ?? null,
      prNumber: action.pr,
      headSha: target?.head_sha ?? null,
      reason: action.type === 'notify' ? action.message : action.reason,
    } as const;

    if (!entry || !target || !entry.botEnabled) {
      insertShepherdBotAction(db, {
        ...common,
        status: 'rejected',
        result: 'The PR is not an open PR that the bot watches',
      });
      continue;
    }

    if (action.type === 'notify') {
      upsertInboxItem(db, {
        projectId: run.project_id,
        kind: 'shepherd_bot',
        prUrl: target.pr_url,
        prNumber: target.pr_number,
        repo: `${target.owner}/${target.repo}`,
        prTitle: target.title,
        actor: 'tim',
        summary: action.message,
      });
      recordPrEvent(
        db,
        {
          projectId: run.project_id,
          prUrl: target.pr_url,
          prNumber: target.pr_number,
          repo: `${target.owner}/${target.repo}`,
          title: target.title,
        },
        {
          // The same notification about the same commit is one event.
          key: `shepherd_bot:${target.head_sha}:${createHash('sha256').update(action.message).digest('hex').slice(0, 16)}`,
          category: 'inboxItems',
          status: `Shepherd bot: ${action.message}`,
        }
      );
      insertShepherdBotAction(db, { ...common, status: 'done' });
      continue;
    }

    insertShepherdBotAction(db, { ...common, status: 'requested' });
  }
}

export async function handleShepherdBotRunCommand(
  runIdArg: string,
  globalOpts: ShepherdBotGlobalOptions
): Promise<void> {
  const runId = Number(runIdArg);
  if (!Number.isInteger(runId) || runId <= 0) {
    throw new Error(`Invalid shepherd bot run ID: ${runIdArg}`);
  }

  const db = getDatabase();
  const run = getShepherdBotRun(db, runId);
  if (!run) {
    throw new Error(`Shepherd bot run ${runId} not found`);
  }
  if (run.status !== 'running') {
    throw new Error(`Shepherd bot run ${runId} is already ${run.status}`);
  }

  heartbeatShepherdBotRun(db, runId, process.pid);
  const heartbeat = setInterval(() => {
    try {
      heartbeatShepherdBotRun(db, runId);
    } catch (err) {
      console.warn(`[shepherd_bot] Heartbeat failed for run ${runId}`, err);
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  try {
    const config = await loadEffectiveConfig(globalOpts.config);
    const settings = resolveShepherdBotSettings(config);

    await runWithHeadlessAdapterIfEnabled({
      enabled: !isTunnelActive(),
      command: 'shepherd-bot',
      interactive: false,
      callback: async () => {
        const triggers = listShepherdBotTriggersForRun(db, runId);
        // A crashed session leaves its job as `running`. Correct that before the bot reads it.
        reconcileDeadJobs(db, { isProcessAlive });
        const context = await withCurrentProof(
          db,
          loadShepherdBotContext(db, run.project_id, triggers, new Date(), {
            ignoredCheckPatterns: config.ciFix?.ignoredChecks ?? [],
          })
        );
        const state = await readShepherdBotState(run.project_id);
        const prompt = buildShepherdBotPrompt(
          context,
          state,
          getShepherdBotStatePaths(run.project_id)
        );

        const baseDir = process.cwd();
        const executor = buildExecutorAndLog(
          settings.executor,
          {
            baseDir,
            model: settings.model,
            noninteractive: true,
            timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(config, baseDir),
          },
          config
        );
        const result = await executor.execute(prompt, {
          planId: `shepherd-bot-${runId}`,
          planTitle: 'PR shepherd bot',
          captureOutput: 'result',
          executionMode: 'bare',
        });
        const text = typeof result === 'string' ? result : (result?.content ?? '');
        const output = parseShepherdBotOutput(text);

        const finished = await applyShepherdBotOutput(db, run, context, output);
        if (finished) {
          log(`Shepherd bot run ${runId}: ${output.summary}`);
        } else {
          log(
            `Shepherd bot run ${runId} had already finished; its actions were not recorded: ${output.summary}`
          );
        }
      },
    });
  } catch (err) {
    try {
      await retryOnSqliteBusy(
        () =>
          finishShepherdBotRun(db, runId, 'failed', {
            error: err instanceof Error ? err.message : String(err),
          }),
        { label: `fail shepherd bot run ${runId}` }
      );
    } catch (finishErr) {
      // Keep the original error. The web server marks a run with no heartbeat as interrupted.
      console.warn(`[shepherd_bot] Could not mark run ${runId} as failed`, finishErr);
    }
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}
