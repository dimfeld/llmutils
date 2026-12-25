import { describe, expect, test } from 'vitest';

import type { ApprovalTarget, ProtectedOperation } from '$tim/db/agent_approval.js';

import { checkAgentAction } from './agent_action_policy.js';

const OVERSEER = { kind: 'all' } as const;
const PROJECT = { kind: 'project', projectId: 1 } as const;

const targets = (count: number, projectId: number | null = 1): ApprovalTarget[] =>
  Array.from({ length: count }, (_, index) => ({ projectId, title: `T${index}`, details: [] }));

describe('checkAgentAction', () => {
  test.each<[ProtectedOperation, boolean]>([
    ['delete_plan', true],
    ['delete_project', false],
    ['remove_host', false],
    ['revoke_host', false],
    ['merge_pr', true],
    ['enable_auto_merge', true],
  ])('%s always needs an approval, for a project agent: %s', (operation, projectAgent) => {
    expect(checkAgentAction(OVERSEER, operation, targets(1))).toBe('approval');
    if (projectAgent) expect(checkAgentAction(PROJECT, operation, targets(1))).toBe('approval');
    else
      expect(() => checkAgentAction(PROJECT, operation, targets(1))).toThrow('Only the overseer');
  });

  test.each([OVERSEER, PROJECT])('more than three sessions need an approval ($kind)', (scope) => {
    expect(checkAgentAction(scope, 'start_sessions', targets(3))).toBe('allowed');
    expect(checkAgentAction(scope, 'start_sessions', targets(4))).toBe('approval');
    expect(checkAgentAction(scope, 'start_sessions', targets(1), 4)).toBe('approval');
  });

  test('refuses a target outside the project of the agent, and an empty action', () => {
    for (const projectId of [2, null]) {
      expect(() =>
        checkAgentAction(PROJECT, 'merge_pr', [...targets(1), ...targets(1, projectId)])
      ).toThrow('only in its own project');
      expect(checkAgentAction(OVERSEER, 'merge_pr', targets(1, projectId))).toBe('approval');
    }
    expect(() => checkAgentAction(OVERSEER, 'start_sessions', [])).toThrow('no target');
  });
});
