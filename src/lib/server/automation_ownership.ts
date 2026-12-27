import type { Database } from 'bun:sqlite';

import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import { listAgentLaunchesOfPrs } from '$tim/db/agent_launch.js';
import { listJobsForPrUrls } from '$tim/db/job.js';
import { listActivePrDraftPreparations } from '$tim/db/pr_draft_preparation.js';
import { listBotEnabledShepherdPrs } from '$tim/db/pr_shepherd.js';
import { getPrStatusByUrl, type PrStatusRow } from '$tim/db/pr_status.js';
import {
  isShepherdBotRunning,
  listPendingShepherdBotTriggers,
  listRequestedShepherdBotActions,
} from '$tim/db/shepherd_bot.js';
import { SHEPHERD_BOT_FIX_COMMANDS } from '$tim/shepherd_bot/fix_commands.js';
import { getProjectIdForPrStatus } from '$tim/shepherd_bot/triggers.js';

import { isAgentLaunchActive, refreshAgentLaunch, type AgentLaunchDeps } from './agent_launches.js';
import { getLaunchConflict } from './launch_lock.js';
import { stackUrlsForPr } from './stack_sessions.js';

/**
 * Which automation owns the automatic fixes of a PR. Agents must not start a fix of their own for
 * an owned PR. A fix of one PR changes the branches above it, so an owner of one PR of a stack
 * owns the whole open stack.
 */
export interface AutomationOwner {
  kind: 'shepherd_bot' | 'draft_preparation' | 'active_work';
  /** Complete sentences for the agent. */
  reason: string;
}

/** The bot owns the PRs that it watches also between its runs. */
function findShepherdBotOwner(
  db: Database,
  status: PrStatusRow,
  stackUrls: readonly string[]
): AutomationOwner | null {
  const projectId = getProjectIdForPrStatus(db, status);
  if (projectId === null || !isShepherdBotRunning(db, projectId)) return null;
  const isCovered = listBotEnabledShepherdPrs(db).some((pr) =>
    stackUrls.includes(pr.status.pr_url)
  );
  if (!isCovered) return null;

  // A trigger without a PR, such as the start of the bot, is for all PRs.
  const isWaiting =
    listPendingShepherdBotTriggers(db, projectId).some(
      (trigger) => trigger.pr_url === null || stackUrls.includes(trigger.pr_url)
    ) ||
    listRequestedShepherdBotActions(db).some(
      (action) => action.pr_url !== null && stackUrls.includes(action.pr_url)
    );
  return {
    kind: 'shepherd_bot',
    reason: `The shepherd bot owns automatic fixes for this PR: it is on and covers this PR or a PR in its stack.${isWaiting ? ' A trigger waits for the bot.' : ''}`,
  };
}

function findDraftPreparationOwner(
  db: Database,
  stackUrls: readonly string[]
): AutomationOwner | null {
  const preparation = listActivePrDraftPreparations(db).find(
    (row) => stackUrls.includes(row.pr_url) && row.state !== 'prepared' && row.state !== 'failed'
  );
  return preparation
    ? {
        kind: 'draft_preparation',
        reason: `Draft preparation owns the review and the fix of this PR or a PR in its stack (state: ${preparation.state}).`,
      }
    : null;
}

/** A session, launch reservation, job, or agent launch that works on the stack now. */
function findActiveWork(
  deps: AgentLaunchDeps,
  stackUrls: readonly string[]
): AutomationOwner | null {
  const { db, manager } = deps;
  const owned = (detail: string): AutomationOwner => ({
    kind: 'active_work',
    reason: `Work on this PR or its stack is in progress. ${detail}`,
  });

  const conflict = getLaunchConflict(db, { prUrls: stackUrls }, { sessionManager: manager });
  if (conflict) return owned(conflict.message);
  const job = listJobsForPrUrls(db, stackUrls, '', -1).find(
    (row) => row.status === 'running' && SHEPHERD_BOT_FIX_COMMANDS.includes(row.job_type)
  );
  if (job) return owned(`A ${job.job_type} job runs.`);
  const launch = listAgentLaunchesOfPrs(db, stackUrls).find((row) =>
    isAgentLaunchActive(refreshAgentLaunch(deps, row))
  );
  return launch ? owned(`An agent started a ${launch.action} that did not end yet.`) : null;
}

/** The owner of the automatic fixes of the PR, or null. Also null for a PR without stored status. */
export function findAutomationOwner(deps: AgentLaunchDeps, prUrl: string): AutomationOwner | null {
  const { db } = deps;
  const status = getPrStatusByUrl(db, tryCanonicalizePrUrl(prUrl) ?? prUrl)?.status;
  if (!status) return null;
  const stackUrls = stackUrlsForPr(db, status);
  return (
    findShepherdBotOwner(db, status, stackUrls) ??
    findDraftPreparationOwner(db, stackUrls) ??
    findActiveWork(deps, stackUrls)
  );
}

/** The line about automation in a report about a PR. Null for a PR without stored status. */
export function automationLine(deps: AgentLaunchDeps, prUrl: string): string | null {
  if (!getPrStatusByUrl(deps.db, tryCanonicalizePrUrl(prUrl) ?? prUrl)) return null;
  const owner = findAutomationOwner(deps, prUrl);
  return owner
    ? `Automation: ${owner.reason} Do not start a fix. Report or escalate only.`
    : 'Automation: No automatic fix owner.';
}
