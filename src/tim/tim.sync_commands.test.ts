import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const { handleSyncCommandMock, handleBackfillUuidsCommandMock } = vi.hoisted(() => ({
  handleSyncCommandMock: vi.fn(async () => {}),
  handleBackfillUuidsCommandMock: vi.fn(async () => {}),
}));

vi.mock('./commands/sync.js', () => ({ handleSyncCommand: handleSyncCommandMock }));
vi.mock('./commands/backfill-uuids.js', () => ({
  handleBackfillUuidsCommand: handleBackfillUuidsCommandMock,
}));

import { program } from './tim.ts';

async function runTimCli(args: string[]): Promise<void> {
  await program.parseAsync(['node', 'tim', ...args]);
}

describe('tim sync Commander registration', () => {
  beforeAll(() => {
    program.exitOverride();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([
    ['status'],
    ['push', '--recover-stranded'],
    ['run', '--recover-stranded'],
    ['catch-up', '--full'],
    ['bootstrap'],
    ['clear-rejected'],
    ['show-rejected'],
    ['conflicts'],
    ['resolve', 'conflict-1', '--apply-incoming'],
    ['resolve', 'conflict-1', '--manual', '"value"'],
    ['resolve'],
    ['status', '--help'],
  ])('tim sync %s %s fails because the command was removed', async (...args: string[]) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });

    await expect(runTimCli(['sync', ...args])).rejects.toThrow('exit 1');

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(`'tim sync ${args[0]}' was removed`)
    );
    expect(handleSyncCommandMock).not.toHaveBeenCalled();
  });

  test('tim sync accepts an optional plan ID', async () => {
    await runTimCli(['sync']);
    await runTimCli(['sync', '123', '--force']);

    expect(handleSyncCommandMock.mock.calls).toEqual([
      [undefined, {}, expect.anything()],
      [123, { force: true }, expect.anything()],
    ]);
  });

  test('tim sync backfill-uuids still runs', async () => {
    await runTimCli(['sync', 'backfill-uuids']);

    expect(handleBackfillUuidsCommandMock).toHaveBeenCalledOnce();
    expect(handleSyncCommandMock).not.toHaveBeenCalled();
  });
});
