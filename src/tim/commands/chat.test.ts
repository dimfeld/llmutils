import type { ExecutorCommonOptions } from '../executors/types.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, vi, test } from 'vitest';
import type { TimConfig } from '../configSchema.js';

vi.mock('../configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(),
}));

vi.mock('../headless.js', () => ({
  runWithHeadlessAdapterIfEnabled: vi.fn(async (options: any) => options.callback()),
  updateHeadlessSessionInfo: vi.fn(),
}));

vi.mock('../plan_repo_root.js', () => ({
  resolveRepoRoot: vi.fn(),
}));

vi.mock('../../common/git.js', () => ({
  getGitRoot: vi.fn(),
  remoteBranchExists: vi.fn(async () => true),
  trackJjSessionBookmarks: vi.fn(async () => {}),
}));

vi.mock('../utils/pr_context_gathering.js', () => ({
  checkoutPrBranch: vi.fn(async () => 'pr-head-sha'),
}));

vi.mock('../../common/process.js', () => ({
  commitAll: vi.fn(),
}));

vi.mock('../../logging.js', () => ({
  error: vi.fn(),
  log: vi.fn(),
  sendStructured: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../logging/tunnel_client.js', () => ({
  isTunnelActive: vi.fn(),
}));

vi.mock('../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(),
  DEFAULT_EXECUTOR: 'claude-code',
}));

vi.mock('../plans.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../plans.js')>();
  return {
    ...actual,
    readPlanFile: vi.fn(),
    resolvePlanByNumericId: vi.fn(),
  };
});

vi.mock('../plan_run_save.js', () => ({
  savePlanFileAfterRun: vi.fn(async () => ({})),
}));

vi.mock('../db/database.js', () => ({
  getDatabase: vi.fn(),
}));

vi.mock('../plan_materialize.js', () => ({
  resolveProjectContext: vi.fn(),
}));

vi.mock('../display_utils.js', () => ({
  buildDescriptionFromPlan: vi.fn(),
  getCombinedTitleFromSummary: vi.fn(),
}));

vi.mock('../workspace/workspace_info.js', () => ({
  getWorkspaceInfoByPath: vi.fn(),
  patchWorkspaceInfo: vi.fn(),
  touchWorkspaceInfo: vi.fn(),
}));

vi.mock('../workspace/workspace_setup.js', () => ({
  setupWorkspace: vi.fn(),
  setupTrunkWorkspace: vi.fn(async () => '/repo-root/workspaces/trunk'),
}));

vi.mock('../workspace/workspace_roundtrip.js', () => ({
  prepareWorkspaceRoundTrip: vi.fn(),
  prepareWorkspaceWithoutRoundTrip: vi.fn(async () => {}),
  runPreExecutionWorkspaceSync: vi.fn(),
  runPostExecutionWorkspaceSync: vi.fn(),
  materializePlansForExecution: vi.fn(async () => undefined),
}));

vi.mock('../plan_file_watcher.js', () => ({
  watchPlanFile: vi.fn(() => ({ close: vi.fn(), closeAndFlush: vi.fn() })),
}));

import { AGENT_INSTRUCTIONS_CHARACTER_LIMIT } from '../agent_instructions.js';
import { handleChatCommand, resolveOptionalPromptText } from './chat.js';
import * as adapterModule from '../../logging/adapter.js';
import { HeadlessAdapter } from '../../logging/headless_adapter.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import { watchPlanFile } from '../plan_file_watcher.js';
import { getGitRoot, remoteBranchExists, trackJjSessionBookmarks } from '../../common/git.js';
import { checkoutPrBranch } from '../utils/pr_context_gathering.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import { commitAll } from '../../common/process.js';
import { setupTrunkWorkspace, setupWorkspace } from '../workspace/workspace_setup.js';
import {
  prepareWorkspaceRoundTrip,
  runPreExecutionWorkspaceSync,
  runPostExecutionWorkspaceSync,
} from '../workspace/workspace_roundtrip.js';
import { savePlanFileAfterRun } from '../plan_run_save.js';
import { readPlanFile, resolvePlanByNumericId } from '../plans.js';
import { buildDescriptionFromPlan, getCombinedTitleFromSummary } from '../display_utils.js';
import {
  getWorkspaceInfoByPath,
  patchWorkspaceInfo,
  touchWorkspaceInfo,
} from '../workspace/workspace_info.js';
import { getDatabase } from '../db/database.js';
import { resolveProjectContext } from '../plan_materialize.js';
import { warn as warnFn } from '../../logging.js';

describe('handleChatCommand', () => {
  const watchPlanFileSpy = vi.mocked(watchPlanFile);
  const mockExecutorExecute = vi.fn(async () => {});
  const mockExecutor = {
    execute: mockExecutorExecute,
    filePathPrefix: '',
  };

  const originalStdinIsTTY = process.stdin.isTTY;
  const originalCwd = process.cwd();

  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      defaultExecutor: undefined,
      terminalInput: true,
    } as any);

    vi.mocked(isTunnelActive).mockReturnValue(false);
    vi.mocked(buildExecutorAndLog).mockReturnValue(mockExecutor as any);
    vi.mocked(runWithHeadlessAdapterIfEnabled).mockImplementation(async (options: any) =>
      options.callback()
    );
    vi.mocked(getGitRoot).mockResolvedValue('/repo-root');
    vi.mocked(resolveRepoRoot).mockResolvedValue('/repo-root');
    vi.mocked(commitAll).mockResolvedValue(0);
    vi.mocked(setupWorkspace).mockImplementation(
      async (_options: any, _baseDir: string, planFile?: string) => ({
        baseDir: '/repo-root/workspaces/task-123',
        planFile: planFile ?? '',
        workspaceTaskId: 'task-123',
        isNewWorkspace: false,
      })
    );
    vi.mocked(prepareWorkspaceRoundTrip).mockResolvedValue(null);
    vi.mocked(runPreExecutionWorkspaceSync).mockResolvedValue(undefined);
    vi.mocked(runPostExecutionWorkspaceSync).mockResolvedValue(undefined);
    vi.mocked(readPlanFile).mockResolvedValue({
      id: 123,
      uuid: '11111111-1111-4111-8111-111111111111',
      title: 'Test plan',
      status: 'pending',
      priority: 'medium',
      issue: ['https://example.com/issues/42'],
      tasks: [],
    } as any);
    vi.mocked(resolvePlanByNumericId).mockImplementation(async () => ({
      plan: await vi.mocked(readPlanFile)(''),
      planPath: '/repo-root/tasks/123-test.plan.md',
    }));
    vi.mocked(buildDescriptionFromPlan).mockReturnValue('Plan description');
    vi.mocked(getCombinedTitleFromSummary).mockReturnValue('Combined test plan');
    vi.mocked(getWorkspaceInfoByPath).mockReturnValue({
      taskId: 'task-123',
      workspacePath: '/repo-root/workspaces/task-123',
    } as any);
    vi.mocked(patchWorkspaceInfo).mockReturnValue(undefined);
    vi.mocked(touchWorkspaceInfo).mockReturnValue(undefined);
    vi.mocked(getDatabase).mockReturnValue({} as any);
    vi.mocked(resolveProjectContext).mockResolvedValue({
      projectId: 1,
    } as any);
    vi.mocked(warnFn).mockReturnValue(undefined);
    watchPlanFileSpy.mockReturnValue({ close: vi.fn(), closeAndFlush: vi.fn() });

    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  });

  afterEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(process.stdin, 'isTTY', {
      value: originalStdinIsTTY,
      configurable: true,
    });
  });

  test('defaults to claude-code executor and enables terminal input', async () => {
    await handleChatCommand('Help me debug this', {}, {});

    expect(trackJjSessionBookmarks).toHaveBeenCalledWith(originalCwd);
    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][0]).toBe('claude-code');
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][1]).toMatchObject({
      baseDir: originalCwd,
      terminalInput: true,
      closeTerminalInputOnResult: false,
      noninteractive: undefined,
    });
    expect(vi.mocked(setupWorkspace)).not.toHaveBeenCalled();
  });

  test('passes --model through to shared executor options for claude', async () => {
    await handleChatCommand('Help me debug this', { model: 'sonnet' }, {});

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][0]).toBe('claude-code');
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][1]).toMatchObject({
      model: 'sonnet',
    });
  });

  test('installs session tools only with --session-tools', async () => {
    await handleChatCommand('Hello', { sessionTools: 'child' }, {});
    await handleChatCommand('Hello', {}, {});

    const options = vi.mocked(buildExecutorAndLog).mock.calls.map((call) => call[1]);
    expect(options.map((option) => option.sessionManagementTools)).toEqual(['child', undefined]);
  });

  describe('--agent-conversation', () => {
    const projectChatId = '11111111-1111-4111-8111-111111111111';
    const options = {
      executor: 'codex',
      projectChatId,
      agentConversation: 'overseer' as const,
    };

    test.each([
      ['codex', 'codex-cli', undefined],
      ['codex', 'codex-cli', 'saved-thread'],
      ['claude', 'claude-code', undefined],
      ['claude', 'claude-code', 'saved-thread'],
    ])(
      'gives the %s executor a persistent thread in the current directory (resume: %s)',
      async (executor, executorName, resumeThread) => {
        await handleChatCommand('hello', { ...options, executor, resumeThread }, {});

        expect(runWithHeadlessAdapterIfEnabled).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionInfo: expect.objectContaining({ agentConversation: 'overseer' }),
          })
        );
        expect(getGitRoot).not.toHaveBeenCalled();
        expect(vi.mocked(buildExecutorAndLog).mock.calls[0]?.[0]).toBe(executorName);
        expect(vi.mocked(buildExecutorAndLog).mock.calls[0]?.[1]).toMatchObject({
          baseDir: process.cwd(),
          persistentThread: {
            developerInstructions: expect.stringContaining('tim overseer'),
            ...(resumeThread ? { resumeThreadId: resumeThread } : {}),
          },
        });
      }
    );

    test.each(['codex', 'claude'])(
      'gives a %s conversation the research subagents, and closes them',
      async (executor) => {
        let during: ExecutorCommonOptions | undefined;
        mockExecutorExecute.mockImplementationOnce(async () => {
          during = vi.mocked(buildExecutorAndLog).mock.calls[0]![1];
        });

        await handleChatCommand('hello', { ...options, executor }, {});

        expect(during?.persistentThread?.developerInstructions).toContain('research subagents');
        expect(during?.claudeAgentToolContext).toMatchObject({ researchOnly: true });
        expect(
          during?.codexDynamicToolProvider?.definitions.map((definition) => definition.name)
        ).toContain('StartTimAgent');
        expect(during?.orchestratorInputAdapter).toBeDefined();
        expect(during?.claudePermissionPromptCoordinator).toBeDefined();
        expect(during?.hasActiveCollaborativeSubagents?.()).toBe(false);
        // A closed manager refuses each start.
        await expect(
          during!.claudeAgentToolContext!.dispatcher.startAgent(
            during!.claudeAgentToolContext!.caller,
            { type: 'researcher', executor: 'codex-cli', initialMessage: 'late' }
          )
        ).rejects.toMatchObject({ code: 'manager_closed' });
      }
    );

    test('gives a plain chat no subagent tools', async () => {
      await handleChatCommand('hello', { executor: 'codex', projectChatId }, {});

      const shared = vi.mocked(buildExecutorAndLog).mock.calls[0]![1];
      expect(shared.claudeAgentToolContext).toBeUndefined();
      expect(shared.codexDynamicToolProvider).toBeUndefined();
      expect(shared.orchestratorInputAdapter).toBeUndefined();
      expect(shared.persistentThread).toBeUndefined();
    });

    test.each(['codex', 'claude'])(
      'gives a fresh %s thread the current memory index',
      async (executor) => {
        const memory = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-memory-'));
        const index = path.join(memory, 'MEMORY.md');
        const instructions = async (): Promise<string> => {
          vi.mocked(buildExecutorAndLog).mockClear();
          await handleChatCommand(
            'hello',
            { ...options, executor, agentMemoryDirectory: memory },
            {}
          );
          const shared = vi.mocked(buildExecutorAndLog).mock.calls[0]![1];
          expect(shared.persistentThread?.memoryDirectory).toBe(memory);
          return shared.persistentThread!.developerInstructions!;
        };
        try {
          await fs.writeFile(index, '- [Color](color.md) — the color is blue\n');
          expect(await instructions()).toContain('the color is blue');
          expect(await instructions()).toContain('tim overseer');
          expect(await instructions()).toContain('only when the user explicitly requests it');
          expect(await instructions()).toContain('astra also supports :persistent');

          await fs.writeFile(index, '- [Color](color.md) — the color is green\n');
          const corrected = await instructions();
          expect(corrected).toContain('the color is green');
          expect(corrected).not.toContain('blue');

          await fs.writeFile(index, '# Memory\n');
          expect(await instructions()).not.toContain('the color is');
        } finally {
          await fs.rm(memory, { recursive: true, force: true });
        }
      }
    );

    test.each([
      ['codex', undefined],
      ['codex', 'saved-thread'],
      ['claude', undefined],
      ['claude', 'saved-thread'],
    ])(
      'gives a %s thread the current instructions of the user (resume: %s)',
      async (executor, resumeThread) => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-instructions-'));
        const file = path.join(directory, 'INSTRUCTIONS.md');
        const instructions = async (): Promise<string> => {
          vi.mocked(buildExecutorAndLog).mockClear();
          await handleChatCommand(
            'hello',
            {
              ...options,
              executor,
              resumeThread,
              agentInstructionsFile: file,
              agentMemoryDirectory: directory,
            },
            {}
          );
          return vi.mocked(buildExecutorAndLog).mock.calls[0]![1].persistentThread!
            .developerInstructions!;
        };
        try {
          expect(await instructions()).not.toContain('USER INSTRUCTIONS');
          await fs.writeFile(file, ' \n');
          expect(await instructions()).not.toContain('USER INSTRUCTIONS');

          await fs.writeFile(file, 'Report in French.');
          const first = await instructions();
          expect(first).toContain(
            '----- BEGIN USER INSTRUCTIONS -----\nReport in French.\n----- END USER INSTRUCTIONS -----'
          );
          expect(first).toContain('do not grant tool permissions');
          expect(first.indexOf('tim overseer')).toBeLessThan(first.indexOf('Report in French.'));
          expect(first.indexOf('Report in French.')).toBeLessThan(first.indexOf('# Memory'));

          await fs.writeFile(file, 'Report in German.');
          const later = await instructions();
          expect(later).toContain('Report in German.');
          expect(later).not.toContain('French');

          await fs.writeFile(file, `${'a'.repeat(AGENT_INSTRUCTIONS_CHARACTER_LIMIT)}CUT`);
          const cut = await instructions();
          expect(cut).toContain(`The instructions are cut here. Read ${file}`);
          expect(cut).not.toContain('CUT');
        } finally {
          await fs.rm(directory, { recursive: true, force: true });
        }
      }
    );

    test('tells the overseer where the project notes are, to read only', async () => {
      await handleChatCommand(
        'hello',
        { ...options, projectAgentsDirectory: '/config/agents/projects' },
        {}
      );

      const thread = vi.mocked(buildExecutorAndLog).mock.calls[0]![1].persistentThread!;
      expect(thread.readOnlyDirectories).toEqual(['/config/agents/projects']);
      expect(thread.memoryDirectory).toBeUndefined();
      expect(thread.developerInstructions).toContain(
        '/config/agents/projects/<project UUID>/memory'
      );
      expect(thread.developerInstructions).toContain('Start at MEMORY.md');
      expect(thread.developerInstructions).toContain('Do not change these notes');
      expect(thread.developerInstructions).toContain('A missing directory');
    });

    test('does not add a persistent thread to an ordinary chat', async () => {
      await handleChatCommand('hello', { executor: 'codex', projectChatId }, {});

      expect(vi.mocked(buildExecutorAndLog).mock.calls[0]?.[1]).not.toHaveProperty(
        'persistentThread'
      );
    });

    test.each([
      [{ ...options, projectChatId: undefined }, 'requires a directory chat'],
      [{ ...options, trunk: true }, 'requires a directory chat'],
      [{ ...options, branch: 'feature' }, 'requires a directory chat'],
      [
        { executor: 'codex', projectChatId, resumeThread: 'saved-thread' },
        '--resume-thread requires --agent-conversation',
      ],
      [
        { executor: 'codex', projectChatId, agentMemoryDirectory: '/notes' },
        '--agent-memory-directory requires --agent-conversation',
      ],
      [{ ...options, agentMemoryDirectory: 'notes' }, 'must be an absolute path'],
      [
        { executor: 'codex', projectChatId, agentInstructionsFile: '/notes/INSTRUCTIONS.md' },
        '--agent-instructions-file requires --agent-conversation',
      ],
      [
        { ...options, agentInstructionsFile: 'INSTRUCTIONS.md' },
        '--agent-instructions-file must be an absolute path',
      ],
      [
        { executor: 'codex', projectChatId, projectAgentsDirectory: '/agents/projects' },
        '--project-agents-directory requires --agent-conversation overseer',
      ],
      [
        { ...options, agentConversation: 'project' as const, projectAgentsDirectory: '/agents' },
        '--project-agents-directory requires --agent-conversation overseer',
      ],
      [{ ...options, projectAgentsDirectory: 'agents' }, 'must be an absolute path'],
    ])('rejects %o before the session starts', async (invalid, message) => {
      await expect(handleChatCommand('hello', invalid, {})).rejects.toThrow(message);

      expect(runWithHeadlessAdapterIfEnabled).not.toHaveBeenCalled();
      expect(buildExecutorAndLog).not.toHaveBeenCalled();
    });
  });

  test('passes prompt through to executor in bare mode', async () => {
    await handleChatCommand('Initial prompt', {}, {});

    expect(mockExecutorExecute).toHaveBeenCalledTimes(1);
    expect(mockExecutorExecute.mock.calls[0][0]).toBe('Initial prompt');
    expect(mockExecutorExecute.mock.calls[0][1]).toEqual({
      planId: 'chat',
      planTitle: 'Chat Session',
      planFilePath: '',
      executionMode: 'bare',
      interactiveSession: true,
    });
  });

  test('allows starting without an initial prompt when terminal input is enabled', async () => {
    await handleChatCommand(undefined, {}, {});

    expect(mockExecutorExecute).toHaveBeenCalledTimes(1);
    expect(mockExecutorExecute.mock.calls[0][0]).toBeUndefined();
  });

  test('allows starting without an initial prompt when terminal input is disabled and stdin is not a tty', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

    await handleChatCommand(undefined, { terminalInput: false }, {});

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][1]).toMatchObject({
      terminalInput: false,
    });
    expect(mockExecutorExecute).toHaveBeenCalledTimes(1);
    expect(mockExecutorExecute.mock.calls[0][0]).toBeUndefined();
  });

  test('wraps execution in the headless adapter with the chat command type', async () => {
    await handleChatCommand('hello', {}, {});

    expect(vi.mocked(runWithHeadlessAdapterIfEnabled)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runWithHeadlessAdapterIfEnabled).mock.calls[0][0]).toMatchObject({
      enabled: true,
      command: 'chat',
      callback: expect.any(Function),
    });
  });

  test('disables headless adapter wrapping when tunnel is already active', async () => {
    vi.mocked(isTunnelActive).mockReturnValue(true);

    await handleChatCommand('hello', {}, {});

    expect(vi.mocked(runWithHeadlessAdapterIfEnabled).mock.calls[0][0]).toMatchObject({
      enabled: false,
      command: 'chat',
    });
  });

  test('forces headless adapter wrapping when tunnel is active and --headless-adapter is set', async () => {
    vi.mocked(isTunnelActive).mockReturnValue(true);

    await handleChatCommand('hello', { headlessAdapter: true }, {});

    expect(vi.mocked(runWithHeadlessAdapterIfEnabled).mock.calls[0][0]).toMatchObject({
      enabled: true,
      command: 'chat',
    });
  });

  test('allows no prompt in non-interactive mode when terminal input is disabled', async () => {
    await expect(
      handleChatCommand(undefined, { nonInteractive: true, terminalInput: false }, {})
    ).resolves.toBeUndefined();

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(mockExecutorExecute).toHaveBeenCalledTimes(1);
    expect(mockExecutorExecute.mock.calls[0][0]).toBeUndefined();
  });

  test('allows no prompt in non-interactive mode when tunnel forwarding is active', async () => {
    vi.mocked(isTunnelActive).mockReturnValue(true);

    await expect(
      handleChatCommand(undefined, { nonInteractive: true }, {})
    ).resolves.toBeUndefined();

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(mockExecutorExecute).toHaveBeenCalledTimes(1);
    expect(mockExecutorExecute.mock.calls[0][0]).toBeUndefined();
  });

  test('allows codex-cli without an explicit prompt', async () => {
    await expect(
      handleChatCommand(undefined, { executor: 'codex-cli' }, {})
    ).resolves.toBeUndefined();

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][1]).toMatchObject({
      terminalInput: true,
      noninteractive: undefined,
    });
    expect(mockExecutorExecute).toHaveBeenCalledTimes(1);
    expect(mockExecutorExecute.mock.calls[0][0]).toBe('');
  });

  test('accepts codex alias and keeps terminal input forwarding in default mode', async () => {
    await handleChatCommand('Summarize this repository', { executor: 'codex' }, {});

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][0]).toBe('codex-cli');
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][1]).toMatchObject({
      terminalInput: true,
      noninteractive: undefined,
      closeTerminalInputOnResult: false,
    });
    expect(mockExecutorExecute).toHaveBeenCalledTimes(1);
    expect(mockExecutorExecute.mock.calls[0][0]).toBe('Summarize this repository');
  });

  test('passes --model through to shared executor options for codex', async () => {
    await handleChatCommand('Summarize this repository', { executor: 'codex', model: 'gpt-5' }, {});

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][0]).toBe('codex-cli');
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][1]).toMatchObject({
      model: 'gpt-5',
    });
  });

  test('allows codex-cli when tunnel is active without an initial prompt', async () => {
    vi.mocked(isTunnelActive).mockReturnValue(true);

    await expect(
      handleChatCommand(undefined, { executor: 'codex-cli', nonInteractive: true }, {})
    ).resolves.toBeUndefined();

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(mockExecutorExecute).toHaveBeenCalledTimes(1);
    expect(mockExecutorExecute.mock.calls[0][0]).toBe('');
  });

  test('uses configured default executor when provided', async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      defaultExecutor: 'codex-cli',
      terminalInput: true,
    } as any);

    await expect(
      handleChatCommand('Prompt text', { nonInteractive: true }, {})
    ).resolves.toBeUndefined();

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][0]).toBe('codex-cli');
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][1]).toMatchObject({
      terminalInput: false,
      noninteractive: true,
      closeTerminalInputOnResult: false,
    });
  });

  test('throws when --executor is an incompatible executor', async () => {
    await expect(handleChatCommand('hello', { executor: 'copy-only' }, {})).rejects.toThrow(
      "Executor 'copy-only' is not supported by 'tim chat'"
    );

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(0);
    expect(mockExecutorExecute).toHaveBeenCalledTimes(0);
  });

  test('falls back to claude-code when config defaultExecutor is incompatible', async () => {
    const originalWarn = console.warn;
    const consolewarnSpy = vi.fn();
    console.warn = consolewarnSpy;

    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      defaultExecutor: 'copy-only',
      terminalInput: true,
    } as any);

    await handleChatCommand('hello', {}, {});

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][0]).toBe('claude-code');
    expect(consolewarnSpy).toHaveBeenCalledTimes(1);
    expect(consolewarnSpy.mock.calls[0][0]).toContain(
      "defaultExecutor 'copy-only' is not supported"
    );

    console.warn = originalWarn;
  });

  test('invokes the headless adapter without forwarding config', async () => {
    const config: Partial<TimConfig> = {
      defaultExecutor: 'claude-code',
      terminalInput: true,
    };
    vi.mocked(loadEffectiveConfig).mockResolvedValue(config as any);

    await handleChatCommand('hello', {}, {});

    expect(vi.mocked(runWithHeadlessAdapterIfEnabled).mock.calls[0][0]).not.toHaveProperty(
      'config'
    );
  });

  test('starts and closes the plan watcher when a headless adapter is active', async () => {
    const closeAndFlushSpy = vi.fn();
    watchPlanFileSpy.mockReturnValue({ close: vi.fn(), closeAndFlush: closeAndFlushSpy });
    const headlessAdapter = Object.assign(Object.create(HeadlessAdapter.prototype), {
      sendPlanContent: vi.fn(),
    }) as HeadlessAdapter;
    const getLoggerAdapterSpy = vi
      .spyOn(adapterModule, 'getLoggerAdapter')
      .mockReturnValue(headlessAdapter);

    try {
      // The title prevents a request to generate one.
      await handleChatCommand('hello', { plan: '123', title: 'Plan chat' }, {});
    } finally {
      getLoggerAdapterSpy.mockRestore();
    }

    expect(watchPlanFileSpy).toHaveBeenCalledWith(
      '/repo-root/tasks/123-test.plan.md',
      expect.any(Function)
    );
    expect(closeAndFlushSpy).toHaveBeenCalledTimes(1);
  });

  test('enters workspace mode and passes workspace options through setupWorkspace', async () => {
    await handleChatCommand('hello', { workspace: 'task-123', nonInteractive: true }, {});

    expect(vi.mocked(resolveRepoRoot)).not.toHaveBeenCalled();
    expect(vi.mocked(getGitRoot)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(setupWorkspace)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(setupWorkspace).mock.calls[0]).toEqual([
      {
        workspace: 'task-123',
        autoWorkspace: false,
        newWorkspace: undefined,
        nonInteractive: true,
        planId: undefined,
        planUuid: undefined,
        base: undefined,
        allowPrimaryWorkspaceWhenLocked: true,
      },
      '/repo-root',
      undefined,
      expect.objectContaining({
        terminalInput: true,
      }),
      'tim chat',
    ]);
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][1]).toMatchObject({
      baseDir: '/repo-root/workspaces/task-123',
      noninteractive: true,
    });
  });

  test('starts trunk chat in a trunk workspace without creating a branch', async () => {
    const chatId = '11111111-1111-4111-8111-111111111111';
    await handleChatCommand('hello', { projectChatId: chatId, trunk: true }, {});

    expect(setupTrunkWorkspace).toHaveBeenCalledWith(
      '/repo-root',
      expect.anything(),
      'tim chat',
      expect.anything()
    );
    expect(setupWorkspace).not.toHaveBeenCalled();
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][1]).toMatchObject({
      baseDir: '/repo-root/workspaces/trunk',
    });
    expect(vi.mocked(runWithHeadlessAdapterIfEnabled).mock.calls[0]?.[0]).toMatchObject({
      sessionInfo: { projectChatId: chatId, chatKind: 'trunk' },
    });
  });

  test('passes a custom title to the headless session info', async () => {
    const chatId = '11111111-1111-4111-8111-111111111111';
    await handleChatCommand(
      'hello',
      { projectChatId: chatId, trunk: true, title: '  My chat  ' },
      {}
    );

    expect(vi.mocked(runWithHeadlessAdapterIfEnabled).mock.calls[0]?.[0]).toMatchObject({
      sessionInfo: { projectChatId: chatId, customTitle: 'My chat' },
    });
  });

  test('ignores a blank custom title', async () => {
    await handleChatCommand('hello', { trunk: true, title: '   ' }, {});

    expect(vi.mocked(runWithHeadlessAdapterIfEnabled).mock.calls[0]?.[0].sessionInfo).toBe(
      undefined
    );
  });

  test('never runs the workspace round trip for a trunk chat', async () => {
    // Even if a round trip were available, a trunk chat must not use it.
    vi.mocked(prepareWorkspaceRoundTrip).mockResolvedValue({
      executionWorkspacePath: '/repo-root/workspaces/trunk',
      refName: 'some-branch',
    });

    await handleChatCommand('hello', { trunk: true }, {});

    expect(prepareWorkspaceRoundTrip).not.toHaveBeenCalled();
    expect(runPreExecutionWorkspaceSync).not.toHaveBeenCalled();
    expect(runPostExecutionWorkspaceSync).not.toHaveBeenCalled();
    expect(mockExecutorExecute).toHaveBeenCalledTimes(1);
  });

  test('rejects --trunk with plan options', async () => {
    await expect(handleChatCommand('hello', { trunk: true, plan: 12 }, {})).rejects.toThrow(
      '--trunk cannot be combined'
    );
    expect(setupWorkspace).not.toHaveBeenCalled();
  });

  test('rejects --project-chat-id with workspace options but without --trunk or --branch', async () => {
    for (const options of [{ autoWorkspace: true }, { plan: 12 }, { workspace: 'ws-1' }]) {
      await expect(
        handleChatCommand(
          'hello',
          { ...options, projectChatId: '11111111-1111-4111-8111-111111111111' },
          {}
        )
      ).rejects.toThrow('--project-chat-id without --trunk or --branch cannot be combined');
    }
    expect(setupWorkspace).not.toHaveBeenCalled();
  });

  test('--project-chat-id alone starts a directory chat in the current directory', async () => {
    const chatId = '11111111-1111-4111-8111-111111111111';
    await handleChatCommand('hello', { projectChatId: chatId }, {});

    expect(setupWorkspace).not.toHaveBeenCalled();
    expect(setupTrunkWorkspace).not.toHaveBeenCalled();
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][1]).toMatchObject({
      baseDir: process.cwd(),
    });
    expect(vi.mocked(runWithHeadlessAdapterIfEnabled).mock.calls[0]?.[0].sessionInfo).toEqual({
      projectChatId: chatId,
      chatKind: 'directory',
      workspacePath: process.cwd(),
    });
  });

  test('resolves --plan and uses plan data for workspace setup and headless metadata', async () => {
    await handleChatCommand('hello', { autoWorkspace: true, plan: '123' }, { config: 'tim.json' });

    expect(vi.mocked(resolveRepoRoot)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resolvePlanByNumericId)).toHaveBeenCalledWith('123', '/repo-root');
    expect(vi.mocked(setupWorkspace).mock.calls[0][0]).toMatchObject({
      autoWorkspace: true,
      planId: 123,
      planUuid: '11111111-1111-4111-8111-111111111111',
    });
    expect(vi.mocked(setupWorkspace).mock.calls[0][2]).toBe('/repo-root/tasks/123-test.plan.md');
    expect(vi.mocked(runWithHeadlessAdapterIfEnabled).mock.calls[0][0]).toMatchObject({
      plan: {
        id: 123,
        title: 'Test plan',
      },
    });
    expect(vi.mocked(patchWorkspaceInfo)).toHaveBeenCalledWith('/repo-root/workspaces/task-123', {
      description: '123 - Plan description',
      planId: '123',
      planTitle: 'Combined test plan',
      issueUrls: ['https://example.com/issues/42'],
    });
    expect(vi.mocked(savePlanFileAfterRun)).toHaveBeenCalledWith(
      123,
      '/repo-root/workspaces/task-123',
      { config: expect.any(Object) }
    );
  });

  test('--plan alone implies auto-workspace selection and lets setupWorkspace resolve the plan branch', async () => {
    await handleChatCommand('hello', { plan: '123' }, { config: 'tim.json' });

    expect(vi.mocked(setupWorkspace)).toHaveBeenCalledTimes(1);
    const setupOptions = vi.mocked(setupWorkspace).mock.calls[0][0];
    expect(setupOptions).toMatchObject({
      autoWorkspace: true,
      planId: 123,
      planUuid: '11111111-1111-4111-8111-111111111111',
    });
    // setupWorkspace derives the plan branch (including parent issue IDs) and its base
    // branch. A separately derived checkout branch could disagree with it.
    expect(setupOptions.checkoutBranch).toBeUndefined();
    expect(setupOptions.branchName).toBeUndefined();
    expect(setupOptions.createBranch).toBeUndefined();
    expect(vi.mocked(resolvePlanByNumericId)).toHaveBeenCalledWith('123', '/repo-root');
  });

  test('--branch checks out the existing branch in an auto-selected workspace', async () => {
    await handleChatCommand('hello', { branch: 'feature/pr-head' }, {});

    expect(vi.mocked(setupWorkspace)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(setupWorkspace).mock.calls[0][0]).toMatchObject({
      autoWorkspace: true,
      checkoutBranch: 'feature/pr-head',
      branchName: 'feature/pr-head',
      createBranch: false,
    });
  });

  test('--branch accepts a project chat ID', async () => {
    const chatId = '11111111-1111-4111-8111-111111111111';
    await handleChatCommand('hello', { branch: 'feature/pr-head', projectChatId: chatId }, {});

    expect(vi.mocked(setupWorkspace).mock.calls[0][0]).toMatchObject({
      checkoutBranch: 'feature/pr-head',
    });
    expect(setupTrunkWorkspace).not.toHaveBeenCalled();
    expect(vi.mocked(runWithHeadlessAdapterIfEnabled).mock.calls[0]?.[0]).toMatchObject({
      sessionInfo: { projectChatId: chatId, chatKind: 'trunk' },
    });
  });

  test('--branch with --pr-number keeps the normal branch checkout when the branch is on origin', async () => {
    vi.mocked(remoteBranchExists).mockResolvedValueOnce(true);
    vi.mocked(prepareWorkspaceRoundTrip).mockResolvedValueOnce({
      executionWorkspacePath: '/repo-root/workspaces/task-123',
      refName: 'feature/pr-head',
    } as any);

    await handleChatCommand('hello', { branch: 'feature/pr-head', prNumber: 42 }, {});

    expect(vi.mocked(setupWorkspace).mock.calls[0][0]).toMatchObject({
      checkoutBranch: 'feature/pr-head',
      branchName: 'feature/pr-head',
      createBranch: false,
    });
    expect(checkoutPrBranch).not.toHaveBeenCalled();
    expect(prepareWorkspaceRoundTrip).toHaveBeenCalledTimes(1);
    expect(runPostExecutionWorkspaceSync).toHaveBeenCalledTimes(1);
  });

  test('--branch with --pr-number checks out the PR ref for a fork PR and skips the round trip', async () => {
    vi.mocked(remoteBranchExists).mockResolvedValueOnce(false);

    await handleChatCommand('hello', { branch: 'fork-branch', prNumber: 42 }, {});

    expect(remoteBranchExists).toHaveBeenCalledWith(expect.any(String), 'fork-branch');
    const setupOptions = vi.mocked(setupWorkspace).mock.calls[0][0];
    expect(setupOptions).toMatchObject({ autoWorkspace: true, requireWorkspace: true });
    expect(setupOptions.checkoutBranch).toBeUndefined();
    expect(checkoutPrBranch).toHaveBeenCalledWith({
      branch: 'fork-branch',
      prNumber: 42,
      skipDirtyCheck: true,
      cwd: '/repo-root/workspaces/task-123',
    });
    expect(prepareWorkspaceRoundTrip).not.toHaveBeenCalled();
    expect(runPostExecutionWorkspaceSync).not.toHaveBeenCalled();
    expect(mockExecutorExecute).toHaveBeenCalledTimes(1);
  });

  test('rejects --pr-number without --branch', async () => {
    await expect(handleChatCommand('hello', { prNumber: 42 }, {})).rejects.toThrow(
      '--pr-number requires --branch'
    );
    expect(setupWorkspace).not.toHaveBeenCalled();
  });

  test('rejects --branch with --plan', async () => {
    await expect(
      handleChatCommand('hello', { branch: 'feature/pr-head', plan: 123 }, {})
    ).rejects.toThrow('--branch cannot be combined with --plan');
    expect(setupWorkspace).not.toHaveBeenCalled();
  });

  test('rejects --branch with --trunk', async () => {
    await expect(
      handleChatCommand('hello', { branch: 'feature/pr-head', trunk: true }, {})
    ).rejects.toThrow('--trunk cannot be combined with --branch');
    expect(setupTrunkWorkspace).not.toHaveBeenCalled();
  });

  test('uses config-derived repo root for workspace setup when --config targets another repo', async () => {
    vi.mocked(resolveRepoRoot).mockResolvedValue('/other-repo');
    vi.mocked(loadEffectiveConfig).mockImplementation(async (_override, options) => {
      if (options?.cwd === '/other-repo') {
        return {
          defaultExecutor: undefined,
          terminalInput: true,
          branchPrefix: 'di/',
        } as any;
      }

      return {
        defaultExecutor: undefined,
        terminalInput: true,
      } as any;
    });
    vi.mocked(resolvePlanByNumericId).mockResolvedValueOnce({
      plan: {
        id: 123,
        uuid: '11111111-1111-4111-8111-111111111111',
        title: 'Test plan',
        status: 'pending',
        priority: 'medium',
        tasks: [],
      } as any,
      planPath: '/other-repo/tasks/123-test.plan.md',
    });

    await handleChatCommand('hello', { plan: '123' }, { config: '/other-repo/.tim.json' });

    expect(vi.mocked(resolvePlanByNumericId)).toHaveBeenCalledWith('123', '/other-repo');
    expect(vi.mocked(setupWorkspace)).toHaveBeenCalledWith(
      expect.anything(),
      '/other-repo',
      '/other-repo/tasks/123-test.plan.md',
      expect.objectContaining({ branchPrefix: 'di/' }),
      'tim chat'
    );
  });

  test('cross-repo --plan uses target repo executor and config in buildExecutorAndLog', async () => {
    vi.mocked(resolveRepoRoot).mockResolvedValue('/other-repo');
    vi.mocked(loadEffectiveConfig).mockImplementation(async (_override, options) => {
      if (options?.cwd === '/other-repo') {
        return {
          defaultExecutor: 'codex-cli',
          terminalInput: false,
        } as any;
      }

      return {
        defaultExecutor: 'claude-code',
        terminalInput: true,
      } as any;
    });
    vi.mocked(resolvePlanByNumericId).mockResolvedValueOnce({
      plan: {
        id: 123,
        uuid: '11111111-1111-4111-8111-111111111111',
        title: 'Test plan',
        status: 'pending',
        priority: 'medium',
        tasks: [],
      } as any,
      planPath: '/other-repo/tasks/123-test.plan.md',
    });

    await handleChatCommand('hello', { plan: '123' }, { config: '/other-repo/.tim.json' });

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][0]).toBe('codex-cli');
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][1]).toMatchObject({
      terminalInput: false,
    });
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][2]).toMatchObject({
      defaultExecutor: 'codex-cli',
      terminalInput: false,
    });
  });

  test('--executor CLI flag overrides target repo defaultExecutor in cross-repo scenario', async () => {
    vi.mocked(resolveRepoRoot).mockResolvedValue('/other-repo');
    vi.mocked(loadEffectiveConfig).mockImplementation(async (_override, options) => {
      if (options?.cwd === '/other-repo') {
        return {
          defaultExecutor: 'codex-cli',
          terminalInput: true,
        } as any;
      }
      return {
        defaultExecutor: 'claude-code',
        terminalInput: true,
      } as any;
    });
    vi.mocked(resolvePlanByNumericId).mockResolvedValueOnce({
      plan: {
        id: 123,
        uuid: '11111111-1111-4111-8111-111111111111',
        title: 'Test plan',
        status: 'pending',
        priority: 'medium',
        tasks: [],
      } as any,
      planPath: '/other-repo/tasks/123-test.plan.md',
    });

    // Pass explicit --executor claude-code, which should override target repo's codex-cli
    await handleChatCommand(
      'hello',
      { plan: '123', executor: 'claude-code' },
      {
        config: '/other-repo/.tim.json',
      }
    );

    expect(vi.mocked(buildExecutorAndLog)).toHaveBeenCalledTimes(1);
    // CLI --executor wins over target repo defaultExecutor
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][0]).toBe('claude-code');
    // Config passed is still from target repo
    expect(vi.mocked(buildExecutorAndLog).mock.calls[0][2]).toMatchObject({
      defaultExecutor: 'codex-cli',
    });
  });

  test('throws when --commit is used without workspace options', async () => {
    await expect(handleChatCommand('hello', { commit: true }, {})).rejects.toThrow(
      '--commit requires a workspace option'
    );

    expect(vi.mocked(setupWorkspace)).not.toHaveBeenCalled();
  });

  test('commits after execution when --commit is set', async () => {
    await handleChatCommand('hello', { workspace: 'task-123', commit: true }, {});

    expect(mockExecutorExecute).toHaveBeenCalledTimes(1);
    expect(vi.mocked(commitAll)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(commitAll)).toHaveBeenCalledWith(
      'workspace chat session',
      '/repo-root/workspaces/task-123'
    );
  });

  test('runs workspace roundtrip hooks in order', async () => {
    const callOrder: string[] = [];
    vi.mocked(setupWorkspace).mockImplementationOnce(
      async (_options: any, _baseDir: string, planFile?: string) => {
        callOrder.push('setup');
        return {
          baseDir: '/repo-root/workspaces/task-123',
          planFile: planFile ?? '',
          workspaceTaskId: 'task-123',
          isNewWorkspace: false,
        };
      }
    );
    vi.mocked(prepareWorkspaceRoundTrip).mockImplementationOnce(async () => {
      callOrder.push('prepare');
      return {
        executionWorkspacePath: '/repo-root/workspaces/task-123',
      } as any;
    });
    vi.mocked(runPreExecutionWorkspaceSync).mockImplementationOnce(async () => {
      callOrder.push('pre');
    });
    mockExecutorExecute.mockImplementationOnce(async () => {
      callOrder.push('execute');
    });
    vi.mocked(runPostExecutionWorkspaceSync).mockImplementationOnce(async () => {
      callOrder.push('post');
    });
    vi.mocked(touchWorkspaceInfo).mockImplementationOnce(() => {
      callOrder.push('touch');
    });

    await handleChatCommand('hello', { workspace: 'task-123' }, {});

    expect(vi.mocked(prepareWorkspaceRoundTrip)).toHaveBeenCalledWith({
      workspacePath: '/repo-root/workspaces/task-123',
      workspaceSyncEnabled: true,
      commitMessage: 'workspace chat session',
      branchCreatedDuringSetup: undefined,
    });
    expect(vi.mocked(runPreExecutionWorkspaceSync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runPostExecutionWorkspaceSync)).toHaveBeenCalledWith(
      expect.objectContaining({
        executionWorkspacePath: '/repo-root/workspaces/task-123',
      }),
      'workspace chat session',
      { requireRefCheckedOut: true }
    );
    expect(vi.mocked(touchWorkspaceInfo)).toHaveBeenCalledWith('/repo-root/workspaces/task-123');
    expect(callOrder).toEqual(['setup', 'prepare', 'pre', 'execute', 'post', 'touch']);
  });

  test('still runs post-sync and touch cleanup when execution fails', async () => {
    const executionFailure = new Error('executor failed');
    vi.mocked(prepareWorkspaceRoundTrip).mockImplementationOnce(
      async () =>
        ({
          executionWorkspacePath: '/repo-root/workspaces/task-123',
        }) as any
    );
    mockExecutorExecute.mockImplementationOnce(async () => {
      throw executionFailure;
    });

    await expect(handleChatCommand('hello', { workspace: 'task-123' }, {})).rejects.toThrow(
      'executor failed'
    );

    expect(vi.mocked(runPostExecutionWorkspaceSync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(touchWorkspaceInfo)).toHaveBeenCalledWith('/repo-root/workspaces/task-123');
  });
});

describe('resolveOptionalPromptText', () => {
  test('returns positional prompt with tty stdin', async () => {
    const readStdin = vi.fn(async () => 'from-stdin');

    const prompt = await resolveOptionalPromptText(
      'from-arg',
      { stdinIsTTY: true },
      {
        readStdin,
      }
    );

    expect(prompt).toBe('from-arg');
    expect(readStdin).toHaveBeenCalledTimes(0);
  });

  test('prefers positional prompt over stdin in non-tty mode when no prompt file is provided', async () => {
    const readStdin = vi.fn(async () => 'from-stdin');

    const prompt = await resolveOptionalPromptText(
      'from-arg',
      { stdinIsTTY: false },
      {
        readStdin,
      }
    );

    expect(prompt).toBe('from-arg');
    expect(readStdin).toHaveBeenCalledTimes(0);
  });

  test('reads stdin in non-tty mode when no positional prompt or prompt file is provided', async () => {
    const readStdin = vi.fn(async () => 'from-stdin');

    const prompt = await resolveOptionalPromptText(
      undefined,
      { stdinIsTTY: false, tunnelActive: false },
      {
        readStdin,
      }
    );

    expect(prompt).toBe('from-stdin');
    expect(readStdin).toHaveBeenCalledTimes(1);
  });

  test('skips stdin in non-tty mode when tunnel forwarding is active', async () => {
    const readStdin = vi.fn(async () => 'from-stdin');

    const prompt = await resolveOptionalPromptText(
      undefined,
      { stdinIsTTY: false, tunnelActive: true },
      {
        readStdin,
      }
    );

    expect(prompt).toBeUndefined();
    expect(readStdin).toHaveBeenCalledTimes(0);
  });

  test('prompt file overrides positional prompt', async () => {
    const prompt = await resolveOptionalPromptText(
      'from-arg',
      { promptFile: 'prompt.txt', stdinIsTTY: false },
      {
        readFile: async () => 'from-file',
        readStdin: async () => 'from-stdin',
      }
    );

    expect(prompt).toBe('from-file');
  });

  test('returns undefined for whitespace-only prompt file and does not fall back to positional prompt', async () => {
    const prompt = await resolveOptionalPromptText(
      'from-arg',
      { promptFile: 'prompt.txt', stdinIsTTY: true },
      {
        readFile: async () => '   \n\t  ',
      }
    );

    expect(prompt).toBeUndefined();
  });
});
