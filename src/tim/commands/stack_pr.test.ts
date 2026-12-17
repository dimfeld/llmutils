import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { TimConfig } from '../configSchema.js';
import type { PlanSchema } from '../planSchema.js';

const {
  detectExistingPrUrlSpy,
  isTunnelActiveSpy,
  loadEffectiveConfigSpy,
  MockPlanNotFoundError,
  resolvePlanByBranchSpy,
  resolvePlanByNumericIdSpy,
  resolveRepoRootSpy,
  runPrStackingSpy,
  runWithHeadlessAdapterIfEnabledSpy,
  setupWorkspaceSpy,
  updateProofResultInPrSpy,
} = vi.hoisted(() => ({
  updateProofResultInPrSpy: vi.fn(async () => {}),
  detectExistingPrUrlSpy: vi.fn(async () => 'https://github.com/acme/repo/pull/42'),
  isTunnelActiveSpy: vi.fn(() => false),
  loadEffectiveConfigSpy: vi.fn(async () => ({ terminalInput: false })),
  MockPlanNotFoundError: class MockPlanNotFoundError extends Error {},
  resolvePlanByBranchSpy: vi.fn(),
  resolvePlanByNumericIdSpy: vi.fn(),
  resolveRepoRootSpy: vi.fn(async () => '/repo'),
  runPrStackingSpy: vi.fn(async () => ({
    ran: true,
    changedLines: 500,
    prUrls: ['https://github.com/acme/repo/pull/42'],
  })),
  runWithHeadlessAdapterIfEnabledSpy: vi.fn(
    async ({ callback }: { callback: () => Promise<void> }) => callback()
  ),
  setupWorkspaceSpy: vi.fn(async () => ({
    baseDir: '/workspace',
    planFile: '/workspace/12.plan.md',
  })),
}));

vi.mock('./create_pr.js', () => ({
  detectExistingPrUrl: detectExistingPrUrlSpy,
}));
vi.mock('../../logging/tunnel_client.js', () => ({
  isTunnelActive: isTunnelActiveSpy,
}));
vi.mock('../configLoader.js', () => ({
  loadEffectiveConfig: loadEffectiveConfigSpy,
}));
vi.mock('../plans.js', () => ({
  PlanNotFoundError: MockPlanNotFoundError,
  parsePlanIdFromCliArg: (arg: string) => Number(arg),
  resolvePlanByBranch: resolvePlanByBranchSpy,
  resolvePlanByNumericId: resolvePlanByNumericIdSpy,
}));
vi.mock('../plan_repo_root.js', () => ({
  resolveRepoRoot: resolveRepoRootSpy,
}));
vi.mock('../pr_stacking/runner.js', () => ({
  runPrStacking: runPrStackingSpy,
}));
vi.mock('../proof/pr_body_update.js', () => ({
  updateProofResultInPr: updateProofResultInPrSpy,
}));
vi.mock('../headless.js', () => ({
  runWithHeadlessAdapterIfEnabled: runWithHeadlessAdapterIfEnabledSpy,
}));
vi.mock('../workspace/workspace_setup.js', () => ({
  setupWorkspace: setupWorkspaceSpy,
}));

import { handlePrStackCommand } from './stack_pr.js';

const plan: PlanSchema = {
  id: 12,
  uuid: 'plan-uuid',
  title: 'Stack the pull request',
  branch: 'feature/stack',
  tasks: [],
};

const config = { terminalInput: false } as TimConfig;

describe('handlePrStackCommand', () => {
  beforeEach(() => {
    detectExistingPrUrlSpy.mockClear();
    isTunnelActiveSpy.mockClear();
    loadEffectiveConfigSpy.mockClear();
    loadEffectiveConfigSpy.mockResolvedValue(config);
    resolvePlanByBranchSpy.mockReset();
    resolvePlanByBranchSpy.mockResolvedValue({ plan, planPath: '/repo/12.plan.md' });
    resolvePlanByNumericIdSpy.mockReset();
    resolvePlanByNumericIdSpy.mockResolvedValue({ plan, planPath: '/repo/12.plan.md' });
    resolveRepoRootSpy.mockClear();
    resolveRepoRootSpy.mockResolvedValue('/repo');
    runPrStackingSpy.mockClear();
    runPrStackingSpy.mockResolvedValue({
      ran: true,
      changedLines: 500,
      prUrls: ['https://github.com/acme/repo/pull/42'],
    });
    runWithHeadlessAdapterIfEnabledSpy.mockClear();
    runWithHeadlessAdapterIfEnabledSpy.mockImplementation(
      async ({ callback }: { callback: () => Promise<void> }) => callback()
    );
    setupWorkspaceSpy.mockClear();
    updateProofResultInPrSpy.mockClear();
    setupWorkspaceSpy.mockResolvedValue({
      baseDir: '/workspace',
      planFile: '/workspace/12.plan.md',
    });
  });

  test('runs manually without requiring stacking configuration', async () => {
    await handlePrStackCommand('12', { base: 'develop', nonInteractive: true }, {});

    expect(detectExistingPrUrlSpy).toHaveBeenCalledWith('feature/stack', '/repo');
    expect(resolvePlanByNumericIdSpy).toHaveBeenCalledWith(12, '/repo');
    expect(runPrStackingSpy).toHaveBeenCalledWith({
      plan,
      planFilePath: '/repo/12.plan.md',
      mainPrUrl: 'https://github.com/acme/repo/pull/42',
      baseDir: '/repo',
      repoPath: '/repo',
      config,
      terminalInput: false,
      manual: true,
      baseBranch: 'develop',
    });
    expect(updateProofResultInPrSpy).toHaveBeenCalledWith(plan);
    expect(updateProofResultInPrSpy.mock.invocationCallOrder[0]).toBeGreaterThan(
      runPrStackingSpy.mock.invocationCallOrder[0]!
    );
  });

  test('uses the selected workspace for the stacking run', async () => {
    await handlePrStackCommand('12', { workspace: 'stack-workspace', nonInteractive: true }, {});

    expect(setupWorkspaceSpy).toHaveBeenCalledWith(
      {
        workspace: 'stack-workspace',
        autoWorkspace: undefined,
        nonInteractive: true,
        planId: 12,
        planUuid: 'plan-uuid',
        checkoutBranch: 'feature/stack',
        createBranch: false,
        allowPrimaryWorkspaceWhenLocked: true,
      },
      '/repo',
      '/repo/12.plan.md',
      config,
      'tim pr split'
    );
    expect(runPrStackingSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        baseDir: '/workspace',
        planFilePath: '/workspace/12.plan.md',
        manual: true,
      })
    );
  });

  test('resolves a branch name to its plan', async () => {
    await handlePrStackCommand('feature/stack', { nonInteractive: true }, {});

    expect(resolvePlanByBranchSpy).toHaveBeenCalledWith('feature/stack', '/repo');
    expect(resolvePlanByNumericIdSpy).not.toHaveBeenCalled();
  });

  test('stacks an unresolved branch when an explicit base is provided', async () => {
    resolvePlanByBranchSpy.mockRejectedValue(new MockPlanNotFoundError('No matching plan'));

    await handlePrStackCommand('feature/untracked', { base: 'main', nonInteractive: true }, {});

    expect(runPrStackingSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        plan: { branch: 'feature/untracked' },
        mainPrUrl: 'https://github.com/acme/repo/pull/42',
        baseBranch: 'main',
        manual: true,
      })
    );
  });

  test('rejects an unresolved branch without an explicit base', async () => {
    resolvePlanByBranchSpy.mockRejectedValue(new MockPlanNotFoundError('No matching plan'));

    await expect(
      handlePrStackCommand('feature/untracked', { nonInteractive: true }, {})
    ).rejects.toThrow('No matching plan');
    expect(runPrStackingSpy).not.toHaveBeenCalled();
  });
});
