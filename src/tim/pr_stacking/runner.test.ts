import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { TimConfig } from '../configSchema.js';
import type { PlanSchema } from '../planSchema.js';
import {
  buildPrBodyPublishingGuidance,
  buildPrBodySectionGuidance,
} from '../commands/create_pr.js';
import { buildPrStackingPrompt, runPrStacking } from './runner.js';
import { resolveBoardflowPrLinks } from '../boardflow_plan_links.js';

const {
  countChangedLinesSpy,
  executeSpy,
  fetchOpenPullRequestsSpy,
  generateDiffForReviewSpy,
  getDatabaseSpy,
  getGitRepositorySpy,
  getUsingJjSpy,
  getPrStatusByUrlSpy,
  linkPlanToPrsSpy,
  savePlanPrLinksSpy,
  getPlanServerSpy,
  refreshPrStatusSpy,
  resolveEffectivePrBaseSpy,
} = vi.hoisted(() => ({
  countChangedLinesSpy: vi.fn(async () => 500),
  executeSpy: vi.fn(async () => {}),
  fetchOpenPullRequestsSpy: vi.fn(async () => []),
  generateDiffForReviewSpy: vi.fn(async () => ({
    hasChanges: true,
    changedFiles: ['src/a.ts'],
    baseBranch: 'main',
    mergeBaseCommit: 'abc1234',
    diffContent: 'diff',
  })),
  getDatabaseSpy: vi.fn(() => ({})),
  getGitRepositorySpy: vi.fn(async () => 'acme/repo'),
  getUsingJjSpy: vi.fn(async () => false),
  getPrStatusByUrlSpy: vi.fn(() => null),
  linkPlanToPrsSpy: vi.fn(),
  savePlanPrLinksSpy: vi.fn(async () => {}),
  getPlanServerSpy: vi.fn(() => null),
  refreshPrStatusSpy: vi.fn(async (db: unknown, prUrl: string) => ({
    status: { id: Number(prUrl.split('/').at(-1)) },
    checks: [],
    reviews: [],
    reviewRequests: [],
    labels: [],
  })),
  resolveEffectivePrBaseSpy: vi.fn(async () => 'main'),
}));

vi.mock('../../common/git.js', () => ({
  getGitRepository: getGitRepositorySpy,
  getUsingJj: getUsingJjSpy,
}));

vi.mock('../../common/github/pull_requests.js', () => ({
  fetchOpenPullRequests: fetchOpenPullRequestsSpy,
}));

vi.mock('../../common/github/pr_status_service.js', () => ({
  refreshPrStatus: refreshPrStatusSpy,
}));

vi.mock('../commands/create_pr.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/create_pr.js')>()),
  resolveEffectivePrBase: resolveEffectivePrBaseSpy,
}));

vi.mock('../db/database.js', () => ({
  getDatabase: getDatabaseSpy,
}));

vi.mock('../db/pr_status.js', () => ({
  getPrStatusByUrl: getPrStatusByUrlSpy,
  linkPlanToPrs: linkPlanToPrsSpy,
}));

vi.mock('../plan_server/mode.js', () => ({ getPlanServer: getPlanServerSpy }));
vi.mock('../results/pr_state.js', () => ({ savePlanPrLinks: savePlanPrLinksSpy }));

vi.mock('../review_diff.js', () => ({
  generateDiffForReview: generateDiffForReviewSpy,
}));

vi.mock('./changed_lines.js', () => ({
  countChangedLines: countChangedLinesSpy,
}));

vi.mock('../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(() => ({ execute: executeSpy })),
  DEFAULT_EXECUTOR: 'claude-code',
  defaultModelForExecutor: vi.fn(() => 'default-model'),
}));

vi.mock('../environment_options.js', () => ({
  buildTimWorkspaceCommandEnvironmentOptionsForPath: vi.fn(() => ({})),
}));

vi.mock('../../logging.js', () => ({
  boldMarkdownHeaders: vi.fn((value: string) => value),
  log: vi.fn(),
  warn: vi.fn(),
}));

import { PlanServerUnavailableError } from '../plan_server/client.js';
import { log, warn } from '../../logging.js';

const MAIN_PR_URL = 'https://github.com/acme/repo/pull/20';

const plan: PlanSchema = {
  id: 12,
  uuid: 'plan-uuid',
  title: 'Add stacked review flow',
  goal: 'Make a large change easier to review.',
  branch: 'feature/stack-review',
  tasks: [],
};

function config(minChangedLines = 400): TimConfig {
  return {
    defaultExecutor: 'claude-code',
    postApplyCommands: [],
    prCreation: { draft: true },
    prStacking: { autoStack: true, minChangedLines, model: 'stack-model' },
  };
}

describe('runPrStacking', () => {
  beforeEach(() => {
    countChangedLinesSpy.mockClear();
    countChangedLinesSpy.mockResolvedValue(500);
    executeSpy.mockClear();
    fetchOpenPullRequestsSpy.mockClear();
    fetchOpenPullRequestsSpy.mockResolvedValue([]);
    generateDiffForReviewSpy.mockClear();
    generateDiffForReviewSpy.mockResolvedValue({
      hasChanges: true,
      changedFiles: ['src/a.ts'],
      baseBranch: 'main',
      mergeBaseCommit: 'abc1234',
      diffContent: 'diff',
    });
    getUsingJjSpy.mockClear();
    getUsingJjSpy.mockResolvedValue(false);
    getDatabaseSpy.mockClear();
    getGitRepositorySpy.mockClear();
    getGitRepositorySpy.mockResolvedValue('acme/repo');
    getPrStatusByUrlSpy.mockClear();
    getPrStatusByUrlSpy.mockReturnValue(null);
    linkPlanToPrsSpy.mockClear();
    savePlanPrLinksSpy.mockClear();
    savePlanPrLinksSpy.mockResolvedValue(undefined);
    vi.mocked(log).mockClear();
    vi.mocked(warn).mockClear();
    getPlanServerSpy.mockReturnValue(null);
    refreshPrStatusSpy.mockClear();
    resolveEffectivePrBaseSpy.mockClear();
    resolveEffectivePrBaseSpy.mockResolvedValue('main');
  });

  test('skips without inspecting the repository when minChangedLines is not configured', async () => {
    const result = await runPrStacking({
      plan,
      planFilePath: '/repo/.tim/plans/12.yml',
      mainPrUrl: 'https://github.com/acme/repo/pull/20',
      baseDir: '/repo',
      config: { ...config(), prStacking: { autoStack: true, executor: 'codex-cli' } },
    });

    expect(result).toEqual({
      ran: false,
      changedLines: 0,
      reason: 'not-configured',
      prUrls: [MAIN_PR_URL],
    });
    expect(resolveEffectivePrBaseSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
  });

  test.each([undefined, false])(
    'skips automatic stacking when autoStack is %s',
    async (autoStack: boolean | undefined): Promise<void> => {
      const result = await runPrStacking({
        plan,
        planFilePath: '/repo/.tim/plans/12.yml',
        mainPrUrl: 'https://github.com/acme/repo/pull/20',
        baseDir: '/repo',
        config: { ...config(), prStacking: { autoStack, minChangedLines: 400 } },
      });
      expect(result).toEqual({
        ran: false,
        changedLines: 0,
        reason: 'not-configured',
        prUrls: [MAIN_PR_URL],
      });
      expect(resolveEffectivePrBaseSpy).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
    }
  );

  test('skips when the measured diff is below the configured threshold', async () => {
    countChangedLinesSpy.mockResolvedValue(399);

    const result = await runPrStacking({
      plan,
      planFilePath: '/repo/.tim/plans/12.yml',
      mainPrUrl: 'https://github.com/acme/repo/pull/20',
      baseDir: '/repo',
      config: config(),
    });

    expect(result).toEqual({
      ran: false,
      changedLines: 399,
      reason: 'below-threshold',
      prUrls: [MAIN_PR_URL],
    });
    expect(executeSpy).not.toHaveBeenCalled();
  });

  test.each([undefined, false])(
    'runs manually with the threshold when autoStack is %s',
    async (autoStack: boolean | undefined): Promise<void> => {
      countChangedLinesSpy.mockResolvedValue(20);
      const result = await runPrStacking({
        plan,
        planFilePath: '/repo/.tim/plans/12.yml',
        mainPrUrl: 'https://github.com/acme/repo/pull/20',
        baseDir: '/repo',
        config: { ...config(), prStacking: { autoStack, minChangedLines: 400 } },
        manual: true,
      });
      expect(result).toEqual({ ran: true, changedLines: 20, prUrls: [MAIN_PR_URL] });
      expect(executeSpy).toHaveBeenCalledWith(
        expect.stringContaining('keep each slice below 400 changed lines'),
        expect.anything()
      );
    }
  );

  test('runs manually without the automatic threshold configuration', async () => {
    countChangedLinesSpy.mockResolvedValue(20);

    const result = await runPrStacking({
      plan,
      planFilePath: '/repo/.tim/plans/12.yml',
      mainPrUrl: 'https://github.com/acme/repo/pull/20',
      baseDir: '/repo',
      config: { ...config(), prStacking: undefined },
      manual: true,
    });

    expect(result).toEqual({ ran: true, changedLines: 20, prUrls: [MAIN_PR_URL] });
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  test('runs at the configured threshold and supplies the resolved stack context', async () => {
    countChangedLinesSpy.mockResolvedValue(400);

    const result = await runPrStacking({
      plan,
      planFilePath: '/repo/.tim/plans/12.yml',
      mainPrUrl: 'https://github.com/acme/repo/pull/20',
      baseDir: '/repo',
      config: config(),
    });

    expect(result).toEqual({ ran: true, changedLines: 400, prUrls: [MAIN_PR_URL] });
    expect(countChangedLinesSpy).toHaveBeenCalledWith('/repo', 'abc1234', 'git');
    expect(executeSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Keep feature/stack-review and https://github.com/acme/repo/pull/20 as the top'
      ),
      expect.objectContaining({ executionMode: 'bare', captureOutput: 'none' })
    );
  });

  test('uses an explicit base branch override', async () => {
    const result = await runPrStacking({
      plan,
      planFilePath: '/repo/.tim/plans/12.yml',
      mainPrUrl: 'https://github.com/acme/repo/pull/20',
      baseDir: '/repo',
      baseBranch: 'feature/previous-slice',
      config: config(),
    });

    expect(result).toEqual({ ran: true, changedLines: 500, prUrls: [MAIN_PR_URL] });
    expect(resolveEffectivePrBaseSpy).not.toHaveBeenCalled();
    expect(generateDiffForReviewSpy).toHaveBeenCalledWith('/repo', {
      baseBranch: 'feature/previous-slice',
    });
  });

  test('uses the changed-line count when the review file list omits deletion-only changes', async () => {
    generateDiffForReviewSpy.mockResolvedValue({
      hasChanges: false,
      changedFiles: [],
      baseBranch: 'main',
      mergeBaseCommit: 'abc1234',
      diffContent: 'diff',
    });
    countChangedLinesSpy.mockResolvedValue(400);

    const result = await runPrStacking({
      plan,
      planFilePath: '/repo/.tim/plans/12.yml',
      mainPrUrl: 'https://github.com/acme/repo/pull/20',
      baseDir: '/repo',
      config: config(),
    });

    expect(result).toEqual({ ran: true, changedLines: 400, prUrls: [MAIN_PR_URL] });
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  test('associates every pull request in the discovered stack with the plan', async () => {
    fetchOpenPullRequestsSpy.mockResolvedValue([
      {
        number: 20,
        title: 'Top PR',
        headRefName: 'feature/stack-review',
        baseRefName: 'feature/slice-two',
        html_url: 'https://github.com/acme/repo/pull/20',
        user: { login: 'dimfeld' },
      },
      {
        number: 19,
        title: 'Slice two',
        headRefName: 'feature/slice-two',
        baseRefName: 'feature/slice-one',
        html_url: 'https://github.com/acme/repo/pull/19',
        user: { login: 'dimfeld' },
      },
      {
        number: 18,
        title: 'Slice one',
        headRefName: 'feature/slice-one',
        baseRefName: 'main',
        html_url: 'https://github.com/acme/repo/pull/18',
        user: { login: 'dimfeld' },
      },
      {
        number: 17,
        title: 'Unrelated PR',
        headRefName: 'feature/unrelated',
        baseRefName: 'main',
        html_url: 'https://github.com/acme/repo/pull/17',
        user: { login: 'dimfeld' },
      },
    ]);

    const result = await runPrStacking({
      plan,
      planFilePath: '/repo/.tim/plans/12.yml',
      mainPrUrl: 'https://github.com/acme/repo/pull/20',
      baseDir: '/repo',
      config: config(),
    });

    expect(result).toEqual({
      ran: true,
      changedLines: 500,
      prUrls: [20, 19, 18].map((prNumber) => `https://github.com/acme/repo/pull/${prNumber}`),
    });
    expect(refreshPrStatusSpy).toHaveBeenCalledTimes(3);
    expect(savePlanPrLinksSpy).toHaveBeenCalledWith({}, 'plan-uuid', {
      link: [20, 19, 18].map((prNumber) => ({
        prUrl: `https://github.com/acme/repo/pull/${prNumber}`,
        source: 'auto',
      })),
      unlink: [],
    });
  });

  test('warns with a link command for each split PR when the server write fails', async () => {
    const urls = [20, 19, 18].map((prNumber) => `https://github.com/acme/repo/pull/${prNumber}`);
    fetchOpenPullRequestsSpy.mockResolvedValue([
      {
        number: 20,
        title: 'Top PR',
        headRefName: 'feature/stack-review',
        baseRefName: 'feature/slice-two',
        html_url: urls[0],
        user: { login: 'dimfeld' },
      },
      {
        number: 19,
        title: 'Slice two',
        headRefName: 'feature/slice-two',
        baseRefName: 'feature/slice-one',
        html_url: urls[1],
        user: { login: 'dimfeld' },
      },
      {
        number: 18,
        title: 'Slice one',
        headRefName: 'feature/slice-one',
        baseRefName: 'main',
        html_url: urls[2],
        user: { login: 'dimfeld' },
      },
    ]);
    getPlanServerSpy.mockReturnValue({} as ReturnType<typeof getPlanServerSpy>);
    savePlanPrLinksSpy.mockRejectedValue(
      new PlanServerUnavailableError('Server down', { mayHaveBeenSaved: false })
    );

    const result = await runPrStacking({
      plan,
      planFilePath: '/repo/.tim/plans/12.yml',
      mainPrUrl: MAIN_PR_URL,
      baseDir: '/repo',
      config: config(),
    });

    expect(result.prUrls).toEqual(urls);
    expect(warn).toHaveBeenCalledWith(
      `The split PRs were created, but tim could not link them on the server. Run these commands after the server is available:\ntim pr link 12 ${urls[0]}\ntim pr link 12 ${urls[1]}\ntim pr link 12 ${urls[2]}`
    );
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Associated'));
  });

  test('refreshes the cached original PR, because the split changed its base branch', async () => {
    fetchOpenPullRequestsSpy.mockResolvedValue([
      {
        number: 20,
        title: 'Top PR',
        headRefName: 'feature/stack-review',
        baseRefName: 'feature/slice-one',
        html_url: MAIN_PR_URL,
        user: { login: 'dimfeld' },
      },
      {
        number: 18,
        title: 'Slice one',
        headRefName: 'feature/slice-one',
        baseRefName: 'main',
        html_url: 'https://github.com/acme/repo/pull/18',
        user: { login: 'dimfeld' },
      },
    ] as never);
    getPrStatusByUrlSpy.mockReturnValue({ status: { id: 18 } } as never);

    await runPrStacking({
      plan,
      planFilePath: '/repo/.tim/plans/12.yml',
      mainPrUrl: MAIN_PR_URL,
      baseDir: '/repo',
      config: config(),
    });

    expect(refreshPrStatusSpy.mock.calls.map(([, prUrl]) => prUrl)).toEqual([MAIN_PR_URL]);
    expect(savePlanPrLinksSpy).toHaveBeenCalledWith({}, 'plan-uuid', {
      link: [MAIN_PR_URL, 'https://github.com/acme/repo/pull/18'].map((prUrl) => ({
        prUrl,
        source: 'auto',
      })),
      unlink: [],
    });
  });

  test('prompt requires vertical slices, draft lower PRs, stack metadata, and tree preservation', () => {
    const prompt = buildPrStackingPrompt({
      plan,
      vcsType: 'jj',
      mainBranch: 'feature/stack-review',
      mainPrUrl: 'https://github.com/acme/repo/pull/20',
      baseBranch: 'main',
      comparisonRef: 'abc1234',
      changedLines: 500,
      branchPrefix: 'feature/',
      targetMaxChangedLines: 400,
    });

    expect(prompt).toContain('vertical slices');
    expect(prompt).toContain('from abc1234 (exclusive) through feature/stack-review (inclusive)');
    expect(prompt).toContain('do not use it as the range endpoint');
    expect(prompt).toContain('Do not change their content, squash, reorder, drop');
    expect(prompt).toContain('including automatic descendant rebases in jj, are allowed');
    expect(prompt).toContain('commit identifiers and branch or bookmark targets may change');
    expect(prompt).toContain(
      'each of those commits introduces the same changes and has the same final file tree as before'
    );
    expect(prompt).toContain('Existing work stacked above that branch remains outside this split');
    expect(prompt).toContain('one commit per vertical slice');
    expect(prompt).toContain('keep each slice below 400 changed lines');
    expect(prompt).toContain('inspect every large candidate slice for further coherent splits');
    expect(prompt).toContain('does not need to contain the full end-to-end functionality');
    expect(prompt).toContain('Each PR must remain buildable and testable on its own');
    expect(prompt).toContain(
      "After creating or updating each slice branch, run the repository's relevant validation commands on that branch"
    );
    expect(prompt).toContain('including linting, type checking, tests, builds');
    expect(prompt).toContain('Do not validate only the combined stack');
    expect(prompt).toContain(
      'If a lower slice fails because it depends on changes that remain in a higher slice'
    );
    expect(prompt).toContain(
      'move the required changes into the lower slice or revise the split to correct that failure'
    );
    expect(prompt).toContain(
      'Continue creating and publishing the stack when the only failures are confirmed pre-existing failures'
    );
    expect(prompt).toContain('Correct failures that the split introduces or makes worse');
    expect(prompt).toContain(
      'You may make minor implementation changes in an intermediate PR when needed to make that PR pass CI'
    );
    expect(prompt).toContain(
      'The PRs higher in the stack must account for those changes, and the complete stack must converge to exactly the original final file tree'
    );
    expect(prompt).toContain('Create every new lower-slice pull request as a draft');
    expect(prompt).toContain(
      'Both the overall stack description and the current slice description must explain why the change is needed and how it works, not only what it changes'
    );
    expect(prompt).toContain('Use the plan context as a source for this explanation when helpful');
    expect(prompt).toContain(
      'In every pull-request description, explain the goal of the complete stack, how this pull request contributes to that goal, and what remains to be implemented in higher slices'
    );
    expect(prompt).toContain('clearly marked "Split" section');
    expect(prompt).toContain('same final tree');
    expect(prompt).toContain(
      'A single changed file may have its hunks distributed across several slices and branches'
    );
    expect(prompt).toContain(
      'Intermediate branches may contain new changes or a temporary version of a file'
    );
    expect(prompt).toContain(
      'If the branch being split starts with the plan number, every new lower-slice branch name should also start with that plan number'
    );
    expect(prompt).toContain(
      'If the branch being split starts with the configured branch prefix `feature/`, every new lower-slice branch name must also start with that branch prefix followed by the plan number'
    );
    expect(prompt).toContain('Do not copy external issue-tracker IDs');
    expect(prompt).toContain('refer to related issues with language such as "Related to ISSUE"');
    expect(prompt).toContain('Do not use "Closes", "Fixes", or other issue-closing keywords');
    expect(prompt).toContain('leave all commits, branches, and pull requests unchanged');
  });

  test('the top PR follows the Boardflow plan relationship', () => {
    const parent: PlanSchema = {
      id: 1,
      title: 'Epic',
      issue: ['https://board.deviceflow.com/issues/BF-12'],
      tasks: [],
      status: 'in_progress',
    };
    const child: PlanSchema = { ...plan, parent: 1 };
    const sibling: PlanSchema = {
      id: 13,
      title: 'Sibling',
      parent: 1,
      tasks: [],
      status: 'pending',
    };
    const plans = new Map([
      [1, parent],
      [12, child],
      [13, sibling],
    ]);
    const promptFor = (): string =>
      buildPrStackingPrompt({
        plan: child,
        vcsType: 'git',
        mainBranch: 'feature',
        mainPrUrl: MAIN_PR_URL,
        baseBranch: 'main',
        comparisonRef: 'abc',
        changedLines: 500,
        boardflowLinks: resolveBoardflowPrLinks(child, plans),
      });

    expect(promptFor()).toContain('use `Related to BF-12`');
    expect(promptFor()).toContain('Remove closing keywords for this issue');
    sibling.status = 'done';
    expect(promptFor()).toContain('use `Closes BF-12`');
  });

  test('prompt uses the shared PR body guidance for slices and leaves out plan-wide sections', () => {
    const prompt = buildPrStackingPrompt({
      plan,
      vcsType: 'git',
      mainBranch: 'feature/stack-review',
      mainPrUrl: 'https://github.com/acme/repo/pull/20',
      baseBranch: 'main',
      comparisonRef: 'abc1234',
      changedLines: 500,
    });

    const sliceSections = buildPrBodySectionGuidance('slice');
    const planOnlySections = buildPrBodySectionGuidance('plan').filter(
      (line) => !sliceSections.includes(line)
    );
    expect(sliceSections.length).toBeGreaterThan(0);
    expect(planOnlySections.length).toBeGreaterThan(0);

    for (const line of sliceSections) {
      expect(prompt).toContain(line);
    }
    for (const line of planOnlySections) {
      expect(prompt).not.toContain(line);
    }
    for (const line of buildPrBodyPublishingGuidance(
      'gh pr view <pr-url> --json body --jq .body'
    )) {
      expect(prompt).toContain(line);
    }
  });

  test('passes the normalized configured branch prefix to the stacking prompt', async () => {
    const result = await runPrStacking({
      plan,
      planFilePath: '/repo/.tim/plans/12.yml',
      mainPrUrl: 'https://github.com/acme/repo/pull/20',
      baseDir: '/repo',
      config: { ...config(), branchPrefix: 'feature' },
    });

    expect(result).toEqual({ ran: true, changedLines: 500, prUrls: [MAIN_PR_URL] });
    expect(executeSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'If the branch being split starts with the configured branch prefix `feature/`, every new lower-slice branch name must also start with that branch prefix followed by the plan number'
      ),
      expect.anything()
    );
  });

  test('does not add branch prefix guidance when the original branch does not use it', () => {
    const prompt = buildPrStackingPrompt({
      plan,
      vcsType: 'git',
      mainBranch: 'feature/stack-review',
      mainPrUrl: 'https://github.com/acme/repo/pull/20',
      baseBranch: 'main',
      comparisonRef: 'abc1234',
      changedLines: 500,
      branchPrefix: 'other/',
    });

    expect(prompt).not.toContain('configured branch prefix');
  });
});
