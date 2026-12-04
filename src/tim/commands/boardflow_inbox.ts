import type { Database } from 'bun:sqlite';

import { BoardflowApi } from '../../common/boardflow/api.js';
import { getBoardflowCredentials } from '../../common/boardflow/credentials.js';
import { fetchRemoteBranch, getRemoteTrunkBranch } from '../../common/git.js';
import { parseOwnerRepoFromRepositoryId } from '../../common/github/pull_requests.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { log, warn } from '../../logging.js';
import { buildBoardflowInboxPrompt, parseBoardflowInboxOutput } from '../boardflow_inbox/prompt.js';
import { resolveBoardflowInboxSettings } from '../boardflow_inbox/settings.js';
import { loadEffectiveConfig } from '../configLoader.js';
import {
  completeBoardflowInboxPreparation,
  failBoardflowInboxPreparation,
  getBoardflowInboxThread,
  heartbeatBoardflowInboxPreparation,
  listBoardflowInboxItemsForThread,
} from '../db/boardflow_inbox.js';
import { getDatabase } from '../db/database.js';
import { getProjectById } from '../db/project.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import type { TimConfig } from '../configSchema.js';
import { touchWorkspaceInfo } from '../workspace/workspace_info.js';
import { prepareWorkspaceWithoutRoundTrip } from '../workspace/workspace_roundtrip.js';
import { setupWorkspace } from '../workspace/workspace_setup.js';

const HEARTBEAT_INTERVAL_MS = 30_000;

export interface BoardflowInboxGlobalOptions {
  config?: string;
}

function describeRepository(db: Database, projectId: number): string {
  const project = getProjectById(db, projectId);
  if (!project) {
    throw new Error(`Project ${projectId} not found`);
  }
  const ownerRepo = parseOwnerRepoFromRepositoryId(project.repository_id);
  return ownerRepo ? `${ownerRepo.owner}/${ownerRepo.repo}` : project.repository_id;
}

/** Fetch the trunk branch so that the agent reads current code. Returns the ref to read. */
async function prepareTrunkRef(cwd: string): Promise<string> {
  try {
    const trunk = await getRemoteTrunkBranch(cwd);
    if (!(await fetchRemoteBranch(cwd, trunk))) {
      warn(`Could not fetch origin/${trunk}. The agent reads the last fetched version.`);
    }
    return `origin/${trunk}`;
  } catch (err) {
    warn(`Could not find the trunk branch: ${err as Error}. The agent reads HEAD.`);
    return 'HEAD';
  }
}

/**
 * Lock an auto workspace on the trunk branch for the agent. The agent can switch branches
 * there, so it does not run in the primary workspace. The lock is released when the
 * process exits.
 */
async function setupPreparationWorkspace(config: TimConfig, cwd: string): Promise<string> {
  const trunk = await getRemoteTrunkBranch(cwd);
  const result = await setupWorkspace(
    {
      autoWorkspace: true,
      nonInteractive: true,
      requireWorkspace: true,
      checkoutBranch: trunk,
      createBranch: false,
      allowPrimaryWorkspaceWhenLocked: false,
    },
    cwd,
    undefined,
    config,
    'tim boardflow-inbox prepare'
  );
  await prepareWorkspaceWithoutRoundTrip(result.baseDir);
  return result.baseDir;
}

/**
 * Prepare one Boardflow inbox thread: read the thread, let an agent research the repository
 * and draft a reply, and store the result. The web server starts this command in the primary
 * workspace of the project that handles the inbox, and the agent runs in an auto workspace.
 */
export async function handleBoardflowInboxPrepareCommand(
  threadRowIdArg: string,
  globalOpts: BoardflowInboxGlobalOptions
): Promise<void> {
  const threadRowId = Number(threadRowIdArg);
  if (!Number.isInteger(threadRowId) || threadRowId <= 0) {
    throw new Error(`Invalid Boardflow inbox thread ID: ${threadRowIdArg}`);
  }

  const db = getDatabase();
  const threadRow = getBoardflowInboxThread(db, threadRowId);
  if (!threadRow) {
    throw new Error(`Boardflow inbox thread ${threadRowId} not found`);
  }
  if (threadRow.prep_status !== 'running') {
    throw new Error(`The preparation of Boardflow inbox thread ${threadRowId} is not running`);
  }
  if (!threadRow.thread_id) {
    throw new Error(`Boardflow inbox entry ${threadRowId} is not a thread`);
  }
  const boardThreadId = threadRow.thread_id;

  heartbeatBoardflowInboxPreparation(db, threadRowId, process.pid);
  const heartbeat = setInterval(() => {
    try {
      heartbeatBoardflowInboxPreparation(db, threadRowId);
    } catch (err) {
      console.warn(`[boardflow_inbox] Heartbeat failed for thread ${threadRowId}`, err);
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  try {
    const config = await loadEffectiveConfig(globalOpts.config);
    const settings = resolveBoardflowInboxSettings(config);
    const credentials = await getBoardflowCredentials(threadRow.project_id);
    if (!credentials) {
      throw new Error('Boardflow is not configured. Set BOARD_URL or run `board setup`.');
    }
    const api = new BoardflowApi(credentials);

    await runWithHeadlessAdapterIfEnabled({
      enabled: !isTunnelActive(),
      command: 'boardflow-inbox',
      interactive: false,
      callback: async () => {
        const items = listBoardflowInboxItemsForThread(db, threadRowId, { openOnly: true });
        const [thread, me] = await Promise.all([
          api.getThreadWithAllMessages(boardThreadId),
          api.me().catch(() => null),
        ]);

        // The user sees that tim is looking at the items, but they stay in the inbox.
        const unread = items.filter((item) => !item.board_read_at).map((i) => i.board_item_id);
        if (unread.length > 0) {
          await api.markInboxItemsRead(unread).catch((err: unknown) => {
            warn(`Could not mark the Boardflow inbox items as read: ${err as Error}`);
          });
        }

        const issueKey = thread.issue?.identifier;
        const issuePullRequests = issueKey
          ? await api.getIssuePullRequests(issueKey).catch((err: unknown) => {
              warn(`Could not read the pull requests of ${issueKey}: ${err as Error}`);
              return [];
            })
          : [];

        const baseDir = await setupPreparationWorkspace(config, process.cwd());
        try {
          touchWorkspaceInfo(baseDir);
        } catch (err) {
          warn(`Could not update the last used time of the workspace: ${err as Error}`);
        }
        const prompt = buildBoardflowInboxPrompt({
          repository: describeRepository(db, threadRow.project_id),
          trunkRef: await prepareTrunkRef(baseDir),
          thread,
          items,
          userName: me?.person?.display_name ?? null,
          issuePullRequests,
        });

        const executor = buildExecutorAndLog(
          settings?.executor ?? 'codex-cli',
          {
            baseDir,
            model: settings?.model,
            noninteractive: true,
            timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(config, baseDir),
          },
          config
        );
        const result = await executor.execute(prompt, {
          planId: `boardflow-inbox-${threadRowId}`,
          planTitle: `Boardflow inbox: ${thread.title}`,
          captureOutput: 'result',
          executionMode: 'bare',
        });
        const text = typeof result === 'string' ? result : (result?.content ?? '');
        const output = parseBoardflowInboxOutput(text);

        const saved = await retryOnSqliteBusy(
          () => completeBoardflowInboxPreparation(db, threadRowId, output),
          { label: `complete Boardflow inbox preparation ${threadRowId}` }
        );
        log(
          saved
            ? `Prepared Boardflow thread "${thread.title}": ${output.summary}`
            : `The preparation of Boardflow thread "${thread.title}" had already finished; its result was not saved`
        );
      },
    });
  } catch (err) {
    try {
      await retryOnSqliteBusy(
        () =>
          failBoardflowInboxPreparation(
            db,
            threadRowId,
            err instanceof Error ? err.message : String(err)
          ),
        { label: `fail Boardflow inbox preparation ${threadRowId}` }
      );
    } catch (finishErr) {
      console.warn(
        `[boardflow_inbox] Could not mark the preparation of thread ${threadRowId} as failed`,
        finishErr
      );
    }
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}
