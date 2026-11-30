import type { Database } from 'bun:sqlite';

import { parseOwnerRepoFromRepositoryId } from '../../common/github/pull_requests.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { log, warn } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { getProject, getProjectById } from '../db/project.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { getProjectSetting } from '../db/project_settings.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import {
  finishTriageBotRun,
  getTriageBotRun,
  heartbeatTriageBotRun,
  listTriageCandidates,
  listTriageIgnoredItems,
  replaceTriageCandidates,
  type TriageBotRunRow,
} from '../db/triage_bot.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import {
  buildTriageBotPrompt,
  buildTriageCandidates,
  parseTriageBotOutput,
  type TriageBotOutput,
} from '../triage_bot/prompt.js';
import {
  parseTriageBotSetting,
  resolveTriageBotExecutorSettings,
  TRIAGE_BOT_SETTING_KEY,
  TRIAGE_SOURCES,
  type TriageBotSetting,
} from '../triage_bot/settings.js';
import {
  collectTriageItems,
  type CollectedTriageItems,
  type TriageItem,
  type TriageSourceFetchers,
} from '../triage_bot/sources.js';

const HEARTBEAT_INTERVAL_MS = 30_000;

export interface TriageBotGlobalOptions {
  config?: string;
}

/**
 * Store the bot's recommendations as the project's candidate list and mark the run
 * completed, in one transaction. Returns false when the run had already finished, for
 * example because it was marked stale.
 */
export async function applyTriageBotOutput(
  db: Database,
  run: Pick<TriageBotRunRow, 'id' | 'project_id'>,
  items: readonly TriageItem[],
  output: TriageBotOutput,
  sourceErrors: readonly string[] = []
): Promise<boolean> {
  const { candidates, unknownIds } = buildTriageCandidates(output, items);
  if (unknownIds.length > 0) {
    warn(`Triage bot run ${run.id} named unknown items: ${unknownIds.join(', ')}`);
  }
  const summary =
    sourceErrors.length > 0 ? `${output.summary}\n\n${sourceErrors.join('\n')}` : output.summary;

  return retryOnSqliteBusy(
    () =>
      db
        .transaction((): boolean => {
          if (!finishTriageBotRun(db, run.id, 'completed', { summary })) {
            return false;
          }
          replaceTriageCandidates(db, run.project_id, run.id, candidates);
          return true;
        })
        .immediate(),
    { label: `complete triage bot run ${run.id}` }
  );
}

function describeRepository(db: Database, projectId: number): string {
  const project = getProjectById(db, projectId);
  if (!project) {
    throw new Error(`Project ${projectId} not found`);
  }
  const ownerRepo = parseOwnerRepoFromRepositoryId(project.repository_id);
  return ownerRepo ? `${ownerRepo.owner}/${ownerRepo.repo}` : project.repository_id;
}

export interface PreparedTriageBotPrompt {
  collected: CollectedTriageItems;
  /** Null when no items were found. A run then does not start an agent. */
  prompt: string | null;
  sourceErrors: string[];
}

/** Collect the items of the project and build the prompt, as a bot run does. */
export async function prepareTriageBotPrompt(
  db: Database,
  projectId: number,
  setting: TriageBotSetting,
  options: { now?: Date; fetchers?: TriageSourceFetchers; githubUsername?: string | null } = {}
): Promise<PreparedTriageBotPrompt> {
  const collected = await collectTriageItems(db, projectId, setting, options.fetchers, {
    githubUsername: options.githubUsername,
  });
  const sourceErrors = collected.errors.map(
    (error) => `Could not load ${error.source} items: ${error.message}`
  );
  const prompt =
    collected.items.length === 0
      ? null
      : buildTriageBotPrompt({
          repository: describeRepository(db, projectId),
          now: options.now ?? new Date(),
          setting,
          items: collected.items,
          errors: collected.errors,
          previousCandidates: listTriageCandidates(db, projectId),
          ignoredItems: listTriageIgnoredItems(db, projectId),
        });
  return { collected, prompt, sourceErrors };
}

export interface TriageBotPromptCommandOptions {
  project?: string;
}

/** Resolve the project from `--project <id>`, or else from the repository of the current directory. */
async function resolveTriageProjectId(
  db: Database,
  projectArg: string | undefined
): Promise<number> {
  if (projectArg !== undefined) {
    const projectId = Number(projectArg);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error(`Invalid project ID: ${projectArg}`);
    }
    if (!getProjectById(db, projectId)) {
      throw new Error(`Project ${projectId} not found`);
    }
    return projectId;
  }
  const repository = await getRepositoryIdentity();
  const project = getProject(db, repository.repositoryId);
  if (!project) {
    throw new Error(
      `No tim project exists for ${repository.repositoryId}. Use --project <id> to choose one.`
    );
  }
  return project.id;
}

/**
 * Print the prompt that a triage bot run would use for the project now. This fetches the
 * items from the enabled sources, but does not start an agent or change the DB.
 */
export async function handleTriageBotPromptCommand(
  options: TriageBotPromptCommandOptions,
  globalOpts: TriageBotGlobalOptions = {}
): Promise<void> {
  const db = getDatabase();
  const projectId = await resolveTriageProjectId(db, options.project);
  const config = await loadEffectiveConfig(globalOpts.config);
  const setting = parseTriageBotSetting(getProjectSetting(db, projectId, TRIAGE_BOT_SETTING_KEY));
  const { collected, prompt, sourceErrors } = await prepareTriageBotPrompt(db, projectId, setting, {
    githubUsername: config.githubUsername,
  });

  // Diagnostics go to stderr, so that stdout has only the prompt.
  const counts = TRIAGE_SOURCES.filter((source) => setting.sources[source])
    .map((source) => {
      const fetched = collected.counts[source] ?? 0;
      const kept = collected.items.filter((item) => item.source === source).length;
      return `${source}: ${kept} of ${fetched}`;
    })
    .join(', ');
  console.error(`Project ${projectId}. Items in the prompt: ${counts || 'no sources enabled'}`);
  for (const message of sourceErrors) {
    console.error(message);
  }

  if (prompt === null) {
    console.error('No items were found, so a run would not start an agent.');
    return;
  }
  process.stdout.write(prompt.endsWith('\n') ? prompt : `${prompt}\n`);
}

export async function handleTriageBotRunCommand(
  runIdArg: string,
  globalOpts: TriageBotGlobalOptions
): Promise<void> {
  const runId = Number(runIdArg);
  if (!Number.isInteger(runId) || runId <= 0) {
    throw new Error(`Invalid triage bot run ID: ${runIdArg}`);
  }

  const db = getDatabase();
  const run = getTriageBotRun(db, runId);
  if (!run) {
    throw new Error(`Triage bot run ${runId} not found`);
  }
  if (run.status !== 'running') {
    throw new Error(`Triage bot run ${runId} is already ${run.status}`);
  }

  heartbeatTriageBotRun(db, runId, process.pid);
  const heartbeat = setInterval(() => {
    try {
      heartbeatTriageBotRun(db, runId);
    } catch (err) {
      console.warn(`[triage_bot] Heartbeat failed for run ${runId}`, err);
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  try {
    const config = await loadEffectiveConfig(globalOpts.config);
    const executorSettings = resolveTriageBotExecutorSettings(config);
    const setting = parseTriageBotSetting(
      getProjectSetting(db, run.project_id, TRIAGE_BOT_SETTING_KEY)
    );

    await runWithHeadlessAdapterIfEnabled({
      enabled: !isTunnelActive(),
      command: 'triage-bot',
      interactive: false,
      callback: async () => {
        const { collected, prompt, sourceErrors } = await prepareTriageBotPrompt(
          db,
          run.project_id,
          setting,
          { githubUsername: config.githubUsername }
        );
        for (const message of sourceErrors) {
          warn(message);
        }

        let output: TriageBotOutput;
        if (prompt === null) {
          // Nothing to rank. Do not start an agent for an empty list.
          output = { summary: 'No open items were found.', recommendations: [] };
        } else {
          const baseDir = process.cwd();
          const executor = buildExecutorAndLog(
            executorSettings.executor,
            {
              baseDir,
              model: executorSettings.model,
              noninteractive: true,
              timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(config, baseDir),
            },
            config
          );
          const result = await executor.execute(prompt, {
            planId: `triage-bot-${runId}`,
            planTitle: 'Issue triage bot',
            captureOutput: 'result',
            executionMode: 'bare',
          });
          const text = typeof result === 'string' ? result : (result?.content ?? '');
          output = parseTriageBotOutput(text);
        }

        const finished = await applyTriageBotOutput(db, run, collected.items, output, sourceErrors);
        if (finished) {
          log(`Triage bot run ${runId}: ${output.summary}`);
        } else {
          log(`Triage bot run ${runId} had already finished; its result was not saved`);
        }
      },
    });
  } catch (err) {
    try {
      await retryOnSqliteBusy(
        () =>
          finishTriageBotRun(db, runId, 'failed', {
            error: err instanceof Error ? err.message : String(err),
          }),
        { label: `fail triage bot run ${runId}` }
      );
    } catch (finishErr) {
      console.warn(`[triage_bot] Could not mark run ${runId} as failed`, finishErr);
    }
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}
