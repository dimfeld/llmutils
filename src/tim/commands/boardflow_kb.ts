import type { Database } from 'bun:sqlite';
import { BoardflowApi } from '../../common/boardflow/api.js';
import { getBoardflowCredentials } from '../../common/boardflow/credentials.js';
import { CleanupRegistry } from '../../common/cleanup_registry.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { log, warn } from '../../logging.js';
import {
  resolveBoardflowDelegationProjectId,
  resolveBoardflowKbSettings,
} from '../boardflow_inbox/settings.js';
import { loadEffectiveConfig } from '../configLoader.js';
import {
  completeBoardflowKbRun,
  failBoardflowKbRun,
  getBoardflowKbRun,
  heartbeatBoardflowKbRun,
  startManualBoardflowKbRun,
  type BoardflowKbRunRow,
} from '../db/boardflow_kb_run.js';
import { getDatabase } from '../db/database.js';
import { getPrimaryWorkspacePath } from '../db/workspace.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import { touchWorkspaceInfo } from '../workspace/workspace_info.js';
import { setupTrunkWorkspace } from '../workspace/workspace_setup.js';

const HEARTBEAT_INTERVAL_MS = 30_000;

export interface BoardflowKbGlobalOptions {
  config?: string;
}

/** Fetch the current queue and start one run from the CLI. */
export async function handleBoardflowKbRunPendingCommand(
  globalOpts: BoardflowKbGlobalOptions
): Promise<void> {
  const db = getDatabase();
  const config = await loadEffectiveConfig(globalOpts.config);
  const projectId = resolveBoardflowDelegationProjectId(db, config);
  if (projectId === null) {
    throw new Error('Set boardflowDelegation.project or boardflowInbox.project to a tim project.');
  }
  const cwd = getPrimaryWorkspacePath(db, projectId);
  if (!cwd) {
    throw new Error('The project that handles the KB queue has no primary workspace.');
  }
  const credentials = await getBoardflowCredentials(projectId);
  if (!credentials) {
    throw new Error('Boardflow is not configured. Set BOARD_URL or run `board setup`.');
  }
  const api = new BoardflowApi(credentials);
  const items = await api.listPendingKbIntegrations();
  if (items.length === 0) {
    log('The Boardflow KB queue is empty.');
    return;
  }
  const prompt = await api.getKbIntegrationPrompt();
  if (!prompt.trim()) {
    throw new Error(
      'Set the KB integration prompt with `board prompt set kb_integration --body-file prompt.md`.'
    );
  }

  const run = await retryOnSqliteBusy(
    () =>
      startManualBoardflowKbRun(db, {
        projectId,
        prompt,
        itemIds: items.map((item) => item.id),
        pid: process.pid,
      }),
    { label: 'start manual Boardflow KB run' }
  );
  if (!run) {
    throw new Error('A Boardflow KB run is already active.');
  }
  const unregisterCleanup = CleanupRegistry.getInstance().register(() => {
    failBoardflowKbRun(db, run.id, 'The run was interrupted');
  });
  try {
    log(`Starting Boardflow KB run ${run.id} for ${items.length} pending items.`);
    await executeBoardflowKbRun(db, run, cwd, globalOpts.config);
  } finally {
    unregisterCleanup();
  }
}

/**
 * Run one agent for the Boardflow KB integration queue. The web server starts this command in
 * the primary workspace of the project that handles Boardflow delegations, and the agent runs in
 * an auto workspace on the trunk branch. The prompt comes from the webhook event and is complete.
 */
export async function handleBoardflowKbRunCommand(
  runIdArg: string,
  globalOpts: BoardflowKbGlobalOptions
): Promise<void> {
  const runId = Number(runIdArg);
  if (!Number.isInteger(runId) || runId <= 0) {
    throw new Error(`Invalid Boardflow KB run ID: ${runIdArg}`);
  }

  const db = getDatabase();
  const run = getBoardflowKbRun(db, runId);
  if (!run) {
    throw new Error(`Boardflow KB run ${runId} not found`);
  }
  if (run.status !== 'running') {
    throw new Error(`Boardflow KB run ${runId} is ${run.status}, not running`);
  }

  await executeBoardflowKbRun(db, run, process.cwd(), globalOpts.config);
}

async function executeBoardflowKbRun(
  db: Database,
  run: BoardflowKbRunRow,
  cwd: string,
  configPath: string | undefined
): Promise<void> {
  const runId = run.id;
  const heartbeat = setInterval(() => {
    try {
      heartbeatBoardflowKbRun(db, runId);
    } catch (err) {
      console.warn(`[boardflow_kb] Heartbeat failed for run ${runId}`, err);
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  try {
    heartbeatBoardflowKbRun(db, runId, process.pid);
    const config = await loadEffectiveConfig(configPath, { cwd });
    const settings = resolveBoardflowKbSettings(config);

    await runWithHeadlessAdapterIfEnabled({
      enabled: !isTunnelActive(),
      command: 'boardflow-kb',
      interactive: false,
      callback: async () => {
        const baseDir = await setupTrunkWorkspace(cwd, config, 'tim boardflow-kb run', {
          nonInteractive: true,
        });
        try {
          touchWorkspaceInfo(baseDir);
        } catch (err) {
          warn(`Could not update the last used time of the workspace: ${err as Error}`);
        }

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
        const result = await executor.execute(run.prompt, {
          planId: `boardflow-kb-${runId}`,
          planTitle: 'Boardflow KB integration',
          captureOutput: 'result',
          executionMode: 'bare',
        });
        if (result && typeof result === 'object' && result.success === false) {
          throw new Error(
            `The agent reported a failure: ${result.failureDetails?.problems ?? result.content}`
          );
        }
      },
    });

    const saved = await retryOnSqliteBusy(() => completeBoardflowKbRun(db, runId), {
      label: `complete Boardflow KB run ${runId}`,
    });
    log(
      saved
        ? `Boardflow KB run ${runId} finished`
        : `Boardflow KB run ${runId} was already marked as finished`
    );
  } catch (err) {
    try {
      await retryOnSqliteBusy(
        () => failBoardflowKbRun(db, runId, err instanceof Error ? err.message : String(err)),
        { label: `fail Boardflow KB run ${runId}` }
      );
    } catch (finishErr) {
      // Keep the original error. The web server marks a run whose process is gone as failed.
      console.warn(`[boardflow_kb] Could not mark run ${runId} as failed`, finishErr);
    }
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}
