import { isTunnelActive } from '../../logging/tunnel_client.js';
import { log, warn } from '../../logging.js';
import { resolveBoardflowKbSettings } from '../boardflow_inbox/settings.js';
import { loadEffectiveConfig } from '../configLoader.js';
import {
  completeBoardflowKbRun,
  failBoardflowKbRun,
  getBoardflowKbRun,
  heartbeatBoardflowKbRun,
} from '../db/boardflow_kb_run.js';
import { getDatabase } from '../db/database.js';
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

  heartbeatBoardflowKbRun(db, runId, process.pid);
  const heartbeat = setInterval(() => {
    try {
      heartbeatBoardflowKbRun(db, runId);
    } catch (err) {
      console.warn(`[boardflow_kb] Heartbeat failed for run ${runId}`, err);
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  try {
    const config = await loadEffectiveConfig(globalOpts.config);
    const settings = resolveBoardflowKbSettings(config);

    await runWithHeadlessAdapterIfEnabled({
      enabled: !isTunnelActive(),
      command: 'boardflow-kb',
      interactive: false,
      callback: async () => {
        const baseDir = await setupTrunkWorkspace(process.cwd(), config, 'tim boardflow-kb run', {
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
