// The launch spec that the server sends to a host to start a session, and the code that runs it.
// The web server and `tim runner` both use this module, so it must use relative imports only.

import path from 'node:path';
import type { Database } from 'bun:sqlite';
import * as z from 'zod/v4';

import { getProject, type ProjectKind } from '../db/project.js';
import { getPrimaryWorkspacePath } from '../db/workspace.js';
import {
  SESSION_TOOL_SETS,
  type SessionToolSet,
} from '../executors/shared/session_management_tools.js';
import { scheduledTaskAgentInputSchema } from '../scheduled_tasks/agent_input.js';
import {
  TIM_LAUNCH_REQUEST_ID_ENV,
  TIM_PROJECT_REPOSITORY_ID_ENV,
} from '../session_environment.js';
import {
  buildPlanActionCommand,
  buildPrActionCommand,
  buildPrChatEnv,
  buildPrChatSessionEnv,
} from './action_command.js';
import {
  CHAT_LAUNCH_EXECUTORS,
  chatPullRequestSchema,
  planActionLaunchSpecSchema,
  prActionLaunchSpecSchema,
  type ActionLaunchSpec,
  type ChatPullRequest,
} from './action_spec.js';
import { validateActionLaunch } from './action_validation.js';
import { LaunchError, resolveLaunchDirectory } from './launch_directory.js';
import { spawnDetachedTimProcess, type SpawnDetachedTimProcess } from './spawn_process.js';

export { CHAT_LAUNCH_EXECUTORS, LaunchError, resolveLaunchDirectory };
export type { ActionLaunchSpec, PlanActionLaunchSpec, PrActionLaunchSpec } from './action_spec.js';

export const chatLaunchTargetSchema = z.discriminatedUnion('type', [
  /**
   * A project chat in the primary workspace of the project with this repository ID. A server can
   * send the path and kind so a runner does not need a matching project row in its own database.
   */
  z.object({
    type: z.literal('project'),
    repositoryId: z.string().min(1),
    path: z.string().min(1).optional(),
    projectKind: z.enum(['repository', 'directory']).optional(),
    /** Run the chat on the branch of this pull request, and show it for that pull request. */
    pullRequest: chatPullRequestSchema.optional(),
  }),
  /** A chat in this directory, with no workspace setup. */
  z.object({ type: z.literal('directory'), path: z.string().min(1) }),
]);

export const chatLaunchSpecSchema = z.object({
  kind: z.literal('chat'),
  target: chatLaunchTargetSchema,
  /** The web interface finds the session by this ID (the session's `projectChatId`). */
  chatId: z.uuid(),
  /** The complete first message. */
  prompt: z.string().max(100_000),
  executor: z.enum(CHAT_LAUNCH_EXECUTORS),
  model: z.string().min(1).optional(),
  title: z.string().max(200).optional(),
  /** The session tools to install. The server decides if the session can use them. */
  sessionTools: z.enum(SESSION_TOOL_SETS).optional(),
});

/** The agent part of a scheduled task run. The server keeps the run and stores its result. */
export const scheduledTaskRunLaunchSpecSchema = z.object({
  kind: z.literal('scheduled-task-run'),
  /** The ID on the server. */
  runId: z.number().int().positive(),
  /** The location of the project on the host. */
  target: z.object({
    path: z.string().refine((value) => path.isAbsolute(value), 'The path must be absolute'),
    projectKind: z.enum(['repository', 'directory']),
  }),
  /** Links the session of the run to the server project. */
  repositoryId: z.string().min(1),
  agent: scheduledTaskAgentInputSchema,
});

/**
 * Only known commands can be launched. The spec has no argv, shell text, or environment values;
 * unknown fields are stripped.
 */
export const launchSpecSchema = z.discriminatedUnion('kind', [
  chatLaunchSpecSchema,
  scheduledTaskRunLaunchSpecSchema,
  planActionLaunchSpecSchema,
  prActionLaunchSpecSchema,
]);

export type ChatLaunchTarget = z.infer<typeof chatLaunchTargetSchema>;
export type ChatLaunchSpec = z.infer<typeof chatLaunchSpecSchema>;
export type ScheduledTaskRunLaunchSpec = z.infer<typeof scheduledTaskRunLaunchSpecSchema>;
export type LaunchSpec = z.infer<typeof launchSpecSchema>;

export interface ProjectChatArgsInput {
  chatId: string;
  executor: string;
  model?: string;
  /** The complete first message. */
  prompt: string;
  title?: string;
  /** The session tools to install. */
  sessionTools?: SessionToolSet;
  /** Run on the head branch of this pull request. Without it, the chat runs on trunk. */
  pullRequest?: { number: number; headBranch: string } | null;
  /**
   * The kind of the project. A `directory` project has no Git repository, so its chat runs in the
   * current directory (the project directory) with no trunk or workspace setup. Absent or null is
   * a repository project.
   */
  projectKind?: ProjectKind | null;
}

/**
 * Build the `tim chat` argv for a project chat: trunk, the branch of a pull request, or the
 * directory of a directory project.
 */
export function buildProjectChatArgs(input: ProjectChatArgsInput): string[] {
  const { chatId, executor, model, prompt, title, pullRequest, projectKind, sessionTools } = input;
  const args = ['chat', prompt, '--executor', executor];
  if (projectKind === 'directory') {
    // No workspace flags: the chat runs in its cwd.
  } else if (pullRequest) {
    args.push(
      '--auto-workspace',
      '--branch',
      pullRequest.headBranch,
      '--pr-number',
      String(pullRequest.number)
    );
  } else {
    args.push('--trunk');
  }
  args.push('--project-chat-id', chatId);
  if (model !== undefined) args.push('--model', model);
  if (title) args.push('--title', title);
  if (sessionTools) args.push('--session-tools', sessionTools);
  args.push('--no-terminal-input');
  return args;
}

/**
 * Build the `tim` argv for a launch spec. The argv comes only from known fields. `projectKind` is
 * the kind of the project of a project target on this host.
 */
export function buildChatLaunchArgs(
  spec: ChatLaunchSpec,
  projectKind?: ProjectKind | null
): string[] {
  if (spec.target.type === 'project') {
    return buildProjectChatArgs({
      ...spec,
      projectKind,
      pullRequest: spec.target.pullRequest,
    });
  }
  const args = ['chat', spec.prompt, '--executor', spec.executor, '--project-chat-id', spec.chatId];
  if (spec.model !== undefined) args.push('--model', spec.model);
  if (spec.title) args.push('--title', spec.title);
  if (spec.sessionTools) args.push('--session-tools', spec.sessionTools);
  args.push('--no-terminal-input');
  return args;
}

/** The environment values that show a chat session for its pull request. */
function buildPrChatLinkEnv(pullRequest: ChatPullRequest): Record<string, string> {
  return {
    ...buildPrChatEnv(pullRequest.url),
    ...buildPrChatSessionEnv({ prNumber: pullRequest.number, prTitle: pullRequest.title }),
  };
}

export interface ResolvedLaunchTarget {
  /** The directory where the launch runs. */
  cwd: string;
  /** The kind of the project on this host, for a project target. Null for a directory target. */
  projectKind: ProjectKind | null;
}

/** Find the directory on this machine where the launch runs. Throws `LaunchError` when there is none. */
export function resolveLaunchCwd(spec: ChatLaunchSpec, db: Database): string {
  return resolveLaunchTarget(spec, db).cwd;
}

/**
 * Find the directory on this machine where the launch runs, and the kind of its project. Throws
 * `LaunchError` when there is none.
 */
export function resolveLaunchTarget(spec: ChatLaunchSpec, db: Database): ResolvedLaunchTarget {
  const target = spec.target;
  if (target.type === 'project') {
    if (target.path !== undefined) {
      return {
        cwd: resolveLaunchDirectory(target.path),
        projectKind: target.projectKind ?? 'repository',
      };
    }
    const project = getProject(db, target.repositoryId);
    if (!project) {
      throw new LaunchError(`Project ${target.repositoryId} is not on this host.`);
    }
    const workspacePath = getPrimaryWorkspacePath(db, project.id);
    if (!workspacePath) {
      throw new LaunchError(
        `Project ${target.repositoryId} has no primary workspace on this host.`
      );
    }
    return { cwd: workspacePath, projectKind: project.kind };
  }

  const directory = resolveLaunchDirectory(target.path);
  return { cwd: directory, projectKind: null };
}

export interface ExecuteLaunchOptions {
  /** Replaces the real process start, for tests. */
  spawn?: SpawnDetachedTimProcess;
  /** Prefix for console messages, for example `[web-ui]` or `[runner]`. */
  logPrefix?: string;
  /**
   * The web server sets this for an action on its own host. The path of the spec then comes from the
   * database of this process, so the directory is not checked again. A server checkout with a
   * changed or missing remote can still run actions.
   */
  trustedTarget?: boolean;
  /**
   * The database IDs of the `decide` items. Only the web server can use them for its own host; a
   * spec for a different host names the items in `items`.
   */
  decideItemIds?: readonly number[];
  /** Starts a scheduled task run. Only `tim runner` has it, because it must watch the run. */
  startScheduledTaskRun?: (spec: ScheduledTaskRunLaunchSpec) => Promise<ExecuteLaunchResult>;
}

export type ExecuteLaunchResult =
  | {
      success: true;
      /** True when the process exited with code 0 during the startup window. */
      earlyExit?: boolean;
      /** The directory where the process runs. */
      cwd: string;
    }
  | {
      success: false;
      error: string;
      /** Set when the failure happened after the directory was resolved. */
      cwd?: string;
    };

/**
 * Validate a launch spec, resolve its directory on this machine, and start the process.
 * Invalid specs and targets that are not on this machine return a failure without a process start.
 */
export async function executeLaunch(
  input: unknown,
  db: Database,
  options: ExecuteLaunchOptions = {}
): Promise<ExecuteLaunchResult> {
  const parsed = launchSpecSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: `Invalid launch request: ${z.prettifyError(parsed.error)}` };
  }
  const spec = parsed.data;
  if (spec.kind === 'scheduled-task-run') {
    return options.startScheduledTaskRun
      ? await options.startScheduledTaskRun(spec)
      : { success: false, error: 'This process cannot start a scheduled task run.' };
  }

  if (spec.kind === 'plan-action' || spec.kind === 'pr-action') {
    return executeActionLaunch(spec, db, options);
  }

  let resolved: ResolvedLaunchTarget;
  try {
    resolved = resolveLaunchTarget(spec, db);
  } catch (err) {
    if (err instanceof LaunchError) {
      return { success: false, error: err.message };
    }
    throw err;
  }
  const { cwd, projectKind } = resolved;

  const spawn = options.spawn ?? spawnDetachedTimProcess;
  const result = await spawn({
    targetLabel:
      spec.target.type === 'project'
        ? `project chat ${spec.chatId}`
        : `directory chat ${spec.chatId}`,
    planId: null,
    args: buildChatLaunchArgs(spec, projectKind),
    cwd,
    envOverrides: {
      [TIM_LAUNCH_REQUEST_ID_ENV]: spec.chatId,
      ...(spec.target.type === 'project'
        ? { [TIM_PROJECT_REPOSITORY_ID_ENV]: spec.target.repositoryId }
        : {}),
      ...(spec.target.type === 'project' && spec.target.pullRequest
        ? buildPrChatLinkEnv(spec.target.pullRequest)
        : {}),
    },
    logPrefix: options.logPrefix,
  });
  if (!result.success) {
    return { success: false, error: result.error, cwd };
  }
  return { success: true, ...(result.earlyExit ? { earlyExit: true } : {}), cwd };
}

/** Start a plan or PR action in the project location that the spec names. */
async function executeActionLaunch(
  spec: ActionLaunchSpec,
  db: Database,
  options: ExecuteLaunchOptions
): Promise<ExecuteLaunchResult> {
  let cwd: string | undefined;
  try {
    if (options.trustedTarget) {
      cwd = spec.target.path;
    } else {
      cwd = resolveLaunchDirectory(spec.target.path);
      await validateActionLaunch(spec, cwd, db);
    }
  } catch (err) {
    if (err instanceof LaunchError) {
      return { success: false, error: err.message, ...(cwd ? { cwd } : {}) };
    }
    throw err;
  }

  const command =
    spec.kind === 'plan-action'
      ? buildPlanActionCommand(spec.planId, spec.action)
      : buildPrActionCommand(
          spec,
          spec.action.type === 'decide' && options.decideItemIds
            ? { type: 'decide', message: spec.action.message, itemIds: options.decideItemIds }
            : spec.action
        );
  const spawn = options.spawn ?? spawnDetachedTimProcess;
  const result = await spawn({
    ...command,
    cwd,
    envOverrides: {
      ...command.envOverrides,
      [TIM_PROJECT_REPOSITORY_ID_ENV]: spec.repositoryId,
      [TIM_LAUNCH_REQUEST_ID_ENV]: spec.requestId,
    },
    logPrefix: options.logPrefix,
  });
  if (!result.success) {
    return { success: false, error: result.error, cwd };
  }
  return { success: true, ...(result.earlyExit ? { earlyExit: true } : {}), cwd };
}
