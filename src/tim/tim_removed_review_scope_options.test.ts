import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const { handleReviewCommandMock, handlePromptsCommandMock, handleSubagentCommandMock } = vi.hoisted(
  () => ({
    handleReviewCommandMock: vi.fn(async () => {}),
    handlePromptsCommandMock: vi.fn(async () => {}),
    handleSubagentCommandMock: vi.fn(async () => {}),
  })
);

vi.mock('./commands/review.js', () => ({ handleReviewCommand: handleReviewCommandMock }));
vi.mock('./commands/prompts.js', () => ({ handlePromptsCommand: handlePromptsCommandMock }));
vi.mock('./commands/subagent.js', () => ({ handleSubagentCommand: handleSubagentCommandMock }));

import { program } from './tim.ts';
import type { Command } from 'commander';

async function runTimCli(args: string[]): Promise<void> {
  await program.parseAsync(['node', 'tim', ...args]);
}

describe('removed task-scoped CLI options', () => {
  beforeAll(() => {
    const exitOverride = (error: Error): never => {
      throw error;
    };
    const enableExitOverride = (command: Command): void => {
      command.exitOverride(exitOverride);
      for (const child of command.commands) {
        enableExitOverride(child);
      }
    };
    enableExitOverride(program);
  });

  beforeEach(() => {
    handleReviewCommandMock.mockClear();
    handlePromptsCommandMock.mockClear();
    handleSubagentCommandMock.mockClear();
  });

  test.each([
    ['review', 'review', '123', '--task-index', '1'],
    ['review', 'review', '123', '--task-title', 'Follow up'],
    ['reviewer subagent', 'subagent', 'reviewer', '123', '--task-index', '1'],
    ['reviewer subagent', 'subagent', 'reviewer', '123', '--task-title', 'Follow up'],
    ['review prompt', 'prompts', 'review', '123', '--task-index', '1'],
    ['review prompt', 'prompts', 'review', '123', '--task-title', 'Follow up'],
  ])('%s rejects %s as an unknown option without starting review', async (_name, ...args) => {
    await expect(runTimCli(args)).rejects.toThrow(/unknown option '--task-(index|title)'/i);

    expect(handleReviewCommandMock).not.toHaveBeenCalled();
    expect(handlePromptsCommandMock).not.toHaveBeenCalled();
  });

  test.each(['implementer', 'tester', 'tdd-tests', 'advisor'] as const)(
    '%s rejects --task-index before starting a subagent',
    async (agentType) => {
      await expect(runTimCli(['subagent', agentType, '123', '--task-index', '1'])).rejects.toThrow(
        /unknown option '--task-index'/i
      );

      expect(handleSubagentCommandMock).not.toHaveBeenCalled();
    }
  );
});
