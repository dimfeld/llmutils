// Builds the `tim` command of a plan or pull request action. The spawn functions of the web server
// and `executeLaunch()` both use it, so there is one source of argv and environment values.
// The web server and `tim runner` both use this module, so it must use relative imports only.

import {
  TIM_LINKED_PR_NUMBER_ENV,
  TIM_LINKED_PR_TITLE_ENV,
  TIM_LINKED_PR_URL_ENV,
  TIM_SESSION_RETURN_TO_ENV,
} from '../session_environment.js';
import type { PlanAction, PrAction, PrFixItemRef } from './action_spec.js';
import { buildPlanChatPrompt, buildPrChatPrompt } from './chat_prompts.js';

/** A `tim` process to start. The field names are those of `spawnDetachedTimProcess()`. */
export interface TimActionCommand {
  targetLabel: string;
  /** The number for the log file name. */
  planId: number | null;
  args: string[];
  envOverrides?: Record<string, string>;
}

/** A plan action. The command needs only the numbers of the children of an epic. */
export type PlanCommandAction =
  | Exclude<PlanAction, { type: 'agent-multi' }>
  | { type: 'agent-multi'; children: ReadonlyArray<{ planId: number }> };

/** A PR action. The server host can name the items of `decide` by their database IDs. */
export type PrCommandAction =
  | Exclude<PrAction, { type: 'decide' }>
  | {
      type: 'decide';
      message?: string;
      itemIds?: readonly number[];
      items?: readonly PrFixItemRef[];
    };

export interface PrCommandTarget {
  /** The canonical URL of the PR. */
  prUrl: string;
  prNumber: number;
}

const HIDE_PLAN_DETAILS_ENV = { TIM_HIDE_PLAN_DETAILS: '1' };

interface PrFixSelection {
  unattended: boolean;
  stack?: boolean;
  executor?: string;
  model?: string;
}

function prFixArgs(selection: PrFixSelection): string[] {
  const args: string[] = selection.unattended ? ['--unattended'] : [];
  if (selection.stack) args.push('--stack');
  if (selection.executor !== undefined) args.push('--executor', selection.executor);
  if (selection.model !== undefined) args.push('--model', selection.model);
  return args;
}

/** The environment values that give a PR chat session its page data. */
export function buildPrChatSessionEnv({
  prNumber,
  prTitle,
  returnTo,
}: {
  prNumber: number;
  prTitle?: string | null;
  returnTo?: string;
}): Record<string, string> {
  return {
    [TIM_LINKED_PR_NUMBER_ENV]: String(prNumber),
    ...(prTitle ? { [TIM_LINKED_PR_TITLE_ENV]: prTitle } : {}),
    ...(returnTo ? { [TIM_SESSION_RETURN_TO_ENV]: returnTo } : {}),
  };
}

export function buildPlanActionCommand(
  planId: number,
  action: PlanCommandAction
): TimActionCommand {
  const id = String(planId);
  const command = (args: string[], envOverrides?: Record<string, string>): TimActionCommand => ({
    targetLabel: `plan ${planId}`,
    planId,
    args,
    ...(envOverrides ? { envOverrides } : {}),
  });
  /** The usual form: the subcommand, the plan, the flags of the action, and a workspace. */
  const inWorkspace = (subcommand: string[], ...flags: string[]): TimActionCommand =>
    command([...subcommand, id, ...flags, '--auto-workspace', '--no-terminal-input']);

  switch (action.type) {
    case 'generate':
    case 'agent':
    case 'rebase':
    case 'merge':
    case 'proof':
    case 'update-docs':
      return inWorkspace([action.type]);
    case 'proof-fix':
      return inWorkspace(['proof'], '--fix', '--only-failed');
    case 'draft-preparation-proof':
      return inWorkspace(['proof'], '--fix', '--max-fix-rounds', '1');
    case 'pr-create':
      return inWorkspace(['pr', 'create']);
    case 'pr-split':
      return inWorkspace(['pr', 'split']);
    case 'upload-artifacts':
      return inWorkspace(['pr', 'upload-artifacts']);
    case 'ci-fix':
      return inWorkspace(['pr', 'fix-ci']);
    case 'pr-fix':
      return inWorkspace(['pr', 'fix'], ...prFixArgs(action));
    case 'review':
      return command(['review', id, '--auto-workspace', '--save-issues', '--no-autofix']);
    case 'autoreview':
      return command(['autoreview', id, '--no-terminal-input']);
    case 'review-guide':
      return command([
        'review-guide',
        'generate',
        id,
        '--auto-workspace',
        ...(action.guideOnly === true ? ['--guide-only'] : []),
      ]);
    case 'shell':
      return command(['shell', id, '--auto-workspace', '--non-interactive'], HIDE_PLAN_DETAILS_ENV);
    case 'chat': {
      const args = [
        'chat',
        buildPlanChatPrompt(planId, action.initialPrompt),
        '--plan',
        id,
        '--executor',
        action.executor,
        '--auto-workspace',
      ];
      if (action.model !== undefined) args.push('--model', action.model);
      if (action.title) args.push('--title', action.title);
      args.push('--no-terminal-input');
      return command(
        args,
        action.returnTo ? { [TIM_SESSION_RETURN_TO_ENV]: action.returnTo } : undefined
      );
    }
    case 'agent-multi':
      return {
        targetLabel: `epic ${planId} plans ${action.children.map((child) => child.planId).join(', ')}`,
        planId,
        args: [
          'agent-multi',
          ...action.children.map((child) => String(child.planId)),
          '--epic',
          id,
          '--no-terminal-input',
          '--non-interactive',
        ],
      };
    default: {
      const unknownAction: never = action;
      throw new Error(`Unknown plan action: ${JSON.stringify(unknownAction)}`);
    }
  }
}

/** The base environment of a PR chat. */
export function buildPrChatEnv(prUrl: string): Record<string, string> {
  return { ...HIDE_PLAN_DETAILS_ENV, [TIM_LINKED_PR_URL_ENV]: prUrl };
}

/**
 * The arguments and base environment of a PR chat. The session page values come from
 * `buildPrChatSessionEnv()`.
 */
export function buildPrChatCommand(
  prUrl: string,
  options: {
    executor: string;
    model?: string;
    initialPrompt?: string;
    headBranch?: string | null;
    prNumber?: number;
    issueUrls?: readonly string[];
    title?: string;
  }
): TimActionCommand {
  const prompt = buildPrChatPrompt(prUrl, options.initialPrompt, options.issueUrls);
  const args = ['chat', prompt, '--executor', options.executor, '--auto-workspace'];
  // Check out the PR's head branch so that the chat sees the PR's code.
  if (options.headBranch) {
    args.push('--branch', options.headBranch);
    // The PR number lets tim chat check out refs/pull/<n>/head for a fork PR.
    if (options.prNumber !== undefined) args.push('--pr-number', String(options.prNumber));
  }
  if (options.model !== undefined) args.push('--model', options.model);
  if (options.title) args.push('--title', options.title);
  args.push('--no-terminal-input');
  return {
    targetLabel: `pr ${prUrl}`,
    planId: null,
    args,
    envOverrides: buildPrChatEnv(prUrl),
  };
}

/** The command of a PR review guide. It takes the number of the PR, not the URL. */
export function buildPrReviewGuideCommand(prNumber: number, guideOnly?: boolean): TimActionCommand {
  return {
    targetLabel: `pr ${prNumber}`,
    planId: prNumber,
    args: [
      'pr',
      'review-guide',
      String(prNumber),
      '--auto-workspace',
      ...(guideOnly === true ? ['--guide-only'] : []),
    ],
  };
}

export function buildPrActionCommand(
  { prUrl, prNumber }: Pick<PrCommandTarget, 'prUrl'> & Partial<PrCommandTarget>,
  action: PrCommandAction
): TimActionCommand {
  const linkedPrEnv = { [TIM_LINKED_PR_URL_ENV]: prUrl };
  const command = (
    args: string[],
    envOverrides: Record<string, string> = linkedPrEnv
  ): TimActionCommand => ({ targetLabel: `pr ${prUrl}`, planId: null, args, envOverrides });
  const inWorkspace = (subcommand: string[], ...flags: string[]): string[] => [
    ...subcommand,
    '--pr',
    prUrl,
    ...flags,
    '--auto-workspace',
    '--no-terminal-input',
  ];

  switch (action.type) {
    case 'pr-fix':
      return command(inWorkspace(['pr', 'fix'], ...prFixArgs(action)));
    case 'ci-fix':
      return command(inWorkspace(['pr', 'fix-ci']));
    case 'draft-review':
      return command([
        'pr',
        'draft-review',
        prUrl,
        ...(action.guide ? ['--guide'] : []),
        ...(action.review ? ['--review'] : []),
        '--auto-workspace',
        '--no-terminal-input',
      ]);
    case 'rebase':
      return command(inWorkspace(['pr', 'rebase']));
    case 'autoreview':
      return command(['autoreview', '--pr', prUrl, '--no-terminal-input'], {
        ...HIDE_PLAN_DETAILS_ENV,
        ...linkedPrEnv,
      });
    case 'shell':
      return command(['shell', '--pr', prUrl, '--auto-workspace', '--non-interactive'], {
        ...HIDE_PLAN_DETAILS_ENV,
        ...linkedPrEnv,
      });
    case 'decide': {
      const { message, itemIds = [], items = [] } = action;
      return command([
        'pr',
        'decide',
        prUrl,
        // One argument, so that a text that starts with a dash is not read as an option.
        ...(message ? [`--message=${message}`] : []),
        ...(message && itemIds.length > 0 ? [`--item-ids=${itemIds.join(',')}`] : []),
        ...(message && items.length > 0 ? [`--item-refs=${JSON.stringify(items)}`] : []),
        '--auto-workspace',
        '--no-terminal-input',
      ]);
    }
    case 'review-guide':
      if (prNumber === undefined) throw new Error('A review guide needs the PR number.');
      return {
        ...buildPrReviewGuideCommand(prNumber, action.guideOnly),
        envOverrides: linkedPrEnv,
      };
    case 'chat': {
      if (prNumber === undefined) throw new Error('A PR chat needs the PR number.');
      const chat = buildPrChatCommand(prUrl, { ...action, prNumber });
      return {
        ...chat,
        envOverrides: {
          ...chat.envOverrides,
          ...buildPrChatSessionEnv({ ...action, prNumber }),
        },
      };
    }
    default: {
      const unknownAction: never = action;
      throw new Error(`Unknown PR action: ${JSON.stringify(unknownAction)}`);
    }
  }
}
