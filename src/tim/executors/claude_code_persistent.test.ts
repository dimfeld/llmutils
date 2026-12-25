import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { runWithLogger } from '../../logging/adapter.js';
import { ConsoleAdapter } from '../../logging/console.js';
import { HeadlessAdapter } from '../../logging/headless_adapter.js';
import type { StructuredMessage } from '../../logging/structured_messages.js';
import { closeDatabaseForTesting } from '../db/database.js';
import { ClaudeCodeExecutor } from './claude_code.js';
import { addPermissionToFile } from './claude_code/permissions_mcp_setup.js';
import type { ExecutorCommonOptions } from './types.js';

/** Speaks the stream-json protocol of `claude`, and records how it was started. */
const FAKE_CLAUDE = `
const fs = require('node:fs');
const args = process.argv.slice(2);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const scenario = process.env.FAKE_CLAUDE_SCENARIO;
const config = value('--mcp-config');
fs.writeFileSync(process.env.FAKE_CLAUDE_LAUNCH, JSON.stringify({
  args,
  cwd: process.cwd(),
  autoMemoryOff: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? null,
  mcpServers: config ? Object.keys(JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers) : [],
}));
const id = value('--session-id') ?? value('--resume') ?? 'ordinary';
const emit = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
if (scenario === 'missing') {
  const text = 'No conversation found with session ID: ' + id;
  process.stderr.write(text + '\\n');
  emit({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
    session_id: 'other', errors: [text], startup_failure_reason: 'resume_target_not_found' });
  process.exit(1);
}
if (scenario === 'crash') {
  process.stderr.write('Not logged in\\n');
  process.exit(1);
}
let failed = false;
let buffered = '';
process.stdin.on('data', (data) => {
  buffered += data;
  const lines = buffered.split('\\n');
  buffered = lines.pop();
  for (const line of lines) {
    const session_id = scenario === 'wrong-id' ? 'wrong-session' : id;
    emit({ type: 'system', subtype: 'init', session_id, model: 'claude-haiku-5-5', tools: [], mcp_servers: [] });
    if (scenario === 'compact') {
      emit({ type: 'system', subtype: 'compact_boundary', session_id, compact_metadata: { trigger: 'manual', pre_tokens: 10 } });
    }
    failed = scenario === 'error-turn';
    emit(failed
      ? { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1, session_id, errors: ['The tool broke'] }
      : { type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'ok', duration_ms: 1, session_id });
  }
});
process.stdin.on('end', () => process.exit(failed ? 1 : 0));
`;

interface Launch {
  args: string[];
  cwd: string;
  mcpServers: string[];
  autoMemoryOff: string | null;
}

describe('ClaudeCodeExecutor persistent thread', () => {
  let tempDir: string;
  let baseDir: string;
  let launchFile: string;
  let sent: StructuredMessage[];
  let errors: string[];
  let adapter: HeadlessAdapter;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'claude-persistent-')));
    // The directory of the agent is inside a repository that has nothing to do with it.
    Bun.spawnSync(['git', 'init', '-q', tempDir]);
    baseDir = path.join(tempDir, 'agents', 'overseer');
    await fs.mkdir(baseDir, { recursive: true });
    launchFile = path.join(tempDir, 'launch.json');
    const bin = path.join(tempDir, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'claude'), `#!/usr/bin/env bun\n${FAKE_CLAUDE}`, {
      mode: 0o755,
    });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    vi.stubEnv('XDG_CACHE_HOME', path.join(tempDir, 'cache'));
    vi.stubEnv('FAKE_CLAUDE_LAUNCH', launchFile);
    vi.stubEnv('FAKE_CLAUDE_SCENARIO', 'ok');
    vi.stubEnv('ALLOW_ALL_TOOLS', '');
    vi.stubEnv('CLAUDE_CODE_MCP', '');
    closeDatabaseForTesting();

    sent = [];
    errors = [];
    adapter = new HeadlessAdapter({ command: 'chat' }, new ConsoleAdapter());
    vi.spyOn(adapter, 'sendStructured').mockImplementation((message) => {
      sent.push(message);
    });
    vi.spyOn(adapter, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.join(' '));
    });
  });

  afterEach(async () => {
    await adapter.destroy();
    closeDatabaseForTesting();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function run(
    shared: Partial<ExecutorCommonOptions> = {},
    options: Record<string, unknown> = {}
  ): Promise<unknown> {
    const executor = new ClaudeCodeExecutor(
      options,
      {
        baseDir,
        persistentThread: { developerInstructions: 'You are the overseer.' },
        sessionManagementTools: 'manager',
        showImageTool: true,
        ...shared,
      },
      {} as never
    );
    return runWithLogger(adapter, () =>
      executor.execute('hello', {
        planId: 'chat',
        planTitle: 'Chat Session',
        planFilePath: '',
        executionMode: 'bare',
        interactiveSession: true,
      })
    );
  }

  const launch = async (): Promise<Launch> => JSON.parse(await fs.readFile(launchFile, 'utf8'));
  const argument = (args: string[], name: string): string | undefined =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const sentOfType = (type: StructuredMessage['type']) => sent.filter((each) => each.type === type);

  test('creates a session with an ID, and resumes it with the same tools', async () => {
    await run();
    const first = await launch();
    const id = argument(first.args, '--session-id')!;

    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.args).not.toContain('--resume');
    expect(first.args).not.toContain('--no-session-persistence');
    expect(first.cwd).toBe(baseDir);
    expect(argument(first.args, '--append-system-prompt')).toBe('You are the overseer.');
    expect(argument(first.args, '--model')).toBe('opus');
    // Approval is on without `permissionsMcp.enabled`.
    expect(argument(first.args, '--permission-prompt-tool')).toBe('mcp__tim__approval_prompt');
    expect(first.mcpServers).toContain('tim');
    expect(sentOfType('agent_session_start')).toMatchObject([
      { sessionId: id, model: 'claude-haiku-5-5' },
    ]);

    await run({
      persistentThread: { resumeThreadId: id, developerInstructions: 'You are the overseer.' },
      model: 'haiku:low',
    });
    const second = await launch();

    expect(argument(second.args, '--resume')).toBe(id);
    expect(second.args).not.toContain('--session-id');
    expect(second.cwd).toBe(baseDir);
    expect(argument(second.args, '--append-system-prompt')).toBe('You are the overseer.');
    expect(argument(second.args, '--model')).toBe('haiku');
    expect(argument(second.args, '--effort')).toBe('low');
    expect(argument(second.args, '--allowedTools')).toBe(argument(first.args, '--allowedTools'));
    expect(argument(second.args, '--allowedTools')).toContain('mcp__tim__StartTimSession');
    expect(argument(second.args, '--allowedTools')).toContain('mcp__tim__ShowImage');
    expect(argument(second.args, '--permission-prompt-tool')).toBeDefined();
    expect(second.mcpServers).toContain('tim');
    expect(errors).toEqual([]);
  });

  test('permits reads, and no edits, in a read-only directory', async () => {
    const directory = path.join(tempDir, 'agents', 'projects');

    await run({ persistentThread: { readOnlyDirectories: [directory] } });
    const { args } = await launch();

    expect(argument(args, '--allowedTools')!.split(',')).toContain(`Read(/${directory}/**)`);
    expect(args).not.toContain('--add-dir');
    await expect(fs.stat(directory)).rejects.toThrow();
  });

  test('lets the agent write its memory, and turns off the memory of Claude Code', async () => {
    vi.stubEnv('CLAUDE_CODE_DISABLE_AUTO_MEMORY', undefined);
    const memoryDirectory = path.join(tempDir, 'notes', 'memory');

    await run({ persistentThread: { memoryDirectory } });
    const first = await launch();
    expect(argument(first.args, '--add-dir')).toBe(memoryDirectory);
    expect(first.autoMemoryOff).toBe('1');

    await run({ persistentThread: undefined });
    const ordinary = await launch();
    expect(ordinary.args).not.toContain('--add-dir');
    expect(ordinary.autoMemoryOff).toBeNull();
  });

  test('ignores allow-all from the environment and from the config', async () => {
    vi.stubEnv('ALLOW_ALL_TOOLS', 'true');
    await run();
    expect((await launch()).args).not.toContain('--dangerously-skip-permissions');

    await run({}, { allowAllTools: true });
    const { args } = await launch();
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).toContain('--permission-prompt-tool');
  });

  test('keeps the arguments of an ordinary chat', async () => {
    vi.stubEnv('ALLOW_ALL_TOOLS', 'true');
    await run({ persistentThread: undefined, model: 'not-a-claude-model' });
    const { args, cwd } = await launch();

    expect(cwd).toBe(tempDir);
    expect(args).toContain('--dangerously-skip-permissions');
    expect(argument(args, '--model')).toBe('opus');
    for (const name of ['--session-id', '--resume', '--append-system-prompt']) {
      expect(args).not.toContain(name);
    }
    expect(args).not.toContain('--permission-prompt-tool');
  });

  test('refuses a model that is not a Claude model, and starts no process', async () => {
    await expect(run({ model: 'gpt-6' })).rejects.toThrow('Not a Claude model: gpt-6');
    await expect(fs.stat(launchFile)).rejects.toThrow();
  });

  test('fails a lost session with its cause, without an agent session', async () => {
    vi.stubEnv('FAKE_CLAUDE_SCENARIO', 'missing');

    await expect(run({ persistentThread: { resumeThreadId: 'lost-id' } })).rejects.toThrow(
      'Could not resume Claude session lost-id: No conversation found with session ID: lost-id'
    );

    expect(errors.at(-1)).toContain('Could not resume Claude session lost-id');
    expect(sentOfType('agent_session_start')).toEqual([]);
    expect(sentOfType('agent_session_end')).toEqual([]);
  });

  test('reports the stderr of a process that does not start', async () => {
    vi.stubEnv('FAKE_CLAUDE_SCENARIO', 'crash');

    await expect(run()).rejects.toThrow('Could not start a Claude session: Not logged in');
  });

  test('fails on a different session ID, and does not pass that ID on', async () => {
    vi.stubEnv('FAKE_CLAUDE_SCENARIO', 'wrong-id');

    await expect(run({ persistentThread: { resumeThreadId: 'right-id' } })).rejects.toThrow(
      'Claude reported the session wrong-session, not the expected session right-id'
    );

    expect(errors[0]).toContain('wrong-session');
    expect(JSON.stringify(sent)).not.toContain('wrong-session');
  });

  async function untilTurnEnds(running: Promise<unknown>): Promise<void> {
    await Promise.race([
      vi.waitFor(() => expect(sentOfType('agent_session_end')).toHaveLength(1), 10_000),
      running,
    ]);
  }

  /** What the server does for an idle stop. */
  function requestEnd(): void {
    (
      adapter as unknown as { handleServerMessage(id: string, message: object): void }
    ).handleServerMessage('server', { type: 'end_session' });
  }

  test.each(['ok', 'compact', 'error-turn'])(
    'stays open after a turn, and ends without an error on request (%s)',
    async (scenario) => {
      vi.stubEnv('FAKE_CLAUDE_SCENARIO', scenario);
      let settled = false;
      const running = run({ closeTerminalInputOnResult: false }).finally(() => (settled = true));
      await untilTurnEnds(running);
      await Bun.sleep(50);
      expect(settled).toBe(false);

      requestEnd();
      await running;

      expect(sentOfType('agent_session_end')).toMatchObject([
        { success: scenario !== 'error-turn' },
      ]);
      expect(sentOfType('agent_session_start')).toHaveLength(1);
      expect(errors).toEqual(
        scenario === 'error-turn' ? ['Claude turn failed: The tool broke'] : []
      );
    }
  );

  test('saves "Always Allow" in the directory of the thread', async () => {
    await addPermissionToFile('WebFetch', undefined, baseDir, baseDir);

    const settings = await fs.readFile(
      path.join(baseDir, '.claude', 'settings.local.json'),
      'utf8'
    );
    expect(JSON.parse(settings).permissions.allow).toEqual(['WebFetch']);
  });
});
