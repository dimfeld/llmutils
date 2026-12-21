import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Command } from 'commander';

const { addMock, doneMock, removeMock, markCompleteMock } = vi.hoisted(() => ({
  addMock: vi.fn(async () => {}),
  doneMock: vi.fn(async () => {}),
  removeMock: vi.fn(async () => {}),
  markCompleteMock: vi.fn(async () => {}),
}));

vi.mock('./commands/follow_up.js', () => ({
  handleFollowUpAddCommand: addMock,
  handleFollowUpDoneCommand: doneMock,
  handleFollowUpRemoveCommand: removeMock,
}));

vi.mock('./commands/mark_complete.js', () => ({
  handleMarkCompleteCommand: markCompleteMock,
}));

import { program } from './tim.ts';

function configureForTests(command: Command): void {
  command.exitOverride();
  command.configureOutput({ writeErr: () => {}, writeOut: () => {} });
  for (const child of command.commands) {
    configureForTests(child);
  }
}

async function runTimCli(args: string[]): Promise<void> {
  await program.parseAsync(['node', 'tim', ...args]);
}

describe('tim follow-up and mark-complete Commander registration', () => {
  beforeAll(() => {
    configureForTests(program);
  });

  beforeEach(() => {
    addMock.mockClear();
    doneMock.mockClear();
    removeMock.mockClear();
    markCompleteMock.mockClear();
  });

  test('follow-up add passes the positional title, options, and root global options', async () => {
    await runTimCli([
      '--config',
      '/tmp/tim.yml',
      'follow-up',
      'add',
      '12',
      'Fix the null check',
      '--description',
      'details',
      '--review',
    ]);

    expect(addMock).toHaveBeenCalledTimes(1);
    const [planId, title, options, globalOpts] = addMock.mock.calls[0] as unknown as [
      number,
      string,
      { description?: string; review?: boolean },
      { config?: string },
    ];
    expect(planId).toBe(12);
    expect(title).toBe('Fix the null check');
    expect(options).toEqual({ description: 'details', review: true });
    expect(globalOpts.config).toBe('/tmp/tim.yml');
  });

  test('follow-up done and remove pass the title', async () => {
    await runTimCli(['follow-up', 'done', '12', '--title', 'Fix', '--commit']);
    expect(doneMock).toHaveBeenCalledTimes(1);
    expect((doneMock.mock.calls[0] as unknown[])[1]).toMatchObject({ title: 'Fix', commit: true });

    await runTimCli(['follow-up', 'remove', '12', '--title', 'Fix']);
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect((removeMock.mock.calls[0] as unknown[])[1]).toMatchObject({ title: 'Fix' });
  });

  test('add-task alias maps --title and --review-follow-up to the add handler', async () => {
    await runTimCli([
      'add-task',
      '7',
      '--title',
      'Address Review Feedback: x',
      '--description',
      'd',
      '--review-follow-up',
    ]);

    expect(addMock).toHaveBeenCalledTimes(1);
    const [planId, title, options] = addMock.mock.calls[0] as unknown as [number, string, unknown];
    expect(planId).toBe(7);
    expect(title).toBe('Address Review Feedback: x');
    expect(options).toEqual({ description: 'd', review: true });
  });

  test('set-task-done and remove-task aliases call the shared handlers', async () => {
    await runTimCli(['set-task-done', '7', '--title', 'Item']);
    expect(doneMock).toHaveBeenCalledTimes(1);
    expect((doneMock.mock.calls[0] as unknown[])[1]).toMatchObject({ title: 'Item' });

    await runTimCli(['remove-task', '7', '--title', 'Item']);
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect((removeMock.mock.calls[0] as unknown[])[1]).toMatchObject({ title: 'Item' });
  });

  test.each([
    ['follow-up', 'done', '7', '--index', '1'],
    ['follow-up', 'remove', '7', '--index', '1'],
    ['set-task-done', '7', '--index', '1'],
    ['remove-task', '7', '--index', '1'],
    ['remove-task', '7', '--interactive'],
  ])('rejects index and interactive selection: %s %s', async (...args) => {
    await expect(runTimCli(args)).rejects.toMatchObject({ code: 'commander.unknownOption' });
    expect(doneMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
  });

  test('mark-complete passes the plan id and --commit', async () => {
    await runTimCli(['mark-complete', '9', '--commit']);
    expect(markCompleteMock).toHaveBeenCalledTimes(1);
    const [planId, options] = markCompleteMock.mock.calls[0] as unknown as [number, unknown];
    expect(planId).toBe(9);
    expect(options).toMatchObject({ commit: true });
  });

  test('help lists follow-up and mark-complete but not the old names', () => {
    const help = program.helpInformation();
    expect(help).toMatch(/^\s+follow-up\b/m);
    expect(help).toMatch(/^\s+mark-complete\b/m);
    expect(help).not.toMatch(/^\s+add-task\b/m);
    expect(help).not.toMatch(/^\s+set-task-done\b/m);
    expect(help).not.toMatch(/^\s+remove-task\b/m);
  });
});
