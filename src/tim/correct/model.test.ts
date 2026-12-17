import { expect, test, vi } from 'vitest';

vi.mock('../executors/index.js', () => ({ buildExecutorAndLog: vi.fn() }));

import { buildExecutorAndLog } from '../executors/index.js';
import { createRepositoryModel, createTextModel, resolveCorrectExecutor } from './model.js';

test('resolveCorrectExecutor uses Claude Opus when nothing is set', () => {
  expect(resolveCorrectExecutor({})).toEqual({ executorName: 'claude-code', model: 'opus' });
  expect(resolveCorrectExecutor({ correct: { model: 'sonnet' } })).toEqual({
    executorName: 'claude-code',
    model: 'sonnet',
  });
  // A Claude model name is not valid for Codex, so Codex uses its own default.
  expect(resolveCorrectExecutor({ correct: { executor: 'codex-cli' } })).toEqual({
    executorName: 'codex-cli',
    model: undefined,
  });
});

test.each([
  ['codex-cli', {}],
  [
    'claude-code',
    {
      allowAllTools: false,
      includeDefaultTools: false,
      allowedTools: [],
      disallowedTools: expect.arrayContaining(['Bash', 'Edit', 'Write']),
    },
  ],
] as const)('createTextModel limits the access of %s', async (executorName, executorOptions) => {
  const execute = vi.fn(async () => ({ content: 'answer' }));
  vi.mocked(buildExecutorAndLog).mockReturnValue({ execute } as never);

  const runModel = createTextModel({ executorName, model: 'm' }, {}, '/repo', 'Title');
  expect(await runModel('prompt')).toBe('answer');
  expect(execute).toHaveBeenCalledWith(
    'prompt',
    expect.objectContaining({ executionMode: 'bare', readOnly: true })
  );
  expect(vi.mocked(buildExecutorAndLog).mock.lastCall?.[3]).toMatchObject(executorOptions);
});

test('createRepositoryModel lets Claude read and search, and nothing more', async () => {
  const execute = vi.fn(async () => 'answer');
  vi.mocked(buildExecutorAndLog).mockReturnValue({ execute } as never);

  const selection = { executorName: 'claude-code', model: 'm' } as const;
  expect(await createRepositoryModel(selection, {}, '/repo', 'Title')('prompt')).toBe('answer');
  expect(vi.mocked(buildExecutorAndLog).mock.lastCall?.[1]).toMatchObject({ baseDir: '/repo' });
  expect(vi.mocked(buildExecutorAndLog).mock.lastCall?.[3]).toEqual({
    allowAllTools: false,
    includeDefaultTools: false,
    allowedTools: ['Read', 'Grep', 'Glob'],
    disallowedTools: expect.arrayContaining(['Agent', 'Bash', 'Edit', 'WebFetch', 'Write']),
  });
});
