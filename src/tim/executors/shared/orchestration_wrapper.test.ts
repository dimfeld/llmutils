import { describe, test, expect } from 'vitest';
import { wrapForExecutionMode, type OrchestrationExecutionMode } from './orchestration_wrapper.ts';

describe('wrapForExecutionMode', () => {
  test.each(['normal', 'simple', 'tdd'] as OrchestrationExecutionMode[])(
    'describes the matching native subagent option in %s mode',
    (mode: OrchestrationExecutionMode): void => {
      for (const [orchestratorExecutor, nativeName] of [
        ['codex-cli', 'Codex'],
        ['claude-code', 'Claude Code'],
      ] as const) {
        for (const agentMessagingEnabled of [false, true]) {
          for (const subagentExecutor of ['dynamic', 'codex-cli', 'claude-code'] as const) {
            const prompt = wrapForExecutionMode(mode, 'context', 'plan-1', {
              orchestratorExecutor,
              agentMessagingEnabled,
              subagentExecutor,
            });
            expect(prompt).toContain(`native ${nativeName} subagent tools`);
            expect(prompt).toContain(`would select \`${orchestratorExecutor}\``);
            expect(prompt).toContain('If another executor is selected or configured');
            expect(prompt).toContain('a native reviewer cannot replace it');
            expect(prompt).toContain(
              agentMessagingEnabled
                ? 'instructions below to use StartTimAgent'
                : 'instructions below to use `tim subagent`'
            );
          }
        }
      }
    }
  );

  test('permits native delegation in hobby mode without requiring a formal review', () => {
    const prompt = wrapForExecutionMode('normal', 'context', 'plan-1', {
      quality: 'hobby',
      orchestratorExecutor: 'codex-cli',
    });
    expect(prompt).toContain('native Codex subagent tools');
    expect(prompt).toContain('When a formal review is required');
    expect(prompt).toContain('Do not run the formal review command');
  });

  test.each(['normal', 'simple', 'tdd'] as OrchestrationExecutionMode[])(
    'experimental implementerTests removes tester in %s mode and keeps review',
    (mode) => {
      for (const agentMessagingEnabled of [false, true]) {
        const output = wrapForExecutionMode(mode, 'context', 'plan-1', {
          implementerTests: true,
          agentMessagingEnabled,
        });
        expect(output).toContain('implementer');
        expect(output).toContain('review');
        expect(output).not.toContain('tim subagent tester');
        expect(output).not.toContain('type `tester`');
        expect(output).not.toContain('Start a tester');
      }
    }
  );

  test.each(['normal', 'simple', 'tdd'] as OrchestrationExecutionMode[])(
    'hobby %s keeps code and tests with the implementer and adds a light orchestrator review',
    (mode: OrchestrationExecutionMode): void => {
      for (const agentMessagingEnabled of [false, true]) {
        for (const batchMode of [false, true]) {
          const output = wrapForExecutionMode(mode, 'context', 'plan-1', {
            quality: 'hobby',
            batchMode,
            agentMessagingEnabled,
          });
          expect(output).toContain('implementer');
          if (batchMode) {
            expect(output).toContain(
              'Implement the whole plan and address any open follow-up items'
            );
            expect(output).toContain('tim follow-up done plan-1');
            expect(output).toContain('tim mark-complete plan-1');
            expect(output).toContain(
              'Report any unresolved defects and do not run `tim mark-complete`'
            );
          } else {
            expect(output).not.toContain('tim mark-complete');
            expect(output).toContain('Report any unresolved defects.');
          }
          expect(output).not.toContain('set-task-done');
          expect(output).not.toContain('--task-index');
          expect(output).not.toContain('task titles');
          expect(output).not.toContain('add-task');
          expect(output).toContain('review the changed code yourself');
          expect(output).toContain('logic errors, regressions, missing required behavior');
          expect(output).toContain('Read the actual diff and relevant surrounding code');
          expect(output).toContain('assume those checks passed unless it reports a failure');
          expect(output).toContain('Do not rerun those checks yourself');
          expect(output).toContain('This also applies to checks reported after review fixes');
          expect(output).toContain('without starting another general review');
          expect(output).toContain('Do not request speculative production hardening');
          expect(output).toContain('Do not run the formal review command, a structural review');
          expect(output).not.toContain('Do not run a separate review phase');
          expect(output).not.toContain('tim review');
          expect(output).not.toContain('tim subagent tester');
          expect(output).not.toContain('tim subagent reviewer');
          expect(output).not.toContain('type `tester`');
          expect(output).not.toContain('type `reviewer`');
        }
      }
    }
  );
  test('reviewExecutor reaches normal and tdd wrappers but not simple', () => {
    const normalOutput = wrapForExecutionMode('normal', 'context', 'plan-1', {
      reviewExecutor: 'codex-cli',
    });
    const tddOutput = wrapForExecutionMode('tdd', 'context', 'plan-1', {
      reviewExecutor: 'codex-cli',
    });
    const simpleOutput = wrapForExecutionMode('simple', 'context', 'plan-1', {
      reviewExecutor: 'codex-cli',
    });

    expect(normalOutput).toContain('--executor codex-cli');
    expect(tddOutput).toContain('--executor codex-cli');
    expect(simpleOutput).not.toContain('--executor codex-cli');
  });

  test('simpleMode changes only the tdd wrapper output', () => {
    const tddWithSimple = wrapForExecutionMode('tdd', 'context', 'plan-1', {
      simpleMode: true,
    });
    const tddWithoutSimple = wrapForExecutionMode('tdd', 'context', 'plan-1', {
      simpleMode: false,
    });

    // Non-simple TDD includes a dedicated Tester subagent; simple TDD folds
    // testing into the reviewer and drops it entirely.
    expect(tddWithoutSimple).toContain('tim subagent tester');
    expect(tddWithSimple).not.toContain('tim subagent tester');
    expect(tddWithSimple).not.toEqual(tddWithoutSimple);

    const normalWithSimple = wrapForExecutionMode('normal', 'context', 'plan-1', {
      simpleMode: true,
    });
    const normalWithoutSimple = wrapForExecutionMode('normal', 'context', 'plan-1', {
      simpleMode: false,
    });
    expect(normalWithSimple).toEqual(normalWithoutSimple);

    const simpleWithSimple = wrapForExecutionMode('simple', 'context', 'plan-1', {
      simpleMode: true,
    });
    const simpleWithoutSimple = wrapForExecutionMode('simple', 'context', 'plan-1', {
      simpleMode: false,
    });
    expect(simpleWithSimple).toEqual(simpleWithoutSimple);
  });

  test('structuralReviewCompleted reaches all three wrappers', () => {
    for (const mode of ['normal', 'simple', 'tdd'] as OrchestrationExecutionMode[]) {
      const completed = wrapForExecutionMode(mode, 'context', 'plan-1', {
        batchMode: true,
        structuralReviewCompleted: true,
      });
      const notCompleted = wrapForExecutionMode(mode, 'context', 'plan-1', {
        batchMode: true,
        structuralReviewCompleted: false,
      });
      expect(completed).not.toEqual(notCompleted);
    }
  });

  test('false and undefined agentMessagingEnabled preserve the legacy prompt output', () => {
    for (const mode of ['normal', 'simple', 'tdd'] as OrchestrationExecutionMode[]) {
      const disabled = wrapForExecutionMode(mode, 'context', 'plan-1', {
        agentMessagingEnabled: false,
      });
      const absent = wrapForExecutionMode(mode, 'context', 'plan-1', {});

      expect(absent).toBe(disabled);
      expect(disabled).not.toContain('StartTimAgent');
      expect(disabled).not.toContain('ListTimAgents');
      expect(disabled).not.toContain('SendTimAgentMessage');
      expect(disabled).not.toContain('StopTimAgent');
      expect(disabled).not.toContain('FinishTimAgent');
    }
  });

  test.each(['normal', 'simple', 'tdd'] as OrchestrationExecutionMode[])(
    'selects collaborative prompt semantics for enabled %s mode',
    (mode) => {
      const output = wrapForExecutionMode(mode, 'context', 'plan-1', {
        agentMessagingEnabled: true,
        batchMode: mode === 'tdd',
        simpleMode: mode === 'simple',
      });

      expect(output).toContain('StartTimAgent');
      expect(output).toContain('ListTimAgents');
      expect(output).toContain('SendTimAgentMessage');
      expect(output).toContain('StopTimAgent');
      expect(output).toContain('FinishTimAgent');
      expect(output).not.toContain('tim subagent');
    }
  );

  test('throws on an unsupported execution mode', () => {
    expect(() =>
      wrapForExecutionMode('bogus' as OrchestrationExecutionMode, 'context', 'plan-1', {})
    ).toThrow('Unsupported orchestration execution mode');
  });
});
