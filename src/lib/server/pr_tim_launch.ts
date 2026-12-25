import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';

import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import {
  launchAction,
  type ActionLaunchResult,
  type LaunchAlreadyRunning,
  type LaunchStarted,
} from '#lib/server/action_launch.js';
import { getServerContext } from '#lib/server/init.js';
import {
  getLinkedPlansByPrUrl,
  getPrStatusByProjectAndNumber,
  type PrStatusDetail,
} from '$tim/db/pr_status.js';
import type { PrAction } from '$tim/launch/action_spec.js';

/** The issue tracker URLs of the plans that are linked to a PR. */
export function getLinkedPlanIssueUrls(db: Database, prUrl: string): string[] {
  const canonicalPrUrl = tryCanonicalizePrUrl(prUrl);
  if (!canonicalPrUrl) return [];
  const linkedPlans = getLinkedPlansByPrUrl(db, [canonicalPrUrl]).get(canonicalPrUrl) ?? [];
  return [...new Set(linkedPlans.flatMap((linkedPlan) => linkedPlan.issueUrls ?? []))];
}

export type PrTimCommandLaunchResult =
  | (LaunchStarted & { prUrl: string })
  | Exclude<ActionLaunchResult, LaunchStarted>;

export interface PrLaunchInput {
  /** For logs and reservation messages. */
  commandName: string;
  projectId: number;
  prNumber: number;
  /** Omit for the host that the project policy selects. */
  hostId?: string;
  action: (prStatus: PrStatusDetail) => PrAction;
  /** Throws an `HttpError` when the action is not possible. */
  checkEligibility?: (prStatus: PrStatusDetail) => void | Promise<void>;
  includeReviewThreads?: boolean;
  /** Other PRs that the command changes, for example the rest of a stack. They are reserved too. */
  otherPrUrls?: () => string[];
  /** Activity that reservations and locks do not show. */
  busy?: () => LaunchAlreadyRunning | null;
  /** See `ExecuteLaunchOptions.decideItemIds`. */
  decideItemIds?: readonly number[];
  /** For a caller that must know the ID before the launch ends. */
  requestId?: string;
}

/**
 * Start a `tim` command for a PR on the server or on a runner host, unless the PR is busy. Throws a
 * SvelteKit `HttpError` with the reason when it cannot start.
 */
export async function launchPrAction(input: PrLaunchInput): Promise<PrTimCommandLaunchResult> {
  const { projectId, prNumber, includeReviewThreads } = input;
  const { db } = await getServerContext();

  const load = (): { prStatus: PrStatusDetail; prUrl: string } => {
    const prStatus = getPrStatusByProjectAndNumber(db, projectId, prNumber, {
      includeReviewThreads,
    });
    const prUrl = prStatus && tryCanonicalizePrUrl(prStatus.status.pr_url);
    if (!prStatus || !prUrl) error(404, 'PR not found');
    return { prStatus, prUrl };
  };
  let pr = load();

  const result = await launchAction({
    db,
    commandName: input.commandName,
    projectId,
    hostId: input.hostId,
    targets: () => ({ prUrls: [...new Set([pr.prUrl, ...(input.otherPrUrls?.() ?? [])])] }),
    checkEligibility: async () => {
      pr = load();
      await input.checkEligibility?.(pr.prStatus);
    },
    busy: input.busy,
    buildSpec: (launch) => ({
      kind: 'pr-action',
      ...launch,
      prUrl: pr.prUrl,
      prNumber,
      action: input.action(pr.prStatus),
    }),
    decideItemIds: input.decideItemIds,
    requestId: input.requestId,
  });
  return result.status === 'started' ? { ...result, prUrl: pr.prUrl } : result;
}
