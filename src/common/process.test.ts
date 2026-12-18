import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import {
  logSpawn,
  spawnAndLogOutput,
  spawnWithStreamingIO,
  setDebug,
  setQuiet,
  debug,
  quiet,
  createLineSplitter,
} from './process';
import { runWithLogger } from '../logging.ts';
import { getCurrentAgentName, type LoggerAdapter } from '../logging/adapter.ts';
import type { StructuredMessage } from '../logging/structured_messages.ts';

describe('process utilities', () => {
  let originalDebug: boolean;
  let originalQuiet: boolean;

  beforeEach(() => {
    // Save original state
    originalDebug = debug;
    originalQuiet = quiet;
  });

  afterEach(() => {
    // Restore original state
    setDebug(originalDebug);
    setQuiet(originalQuiet);
  });

  describe('logSpawn', () => {
    it('should execute commands successfully', async () => {
      const proc = logSpawn(['echo', 'hello']);
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
    });

    it('should respect debug flag', () => {
      setDebug(true);
      expect(debug).toBe(true);

      setDebug(false);
      expect(debug).toBe(false);
    });

    it('should respect quiet flag', () => {
      setQuiet(true);
      expect(quiet).toBe(true);

      setQuiet(false);
      expect(quiet).toBe(false);
    });

    it('should handle cwd option', async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-logspawn-'));

      try {
        const proc = logSpawn(['pwd'], {
          cwd: tempDir,
          stdout: 'pipe',
        });

        const exitCode = await proc.exited;
        const stdout = await new Response(proc.stdout as ReadableStream).text();

        expect(exitCode).toBe(0);
        expect(await fs.realpath(stdout.trim())).toBe(await fs.realpath(tempDir));
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('should modify stdio options when quiet is enabled', async () => {
      setQuiet(true);

      const proc = logSpawn(['echo', 'test'], {
        stdout: 'inherit', // Should be changed to 'ignore' by logSpawn
        stderr: 'inherit', // Should be changed to 'ignore' by logSpawn
      });

      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
    });
  });

  describe('spawnAndLogOutput', () => {
    it('captures raw stdout and does not send structured output when quiet is true', async () => {
      const captured: StructuredMessage[] = [];
      const logs: unknown[][] = [];
      const adapter: LoggerAdapter = {
        log: (...args: unknown[]) => {
          logs.push(args);
        },
        error: () => {},
        warn: () => {},
        writeStdout: () => {},
        writeStderr: () => {},
        debugLog: () => {},
        sendStructured: (message: StructuredMessage) => {
          captured.push(message);
        },
      };

      await runWithLogger(adapter, async () => {
        const result = await spawnAndLogOutput(['echo', 'hello'], {
          formatStdout: () => ({
            type: 'workflow_progress',
            timestamp: '2026-02-08T00:00:00.000Z',
            message: 'formatted',
          }),
          quiet: true,
        });

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('hello');
      });

      expect(captured).toEqual([]);
      expect(logs).toEqual([]);
    });

    it('captures raw stdout and skips structured arrays when quiet is true', async () => {
      const captured: StructuredMessage[] = [];
      const adapter: LoggerAdapter = {
        log: () => {},
        error: () => {},
        warn: () => {},
        writeStdout: () => {},
        writeStderr: () => {},
        debugLog: () => {},
        sendStructured: (message: StructuredMessage) => {
          captured.push(message);
        },
      };

      await runWithLogger(adapter, async () => {
        const result = await spawnAndLogOutput(['echo', 'hello'], {
          formatStdout: () => [
            {
              type: 'workflow_progress',
              timestamp: '2026-02-08T00:00:00.000Z',
              message: 'first',
            },
            {
              type: 'workflow_progress',
              timestamp: '2026-02-08T00:00:00.000Z',
              message: 'second',
            },
          ],
          quiet: true,
        });

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('hello');
      });

      expect(captured).toEqual([]);
    });

    it('routes structured stdout formatter output via sendStructured and keeps raw stdout', async () => {
      const captured: StructuredMessage[] = [];
      const adapter: LoggerAdapter = {
        log: () => {},
        error: () => {},
        warn: () => {},
        writeStdout: () => {},
        writeStderr: () => {},
        debugLog: () => {},
        sendStructured: (message: StructuredMessage) => {
          captured.push(message);
        },
      };

      await runWithLogger(adapter, async () => {
        const result = await spawnAndLogOutput(['echo', 'hello'], {
          formatStdout: () => ({
            type: 'workflow_progress',
            timestamp: '2026-02-08T00:00:00.000Z',
            message: 'formatted',
          }),
        });

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('hello');
      });

      expect(captured).toEqual([
        {
          type: 'workflow_progress',
          timestamp: '2026-02-08T00:00:00.000Z',
          message: 'formatted',
        },
      ]);
    });

    it('should execute commands and capture output', async () => {
      const result = await spawnAndLogOutput(['echo', 'hello world']);

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('hello world');
      expect(result.stderr).toBe('');
    });

    it('should handle stdin input', async () => {
      const result = await spawnAndLogOutput(['cat'], {
        stdin: 'test input',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('test input');
    });

    it('returns the exit code when the process exits before it reads stdin', async () => {
      // Parallel starts, and more input than a pipe can hold, make the early exit reliable.
      const input = 'x'.repeat(1024 * 1024);
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          spawnAndLogOutput(['sh', '-c', 'exit 3'], { stdin: input, quiet: true })
        )
      );
      expect(results.map((result) => result.exitCode)).toEqual(Array(10).fill(3));
    });

    it('works without stdin option for processes that do not read stdin', async () => {
      const result = await spawnAndLogOutput(['sh', '-c', 'echo no-stdin-needed'], {
        quiet: true,
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('no-stdin-needed');
      expect(result.stderr).toBe('');
    });

    it('should handle cwd option', async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-spawn-'));

      try {
        const result = await spawnAndLogOutput(['pwd'], {
          cwd: tempDir,
        });

        expect(result.exitCode).toBe(0);
        expect(await fs.realpath(result.stdout.trim())).toBe(await fs.realpath(tempDir));
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('loads .env from cwd and applies it over inherited environment values', async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-spawn-env-'));
      const originalShared = process.env.LLMUTILS_TEST_SHARED_VAR;
      process.env.LLMUTILS_TEST_SHARED_VAR = 'from-process';

      try {
        await fs.writeFile(path.join(tempDir, '.env'), 'LLMUTILS_TEST_SHARED_VAR=from-workspace\n');
        const result = await spawnAndLogOutput(
          ['sh', '-lc', 'printf %s "$LLMUTILS_TEST_SHARED_VAR"'],
          {
            cwd: tempDir,
            quiet: true,
          }
        );

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe('from-workspace');
      } finally {
        if (originalShared === undefined) {
          delete process.env.LLMUTILS_TEST_SHARED_VAR;
        } else {
          process.env.LLMUTILS_TEST_SHARED_VAR = originalShared;
        }
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('keeps explicit env overrides above workspace .env values', async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-spawn-env-override-'));

      try {
        await fs.writeFile(path.join(tempDir, '.env'), 'LLMUTILS_TEST_SHARED_VAR=from-workspace\n');
        const result = await spawnAndLogOutput(
          ['sh', '-lc', 'printf %s "$LLMUTILS_TEST_SHARED_VAR"'],
          {
            cwd: tempDir,
            env: {
              LLMUTILS_TEST_SHARED_VAR: 'from-explicit-override',
            },
            quiet: true,
          }
        );

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe('from-explicit-override');
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('forwards tim environment options and keeps explicit env overrides final', async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-spawn-tim-env-'));

      try {
        await fs.writeFile(
          path.join(tempDir, '.env'),
          ['TIM_PROCESS_HELPER_MARKER=from-dotenv', 'TIM_PLAN_ID=from-dotenv'].join('\n')
        );

        const result = await spawnAndLogOutput(
          [
            'sh',
            '-lc',
            'printf "%s|%s|%s|%s" "$TIM_PROCESS_HELPER_MARKER" "$TIM_OVERRIDE_DOTENV_MARKER" "$TIM_PLAN_ID" "$TIM_COMMAND_OVERRIDE"',
          ],
          {
            cwd: tempDir,
            env: {
              TIM_COMMAND_OVERRIDE: 'from-explicit-override',
              TIM_PROCESS_HELPER_MARKER: 'from-explicit-override',
            },
            timEnvironment: {
              environment: {
                TIM_PROCESS_HELPER_MARKER: 'project_{{planId}}',
                TIM_OVERRIDE_DOTENV_MARKER: {
                  value: 'override_{{planId}}',
                  precedence: 'override-dotenv',
                },
              },
              context: {
                planId: '374',
              },
            },
            quiet: true,
          }
        );

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe(
          'from-explicit-override|override_374|374|from-explicit-override'
        );
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('should format stdout when formatStdout is provided', async () => {
      const result = await spawnAndLogOutput(['echo', 'hello'], {
        formatStdout: (output) => output.toUpperCase(),
        quiet: true, // Suppress actual output during test
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('HELLO');
    });

    it('should format stderr when formatStderr is provided', async () => {
      // Use a command that outputs to stderr
      const result = await spawnAndLogOutput(['sh', '-c', 'echo "error" >&2'], {
        formatStderr: (output) => `[ERROR] ${output}`,
        quiet: true, // Suppress actual output during test
      });

      expect(result.exitCode).toBe(0);
      expect(result.stderr.trim()).toBe('[ERROR] error');
    });

    it('should handle non-zero exit codes', async () => {
      const result = await spawnAndLogOutput(['sh', '-c', 'exit 1']);

      expect(result.exitCode).toBe(1);
    });

    it('terminates long-silent processes after inactivity timeout', async () => {
      const start = Date.now();
      const result = await spawnAndLogOutput(['node', '-e', 'setTimeout(() => {}, 5000)'], {
        inactivityTimeoutMs: 50,
        quiet: true,
      });

      const duration = Date.now() - start;

      expect(result.killedByInactivity).toBeTruthy();
      // Either signal or conventional exit code after SIGTERM
      expect(
        result.signal === 'SIGTERM' || result.exitCode === 143 || result.exitCode === 137
      ).toBeTruthy();
      expect(duration).toBeLessThan(2000);
    });

    it('pauses inactivity timer on SIGTSTP and resumes on SIGCONT', async () => {
      // This test verifies that the inactivity timer is properly paused when the process
      // is suspended and resumed when it continues
      const script = `
        // Write initial output
        process.stdout.write('start\\n');
        // Sleep for a bit to let the test send signals
        setTimeout(() => {
          process.stdout.write('end\\n');
        }, 200);
      `;

      const promise = spawnAndLogOutput(['node', '-e', script], {
        inactivityTimeoutMs: 500,
        quiet: true,
        _skipSelfSuspend: true,
      });

      // Give it a moment to start and produce initial output
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Simulate suspension
      process.emit('SIGTSTP' as any);

      // Wait longer than the inactivity timeout would normally allow
      await new Promise((resolve) => setTimeout(resolve, 600));

      // Resume
      process.emit('SIGCONT' as any);

      // Wait for the process to complete
      const result = await promise;

      // The process should have completed successfully, not been killed by inactivity
      expect(result.killedByInactivity).toBeFalsy();
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('start');
      expect(result.stdout).toContain('end');
    });
  });

  it('attributes streamed formatter output to the configured agent', async () => {
    const observedAgentNames: Array<string | undefined> = [];
    const adapter: LoggerAdapter = {
      log: () => {},
      error: () => {},
      warn: () => {},
      writeStdout: () => {},
      writeStderr: () => {},
      debugLog: () => {},
      sendStructured: () => {
        observedAgentNames.push(getCurrentAgentName());
      },
    };

    await runWithLogger(adapter, async () => {
      await spawnAndLogOutput(['echo', 'hello'], {
        agentName: 'worker-a',
        formatStdout: () => ({
          type: 'workflow_progress',
          timestamp: '2026-08-28T01:02:03.000Z',
          message: 'formatted',
        }),
      });
    });

    expect(observedAgentNames).toEqual(['worker-a']);
  });

  describe('spawnWithStreamingIO', () => {
    it('returns writable stdin and resolves result when stdin is closed', async () => {
      const proc = await spawnWithStreamingIO(['cat'], { quiet: true });

      proc.stdin.write('streamed input');
      await proc.stdin.end();

      const result = await proc.result;
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('streamed input');
      expect(result.stderr).toBe('');
    });

    it('supports inactivity timeout while streaming', async () => {
      const start = Date.now();
      const proc = await spawnWithStreamingIO(['node', '-e', 'setTimeout(() => {}, 5000)'], {
        inactivityTimeoutMs: 50,
        quiet: true,
      });

      await proc.stdin.end();
      const result = await proc.result;
      const duration = Date.now() - start;

      expect(result.killedByInactivity).toBeTruthy();
      expect(
        result.signal === 'SIGTERM' || result.exitCode === 143 || result.exitCode === 137
      ).toBeTruthy();
      expect(duration).toBeLessThan(2000);
    });

    it('forwards tim environment options while streaming', async () => {
      const proc = await spawnWithStreamingIO(
        ['sh', '-lc', 'printf "%s|%s" "$TIM_STREAM_MARKER" "$TIM_PLAN_ID"; cat'],
        {
          env: {
            TIM_STREAM_MARKER: 'from-explicit-override',
          },
          timEnvironment: {
            environment: {
              TIM_STREAM_MARKER: 'project_{{planId}}',
            },
            context: {
              planId: '374',
            },
          },
          quiet: true,
        }
      );

      await proc.stdin.end();
      const result = await proc.result;

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('from-explicit-override|374');
    });
  });

  describe('createLineSplitter', () => {
    it('should split complete lines correctly', () => {
      const splitter = createLineSplitter();

      const result1 = splitter('line1\nline2\n');
      expect(result1).toEqual(['line1', 'line2']);

      const result2 = splitter('line3\n');
      expect(result2).toEqual(['line3']);
    });

    it('should handle partial lines', () => {
      const splitter = createLineSplitter();

      // First chunk with partial line
      const result1 = splitter('partial');
      expect(result1).toEqual([]);

      // Complete the line
      const result2 = splitter(' line\nfull line\n');
      expect(result2).toEqual(['partial line', 'full line']);
    });

    it('should handle empty input', () => {
      const splitter = createLineSplitter();

      const result = splitter('');
      expect(result).toEqual([]);
    });

    it('should preserve fragments across calls', () => {
      const splitter = createLineSplitter();

      splitter('first');
      splitter(' part');
      const result = splitter(' complete\n');

      expect(result).toEqual(['first part complete']);
    });
  });

  describe('spawnWithStreamingIO output activity', () => {
    it('keeps consuming output when the activity callback throws', async () => {
      const onOutputActivity = vi.fn(() => {
        throw new Error('observer failure');
      });

      const streaming = await spawnWithStreamingIO(
        ['sh', '-c', 'printf stdout; printf stderr >&2'],
        { onOutputActivity }
      );
      const result = await streaming.result;

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('stdout');
      expect(result.stderr).toBe('stderr');
      expect(onOutputActivity).toHaveBeenCalledTimes(2);
    });

    it('can disable inactivity termination for an intentionally persistent process', async () => {
      const streaming = await spawnWithStreamingIO(['sh', '-c', 'sleep 0.05; printf ready'], {
        inactivityTimeoutMs: 1,
        initialInactivityTimeoutMs: 1,
        disableInactivityKill: true,
      });
      const result = await streaming.result;

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('ready');
      expect(result.killedByInactivity).toBe(false);
    });

    it('can skip captured output while continuing to consume both streams', async () => {
      const capturedActivity = vi.fn();
      const streaming = await spawnWithStreamingIO(
        ['sh', '-c', 'printf first; printf second >&2'],
        {
          captureStdout: false,
          captureStderr: false,
          onOutputActivity: capturedActivity,
        }
      );
      const result = await streaming.result;

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
      expect(capturedActivity).toHaveBeenCalledTimes(2);
    });
  });
});
