import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

const workspaceAutoSelectorMocks = vi.hoisted(() => ({
  ctor: vi.fn(),
  selectWorkspace: vi.fn(),
}));

const workspaceManagerMocks = vi.hoisted(() => ({
  resetReusedWorkspaceToRemote: vi.fn(async () => {}),
}));

const lifecycleManagerMocks = vi.hoisted(() => ({
  ctor: vi.fn(),
  instances: [] as Array<{
    startup: ReturnType<typeof vi.fn>;
    shutdown: ReturnType<typeof vi.fn>;
    killDaemons: ReturnType<typeof vi.fn>;
  }>,
}));

const shutdownStateMocks = vi.hoisted(() => ({
  isShuttingDown: vi.fn(() => false),
  getSignalExitCode: vi.fn(() => 143),
  setDeferSignalExit: vi.fn(() => {}),
}));

vi.mock('../../logging.js', () => ({
  log: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../logging/tunnel_client.js', () => ({
  isTunnelActive: vi.fn(() => false),
}));

vi.mock('../../common/git.js', () => ({
  getGitInfoExcludePath: vi.fn(),
  getMergeBase: vi.fn(),
  getGitRoot: vi.fn(),
  getTrunkBranch: vi.fn(),
  getUsingJj: vi.fn(),
  isIgnoredByGitSharedExcludes: vi.fn(),
}));

vi.mock('../configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(),
}));

vi.mock('../db/database.js', () => ({
  getDatabase: vi.fn(),
}));

vi.mock('../db/review.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/review.js')>()),
  createReview: vi.fn(),
  getLatestReviewByPrUrl: vi.fn(),
  getReviewIssues: vi.fn(),
  insertReviewIssues: vi.fn(),
  updateReview: vi.fn(),
}));

vi.mock('../db/pr_status.js', () => ({
  getLinkedPlansByPrUrl: vi.fn(() => new Map()),
}));

vi.mock('../db/project.js', () => ({
  getOrCreateProjectForIdentity: vi.fn(),
}));

vi.mock('../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(),
}));

vi.mock('../headless.js', () => ({
  runWithHeadlessAdapterIfEnabled: vi.fn(async ({ callback }: { callback: () => Promise<void> }) =>
    callback()
  ),
  updateHeadlessSessionInfo: vi.fn(),
}));

vi.mock('../review_runner.js', async () => {
  const actual = await vi.importActual<typeof import('../review_runner.js')>('../review_runner.js');
  return {
    ...actual,
    resolveReviewExecutorSelection: vi.fn((selection: string | undefined) => selection ?? 'both'),
  };
});

vi.mock('../utils/pr_context_gathering.js', () => ({
  gatherPrContext: vi.fn(),
  checkoutPrBranch: vi.fn(),
  resolvePrUrl: vi.fn(),
}));

vi.mock('../assignments/workspace_identifier.js', () => ({
  getRepositoryIdentity: vi.fn(),
}));

vi.mock('../workspace/workspace_info.js', () => ({
  getWorkspaceInfoByPath: vi.fn(() => null),
}));

vi.mock('../workspace/workspace_auto_selector.js', () => ({
  WorkspaceAutoSelector: class {
    constructor(...args: unknown[]) {
      workspaceAutoSelectorMocks.ctor(...args);
    }

    selectWorkspace = workspaceAutoSelectorMocks.selectWorkspace;
  },
}));

vi.mock('../workspace/workspace_manager.js', () => workspaceManagerMocks);

vi.mock('../workspace/workspace_lock.js', () => ({
  WorkspaceLock: {
    acquireLock: vi.fn(),
    setupCleanupHandlers: vi.fn(),
  },
}));

vi.mock('../shutdown_state.js', () => shutdownStateMocks);

vi.mock('../lifecycle.js', () => ({
  LifecycleManager: class {
    startup = vi.fn(async () => {});
    shutdown = vi.fn(async () => {});
    killDaemons = vi.fn(() => {});

    constructor(...args: unknown[]) {
      lifecycleManagerMocks.ctor(...args);
      lifecycleManagerMocks.instances.push(this);
    }
  },
}));

import {
  getGitInfoExcludePath,
  getMergeBase,
  getGitRoot,
  getTrunkBranch,
  getUsingJj,
  isIgnoredByGitSharedExcludes,
} from '../../common/git.js';
import { log, warn } from '../../logging.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import {
  createReview,
  getLatestReviewByPrUrl,
  getReviewIssues,
  insertReviewIssues,
  updateReview,
} from '../db/review.js';
import { getLinkedPlansByPrUrl } from '../db/pr_status.js';
import { getOrCreateProjectForIdentity } from '../db/project.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { gatherPrContext, checkoutPrBranch, resolvePrUrl } from '../utils/pr_context_gathering.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { LifecycleManager } from '../lifecycle.js';
import { getSignalExitCode, isShuttingDown, setDeferSignalExit } from '../shutdown_state.js';
import { WorkspaceLock } from '../workspace/workspace_lock.js';
import {
  buildReviewGuideDiffCatalog,
  expandReviewGuideDiffReferences,
  handleMaterializeCommand,
  handleReviewGuideCommand,
  parseLineRange,
} from './review_pr.js';

const mockGetGitInfoExcludePath = vi.mocked(getGitInfoExcludePath);
const mockGetMergeBase = vi.mocked(getMergeBase);
const mockGetGitRoot = vi.mocked(getGitRoot);
const mockGetTrunkBranch = vi.mocked(getTrunkBranch);
const mockGetUsingJj = vi.mocked(getUsingJj);
const mockIsIgnoredByGitSharedExcludes = vi.mocked(isIgnoredByGitSharedExcludes);
const mockLoadEffectiveConfig = vi.mocked(loadEffectiveConfig);
const mockIsTunnelActive = vi.mocked(isTunnelActive);
const mockGetDatabase = vi.mocked(getDatabase);
const mockCreateReview = vi.mocked(createReview);
const mockGetLatestReviewByPrUrl = vi.mocked(getLatestReviewByPrUrl);
const mockGetReviewIssues = vi.mocked(getReviewIssues);
const mockInsertReviewIssues = vi.mocked(insertReviewIssues);
const mockUpdateReview = vi.mocked(updateReview);
const mockGetLinkedPlansByPrUrl = vi.mocked(getLinkedPlansByPrUrl);
const mockGetOrCreateProjectForIdentity = vi.mocked(getOrCreateProjectForIdentity);
const mockBuildExecutorAndLog = vi.mocked(buildExecutorAndLog);
const mockGatherPrContext = vi.mocked(gatherPrContext);
const mockCheckoutPrBranch = vi.mocked(checkoutPrBranch);
const mockResolvePrUrl = vi.mocked(resolvePrUrl);
const mockGetRepositoryIdentity = vi.mocked(getRepositoryIdentity);
const mockWorkspaceLockAcquireLock = vi.mocked(WorkspaceLock.acquireLock);
const mockWorkspaceLockSetupCleanupHandlers = vi.mocked(WorkspaceLock.setupCleanupHandlers);
const mockLog = vi.mocked(log);
const mockWarn = vi.mocked(warn);
const mockIsShuttingDown = vi.mocked(isShuttingDown);
const mockGetSignalExitCode = vi.mocked(getSignalExitCode);
const mockSetDeferSignalExit = vi.mocked(setDeferSignalExit);

function makeCommand(config?: string) {
  return {
    parent: {
      opts: () => ({ config }),
    },
  } as any;
}

function installExecutorMock(options: {
  claudeExecute?: ReturnType<typeof vi.fn>;
  codexExecute?: ReturnType<typeof vi.fn>;
  smallTaskExecute?: ReturnType<typeof vi.fn>;
  repairExecute?: ReturnType<typeof vi.fn>;
}) {
  mockBuildExecutorAndLog.mockImplementation((name, sharedOptions) => {
    if (name === 'claude-code' && (sharedOptions as any)?.model === 'sonnet') {
      if (!options.repairExecute) {
        throw new Error('Unexpected Claude repair executor request');
      }
      return { execute: options.repairExecute } as any;
    }

    if (name === 'codex-cli' && (sharedOptions as any)?.model === 'gpt-6-luna:medium') {
      if (!options.smallTaskExecute) {
        throw new Error('Unexpected small-task executor request');
      }
      return { execute: options.smallTaskExecute } as any;
    }

    if (name === 'claude-code') {
      if (!options.claudeExecute) {
        throw new Error('Unexpected Claude executor request');
      }
      return { execute: options.claudeExecute } as any;
    }

    if (name === 'codex-cli') {
      if (!options.codexExecute) {
        throw new Error('Unexpected Codex executor request');
      }
      return {
        execute: (prompt: string, ...args: unknown[]) => {
          if (prompt.includes('standalone PR simplification review')) {
            return Promise.resolve({
              content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
            });
          }
          return options.codexExecute!(prompt, ...args);
        },
      } as any;
    }

    throw new Error(`Unexpected executor ${name}`);
  });
}

function codexJsonUnlessSimplification(payload: unknown): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation((prompt: string) => {
    if (prompt.includes('standalone PR simplification review')) {
      return {
        content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
      };
    }
    return { content: JSON.stringify(payload) };
  });
}

describe('parseLineRange', () => {
  test('splits hyphen range into startLine and line', () => {
    expect(parseLineRange('10-20')).toEqual({ startLine: '10', line: '20' });
  });

  test('splits en-dash range into startLine and line', () => {
    expect(parseLineRange('10\u201320')).toEqual({ startLine: '10', line: '20' });
  });

  test('returns null startLine for plain number', () => {
    expect(parseLineRange('42')).toEqual({ startLine: null, line: '42' });
  });

  test('returns null startLine for number input', () => {
    expect(parseLineRange(100)).toEqual({ startLine: null, line: '100' });
  });

  test('returns nulls for null input', () => {
    expect(parseLineRange(null)).toEqual({ startLine: null, line: null });
  });

  test('returns nulls for undefined input', () => {
    expect(parseLineRange(undefined)).toEqual({ startLine: null, line: null });
  });

  test('returns null startLine for non-range string', () => {
    expect(parseLineRange('L100')).toEqual({ startLine: null, line: 'L100' });
  });

  test('returns null startLine for multi-hyphen string', () => {
    expect(parseLineRange('10-20-30')).toEqual({ startLine: null, line: '10-20-30' });
  });

  test('returns null startLine for empty string', () => {
    expect(parseLineRange('')).toEqual({ startLine: null, line: '' });
  });
});

describe('review guide diff references', () => {
  test('builds stable hunk refs and expands them into exact unified diffs', () => {
    const diffText = [
      'diff --git a/src/example.ts b/src/example.ts',
      'index 1111111..2222222 100644',
      '--- a/src/example.ts',
      '+++ b/src/example.ts',
      '@@ -1,2 +1,3 @@',
      ' const alpha = 1;',
      '+const beta = 2;',
      ' const gamma = 3;',
      '@@ -10 +11 @@',
      '-oldValue();',
      '+newValue();',
    ].join('\n');

    const catalog = buildReviewGuideDiffCatalog(diffText);

    expect(catalog).toHaveLength(2);
    expect(catalog[0]).toEqual(
      expect.objectContaining({
        ref: 'src/example.ts#hunk-1',
        filePath: 'src/example.ts',
        oldRange: '1-2',
        newRange: '1-3',
      })
    );
    expect(catalog[1]).toEqual(
      expect.objectContaining({
        ref: 'src/example.ts#hunk-2',
        oldRange: '10',
        newRange: '11',
      })
    );

    const expanded = expandReviewGuideDiffReferences({
      guideText: '# Guide\n\n<diff ref="src/example.ts#hunk-2"/>\n',
      diffCatalog: catalog,
    });

    expect(expanded.unresolvedRefs).toEqual([]);
    expect(expanded.unusedRefs).toEqual(['src/example.ts#hunk-1']);
    expect(expanded.replacedCount).toBe(1);
    expect(expanded.guideText).toContain('```unified-diff');
    expect(expanded.guideText).toContain('diff --git a/src/example.ts b/src/example.ts');
    expect(expanded.guideText).toContain('@@ -10 +11 @@');
    expect(expanded.guideText).toContain('+newValue();');
    expect(expanded.guideText).toContain('## Other changes');
    expect(expanded.guideText).toContain(
      'These are the remaining changes that the model did not include above.'
    );
  });

  test('appends every catalog entry when the guide omits all diff refs', () => {
    const catalog = [
      {
        ref: 'src/first.ts#hunk-1',
        filePath: 'src/first.ts',
        oldRange: '1',
        newRange: '1',
        header: '@@ -1 +1 @@',
        preview: '-oldFirst(); | +newFirst();',
        diffText: [
          'diff --git a/src/first.ts b/src/first.ts',
          '--- a/src/first.ts',
          '+++ b/src/first.ts',
          '@@ -1 +1 @@',
          '-oldFirst();',
          '+newFirst();',
        ].join('\n'),
      },
      {
        ref: 'src/second.ts#hunk-1',
        filePath: 'src/second.ts',
        oldRange: '5',
        newRange: '5',
        header: '@@ -5 +5 @@',
        preview: '-oldSecond(); | +newSecond();',
        diffText: [
          'diff --git a/src/second.ts b/src/second.ts',
          '--- a/src/second.ts',
          '+++ b/src/second.ts',
          '@@ -5 +5 @@',
          '-oldSecond();',
          '+newSecond();',
        ].join('\n'),
      },
    ];

    const expanded = expandReviewGuideDiffReferences({
      guideText: '# Guide\n\nThe model wrote commentary but no diff refs.\n',
      diffCatalog: catalog,
    });

    expect(expanded.replacedCount).toBe(0);
    expect(expanded.unresolvedRefs).toEqual([]);
    expect(expanded.unusedRefs).toEqual(['src/first.ts#hunk-1', 'src/second.ts#hunk-1']);
    expect(expanded.guideText).toContain('## Other changes');
    expect(expanded.guideText).toContain('diff --git a/src/first.ts b/src/first.ts');
    expect(expanded.guideText).toContain('-oldFirst();');
    expect(expanded.guideText).toContain('+newFirst();');
    expect(expanded.guideText).toContain('diff --git a/src/second.ts b/src/second.ts');
    expect(expanded.guideText).toContain('-oldSecond();');
    expect(expanded.guideText).toContain('+newSecond();');
  });

  test('slices a hunk into ranges and keeps prose between the pieces', () => {
    const catalog = [
      {
        ref: 'src/example.ts#hunk-1',
        filePath: 'src/example.ts',
        oldRange: '1-4',
        newRange: '1-5',
        header: '@@ -1,4 +1,5 @@',
        preview: '-const beta = 2; | +const beta = 20;',
        diffText: [
          'diff --git a/src/example.ts b/src/example.ts',
          '--- a/src/example.ts',
          '+++ b/src/example.ts',
          '@@ -1,4 +1,4 @@',
          ' const alpha = 1;',
          '-const beta = 2;',
          '+const beta = 20;',
          '+const delta = 4;',
          ' const gamma = 3;',
        ].join('\n'),
      },
    ];

    const expanded = expandReviewGuideDiffReferences({
      guideText: [
        '# Guide',
        '',
        'The header and context frame the change.',
        '<diff ref="src/example.ts#hunk-1" start="1" end="2"/>',
        '',
        'The mutation adds the new behavior.',
        '<diff ref="src/example.ts#hunk-1" start="3" end="4"/>',
        '',
      ].join('\n'),
      diffCatalog: catalog,
    });

    // Both range tags are expanded and the ref counts as used, so there is no
    // "Other changes" dump.
    expect(expanded.replacedCount).toBe(2);
    expect(expanded.unresolvedRefs).toEqual([]);
    expect(expanded.unusedRefs).toEqual([]);
    expect(expanded.guideText).not.toContain('## Other changes');
    expect(expanded.guideText).toContain('The header and context frame the change.');
    expect(expanded.guideText).toContain('The mutation adds the new behavior.');
    expect(expanded.guideText).not.toContain('<diff ref=');

    // First slice covers new lines 1-2 (context + deletion + first addition).
    expect(expanded.guideText).toContain('@@ -1,2 +1,2 @@\n const alpha = 1;\n-const beta = 2;');
    // Second slice covers new lines 3-4 (remaining addition + trailing context).
    expect(expanded.guideText).toContain('@@ -3 +3,2 @@\n+const delta = 4;\n const gamma = 3;');
    // Every original body line is present across the slices.
    expect(expanded.guideText).toContain('+const beta = 20;');
  });

  test('reattaches omitted lines to the nearest referenced range', () => {
    const catalog = [
      {
        ref: 'src/range.ts#hunk-1',
        filePath: 'src/range.ts',
        oldRange: '1',
        newRange: '1-4',
        header: '@@ -1 +1,4 @@',
        preview: '+two(); | +three();',
        diffText: [
          'diff --git a/src/range.ts b/src/range.ts',
          '--- a/src/range.ts',
          '+++ b/src/range.ts',
          '@@ -1,1 +1,4 @@',
          ' one();',
          '+two();',
          '+three();',
          '+four();',
        ].join('\n'),
      },
    ];

    // The model only references lines 1-2 explicitly; lines 3-4 must still appear.
    const expanded = expandReviewGuideDiffReferences({
      guideText: ['# Guide', '', '<diff ref="src/range.ts#hunk-1" start="1" end="2"/>', ''].join(
        '\n'
      ),
      diffCatalog: catalog,
    });

    expect(expanded.replacedCount).toBe(1);
    expect(expanded.unusedRefs).toEqual([]);
    expect(expanded.guideText).not.toContain('## Other changes');
    expect(expanded.guideText).toContain(' one();');
    expect(expanded.guideText).toContain('+two();');
    expect(expanded.guideText).toContain('+three();');
    expect(expanded.guideText).toContain('+four();');
  });

  test('marks unknown range-annotated diff refs as unresolved', () => {
    const catalog = [
      {
        ref: 'src/example.ts#hunk-1',
        filePath: 'src/example.ts',
        oldRange: '1',
        newRange: '1',
        header: '@@ -1 +1 @@',
        preview: '+value();',
        diffText: [
          'diff --git a/src/example.ts b/src/example.ts',
          '--- a/src/example.ts',
          '+++ b/src/example.ts',
          '@@ -1 +1 @@',
          '+value();',
        ].join('\n'),
      },
    ];

    // A bare `start` with no numeric value is ignored, so the tag expands the
    // whole hunk; the missing ref is reported as unresolved.
    const expanded = expandReviewGuideDiffReferences({
      guideText: [
        '# Guide',
        '',
        '<diff ref="src/example.ts#hunk-1" start="not-a-number"/>',
        '<diff ref="src/missing.ts#hunk-1" start="1" end="2"/>',
        '',
      ].join('\n'),
      diffCatalog: catalog,
    });

    expect(expanded.replacedCount).toBe(1);
    expect(expanded.unresolvedRefs).toEqual(['src/missing.ts#hunk-1']);
    expect(expanded.unusedRefs).toEqual([]);
    expect(expanded.guideText).toContain('+value();');
    // The unresolved tag is left untouched in place.
    expect(expanded.guideText).toContain('<diff ref="src/missing.ts#hunk-1" start="1" end="2"/>');
  });
});

describe('review_pr command', () => {
  let tempDir: string;
  let guidePath: string;
  let issuesPath: string;
  let defaultHeadSha: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    lifecycleManagerMocks.instances.length = 0;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-review-pr-test-'));
    // Review ID is 501 from the mock, so temp dir is review-501
    guidePath = path.join(tempDir, '.tim', 'tmp', 'review-501', 'review-guide.md');
    issuesPath = path.join(tempDir, '.tim', 'tmp', 'review-501', 'review-issues.json');

    execFileSync('git', ['init', '-q'], { cwd: tempDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tempDir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tempDir });
    await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'src', 'default.ts'), 'const base = true;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tempDir });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: tempDir });
    const defaultBaseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir })
      .toString()
      .trim();
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', defaultBaseSha], {
      cwd: tempDir,
    });
    await fs.writeFile(
      path.join(tempDir, 'src', 'default.ts'),
      'const base = true;\nconst head = true;\n',
      'utf8'
    );
    execFileSync('git', ['add', '.'], { cwd: tempDir });
    execFileSync('git', ['commit', '-m', 'head'], { cwd: tempDir });
    defaultHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir }).toString().trim();

    mockGetDatabase.mockReturnValue({} as any);
    mockGetGitRoot.mockResolvedValue(tempDir);
    mockGetMergeBase.mockResolvedValue(defaultBaseSha);
    mockGetTrunkBranch.mockResolvedValue('main');
    mockGetUsingJj.mockResolvedValue(false);
    mockGetRepositoryIdentity.mockResolvedValue({
      repositoryId: 'github.com__acme__repo',
      remoteUrl: 'https://github.com/acme/repo.git',
      gitRoot: tempDir,
    });
    mockGetOrCreateProjectForIdentity.mockReturnValue({ id: 7 } as any);
    mockLoadEffectiveConfig.mockResolvedValue({
      terminalInput: true,
      review: {},
      executors: {},
    } as any);
    mockIsTunnelActive.mockReturnValue(false);
    mockGatherPrContext.mockResolvedValue({
      prStatus: {
        id: 99,
        title: 'PR title',
        author: 'alice',
        changed_files: 3,
      },
      baseBranch: 'main',
      baseSha: defaultBaseSha,
      headBranch: 'feature/pr',
      headSha: defaultHeadSha,
      owner: 'acme',
      repo: 'repo',
      prNumber: 42,
      prUrl: 'https://github.com/acme/repo/pull/42',
    } as any);
    mockCreateReview.mockReturnValue({ id: 501 } as any);
    mockResolvePrUrl.mockResolvedValue('https://github.com/acme/repo/pull/42');
    mockWorkspaceLockAcquireLock.mockResolvedValue({ type: 'pid' } as any);
    workspaceAutoSelectorMocks.ctor.mockReset();
    workspaceManagerMocks.resetReusedWorkspaceToRemote.mockClear();
    workspaceAutoSelectorMocks.selectWorkspace.mockReset();
    workspaceAutoSelectorMocks.selectWorkspace.mockResolvedValue({
      workspace: {
        workspacePath: tempDir,
        workspaceType: 'auto',
      },
      isNew: false,
      clearedStaleLock: false,
    });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('runs both executors and combines issues when both succeed', async () => {
    const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
      if (prompt.includes('must produce a complete review guide')) {
        await fs.mkdir(path.dirname(guidePath), { recursive: true });
        await fs.writeFile(guidePath, '# Guide\n\nBody', 'utf8');
        return { content: 'ok' };
      }

      if (prompt.includes('standalone PR code review')) {
        return {
          content: JSON.stringify({
            issues: [
              {
                severity: 'major',
                category: 'bug',
                content: 'Claude issue',
                file: 'src/a.ts',
                line: '10',
                suggestion: 'Fix A',
              },
            ],
            recommendations: [],
            actionItems: [],
          }),
        };
      }

      throw new Error(`Unexpected Claude prompt: ${prompt}`);
    });

    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'minor',
            category: 'style',
            content: 'Codex issue',
            file: 'src/b.ts',
            line: '20',
            suggestion: 'Fix B',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });

    const smallTaskExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'major',
            category: 'bug',
            content: 'Merged issue',
            file: 'src/a.ts',
            line: '10',
            suggestion: 'Fix merged',
            source: 'combined',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });

    installExecutorMock({ claudeExecute, codexExecute, smallTaskExecute });

    await handleReviewGuideCommand('42', { terminalInput: false }, makeCommand());

    expect(claudeExecute).toHaveBeenCalledTimes(2);
    const guideCall = claudeExecute.mock.calls.find(([prompt]) =>
      String(prompt).includes('must produce a complete review guide')
    );
    const issuesCall = claudeExecute.mock.calls.find(([prompt]) =>
      String(prompt).includes('standalone PR code review')
    );
    expect(guideCall?.[1]).toEqual(expect.objectContaining({ executionMode: 'bare' }));
    expect(issuesCall?.[1]).toEqual(expect.objectContaining({ executionMode: 'review' }));
    expect(issuesCall?.[0]).toBe(codexExecute.mock.calls[0]?.[0]);
    const claudeBuildCalls = mockBuildExecutorAndLog.mock.calls.filter(
      (call) => call[0] === 'claude-code'
    );
    expect(claudeBuildCalls).toHaveLength(2);
    for (const call of claudeBuildCalls) {
      expect(call[3]).toEqual(expect.objectContaining({ reasoningEffort: 'high' }));
    }
    expect(mockBuildExecutorAndLog).toHaveBeenCalledWith(
      'codex-cli',
      expect.objectContaining({ model: 'gpt-6-luna:medium', terminalInput: false }),
      expect.anything()
    );

    expect(mockCheckoutPrBranch).toHaveBeenCalled();
    expect(mockInsertReviewIssues).toHaveBeenCalledTimes(1);
    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(1);
    expect(inserted?.issues?.[0]?.content).toBe('Merged issue');
    expect(inserted?.issues?.[0]?.source).toBe('combined');

    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({ status: 'complete', reviewedSha: defaultHeadSha })
    );

    await expect(fs.stat(guidePath)).rejects.toThrow();
    await expect(fs.stat(issuesPath)).rejects.toThrow();
  });

  test('fails instead of falling back to raw diff instructions when diff catalog generation fails', async () => {
    mockGatherPrContext.mockResolvedValue({
      prStatus: {
        id: 99,
        title: 'PR title',
        author: 'alice',
        changed_files: 3,
      },
      baseBranch: 'missing-base',
      baseSha: 'missing-base-sha',
      headBranch: 'feature/pr',
      headSha: defaultHeadSha,
      owner: 'acme',
      repo: 'repo',
      prNumber: 42,
      prUrl: 'https://github.com/acme/repo/pull/42',
    } as any);
    mockGetMergeBase.mockResolvedValue('not-a-valid-sha');

    const claudeExecute = vi.fn();
    installExecutorMock({ claudeExecute });

    await expect(
      handleReviewGuideCommand(
        '42',
        { executor: 'claude-code', terminalInput: false },
        makeCommand()
      )
    ).rejects.toThrow('Failed to build canonical review diff catalog');

    expect(claudeExecute).not.toHaveBeenCalled();
    expect(mockCreateReview).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      expect.stringContaining('Generating review diff catalog from not-a-valid-sha')
    );
    expect(mockGetTrunkBranch).toHaveBeenCalledWith(tempDir);
    expect(mockGetMergeBase).toHaveBeenCalledWith(tempDir, 'main', 'HEAD');
  });

  test.skipIf(!process.env.SLOW_TESTS)(
    'expands diff refs in the stored review guide and appends unused diffs as other changes',
    async () => {
      execFileSync('git', ['init', '-q'], { cwd: tempDir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tempDir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tempDir });

      await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'src', 'feature.ts'), 'const alpha = 1;\n', 'utf8');
      await fs.writeFile(path.join(tempDir, 'src', 'extra.ts'), 'const omega = 1;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: tempDir });
      execFileSync('git', ['commit', '-m', 'base'], { cwd: tempDir });
      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir })
        .toString()
        .trim();
      execFileSync('git', ['update-ref', 'refs/remotes/origin/main', baseSha], { cwd: tempDir });

      await fs.writeFile(
        path.join(tempDir, 'src', 'feature.ts'),
        'const alpha = 2;\nconst beta = 3;\n',
        'utf8'
      );
      await fs.writeFile(path.join(tempDir, 'src', 'extra.ts'), 'const omega = 2;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: tempDir });
      execFileSync('git', ['commit', '-m', 'head'], { cwd: tempDir });
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir })
        .toString()
        .trim();

      mockGetMergeBase.mockResolvedValue(baseSha);
      mockGatherPrContext.mockResolvedValue({
        prStatus: {
          id: 99,
          title: 'PR title',
          author: 'alice',
          changed_files: 1,
        },
        baseBranch: 'main',
        baseSha,
        headBranch: 'feature/pr',
        headSha,
        owner: 'acme',
        repo: 'repo',
        prNumber: 42,
        prUrl: 'https://github.com/acme/repo/pull/42',
      } as any);

      const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
        if (prompt.includes('must produce a complete review guide')) {
          expect(prompt).toContain('## Diff Reference Catalog');
          expect(prompt).toContain('src/feature.ts#hunk-1');
          expect(prompt).toContain('src/extra.ts#hunk-1');
          await fs.mkdir(path.dirname(guidePath), { recursive: true });
          await fs.writeFile(
            guidePath,
            '# Guide\n\n## Feature\n\n<diff ref="src/feature.ts#hunk-1"/>\n',
            'utf8'
          );
          return { content: 'ok' };
        }

        if (prompt.includes('standalone PR code review')) {
          return {
            content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
          };
        }

        throw new Error(`Unexpected Claude prompt: ${prompt}`);
      });

      installExecutorMock({ claudeExecute });

      await handleReviewGuideCommand(
        '42',
        { executor: 'claude-code', terminalInput: false },
        makeCommand()
      );

      expect(mockUpdateReview).toHaveBeenCalledWith(
        expect.anything(),
        501,
        expect.objectContaining({
          status: 'complete',
          reviewGuide: expect.stringContaining('```unified-diff'),
        })
      );

      const storedGuide = mockUpdateReview.mock.calls.find(
        (call) => call[1] === 501 && call[2]?.status === 'complete'
      )?.[2]?.reviewGuide;

      expect(storedGuide).toContain('diff --git a/src/feature.ts b/src/feature.ts');
      expect(storedGuide).toContain('@@ -1 +1,2 @@');
      expect(storedGuide).toContain('-const alpha = 1;');
      expect(storedGuide).toContain('+const alpha = 2;');
      expect(storedGuide).toContain('+const beta = 3;');
      expect(storedGuide).toContain('## Other changes');
      expect(storedGuide).toContain(
        'These are the remaining changes that the model did not include above.'
      );
      expect(storedGuide).toContain('diff --git a/src/extra.ts b/src/extra.ts');
      expect(storedGuide).toContain('@@ -1 +1 @@');
      expect(storedGuide).toContain('-const omega = 1;');
      expect(storedGuide).toContain('+const omega = 2;');
      expect(storedGuide).not.toContain('<diff ref=');
    }
  );

  test.skipIf(!process.env.SLOW_TESTS)(
    'extracts review guide annotations into note issues while preserving fenced literals',
    async () => {
      execFileSync('git', ['init', '-q'], { cwd: tempDir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tempDir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tempDir });

      await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'src', 'feature.ts'), 'const alpha = 1;\n', 'utf8');
      await fs.writeFile(path.join(tempDir, 'src', 'literal.txt'), '', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: tempDir });
      execFileSync('git', ['commit', '-m', 'base'], { cwd: tempDir });
      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir })
        .toString()
        .trim();
      execFileSync('git', ['update-ref', 'refs/remotes/origin/main', baseSha], { cwd: tempDir });

      const fencedLiteral = '<annotation file="src/ignored.ts" line="99">literal only</annotation>';
      await fs.writeFile(
        path.join(tempDir, 'src', 'feature.ts'),
        'const alpha = 2;\nconst beta = 3;\n',
        'utf8'
      );
      await fs.writeFile(path.join(tempDir, 'src', 'literal.txt'), `${fencedLiteral}\n`, 'utf8');
      execFileSync('git', ['add', '.'], { cwd: tempDir });
      execFileSync('git', ['commit', '-m', 'head'], { cwd: tempDir });
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir })
        .toString()
        .trim();
      const literalDiff = execFileSync(
        'git',
        ['diff', '--no-color', baseSha, headSha, '--', 'src/literal.txt'],
        {
          cwd: tempDir,
        }
      )
        .toString()
        .trimEnd();

      mockGetMergeBase.mockResolvedValue(baseSha);
      mockGatherPrContext.mockResolvedValue({
        prStatus: {
          id: 99,
          title: 'PR title',
          author: 'alice',
          changed_files: 2,
        },
        baseBranch: 'main',
        baseSha,
        headBranch: 'feature/pr',
        headSha,
        owner: 'acme',
        repo: 'repo',
        prNumber: 42,
        prUrl: 'https://github.com/acme/repo/pull/42',
      } as any);

      const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
        if (prompt.includes('must produce a complete review guide')) {
          expect(prompt).toContain('src/feature.ts#hunk-1');
          await fs.mkdir(path.dirname(guidePath), { recursive: true });
          await fs.writeFile(
            guidePath,
            [
              '# Guide',
              '',
              '<annotation file="src/feature.ts" line="2">Real path note</annotation>',
              '',
              '<annotation file="src/feature.ts#hunk-1">Ref note</annotation>',
              '',
              '<annotation file="src/multiline.ts" line="5">',
              'First note line',
              '  second note line',
              '</annotation>',
              '',
              '```unified-diff',
              literalDiff,
              '```',
              '',
            ].join('\n'),
            'utf8'
          );
          return { content: 'ok' };
        }

        if (prompt.includes('standalone PR code review')) {
          return {
            content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
          };
        }

        throw new Error(`Unexpected Claude prompt: ${prompt}`);
      });

      installExecutorMock({ claudeExecute });

      await handleReviewGuideCommand(
        '42',
        { executor: 'claude-code', terminalInput: false },
        makeCommand()
      );

      const storedGuide = mockUpdateReview.mock.calls.find(
        (call) => call[1] === 501 && call[2]?.status === 'complete'
      )?.[2]?.reviewGuide;
      expect(storedGuide).not.toContain('Real path note');
      expect(storedGuide).not.toContain('Ref note');
      expect(storedGuide).not.toContain('First note line');
      expect(storedGuide).toContain(fencedLiteral);

      const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
      const notes = inserted?.issues.filter((issue) => issue.severity === 'note') ?? [];
      expect(notes).toHaveLength(3);
      expect(notes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            severity: 'note',
            category: 'other',
            content: 'Real path note',
            file: 'src/feature.ts',
            line: '2',
            suggestion: null,
            source: null,
            side: null,
            resolved: false,
            submittedInPrReviewId: null,
          }),
          expect.objectContaining({
            severity: 'note',
            category: 'other',
            content: 'Ref note',
            file: 'src/feature.ts',
            line: '1',
          }),
          expect.objectContaining({
            severity: 'note',
            category: 'other',
            content: 'First note line\n  second note line',
            file: 'src/multiline.ts',
            line: '5',
          }),
        ])
      );
      expect(notes.some((issue) => issue.file === 'src/ignored.ts')).toBe(false);
    }
  );

  test.skipIf(!process.env.SLOW_TESTS)(
    'builds diff catalog from fetched Git base branch when repository is jj-detected',
    async () => {
      execFileSync('git', ['init', '-q'], { cwd: tempDir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tempDir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tempDir });

      await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
      await fs.writeFile(
        path.join(tempDir, 'src', 'stacked.ts'),
        'const tierOne = true;\n',
        'utf8'
      );
      execFileSync('git', ['add', '.'], { cwd: tempDir });
      execFileSync('git', ['commit', '-m', 'tier one'], { cwd: tempDir });
      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir })
        .toString()
        .trim();
      execFileSync(
        'git',
        ['update-ref', 'refs/remotes/origin/evan/lot-expiration/tier-1', baseSha],
        {
          cwd: tempDir,
        }
      );

      await fs.writeFile(
        path.join(tempDir, 'src', 'stacked.ts'),
        'const tierOne = true;\nconst tierTwo = true;\n',
        'utf8'
      );
      execFileSync('git', ['add', '.'], { cwd: tempDir });
      execFileSync('git', ['commit', '-m', 'tier two'], { cwd: tempDir });
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir })
        .toString()
        .trim();

      mockGetUsingJj.mockResolvedValue(true);
      mockGetMergeBase.mockResolvedValue(null);
      mockGatherPrContext.mockResolvedValue({
        prStatus: {
          id: 99,
          title: 'Stacked PR',
          author: 'alice',
          changed_files: 1,
        },
        baseBranch: 'evan/lot-expiration/tier-1',
        baseSha,
        headBranch: 'evan/lot-expiration/tier-2',
        headSha,
        owner: 'acme',
        repo: 'repo',
        prNumber: 42,
        prUrl: 'https://github.com/acme/repo/pull/42',
      } as any);

      const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
        if (prompt.includes('must produce a complete review guide')) {
          expect(prompt).toContain('## Diff Reference Catalog');
          expect(prompt).toContain('src/stacked.ts#hunk-1');
          await fs.mkdir(path.dirname(guidePath), { recursive: true });
          await fs.writeFile(
            guidePath,
            '# Guide\n\n## Stacked change\n\n<diff ref="src/stacked.ts#hunk-1"/>\n',
            'utf8'
          );
          return { content: 'ok' };
        }

        if (prompt.includes('standalone PR code review')) {
          return {
            content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
          };
        }

        throw new Error(`Unexpected Claude prompt: ${prompt}`);
      });

      installExecutorMock({ claudeExecute });

      await handleReviewGuideCommand(
        '42',
        { executor: 'claude-code', terminalInput: false },
        makeCommand()
      );

      expect(mockGetMergeBase).not.toHaveBeenCalled();
      expect(mockUpdateReview).toHaveBeenCalledWith(
        expect.anything(),
        501,
        expect.objectContaining({
          status: 'complete',
          reviewedSha: headSha,
          reviewGuide: expect.stringContaining('+const tierTwo = true;'),
        })
      );
    }
  );

  test('forces noninteractive executors when running both executors concurrently', async () => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

    const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
      if (prompt.includes('must produce a complete review guide')) {
        await fs.mkdir(path.dirname(guidePath), { recursive: true });
        await fs.writeFile(guidePath, '# Guide\n\nBody', 'utf8');
        return { content: 'ok' };
      }

      if (prompt.includes('standalone PR code review')) {
        return {
          content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
        };
      }

      throw new Error(`Unexpected Claude prompt: ${prompt}`);
    });
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    const smallTaskExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });

    installExecutorMock({ claudeExecute, codexExecute, smallTaskExecute });

    try {
      await handleReviewGuideCommand(
        '42',
        { terminalInput: true, nonInteractive: false },
        makeCommand()
      );

      const claudeBuildArgs = mockBuildExecutorAndLog.mock.calls.find(
        (call) => call[0] === 'claude-code'
      )?.[1];
      const codexBuildArgs = mockBuildExecutorAndLog.mock.calls.find(
        (call) => call[0] === 'codex-cli'
      )?.[1];

      expect(claudeBuildArgs).toEqual(
        expect.objectContaining({ noninteractive: true, terminalInput: false })
      );
      expect(codexBuildArgs).toEqual(
        expect.objectContaining({ noninteractive: true, terminalInput: false })
      );
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', {
        value: originalIsTTY,
        configurable: true,
      });
    }
  });

  test('codex-only guide and issue jobs use noninteractive mode when no TTY is available', async () => {
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);
    const runWithHeadlessAdapterIfEnabledMock = vi.mocked(
      (await import('../headless.js')).runWithHeadlessAdapterIfEnabled
    );

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: true, nonInteractive: false },
      makeCommand()
    );

    const codexBuildArgs = mockBuildExecutorAndLog.mock.calls.find(
      (call) => call[0] === 'codex-cli'
    )?.[1];
    expect(codexBuildArgs).toEqual(
      expect.objectContaining({ noninteractive: true, terminalInput: false })
    );
    expect(runWithHeadlessAdapterIfEnabledMock).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'review-guide', interactive: true })
    );
  });

  test('updates headless session info with PR metadata and a linked plan', async () => {
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);
    mockGetLinkedPlansByPrUrl.mockReturnValue(
      new Map([
        [
          'https://github.com/acme/repo/pull/42',
          [{ planId: 302, planUuid: 'plan-302', title: 'Linked plan' }],
        ],
      ])
    );

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(
      vi.mocked((await import('../headless.js')).updateHeadlessSessionInfo)
    ).toHaveBeenCalledWith({
      linkedPrUrl: 'https://github.com/acme/repo/pull/42',
      linkedPrNumber: 42,
      linkedPrTitle: 'PR title',
      linkedPlanId: 302,
      linkedPlanUuid: 'plan-302',
      linkedPlanTitle: 'Linked plan',
    });
  });

  test('defers SIGTERM until review-guide cleanup completes', async () => {
    mockIsShuttingDown.mockReturnValue(true);
    mockGetSignalExitCode.mockReturnValue(143);

    const originalExit = process.exit;
    process.exit = ((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit;

    try {
      const codexExecute = vi.fn().mockResolvedValue({
        content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
      });
      mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

      await expect(
        handleReviewGuideCommand(
          '42',
          { executor: 'codex-cli', terminalInput: false },
          makeCommand()
        )
      ).rejects.toThrow('process.exit(143)');

      expect(mockSetDeferSignalExit).toHaveBeenNthCalledWith(1, true);
      expect(mockSetDeferSignalExit).toHaveBeenLastCalledWith(false);
      expect(mockGetSignalExitCode).toHaveBeenCalled();
    } finally {
      process.exit = originalExit;
      mockIsShuttingDown.mockReturnValue(false);
    }
  });

  test('codex-only guide and issue jobs use noninteractive mode with tunnel input', async () => {
    mockIsTunnelActive.mockReturnValue(true);
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);
    const runWithHeadlessAdapterIfEnabledMock = vi.mocked(
      (await import('../headless.js')).runWithHeadlessAdapterIfEnabled
    );

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: true, nonInteractive: false },
      makeCommand()
    );

    const codexBuildArgs = mockBuildExecutorAndLog.mock.calls.find(
      (call) => call[0] === 'codex-cli'
    )?.[1];
    expect(codexBuildArgs).toEqual(
      expect.objectContaining({ noninteractive: true, terminalInput: false })
    );
    expect(runWithHeadlessAdapterIfEnabledMock).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'review-guide', enabled: false, interactive: true })
    );
  });

  test('codex-only guide and issue jobs disable terminal input when TTY is available', async () => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    try {
      const codexExecute = vi.fn().mockResolvedValue({
        content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
      });
      mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

      await handleReviewGuideCommand(
        '42',
        { executor: 'codex-cli', terminalInput: true, nonInteractive: false },
        makeCommand()
      );

      const codexBuildArgs = mockBuildExecutorAndLog.mock.calls.find(
        (call) => call[0] === 'codex-cli'
      )?.[1];
      expect(codexBuildArgs).toEqual(
        expect.objectContaining({ noninteractive: true, terminalInput: false })
      );
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', {
        value: originalIsTTY,
        configurable: true,
      });
    }
  });

  test('runs lifecycle hooks in review context when configured', async () => {
    mockLoadEffectiveConfig.mockResolvedValueOnce({
      terminalInput: true,
      review: {},
      lifecycle: {
        commands: [
          {
            title: 'install deps',
            command: 'pnpm install',
            runIn: ['review'],
          },
        ],
      },
      executors: {},
    } as any);

    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(lifecycleManagerMocks.ctor).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          title: 'install deps',
          runIn: ['review'],
        }),
      ]),
      tempDir,
      undefined,
      'review',
      undefined,
      expect.objectContaining({
        timEnvironment: expect.objectContaining({
          context: expect.objectContaining({
            branch: 'feature/pr',
            workspacePath: tempDir,
          }),
        }),
      })
    );

    const lifecycleInstance = lifecycleManagerMocks.instances[0];
    expect(lifecycleInstance.startup).toHaveBeenCalledTimes(1);
    expect(lifecycleInstance.shutdown).toHaveBeenCalledTimes(1);
  });

  test('repairs malformed unified diff sections in the generated review guide', async () => {
    await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'src', 'a.ts'), 'const value = 1;\n', 'utf8');

    const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
      if (prompt.includes('must produce a complete review guide')) {
        await fs.mkdir(path.dirname(guidePath), { recursive: true });
        await fs.writeFile(
          guidePath,
          [
            '# Guide',
            '',
            '```unified-diff',
            '--- a/src/a.ts',
            '+++ b/src/a.ts',
            '+const value = 1;',
            '```',
            '',
          ].join('\n'),
          'utf8'
        );
        return { content: 'ok' };
      }

      if (prompt.includes('standalone PR code review')) {
        return {
          content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
        };
      }

      throw new Error(`Unexpected Claude prompt: ${prompt}`);
    });

    const repairExecute = vi.fn().mockImplementation(async (prompt: string) => {
      if (!prompt.includes('repairing a malformed unified diff section')) {
        throw new Error(`Unexpected repair prompt: ${prompt}`);
      }

      return {
        content: [
          '```diff',
          '--- a/src/a.ts',
          '+++ b/src/a.ts',
          '@@ -0,0 +1 @@',
          '+const value = 1;',
          '```',
        ].join('\n'),
      };
    });

    installExecutorMock({ claudeExecute, repairExecute });

    await handleReviewGuideCommand('42', { executor: 'claude-code' }, makeCommand());

    expect(repairExecute).toHaveBeenCalledTimes(1);
    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({
        reviewGuide: expect.stringContaining('@@ -0,0 +1 @@'),
      })
    );
    expect(mockInsertReviewIssues).toHaveBeenCalledTimes(1);
  });

  test('stores the original review guide when diff repair throws', async () => {
    await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'src', 'a.ts'), 'const value = 1;\n', 'utf8');

    const brokenGuide = [
      '# Guide',
      '',
      '```unified-diff',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '+const value = 1;',
      '```',
      '',
    ].join('\n');

    const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
      if (prompt.includes('must produce a complete review guide')) {
        await fs.mkdir(path.dirname(guidePath), { recursive: true });
        await fs.writeFile(guidePath, brokenGuide, 'utf8');
        return { content: 'ok' };
      }

      if (prompt.includes('standalone PR code review')) {
        return {
          content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
        };
      }

      throw new Error(`Unexpected Claude prompt: ${prompt}`);
    });

    const repairExecute = vi.fn().mockRejectedValue(new Error('repair failed'));

    installExecutorMock({ claudeExecute, repairExecute });

    await handleReviewGuideCommand('42', { executor: 'claude-code' }, makeCommand());

    expect(repairExecute).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to repair malformed unified diff sections in the review guide'
      )
    );
    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({
        reviewGuide: expect.stringContaining(brokenGuide.trimEnd()),
      })
    );
    expect(mockInsertReviewIssues).toHaveBeenCalledTimes(1);
  });

  test('codex-only mode stores guide and skips combination', async () => {
    const codexExecute = vi
      .fn()
      .mockImplementation(async (prompt: string, planInfo: { executionMode: string }) => {
        if (planInfo.executionMode === 'bare') {
          expect(prompt).toContain('must produce a complete review guide');
          await fs.mkdir(path.dirname(guidePath), { recursive: true });
          await fs.writeFile(guidePath, '# Codex Guide\n\nReview this carefully.', 'utf8');
          return { content: 'wrote guide' };
        }

        expect(planInfo.executionMode).toBe('review');
        if (prompt.includes('standalone PR simplification review')) {
          return {
            content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
          };
        }
        expect(prompt).toContain('standalone PR code review');
        return {
          content: JSON.stringify({
            issues: [
              {
                severity: 'critical',
                category: 'security',
                content: 'Critical issue',
                file: 'src/sec.ts',
                line: '1',
                suggestion: 'Fix',
              },
            ],
            recommendations: [],
            actionItems: [],
          }),
        };
      });

    mockBuildExecutorAndLog.mockImplementation((name) => {
      expect(name).toBe('codex-cli');
      return { execute: codexExecute } as any;
    });

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(mockBuildExecutorAndLog).toHaveBeenCalledTimes(3);
    expect(codexExecute).toHaveBeenCalledTimes(3);
    expect(codexExecute.mock.calls.map((call) => call[1]?.executionMode)).toEqual([
      'bare',
      'review',
      'review',
    ]);
    expect(mockInsertReviewIssues).toHaveBeenCalledTimes(1);
    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(1);
    expect(inserted?.issues?.[0]?.source).toBe('codex-cli');
    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({
        status: 'complete',
        reviewGuide: expect.stringContaining('Codex Guide'),
      })
    );
  });

  test('uses separate configured models for the guide and issue passes', async () => {
    mockLoadEffectiveConfig.mockResolvedValueOnce({
      terminalInput: true,
      review: {},
      executors: {},
      reviewGuide: {
        guideModel: { codex: 'gpt-guide' },
        issuesModel: { codex: 'gpt-issues' },
      },
    } as any);

    const codexExecute = vi
      .fn()
      .mockImplementation(async (_prompt: string, planInfo: { executionMode: string }) => {
        if (planInfo.executionMode === 'bare') {
          await fs.mkdir(path.dirname(guidePath), { recursive: true });
          await fs.writeFile(guidePath, '# Codex Guide', 'utf8');
          return { content: 'wrote guide' };
        }

        return {
          content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
        };
      });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(mockBuildExecutorAndLog.mock.calls.map((call) => (call[1] as any).model)).toEqual([
      'gpt-guide',
      'gpt-issues',
      'gpt-issues',
    ]);
  });

  test('codex simplification review issues are stored with review issues', async () => {
    const codexExecute = vi
      .fn()
      .mockImplementation(async (prompt: string, planInfo: { executionMode: string }) => {
        if (planInfo.executionMode === 'bare') {
          await fs.mkdir(path.dirname(guidePath), { recursive: true });
          await fs.writeFile(guidePath, '# Codex Guide\n\nReview this carefully.', 'utf8');
          return { content: 'wrote guide' };
        }

        if (prompt.includes('standalone PR simplification review')) {
          return {
            content: JSON.stringify({
              issues: [
                {
                  severity: 'minor',
                  category: 'style',
                  content: 'Simplify duplicated branch handling',
                  file: 'src/simplify.ts',
                  line: '12',
                  suggestion: 'Collapse the duplicated branches into one helper.',
                },
              ],
              recommendations: [],
              actionItems: [],
            }),
          };
        }

        return {
          content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
        };
      });

    mockBuildExecutorAndLog.mockImplementation((name) => {
      expect(name).toBe('codex-cli');
      return { execute: codexExecute } as any;
    });

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(1);
    expect(inserted?.issues?.[0]).toMatchObject({
      content: 'Simplify duplicated branch handling',
      source: 'codex-cli',
    });
  });

  test('rewrites codex simplification issue ids before combination', async () => {
    const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
      if (prompt.includes('must produce a complete review guide')) {
        await fs.mkdir(path.dirname(guidePath), { recursive: true });
        await fs.writeFile(guidePath, '# Claude Guide\n\nReview this carefully.', 'utf8');
        return { content: 'wrote guide' };
      }

      return {
        content: JSON.stringify({
          issues: [
            {
              severity: 'major',
              category: 'bug',
              content: 'Claude issue',
              file: 'src/a.ts',
              line: '10',
              suggestion: 'Fix A',
            },
          ],
          recommendations: [],
          actionItems: [],
        }),
      };
    });

    const codexExecute = vi.fn().mockImplementation((prompt: string) => {
      if (prompt.includes('standalone PR simplification review')) {
        return {
          content: JSON.stringify({
            issues: [
              {
                severity: 'minor',
                category: 'style',
                content: 'Simplification issue',
                file: 'src/c.ts',
                line: '30',
                suggestion: 'Fix C',
              },
            ],
            recommendations: [],
            actionItems: [],
          }),
        };
      }

      return {
        content: JSON.stringify({
          issues: [
            {
              severity: 'minor',
              category: 'style',
              content: 'Codex issue',
              file: 'src/b.ts',
              line: '20',
              suggestion: 'Fix B',
            },
          ],
          recommendations: [],
          actionItems: [],
        }),
      };
    });

    const smallTaskExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'major',
            category: 'bug',
            content: 'Merged issue',
            file: 'src/a.ts',
            line: '10',
            suggestion: 'Fix merged',
            source: 'combined',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });

    mockBuildExecutorAndLog.mockImplementation((name, sharedOptions) => {
      if (name === 'codex-cli' && (sharedOptions as any)?.model === 'gpt-6-luna:medium') {
        return { execute: smallTaskExecute } as any;
      }
      if (name === 'claude-code') {
        return { execute: claudeExecute } as any;
      }
      if (name === 'codex-cli') {
        return { execute: codexExecute } as any;
      }
      throw new Error(`Unexpected executor ${name}`);
    });

    await handleReviewGuideCommand('42', { terminalInput: false }, makeCommand());

    const combinationPrompt = String(smallTaskExecute.mock.calls[0]?.[0] ?? '');
    const codexInput = combinationPrompt.match(
      /## Codex Issues Input\n```json\n([\s\S]*?)\n```/
    )?.[1];
    expect(codexInput).toContain('"id": "issue-1"');
    expect(codexInput).toContain('"id": "simplify-1"');
    expect(codexInput?.match(/"id": "issue-1"/g)).toHaveLength(1);
  });

  test('uses the default small-task model for issue combination', async () => {
    mockLoadEffectiveConfig.mockResolvedValueOnce({
      terminalInput: true,
      defaultExecutor: 'codex-cli',
      review: { defaultExecutor: 'both' },
      executors: {},
    } as any);

    const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
      if (prompt.includes('must produce a complete review guide')) {
        await fs.mkdir(path.dirname(guidePath), { recursive: true });
        await fs.writeFile(guidePath, '# Guide\n\nBody', 'utf8');
        return { content: 'ok' };
      }

      if (prompt.includes('standalone PR code review')) {
        return {
          content: JSON.stringify({
            issues: [
              {
                severity: 'major',
                category: 'bug',
                content: 'Claude issue',
                file: 'src/a.ts',
                line: '10',
                suggestion: 'Fix A',
              },
            ],
            recommendations: [],
            actionItems: [],
          }),
        };
      }

      throw new Error(`Unexpected Claude prompt: ${prompt}`);
    });

    const codexIssueExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'minor',
            category: 'style',
            content: 'Codex issue',
            file: 'src/b.ts',
            line: '20',
            suggestion: 'Fix B',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });
    const codexCombinationExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'major',
            category: 'bug',
            content: 'Merged by codex',
            file: 'src/a.ts',
            line: '10',
            suggestion: 'Fix merged',
            source: 'combined',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });

    mockBuildExecutorAndLog.mockImplementation((name, sharedOptions) => {
      if (name === 'claude-code') {
        return { execute: claudeExecute } as any;
      }
      if (name === 'codex-cli' && (sharedOptions as any)?.model === 'gpt-6-luna:medium') {
        return { execute: codexCombinationExecute } as any;
      }
      if (name === 'codex-cli') {
        return { execute: codexIssueExecute } as any;
      }
      throw new Error(`Unexpected executor ${name}`);
    });

    await handleReviewGuideCommand('42', { terminalInput: false }, makeCommand());

    expect(codexCombinationExecute).toHaveBeenCalledTimes(1);
    expect(mockBuildExecutorAndLog).toHaveBeenCalledWith(
      'codex-cli',
      expect.objectContaining({ model: 'gpt-6-luna:medium', terminalInput: false }),
      expect.objectContaining({ defaultExecutor: 'codex-cli' })
    );
    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues?.[0]?.content).toBe('Merged by codex');
    expect(inserted?.issues?.[0]?.source).toBe('combined');
  });

  test('uses codex results when claude fails and skips combination', async () => {
    const claudeExecute = vi.fn().mockRejectedValue(new Error('claude failed'));
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'minor',
            category: 'testing',
            content: 'Codex-only issue',
            file: 'src/c.ts',
            line: '7',
            suggestion: 'Add test',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });

    installExecutorMock({ claudeExecute, codexExecute });

    await handleReviewGuideCommand('42', { terminalInput: false }, makeCommand());

    expect(mockBuildExecutorAndLog).toHaveBeenCalledTimes(4);
    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(1);
    expect(inserted?.issues?.[0]?.content).toBe('Codex-only issue');
    expect(inserted?.issues?.[0]?.source).toBe('codex-cli');
    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({ status: 'complete' })
    );

    await expect(fs.stat(guidePath)).rejects.toThrow();
    await expect(fs.stat(issuesPath)).rejects.toThrow();
  });

  test('uses claude results when codex fails and skips combination', async () => {
    const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
      if (prompt.includes('must produce a complete review guide')) {
        await fs.mkdir(path.dirname(guidePath), { recursive: true });
        await fs.writeFile(guidePath, '# Guide\n\nBody', 'utf8');
        return { content: 'ok' };
      }

      if (prompt.includes('standalone PR code review')) {
        return {
          content: JSON.stringify({
            issues: [
              {
                severity: 'major',
                category: 'bug',
                content: 'Claude-only issue',
                file: 'src/d.ts',
                line: '9',
                suggestion: 'Fix it',
              },
            ],
            recommendations: [],
            actionItems: [],
          }),
        };
      }

      throw new Error(`Unexpected Claude prompt: ${prompt}`);
    });
    const codexExecute = vi.fn().mockRejectedValue(new Error('codex failed'));

    installExecutorMock({ claudeExecute, codexExecute });

    await handleReviewGuideCommand('42', { terminalInput: false }, makeCommand());

    expect(mockBuildExecutorAndLog).toHaveBeenCalledTimes(4);
    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(1);
    expect(inserted?.issues?.[0]?.content).toBe('Claude-only issue');
    expect(inserted?.issues?.[0]?.source).toBe('claude-code');
    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({ status: 'complete' })
    );
  });

  test('falls back to merged raw issues when combination fails', async () => {
    const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
      if (prompt.includes('must produce a complete review guide')) {
        await fs.mkdir(path.dirname(guidePath), { recursive: true });
        await fs.writeFile(guidePath, '# Guide\n\nBody', 'utf8');
        return { content: 'ok' };
      }

      if (prompt.includes('standalone PR code review')) {
        return {
          content: JSON.stringify({
            issues: [
              {
                severity: 'major',
                category: 'bug',
                content: 'Claude issue',
                file: 'src/a.ts',
                line: '10',
                suggestion: 'Fix A',
              },
            ],
            recommendations: [],
            actionItems: [],
          }),
        };
      }

      throw new Error(`Unexpected Claude prompt: ${prompt}`);
    });
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'minor',
            category: 'style',
            content: 'Codex issue',
            file: 'src/b.ts',
            line: '20',
            suggestion: 'Fix B',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });
    const smallTaskExecute = vi.fn().mockRejectedValue(new Error('combine failed'));

    installExecutorMock({ claudeExecute, codexExecute, smallTaskExecute });

    await handleReviewGuideCommand('42', { terminalInput: false }, makeCommand());

    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(2);
    const sources = (inserted?.issues ?? []).map((issue) => issue.source).toSorted();
    expect(sources).toEqual(['claude-code', 'codex-cli']);
    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({ status: 'complete' })
    );
  });

  test('marks review as error when all selected executors fail', async () => {
    const codexExecute = vi.fn().mockRejectedValue(new Error('codex failed'));
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await expect(
      handleReviewGuideCommand('42', { executor: 'codex-cli', terminalInput: false }, makeCommand())
    ).rejects.toThrow('All review executors failed');

    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({ status: 'error', reviewedSha: defaultHeadSha })
    );
  });

  test('marks review as error and cleans temp files when insertReviewIssues throws', async () => {
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'critical',
            category: 'security',
            content: 'Issue',
            file: 'src/a.ts',
            line: '1',
            suggestion: 'Fix',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });

    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);
    mockInsertReviewIssues.mockImplementationOnce(() => {
      throw new Error('DB write failed');
    });

    await expect(
      handleReviewGuideCommand('42', { executor: 'codex-cli', terminalInput: false }, makeCommand())
    ).rejects.toThrow('DB write failed');

    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({ status: 'error' })
    );

    await expect(fs.stat(guidePath)).rejects.toThrow();
    await expect(fs.stat(issuesPath)).rejects.toThrow();
  });

  test('marks review as error when updateReview for completion throws', async () => {
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'minor',
            category: 'style',
            content: 'Issue',
            file: 'src/b.ts',
            line: '5',
            suggestion: 'Fix',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });

    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    let callCount = 0;
    mockUpdateReview.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // First call is the completion update - throw
        throw new Error('DB update failed');
      }
      // Second call is the error-marking catch handler
      return null;
    });

    await expect(
      handleReviewGuideCommand('42', { executor: 'codex-cli', terminalInput: false }, makeCommand())
    ).rejects.toThrow('DB update failed');

    // The catch block should have attempted to mark as error
    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({ status: 'error' })
    );

    await expect(fs.stat(guidePath)).rejects.toThrow();
    await expect(fs.stat(issuesPath)).rejects.toThrow();
  });

  test('stores actual git HEAD SHA instead of cached value when checkout succeeds', async () => {
    // Initialize tempDir as a real git repo so git rev-parse HEAD succeeds
    const { execSync } = await import('node:child_process');
    execSync('git init', { cwd: tempDir, stdio: 'ignore' });
    execSync('git commit --allow-empty -m "init"', { cwd: tempDir, stdio: 'ignore' });
    const realSha = execSync('git rev-parse HEAD', { cwd: tempDir }).toString().trim();

    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({ status: 'complete', reviewedSha: realSha })
    );
    // Verify it's NOT the cached value
    expect(realSha).not.toBe('sha123');
  });

  test('loads trimmed custom instructions from file and passes them into executor prompt', async () => {
    const instructionsPath = path.join(tempDir, 'review-instructions.md');
    await fs.writeFile(instructionsPath, '\n\n  Focus on auth logic and test gaps.  \n', 'utf8');

    mockLoadEffectiveConfig.mockResolvedValueOnce({
      terminalInput: true,
      review: { customInstructionsPath: 'review-instructions.md' },
      executors: {},
    } as any);

    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    const prompt = codexExecute.mock.calls[0]?.[0];
    expect(prompt).toContain('## Custom Instructions');
    expect(prompt).toContain('Focus on auth logic and test gaps.');
  });

  test('warns and continues when configured custom instructions file does not exist', async () => {
    mockLoadEffectiveConfig.mockResolvedValueOnce({
      terminalInput: true,
      review: { customInstructionsPath: 'missing-instructions.md' },
      executors: {},
    } as any);
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(mockCreateReview).toHaveBeenCalled();
    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({ status: 'complete' })
    );
    expect(codexExecute.mock.calls[0]?.[0]).not.toContain('## Custom Instructions');
    expect(mockWarn).toHaveBeenCalledWith(
      expect.stringContaining('Could not read custom instructions file: missing-instructions.md')
    );
  });

  test('warns and continues when configured custom instructions path traverses outside repo', async () => {
    mockLoadEffectiveConfig.mockResolvedValueOnce({
      terminalInput: true,
      review: { customInstructionsPath: '../../etc/passwd' },
      executors: {},
    } as any);
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(mockCreateReview).toHaveBeenCalled();
    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({ status: 'complete' })
    );
    expect(codexExecute.mock.calls[0]?.[0]).not.toContain('## Custom Instructions');
    expect(mockWarn).toHaveBeenCalledWith(
      expect.stringContaining('Could not read custom instructions file: ../../etc/passwd')
    );
  });

  test('rejects cross-repo PR URLs when current repository does not match PR owner/repo', async () => {
    mockGetRepositoryIdentity.mockResolvedValue({
      repositoryId: 'github.com__other__project',
      remoteUrl: 'https://github.com/other/project.git',
      gitRoot: tempDir,
    });

    await expect(
      handleReviewGuideCommand('42', { terminalInput: false }, makeCommand())
    ).rejects.toThrow('belongs to acme/repo, but the current repository is other/project');
  });

  test('rejects non-GitHub repository identity', async () => {
    mockGetRepositoryIdentity.mockResolvedValue({
      repositoryId: 'gitlab.com__other__project',
      remoteUrl: 'https://gitlab.com/other/project.git',
      gitRoot: tempDir,
    });

    await expect(
      handleReviewGuideCommand('42', { executor: 'codex-cli', terminalInput: false }, makeCommand())
    ).rejects.toThrow('not a recognized GitHub repository');
  });

  test('stores startLine and end line separately when issue line is a range', async () => {
    const codexExecute = codexJsonUnlessSimplification({
      issues: [
        {
          severity: 'major',
          category: 'bug',
          content: 'Range issue',
          file: 'src/range.ts',
          line: '10-20',
          suggestion: 'Fix range',
        },
      ],
      recommendations: [],
      actionItems: [],
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(1);
    expect(inserted?.issues?.[0]).toMatchObject({
      file: 'src/range.ts',
      startLine: '10',
      line: '20',
    });
  });

  test('stores startLine and end line separately when issue line is an en-dash range', async () => {
    const codexExecute = codexJsonUnlessSimplification({
      issues: [
        {
          severity: 'major',
          category: 'bug',
          content: 'En-dash range issue',
          file: 'src/range.ts',
          line: '10\u201320', // en-dash U+2013
          suggestion: 'Fix range',
        },
      ],
      recommendations: [],
      actionItems: [],
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(1);
    expect(inserted?.issues?.[0]).toMatchObject({
      file: 'src/range.ts',
      startLine: '10',
      line: '20',
    });
  });

  test('stores null startLine for plain line number', async () => {
    const codexExecute = codexJsonUnlessSimplification({
      issues: [
        {
          severity: 'minor',
          category: 'style',
          content: 'Plain line issue',
          file: 'src/plain.ts',
          line: '42',
          suggestion: 'Fix it',
        },
      ],
      recommendations: [],
      actionItems: [],
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(1);
    expect(inserted?.issues?.[0]).toMatchObject({
      file: 'src/plain.ts',
      startLine: null,
      line: '42',
    });
  });

  test('stores null startLine and null line for null line from combination output', async () => {
    // The null line case cannot come from Codex (strict schema), but can come from the combination step.
    // The "accepts null file/line from combination output" test covers this.
    // This test explicitly verifies the null-line case results in null startLine and null line.
    const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
      if (prompt.includes('must produce a complete review guide')) {
        await fs.mkdir(path.dirname(guidePath), { recursive: true });
        await fs.writeFile(guidePath, '# Guide', 'utf8');
        return { content: 'ok' };
      }

      if (prompt.includes('standalone PR code review')) {
        return {
          content: JSON.stringify({
            issues: [
              {
                severity: 'info',
                category: 'other',
                content: 'C',
                file: 'f.ts',
                line: '1',
                suggestion: 'S',
              },
            ],
            recommendations: [],
            actionItems: [],
          }),
        };
      }

      throw new Error(`Unexpected Claude prompt: ${prompt}`);
    });
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'info',
            category: 'other',
            content: 'D',
            file: 'g.ts',
            line: '2',
            suggestion: 'T',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });
    const smallTaskExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'info',
            category: 'other',
            content: 'Null line issue',
            file: null,
            line: null,
            suggestion: 'Fix',
            source: 'combined',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });

    installExecutorMock({ claudeExecute, codexExecute, smallTaskExecute });

    await handleReviewGuideCommand('42', { terminalInput: false }, makeCommand());

    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(1);
    expect(inserted?.issues?.[0]).toMatchObject({
      startLine: null,
      line: null,
    });
  });

  test('stores null startLine for non-range string line value', async () => {
    const codexExecute = codexJsonUnlessSimplification({
      issues: [
        {
          severity: 'minor',
          category: 'style',
          content: 'Non-range string issue',
          file: 'src/y.ts',
          line: 'L100',
          suggestion: '',
        },
      ],
      recommendations: [],
      actionItems: [],
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(1);
    expect(inserted?.issues?.[0]).toMatchObject({
      startLine: null,
      line: 'L100',
    });
  });

  test('accepts null file/line from combination output', async () => {
    const claudeExecute = vi.fn().mockImplementation(async (prompt: string) => {
      if (prompt.includes('must produce a complete review guide')) {
        await fs.mkdir(path.dirname(guidePath), { recursive: true });
        await fs.writeFile(guidePath, '# Guide\n\nBody', 'utf8');
        return { content: 'ok' };
      }

      if (prompt.includes('standalone PR code review')) {
        return {
          content: JSON.stringify({
            issues: [
              {
                severity: 'major',
                category: 'bug',
                content: 'Claude issue',
                file: 'src/a.ts',
                line: '10',
                suggestion: 'Fix A',
              },
            ],
            recommendations: [],
            actionItems: [],
          }),
        };
      }

      throw new Error(`Unexpected Claude prompt: ${prompt}`);
    });
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'minor',
            category: 'style',
            content: 'Codex issue',
            file: 'src/b.ts',
            line: '20',
            suggestion: 'Fix B',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });
    const smallTaskExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        issues: [
          {
            severity: 'major',
            category: 'bug',
            content: 'Project-wide issue',
            file: null,
            line: null,
            suggestion: 'Fix merged',
            source: 'combined',
          },
        ],
        recommendations: [],
        actionItems: [],
      }),
    });

    installExecutorMock({ claudeExecute, codexExecute, smallTaskExecute });

    await handleReviewGuideCommand('42', { terminalInput: false }, makeCommand());

    const inserted = mockInsertReviewIssues.mock.calls[0]?.[1];
    expect(inserted?.issues).toHaveLength(1);
    expect(inserted?.issues?.[0]).toMatchObject({
      content: 'Project-wide issue',
      file: null,
      line: null,
      source: 'combined',
    });
  });

  test('marks review as error when temp directory creation fails', async () => {
    await fs.writeFile(path.join(tempDir, '.tim'), 'x', 'utf8');

    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await expect(
      handleReviewGuideCommand('42', { executor: 'codex-cli', terminalInput: false }, makeCommand())
    ).rejects.toThrow();

    expect(mockUpdateReview).toHaveBeenCalledWith(
      expect.anything(),
      501,
      expect.objectContaining({ status: 'error' })
    );
  });

  test('warns when temp cleanup fails', async () => {
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    const tmpParent = path.join(tempDir, '.tim', 'tmp');
    mockInsertReviewIssues.mockImplementationOnce(() => {
      // Make parent non-writable so recursive cleanup of review dir fails.
      fsSync.chmodSync(tmpParent, 0o500);
      return undefined as any;
    });

    await handleReviewGuideCommand(
      '42',
      { executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(mockWarn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to clean up temp files:')
    );
    fsSync.chmodSync(tmpParent, 0o700);
  });

  test('uses lightweight auto-workspace selection and then checks out the PR branch', async () => {
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { autoWorkspace: true, executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(workspaceAutoSelectorMocks.ctor).toHaveBeenCalledWith(tempDir, expect.anything());
    expect(workspaceAutoSelectorMocks.selectWorkspace).toHaveBeenCalledWith(
      expect.stringMatching(/^pr-review-42-/),
      undefined,
      expect.objectContaining({
        interactive: true,
        createBranch: false,
      })
    );
    expect(mockWorkspaceLockAcquireLock).toHaveBeenCalledWith(tempDir, 'tim pr review-guide', {
      type: 'pid',
    });
    expect(mockWorkspaceLockSetupCleanupHandlers).toHaveBeenCalledWith(tempDir, 'pid');
    expect(
      vi.mocked((await import('../headless.js')).updateHeadlessSessionInfo)
    ).toHaveBeenCalledWith({
      workspacePath: tempDir,
    });
    expect(mockCheckoutPrBranch).toHaveBeenCalledWith(
      expect.objectContaining({
        baseBranch: 'main',
        branch: 'feature/pr',
        skipDirtyCheck: true,
        cwd: tempDir,
      })
    );
  });

  test('allows newly created auto workspaces to transition their creation lock', async () => {
    workspaceAutoSelectorMocks.selectWorkspace.mockResolvedValueOnce({
      workspace: {
        workspacePath: tempDir,
      },
      isNew: true,
      clearedStaleLock: false,
    });
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { autoWorkspace: true, executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(mockWorkspaceLockAcquireLock).toHaveBeenCalledWith(tempDir, 'tim pr review-guide', {
      type: 'pid',
      allowPersistentToPidTransition: true,
    });
    expect(workspaceManagerMocks.resetReusedWorkspaceToRemote).not.toHaveBeenCalled();
  });

  test('resets a reused auto workspace to the remote state after locking it and before checkout', async () => {
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { autoWorkspace: true, executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(workspaceManagerMocks.resetReusedWorkspaceToRemote).toHaveBeenCalledWith(tempDir);
    const resetOrder =
      workspaceManagerMocks.resetReusedWorkspaceToRemote.mock.invocationCallOrder[0];
    expect(mockWorkspaceLockAcquireLock.mock.invocationCallOrder[0]).toBeLessThan(resetOrder);
    expect(resetOrder).toBeLessThan(mockCheckoutPrBranch.mock.invocationCallOrder[0]);
  });

  test('does not reset a reused workspace that is not an auto workspace', async () => {
    workspaceAutoSelectorMocks.selectWorkspace.mockResolvedValueOnce({
      workspace: {
        workspacePath: tempDir,
        workspaceType: 'standard',
      },
      isNew: false,
      clearedStaleLock: false,
    });
    const codexExecute = vi.fn().mockResolvedValue({
      content: JSON.stringify({ issues: [], recommendations: [], actionItems: [] }),
    });
    mockBuildExecutorAndLog.mockReturnValue({ execute: codexExecute } as any);

    await handleReviewGuideCommand(
      '42',
      { autoWorkspace: true, executor: 'codex-cli', terminalInput: false },
      makeCommand()
    );

    expect(workspaceManagerMocks.resetReusedWorkspaceToRemote).not.toHaveBeenCalled();
    expect(mockCheckoutPrBranch).toHaveBeenCalled();
  });

  test('materialize writes guide and issues markdown and updates git exclude', async () => {
    const infoExcludePath = path.join(tempDir, '.git', 'info', 'exclude');
    await fs.mkdir(path.dirname(infoExcludePath), { recursive: true });
    await fs.writeFile(infoExcludePath, '', 'utf8');

    mockGetLatestReviewByPrUrl.mockReturnValue({
      id: 77,
      review_guide: '# Stored Guide\n\nSome content',
    } as any);
    mockGetReviewIssues.mockReturnValue([
      {
        severity: 'major',
        category: 'bug',
        content: 'Issue one',
        file: 'src/a.ts',
        line: '10',
        start_line: null,
        suggestion: 'Fix it',
        source: 'claude-code',
        resolved: 0,
      },
    ] as any);
    mockGetGitInfoExcludePath.mockResolvedValue(infoExcludePath);
    mockIsIgnoredByGitSharedExcludes.mockResolvedValue(false);

    await handleMaterializeCommand('42', {}, makeCommand());

    const guideOut = await fs.readFile(
      path.join(tempDir, '.tim', 'reviews', 'review-guide.md'),
      'utf8'
    );
    const issuesOut = await fs.readFile(
      path.join(tempDir, '.tim', 'reviews', 'review-issues.md'),
      'utf8'
    );
    const excludeOut = await fs.readFile(infoExcludePath, 'utf8');

    expect(guideOut).toContain('# Stored Guide');
    expect(issuesOut).toContain('## Major (1)');
    expect(issuesOut).toContain('Issue one');
    expect(excludeOut).toContain('.tim/reviews');
  });

  test('materialize errors when no review exists', async () => {
    mockGetLatestReviewByPrUrl.mockReturnValue(null);

    await expect(handleMaterializeCommand('42', {}, makeCommand())).rejects.toThrow(
      'No completed review found'
    );
  });
});
