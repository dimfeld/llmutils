import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { DATABASE_FILENAME, openDatabase } from '../db/database.js';
import { getOrCreateProject } from '../db/project.js';
import { recordWorkspace } from '../db/workspace.js';
import {
  buildChatLaunchArgs,
  buildProjectChatArgs,
  executeLaunch,
  launchSpecSchema,
  resolveLaunchCwd,
  resolveLaunchTarget,
  type ChatLaunchSpec,
  type ScheduledTaskRunLaunchSpec,
} from './launch_request.js';
import type { SpawnDetachedTimProcess } from './spawn_process.js';

const chatId = '11111111-1111-4111-8111-111111111111';

function chatSpec(overrides: Partial<ChatLaunchSpec> = {}): ChatLaunchSpec {
  return {
    kind: 'chat',
    target: { type: 'directory', path: '/tmp' },
    chatId,
    prompt: 'Hello',
    executor: 'claude',
    ...overrides,
  };
}

const RUN_SPEC: ScheduledTaskRunLaunchSpec = {
  kind: 'scheduled-task-run',
  runId: 7,
  target: { path: '/tmp', projectKind: 'repository' },
  repositoryId: 'github.com__owner__repo',
  agent: {
    runId: 7,
    projectId: 3,
    title: 'Daily',
    prompt: 'Check',
    executor: 'claude-code',
    model: 'opus',
    proposalTypes: ['chat'],
    outputSchema: { type: 'object' },
    lastCompletedRun: { finishedAt: '2026-01-01T00:00:00.000Z', summary: 'Done' },
    earlierProposals: [
      {
        type: 'chat',
        state: 'applied',
        original_payload: { title: 'Fix', prompt: 'Fix it' },
        edited_payload: null,
      },
    ],
    boardflow: { projects: [{ id: 'p', name: 'P' }], people: [{ id: 'u', name: 'U' }] },
  },
};

describe('tim/launch/launch_request', () => {
  let tempDir: string;
  let db: Database;
  let spawn: ReturnType<typeof vi.fn<SpawnDetachedTimProcess>>;
  const originalHome = process.env.HOME;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-launch-test-')));
    db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
    spawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
  });

  afterEach(async () => {
    process.env.HOME = originalHome;
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('buildChatLaunchArgs', () => {
    test('a directory project chat has no --trunk and no workspace flags', () => {
      const args = buildProjectChatArgs({
        chatId,
        executor: 'claude',
        prompt: 'Hello',
        projectKind: 'directory',
        // A directory project has no pull requests; the flags are ignored.
        pullRequest: { number: 3, headBranch: 'feature' },
      });
      expect(args).toEqual([
        'chat',
        'Hello',
        '--executor',
        'claude',
        '--project-chat-id',
        chatId,
        '--no-terminal-input',
      ]);
      expect(
        buildChatLaunchArgs(
          chatSpec({ target: { type: 'project', repositoryId: 'local__notes' } }),
          'directory'
        )
      ).toEqual(args);
    });

    test('a repository project chat and a project with no kind have --trunk', () => {
      for (const projectKind of ['repository', null, undefined] as const) {
        expect(
          buildProjectChatArgs({ chatId, executor: 'claude', prompt: 'Hello', projectKind })
        ).toContain('--trunk');
      }
    });

    test('a project target builds the same argv as a trunk project chat', () => {
      const spec = chatSpec({
        target: { type: 'project', repositoryId: 'github.com/acme/app' },
        model: 'opus',
        title: 'Release notes',
      });
      const expected = [
        'chat',
        'Hello',
        '--executor',
        'claude',
        '--trunk',
        '--project-chat-id',
        chatId,
        '--model',
        'opus',
        '--title',
        'Release notes',
        '--no-terminal-input',
      ];
      expect(buildChatLaunchArgs(spec)).toEqual(expected);
      expect(
        buildProjectChatArgs({
          chatId,
          executor: 'claude',
          prompt: 'Hello',
          model: 'opus',
          title: 'Release notes',
        })
      ).toEqual(expected);
    });

    test('passes the session tools for both target types, and only when they are set', () => {
      const flag = (args: string[]): string | undefined =>
        args.includes('--session-tools') ? args[args.indexOf('--session-tools') + 1] : undefined;
      for (const target of [
        { type: 'directory', path: '/tmp' },
        { type: 'project', repositoryId: 'github.com/acme/app' },
      ] as const) {
        for (const sessionTools of ['manager', 'child', undefined] as const) {
          const spec = launchSpecSchema.parse(chatSpec({ target, sessionTools }));
          expect(flag(buildChatLaunchArgs(spec as ChatLaunchSpec))).toBe(sessionTools);
        }
      }
      expect(
        launchSpecSchema.safeParse({ ...chatSpec(), sessionTools: 'everything' }).success
      ).toBe(false);
    });

    test('a directory target has no workspace options', () => {
      expect(buildChatLaunchArgs(chatSpec({ executor: 'codex-cli' }))).toEqual([
        'chat',
        'Hello',
        '--executor',
        'codex-cli',
        '--project-chat-id',
        chatId,
        '--no-terminal-input',
      ]);
      expect(buildChatLaunchArgs(chatSpec({ model: 'gpt-5', title: 'Notes' }))).toEqual([
        'chat',
        'Hello',
        '--executor',
        'claude',
        '--project-chat-id',
        chatId,
        '--model',
        'gpt-5',
        '--title',
        'Notes',
        '--no-terminal-input',
      ]);
    });
  });

  describe('pull request chat', () => {
    const pullRequest = {
      number: 7,
      headBranch: 'feature',
      url: 'https://github.com/o/a/pull/7',
      title: 'Add a feature',
    };

    test('runs on the branch and links the session to the pull request', async () => {
      const spec = chatSpec({
        target: { type: 'project', repositoryId: 'r', path: '/tmp', pullRequest },
      });
      await executeLaunch(spec, db, { spawn });

      const [options] = spawn.mock.calls[0];
      expect(options.args).toEqual(
        expect.arrayContaining(['--branch', 'feature', '--pr-number', '7'])
      );
      expect(options.envOverrides).toEqual({
        TIM_LAUNCH_REQUEST_ID: chatId,
        TIM_PROJECT_REPOSITORY_ID: 'r',
        TIM_HIDE_PLAN_DETAILS: '1',
        TIM_LINKED_PR_URL: pullRequest.url,
        TIM_LINKED_PR_NUMBER: '7',
        TIM_LINKED_PR_TITLE: 'Add a feature',
      });
    });
  });

  describe('schema', () => {
    test('strips unknown fields such as argv and environment values', () => {
      const parsed = launchSpecSchema.parse({
        ...chatSpec(),
        args: ['--dangerously-skip-permissions'],
        env: { PATH: '/evil' },
        target: { type: 'directory', path: '/tmp', shell: 'rm -rf /' },
      });
      expect(parsed).toEqual(chatSpec());
    });

    test('refuses unknown command kinds, executors, and invalid chat IDs', () => {
      expect(launchSpecSchema.safeParse({ ...chatSpec(), kind: 'shell' }).success).toBe(false);
      expect(launchSpecSchema.safeParse({ ...chatSpec(), executor: 'bash' }).success).toBe(false);
      expect(launchSpecSchema.safeParse({ ...chatSpec(), chatId: 'abc' }).success).toBe(false);
      expect(launchSpecSchema.safeParse({ ...chatSpec(), title: 'x'.repeat(201) }).success).toBe(
        false
      );
    });
  });

  describe('scheduled task run', () => {
    test('the schema keeps a valid spec, and refuses an invalid one', () => {
      expect(launchSpecSchema.parse(JSON.parse(JSON.stringify(RUN_SPEC)))).toEqual(RUN_SPEC);
      for (const change of [
        { target: { path: 'src/app', projectKind: 'repository' } },
        { target: { path: '/tmp', projectKind: 'other' } },
        { runId: 0 },
        { repositoryId: '' },
        { agent: { ...RUN_SPEC.agent, executor: 'bash' } },
        { agent: undefined },
      ]) {
        expect(launchSpecSchema.safeParse({ ...RUN_SPEC, ...change }).success).toBe(false);
      }
    });

    test('only a process that watches the run can start it', async () => {
      const startScheduledTaskRun = vi.fn(async () => ({ success: true as const, cwd: '/tmp' }));
      expect(await executeLaunch(RUN_SPEC, db, { spawn, startScheduledTaskRun })).toEqual({
        success: true,
        cwd: '/tmp',
      });
      expect(startScheduledTaskRun).toHaveBeenCalledWith(RUN_SPEC);
      expect(await executeLaunch(RUN_SPEC, db, { spawn })).toMatchObject({ success: false });
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  describe('resolveLaunchCwd', () => {
    test('a project target resolves to the primary workspace', () => {
      const project = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
      recordWorkspace(db, {
        projectId: project.id,
        taskId: 'primary',
        workspacePath: '/work/app',
        workspaceType: 'primary',
      });
      expect(
        resolveLaunchCwd(
          chatSpec({ target: { type: 'project', repositoryId: 'github.com/acme/app' } }),
          db
        )
      ).toBe('/work/app');
    });

    test('a project that is not on this machine is refused', () => {
      expect(() =>
        resolveLaunchCwd(
          chatSpec({ target: { type: 'project', repositoryId: 'github.com/acme/missing' } }),
          db
        )
      ).toThrow('Project github.com/acme/missing is not on this host.');
    });

    test('a project without a primary workspace is refused', () => {
      getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
      expect(() =>
        resolveLaunchCwd(
          chatSpec({ target: { type: 'project', repositoryId: 'github.com/acme/app' } }),
          db
        )
      ).toThrow('has no primary workspace on this host');
    });

    test('a directory target accepts an existing absolute directory', () => {
      expect(resolveLaunchCwd(chatSpec({ target: { type: 'directory', path: tempDir } }), db)).toBe(
        tempDir
      );
    });

    test('a directory target expands a leading ~', async () => {
      process.env.HOME = tempDir;
      await fs.mkdir(path.join(tempDir, 'notes'));
      expect(
        resolveLaunchCwd(chatSpec({ target: { type: 'directory', path: '~/notes' } }), db)
      ).toBe(path.join(tempDir, 'notes'));
      expect(resolveLaunchCwd(chatSpec({ target: { type: 'directory', path: '~' } }), db)).toBe(
        tempDir
      );
    });

    test('a directory target refuses relative, missing, and non-directory paths', async () => {
      const filePath = path.join(tempDir, 'file.txt');
      await fs.writeFile(filePath, 'x');
      const resolve = (p: string): string =>
        resolveLaunchCwd(chatSpec({ target: { type: 'directory', path: p } }), db);

      expect(() => resolve('relative/dir')).toThrow('must be an absolute path');
      expect(() => resolve(path.join(tempDir, 'missing'))).toThrow('does not exist');
      expect(() => resolve(filePath)).toThrow('is not a directory');
    });

    test('a project target uses its supplied path and kind without a local project row', () => {
      const spec = chatSpec({
        target: {
          type: 'project',
          repositoryId: 'local__server-project',
          path: tempDir,
          projectKind: 'directory',
        },
      });
      expect(resolveLaunchTarget(spec, db)).toEqual({ cwd: tempDir, projectKind: 'directory' });
      expect(buildChatLaunchArgs(spec, resolveLaunchTarget(spec, db).projectKind)).not.toContain(
        '--trunk'
      );
    });

    test('a project target with a supplied path refuses relative, missing, and file paths', async () => {
      const filePath = path.join(tempDir, 'project-file');
      await fs.writeFile(filePath, 'x');
      for (const targetPath of ['relative', path.join(tempDir, 'missing'), filePath]) {
        const result = await executeLaunch(
          chatSpec({ target: { type: 'project', repositoryId: 'local__id', path: targetPath } }),
          db,
          { spawn }
        );
        expect(result.success).toBe(false);
      }
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  describe('executeLaunch', () => {
    test('a directory project chat runs in the project directory without --trunk', async () => {
      const project = getOrCreateProject(db, 'local__notes', {
        origin: 'created',
        kind: 'directory',
      });
      recordWorkspace(db, {
        projectId: project.id,
        taskId: 'primary',
        workspacePath: tempDir,
        workspaceType: 'primary',
      });
      const spec = chatSpec({ target: { type: 'project', repositoryId: 'local__notes' } });

      const result = await executeLaunch(spec, db, { spawn });

      expect(result).toEqual({ success: true, cwd: tempDir });
      const options = spawn.mock.calls[0][0];
      expect(options.cwd).toBe(tempDir);
      expect(options.args).toEqual(buildChatLaunchArgs(spec, 'directory'));
      expect(options.args).not.toContain('--trunk');
      expect(options.args).toContain('--project-chat-id');
    });

    test('a repository project chat from a spec still runs as a trunk chat', async () => {
      const project = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
      recordWorkspace(db, {
        projectId: project.id,
        taskId: 'primary',
        workspacePath: tempDir,
        workspaceType: 'primary',
      });

      await executeLaunch(
        chatSpec({ target: { type: 'project', repositoryId: 'github.com/acme/app' } }),
        db,
        { spawn }
      );

      expect(spawn.mock.calls[0][0].args).toContain('--trunk');
    });

    test('a project path starts without a local DB lookup and sets the session repository ID', async () => {
      const spec = chatSpec({
        target: {
          type: 'project',
          repositoryId: 'local__server-project',
          path: tempDir,
          projectKind: 'directory',
        },
      });
      const result = await executeLaunch(spec, db, { spawn });
      expect(result).toEqual({ success: true, cwd: tempDir });
      expect(spawn.mock.calls[0][0]).toMatchObject({
        cwd: tempDir,
        envOverrides: { TIM_PROJECT_REPOSITORY_ID: 'local__server-project' },
      });
      expect(spawn.mock.calls[0][0].args).not.toContain('--trunk');
    });

    test('starts the chat in the resolved directory', async () => {
      spawn.mockResolvedValue({ success: true, earlyExit: true });

      const result = await executeLaunch(
        chatSpec({ target: { type: 'directory', path: tempDir } }),
        db,
        {
          spawn,
          logPrefix: '[runner]',
        }
      );

      expect(result).toEqual({ success: true, earlyExit: true, cwd: tempDir });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.mock.calls[0][0]).toEqual({
        targetLabel: `directory chat ${chatId}`,
        planId: null,
        args: buildChatLaunchArgs(chatSpec()),
        cwd: tempDir,
        envOverrides: { TIM_LAUNCH_REQUEST_ID: chatId },
        logPrefix: '[runner]',
      });
    });

    test('returns the startup error with the cwd', async () => {
      spawn.mockResolvedValue({ success: false, error: 'executor not found' });

      const result = await executeLaunch(
        chatSpec({ target: { type: 'directory', path: tempDir } }),
        db,
        { spawn }
      );

      expect(result).toEqual({ success: false, error: 'executor not found', cwd: tempDir });
    });

    test('refuses an unknown command kind without a process start', async () => {
      const result = await executeLaunch({ ...chatSpec(), kind: 'shell', command: 'ls' }, db, {
        spawn,
      });

      expect(result.success).toBe(false);
      expect(!result.success && result.error).toContain('Invalid launch request');
      expect(spawn).not.toHaveBeenCalled();
    });

    test('ignores extra argv and environment fields', async () => {
      await executeLaunch(
        {
          ...chatSpec({ target: { type: 'directory', path: tempDir } }),
          args: ['--evil'],
          envOverrides: { EVIL: '1' },
        },
        db,
        { spawn }
      );

      const options = spawn.mock.calls[0][0];
      expect(options.args).toEqual(buildChatLaunchArgs(chatSpec()));
      expect(options.envOverrides).toEqual({ TIM_LAUNCH_REQUEST_ID: chatId });
    });

    test('refuses a target that is not on this machine without a process start', async () => {
      const result = await executeLaunch(
        chatSpec({ target: { type: 'directory', path: path.join(tempDir, 'missing') } }),
        db,
        { spawn }
      );

      expect(result).toEqual({
        success: false,
        error: `The directory does not exist: ${path.join(tempDir, 'missing')}`,
      });
      expect(spawn).not.toHaveBeenCalled();
    });
  });
});
