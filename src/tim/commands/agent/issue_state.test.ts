import { beforeEach, describe, expect, test, vi } from 'vitest';
import { moveIssuesToInProgressForAgentRun } from './issue_state.js';
import { getIssueTracker } from '../../../common/issue_tracker/factory.js';
import { log, warn } from '../../../logging.js';
import type { IssueTrackerClient } from '../../../common/issue_tracker/types.js';
import type { PlanSchema } from '../../planSchema.js';
import { parseBoardflowIssueIdentifier } from '../../../common/boardflow/identifiers.js';

vi.mock('../../../common/issue_tracker/factory.js', () => ({
  getIssueTracker: vi.fn(),
}));

vi.mock('../../../logging.js', () => ({
  log: vi.fn(),
  warn: vi.fn(),
}));

describe('moveIssuesToInProgressForAgentRun', () => {
  const basePlan: PlanSchema = {
    id: 123,
    title: 'Linear plan',
    goal: 'Move issue state',
    details: 'Ensure agent startup updates Linear',
    status: 'pending',
    tasks: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('moves Linear issue references through the issue tracker client', async () => {
    const transitionIssueToInProgressIfReady = vi.fn(async () => ({
      identifier: 'TEAM-123',
      fromState: 'Todo',
      toState: 'In Progress',
      changed: true,
    }));
    const tracker = makeTracker({
      transitionIssueToInProgressIfReady,
    });
    vi.mocked(getIssueTracker).mockResolvedValue(tracker);

    await moveIssuesToInProgressForAgentRun(
      {
        ...basePlan,
        issue: ['https://linear.app/acme/issue/TEAM-123/do-the-work', 'not-a-linear-issue'],
      },
      { issueTracker: 'linear' } as any,
      77
    );

    expect(getIssueTracker).toHaveBeenCalledWith({ issueTracker: 'linear' }, { projectId: 77 });
    expect(transitionIssueToInProgressIfReady).toHaveBeenCalledWith(
      'https://linear.app/acme/issue/TEAM-123/do-the-work'
    );
    expect(transitionIssueToInProgressIfReady).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('Moved Linear issue TEAM-123 from Todo to In Progress.');
  });

  test('logs parent issue transitions and failures', async () => {
    const tracker = makeTracker({
      parseIssueIdentifier: vi.fn((spec: string) => ({ identifier: spec })),
      transitionIssueToInProgressIfReady: vi.fn(async (identifier: string) =>
        identifier === 'TEAM-123'
          ? {
              identifier,
              fromState: 'Todo',
              toState: 'In Progress',
              changed: true,
              parent: {
                identifier: 'TEAM-100',
                fromState: 'Backlog',
                toState: 'In Progress',
                changed: true,
              },
            }
          : {
              identifier,
              fromState: 'Todo',
              toState: 'In Progress',
              changed: true,
              parent: { identifier: 'TEAM-200', error: 'permission denied' },
            }
      ),
    });
    vi.mocked(getIssueTracker).mockResolvedValue(tracker);

    await moveIssuesToInProgressForAgentRun({ ...basePlan, issue: ['TEAM-123', 'TEAM-456'] }, {
      issueTracker: 'linear',
    } as any);

    expect(log).toHaveBeenCalledWith(
      'Moved parent Linear issue TEAM-100 from Backlog to In Progress.'
    );
    expect(warn).toHaveBeenCalledWith(
      'Failed to update parent Linear issue TEAM-200 of TEAM-456: permission denied'
    );
  });

  test('moves Boardflow issues and names Boardflow in the log', async () => {
    const transitionIssueToInProgressIfReady = vi.fn(async () => ({
      identifier: 'BF-12',
      fromState: 'open',
      toState: 'in_progress',
      changed: true,
    }));
    vi.mocked(getIssueTracker).mockResolvedValue(
      makeTracker({
        parseIssueIdentifier: parseBoardflowIssueIdentifier,
        transitionIssueToInProgressIfReady,
      })
    );

    await moveIssuesToInProgressForAgentRun(
      { ...basePlan, issue: ['https://board.deviceflow.com/issues/BF-12'] },
      { issueTracker: 'boardflow' } as any
    );

    expect(transitionIssueToInProgressIfReady).toHaveBeenCalledWith(
      'https://board.deviceflow.com/issues/BF-12'
    );
    expect(log).toHaveBeenCalledWith('Moved Boardflow issue BF-12 from open to in_progress.');
  });

  test('moves the Boardflow issue of the nearest linked ancestor for a child plan', async () => {
    const transitionIssueToInProgressIfReady = vi.fn(async () => ({
      identifier: 'BF-12',
      fromState: 'open',
      toState: 'in_progress',
      changed: true,
    }));
    vi.mocked(getIssueTracker).mockResolvedValue(
      makeTracker({
        parseIssueIdentifier: parseBoardflowIssueIdentifier,
        transitionIssueToInProgressIfReady,
      })
    );
    const plansById = new Map<number, PlanSchema>([
      [1, { ...basePlan, id: 1, issue: ['https://board.deviceflow.com/issues/BF-12'] }],
      [2, { ...basePlan, id: 2, parent: 1 }],
      [3, { ...basePlan, id: 3, parent: 2 }],
    ]);

    await moveIssuesToInProgressForAgentRun(
      plansById.get(3)!,
      { issueTracker: 'linear', additionalIssueTrackers: ['boardflow'] } as any,
      undefined,
      { plansById }
    );
    expect(transitionIssueToInProgressIfReady).toHaveBeenCalledWith(
      'https://board.deviceflow.com/issues/BF-12'
    );

    // A project that does not use Boardflow does not look at ancestors.
    transitionIssueToInProgressIfReady.mockClear();
    await moveIssuesToInProgressForAgentRun(
      plansById.get(3)!,
      { issueTracker: 'linear' } as any,
      undefined,
      { plansById }
    );
    expect(transitionIssueToInProgressIfReady).not.toHaveBeenCalled();
  });

  test('moves Linear and Boardflow issues of one plan through their own trackers', async () => {
    const linearTransition = vi.fn(async () => ({
      identifier: 'DF-5',
      fromState: 'Todo',
      toState: 'In Progress',
      changed: true,
    }));
    const boardflowTransition = vi.fn(async () => ({
      identifier: 'BF-12',
      fromState: 'open',
      toState: 'in_progress',
      changed: true,
    }));
    vi.mocked(getIssueTracker).mockImplementation(async (config) =>
      config?.issueTracker === 'boardflow'
        ? makeTracker({
            parseIssueIdentifier: parseBoardflowIssueIdentifier,
            transitionIssueToInProgressIfReady: boardflowTransition,
          })
        : makeTracker({
            parseIssueIdentifier: (spec: string) => ({ identifier: spec }),
            transitionIssueToInProgressIfReady: linearTransition,
          })
    );

    await moveIssuesToInProgressForAgentRun(
      {
        ...basePlan,
        issue: [
          'https://linear.app/acme/issue/DF-5/slug',
          'https://board.deviceflow.com/issues/BF-12',
          'https://github.com/owner/repo/issues/9',
        ],
      },
      { issueTracker: 'linear', additionalIssueTrackers: ['boardflow'] } as any
    );

    expect(linearTransition).toHaveBeenCalledWith('https://linear.app/acme/issue/DF-5/slug');
    expect(boardflowTransition).toHaveBeenCalledWith('https://board.deviceflow.com/issues/BF-12');
    // One client per tracker, and none for GitHub.
    expect(getIssueTracker).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('Moved Linear issue DF-5 from Todo to In Progress.');
    expect(log).toHaveBeenCalledWith('Moved Boardflow issue BF-12 from open to in_progress.');
  });

  test('does not change issues of a tracker that the project does not use', async () => {
    await moveIssuesToInProgressForAgentRun(
      { ...basePlan, issue: ['https://board.deviceflow.com/issues/BF-12'] },
      { issueTracker: 'linear' } as any
    );

    expect(getIssueTracker).not.toHaveBeenCalled();
  });

  test('does nothing for GitHub projects', async () => {
    await moveIssuesToInProgressForAgentRun(
      { ...basePlan, issue: ['https://linear.app/acme/issue/TEAM-123/do-the-work'] },
      { issueTracker: 'github' } as any
    );

    expect(getIssueTracker).not.toHaveBeenCalled();
  });

  test('warns and continues when a Linear issue update fails', async () => {
    const tracker = makeTracker({
      transitionIssueToInProgressIfReady: vi.fn(async () => {
        throw new Error('Linear is unavailable');
      }),
    });
    vi.mocked(getIssueTracker).mockResolvedValue(tracker);

    await moveIssuesToInProgressForAgentRun({ ...basePlan, issue: ['TEAM-123'] }, {
      issueTracker: 'linear',
    } as any);

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to update Linear issue TEAM-123 before agent run')
    );
  });
});

function makeTracker(overrides: Partial<IssueTrackerClient>): IssueTrackerClient {
  return {
    fetchIssue: vi.fn() as any,
    fetchAllOpenIssues: vi.fn() as any,
    parseIssueIdentifier: vi.fn((spec: string) =>
      spec.includes('TEAM-123') ? { identifier: 'TEAM-123' } : null
    ),
    getDisplayName: vi.fn(() => 'Linear'),
    getConfig: vi.fn(() => ({ type: 'linear' })),
    ...overrides,
  };
}
