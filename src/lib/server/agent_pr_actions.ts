import { isHttpError } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';

import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import { parseOwnerRepoFromRepositoryId } from '$common/github/pull_requests.js';
import type { ApprovalTarget } from '$tim/db/agent_approval.js';
import { getHost } from '$tim/db/host.js';
import { getPrStatusByProjectAndNumber, type PrStatusDetail } from '$tim/db/pr_status.js';
import { getProjectById, listProjects, type Project } from '$tim/db/project.js';
import { assertProjectSupportsGit } from '$tim/projects/git_support.js';

import type { ApprovalAction } from './agent_approvals.js';
import {
  dispatchAgentLaunch,
  findAgentLaunch,
  type AgentLaunchDeps,
  type AgentLaunchOrigin,
  type AgentLaunchRequest,
} from './agent_launches.js';
import { getServerContext } from './init.js';
import { getCiFixRefusal, launchPrCiFix, launchPrFix } from './pr_fix_launch.js';
import { findProjectReference, projectLabel } from './session_tool_targets.js';

/**
 * The review fixes and CI fixes that the agents start. The caller of these functions verifies that
 * the agent can use the project and the conversation.
 */

export const PR_ACTIONS = ['pr-fix', 'ci-fix'] as const;

/** One request. It is stored as JSON. */
export interface PrActionRequest {
  action: (typeof PR_ACTIONS)[number];
  projectId: number;
  prNumber: number;
  /** The requested host. Null means the host policy of the project selects it. */
  hostId: string | null;
  /** Fix the whole open stack of the PR. Only for pr-fix. */
  stack: boolean;
  /** The ID that the agent gave for its request. */
  callerRequestId: string | null;
}

/** How an agent names a PR. */
export interface PrReference {
  project?: string;
  prNumber?: number;
  prUrl?: string;
}

export interface ResolvedPr {
  project: Project;
  prNumber: number;
}

function findProjectOfPr(db: Database, owner: string, repo: string): Project | null {
  const name = `${owner}/${repo}`.toLowerCase();
  const matches = listProjects(db).filter((project) => {
    const parsed = parseOwnerRepoFromRepositoryId(project.repository_id);
    return parsed !== null && `${parsed.owner}/${parsed.repo}`.toLowerCase() === name;
  });
  return matches.find((project) => !project.archived_at) ?? matches[0] ?? null;
}

/**
 * Find the project and number of a PR. `ownProjectId` is set for a project agent, which can use only
 * its own project. Throws when the project cannot have PRs.
 */
export function resolvePrReference(
  db: Database,
  reference: PrReference,
  ownProjectId: number | null
): ResolvedPr {
  const { prUrl } = reference;
  if ((prUrl === undefined) === (reference.prNumber === undefined)) {
    throw new Error('Give `prNumber` or `prUrl`, not both.');
  }
  const own = ownProjectId === null ? null : getProjectById(db, ownProjectId);
  const refuseOtherProject = (): never => {
    throw new Error(`This agent can only use the PRs of its own project: ${projectLabel(own!)}.`);
  };
  let project = reference.project ? findProjectReference(db, reference.project) : null;
  if (reference.project && !project) {
    if (own) refuseOtherProject();
    throw new Error(`Project "${reference.project}" not found.`);
  }

  let prNumber = reference.prNumber;
  if (prUrl !== undefined) {
    const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(
      tryCanonicalizePrUrl(prUrl) ?? ''
    );
    if (!match) throw new Error(`"${prUrl}" is not the URL of a GitHub pull request.`);
    const found = findProjectOfPr(db, match[1], match[2]);
    if (!found) {
      if (own) refuseOtherProject();
      throw new Error(`No tim project has the repository ${match[1]}/${match[2]}.`);
    }
    if (project && project.id !== found.id) {
      throw new Error('`prUrl` is not a PR of `project`.');
    }
    project = found;
    prNumber = Number(match[3]);
  }

  project ??= own;
  if (!project) throw new Error('Give a project or `prUrl`.');
  if (own && project.id !== own.id) refuseOtherProject();
  assertProjectSupportsGit(project, 'pull requests');
  if (!parseOwnerRepoFromRepositoryId(project.repository_id)) {
    throw new Error(
      `Project ${projectLabel(project)} has no GitHub repository, so it has no pull requests.`
    );
  }
  return { project, prNumber: prNumber! };
}

function findPr(db: Database, request: PrActionRequest): PrStatusDetail {
  const detail = getPrStatusByProjectAndNumber(db, request.projectId, request.prNumber, {
    includeReviewThreads: true,
  });
  if (!detail) {
    throw new Error(
      `tim has no status for PR #${request.prNumber} of this project, so nothing can start. The user can refresh the pull requests in the web interface.`
    );
  }
  return detail;
}

function launchRequest(db: Database, request: PrActionRequest): AgentLaunchRequest {
  const { status } = findPr(db, request);
  return {
    project_id: request.projectId,
    plan_uuid: null,
    pr_number: request.prNumber,
    pr_url: tryCanonicalizePrUrl(status.pr_url) ?? status.pr_url,
    action: request.action,
    caller_request_id: request.callerRequestId,
    host_id: request.hostId,
  };
}

/** True when the request starts nothing new. */
export function isPrLaunchKnown(
  deps: AgentLaunchDeps,
  conversationId: string,
  request: PrActionRequest
): boolean {
  return findAgentLaunch(deps, conversationId, launchRequest(deps.db, request)) !== null;
}

/** What an approval card shows for the launch. */
export function describePrActionTarget(db: Database, request: PrActionRequest): ApprovalTarget {
  const { status } = findPr(db, request);
  const host = request.hostId
    ? (getHost(db, request.hostId)?.name ?? request.hostId)
    : 'Selected by the host policy of the project';
  return {
    projectId: request.projectId,
    title: `${request.action}: PR #${request.prNumber} ${status.title ?? ''}`,
    details: [
      { label: 'Project', value: projectLabel(getProjectById(db, request.projectId)!) },
      { label: 'Action', value: request.stack ? `${request.action} of the stack` : request.action },
      { label: 'Host', value: host },
      { label: 'URL', value: status.pr_url },
    ],
  };
}

/** Why the launcher refused, with the details that its message does not have. */
async function explainRefusal(
  db: Database,
  request: PrActionRequest,
  err: unknown
): Promise<string> {
  if (!isHttpError(err)) return (err as Error).message;
  if (request.action !== 'ci-fix') return err.body.message;
  const { config } = await getServerContext();
  const detail = await getCiFixRefusal(db, config, request.projectId, findPr(db, request));
  return detail ? `${err.body.message}. ${detail}` : err.body.message;
}

/** Start the action one time. Throws with the reason when nothing started. */
export async function startPrAction(
  deps: AgentLaunchDeps,
  request: PrActionRequest,
  origin: AgentLaunchOrigin
): Promise<string> {
  const { projectId, prNumber, stack } = request;
  const target = { projectId, prNumber, hostId: request.hostId ?? undefined };
  try {
    const text = await dispatchAgentLaunch(
      deps,
      origin,
      launchRequest(deps.db, request),
      (requestId) =>
        request.action === 'ci-fix'
          ? launchPrCiFix({ ...target, requestId })
          : launchPrFix({ ...target, requestId, stack }),
      'PR'
    );
    return `${request.action} of PR #${prNumber}:\n${text}`;
  } catch (err) {
    throw new Error(
      `${request.action} of PR #${prNumber} did not start: ${await explainRefusal(deps.db, request, err)}`
    );
  }
}

/** The action of the operation `start_pr_actions`. */
export function createPrActionApprovalAction(
  deps: AgentLaunchDeps
): ApprovalAction<PrActionRequest> {
  return {
    resolve: async (request) => [describePrActionTarget(deps.db, request)],
    execute: async (request, conversation) => {
      if (!conversation.chat_id) throw new Error('The conversation has no chat that can start it.');
      const text = await startPrAction(deps, request, {
        conversationId: conversation.id,
        chatId: conversation.chat_id,
      });
      return { success: true, text };
    },
  };
}
