// Records the launches of the server host, one mock for each action. The process start of
// `executeLaunch()` has its own tests; see `plan_actions.action_launch.test.ts`.

import {
  planActionLaunchSpecSchema,
  prActionLaunchSpecSchema,
  type ActionLaunchSpec,
} from '$tim/launch/action_spec.js';
import type { ExecuteLaunchOptions, ExecuteLaunchResult } from '$tim/launch/launch_request.js';

export type ActionMock = (...args: unknown[]) => unknown;

const PLAN_MOCKS: Record<string, string> = {
  generate: 'spawnGenerateProcess',
  agent: 'spawnAgentProcess',
  'agent-multi': 'spawnAgentMultiProcess',
  chat: 'spawnChatProcess',
  review: 'spawnReviewProcess',
  autoreview: 'spawnAutoreviewProcess',
  'review-guide': 'spawnPlanReviewGuideProcess',
  proof: 'spawnProofProcess',
  'proof-fix': 'spawnProofFixProcess',
  shell: 'spawnShellProcess',
  rebase: 'spawnRebaseProcess',
  merge: 'spawnMergeProcess',
  'update-docs': 'spawnUpdateDocsProcess',
  'pr-create': 'spawnPrCreateProcess',
  'pr-split': 'spawnPrStackProcess',
  'upload-artifacts': 'spawnUploadArtifactsProcess',
  'pr-fix': 'spawnPrFixProcess',
  'ci-fix': 'spawnCiFixProcess',
};

const PR_MOCKS: Record<string, string> = {
  chat: 'spawnChatForPrProcess',
  'pr-fix': 'spawnPrFixForPrProcess',
  'ci-fix': 'spawnCiFixForPrProcess',
  decide: 'spawnPrDecideProcess',
  rebase: 'spawnPrRebaseForPrProcess',
  shell: 'spawnShellForPrProcess',
  autoreview: 'spawnAutoreviewForPrProcess',
  'review-guide': 'spawnPrReviewGuideProcess',
};

function withoutTrailingUndefined(args: unknown[]): unknown[] {
  while (args.length > 0 && args.at(-1) === undefined) args.pop();
  return args;
}

function returnToEnv(returnTo: string | undefined): Record<string, string> | undefined {
  return returnTo ? { TIM_SESSION_RETURN_TO: returnTo } : undefined;
}

function actionArgs(spec: ActionLaunchSpec, options: ExecuteLaunchOptions): unknown[] {
  const cwd = spec.target.path;
  if (spec.kind === 'plan-action') {
    const { planId, action } = spec;
    switch (action.type) {
      case 'agent-multi':
        return [planId, action.children.map((child) => child.planId), cwd];
      case 'chat':
        return withoutTrailingUndefined([
          planId,
          cwd,
          action.executor,
          action.model,
          returnToEnv(action.returnTo),
          action.initialPrompt,
          action.title,
        ]);
      case 'review-guide':
        return [planId, cwd, { guideOnly: action.guideOnly }];
      case 'pr-fix': {
        const { type: _type, ...selection } = action;
        return [planId, cwd, selection];
      }
      default:
        return [planId, cwd];
    }
  }

  const { prUrl, prNumber, action } = spec;
  switch (action.type) {
    case 'chat':
      return [
        prUrl,
        cwd,
        action.executor,
        action.model,
        {
          TIM_LINKED_PR_NUMBER: String(prNumber),
          ...(action.prTitle ? { TIM_LINKED_PR_TITLE: action.prTitle } : {}),
          ...returnToEnv(action.returnTo),
        },
        {
          ...(action.initialPrompt ? { initialPrompt: action.initialPrompt } : {}),
          headBranch: action.headBranch ?? null,
          prNumber,
          ...(action.issueUrls ? { issueUrls: action.issueUrls } : {}),
          ...(action.title ? { title: action.title } : {}),
        },
      ];
    case 'pr-fix': {
      const { type: _type, ...selection } = action;
      return [prUrl, cwd, selection];
    }
    case 'decide':
      return [prUrl, cwd, action.message, options.decideItemIds];
    case 'review-guide':
      return [prNumber, cwd, { TIM_LINKED_PR_URL: prUrl }, { guideOnly: action.guideOnly }];
    default:
      return [prUrl, cwd];
  }
}

/** A replacement of `executeLaunch()` that calls `<name>Mock` of the action of the spec. */
export async function recordLaunch(
  input: unknown,
  options: ExecuteLaunchOptions,
  mocks: Record<string, ActionMock>
): Promise<ExecuteLaunchResult> {
  const spec =
    (input as ActionLaunchSpec).kind === 'plan-action'
      ? planActionLaunchSpecSchema.parse(input)
      : prActionLaunchSpecSchema.parse(input);
  const name = (spec.kind === 'plan-action' ? PLAN_MOCKS : PR_MOCKS)[spec.action.type];
  const mock = mocks[name];
  if (!mock) throw new Error(`The test has no mock for ${name}`);
  return (await mock(...actionArgs(spec, options))) as ExecuteLaunchResult;
}
