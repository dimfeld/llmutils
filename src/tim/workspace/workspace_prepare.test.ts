import { describe, expect, test, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import {
  findUniqueBranchName,
  findUniqueRemoteBranchName,
  prepareExistingWorkspace,
  resetReusedWorkspaceToRemote,
} from './workspace_manager.js';
import { clearAllGitCaches } from '../../common/git.js';

/**
 * Helper function to run git commands
 */
async function runGit(
  dir: string,
  args: string[]
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['git', ...args], {
    cwd: dir,
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
  ]);

  return { exitCode, stdout, stderr };
}

/**
 * Helper function to initialize a git repository with initial commit
 */
async function initGitRepository(dir: string): Promise<void> {
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.email', 'test@example.com']);
  await runGit(dir, ['config', 'user.name', 'Test User']);

  // Create initial commit
  const testFile = path.join(dir, 'README.md');
  await fs.writeFile(testFile, '# Test Repository\n');
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['commit', '-m', 'Initial commit']);
}

async function cloneGitRepository(source: string, destination: string): Promise<void> {
  const result = await runGit(path.dirname(destination), ['clone', source, destination]);
  expect(result.exitCode).toBe(0);
}

async function runJj(
  dir: string,
  args: string[]
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['jj', ...args], {
    cwd: dir,
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
  ]);

  return { exitCode, stdout, stderr };
}

async function initJjRepository(dir: string): Promise<void> {
  expect((await runJj(dir, ['git', 'init'])).exitCode).toBe(0);
  await runJj(dir, ['config', 'set', '--repo', 'user.email', 'test@example.com']);
  await runJj(dir, ['config', 'set', '--repo', 'user.name', 'Test User']);

  await fs.writeFile(path.join(dir, 'README.md'), '# Test Jujutsu Repo\n');
  expect((await runJj(dir, ['commit', '-m', 'Initial commit'])).exitCode).toBe(0);
  expect((await runJj(dir, ['bookmark', 'set', '-r', '@-', 'main'])).exitCode).toBe(0);
}

async function cloneJjRepository(source: string, destination: string): Promise<void> {
  await cloneGitRepository(source, destination);
  await runJj(destination, ['git', 'init']);
  await runJj(destination, ['config', 'set', '--repo', 'user.email', 'test@example.com']);
  await runJj(destination, ['config', 'set', '--repo', 'user.name', 'Test User']);
}

/**
 * Helper to get current branch name
 */
async function getCurrentBranch(dir: string): Promise<string> {
  const result = await runGit(dir, ['branch', '--show-current']);
  return result.stdout.trim();
}

async function getCommitHash(dir: string, ref = 'HEAD'): Promise<string> {
  const result = await runGit(dir, ['rev-parse', ref]);
  expect(result.exitCode).toBe(0);
  return result.stdout.trim();
}

async function getJjRevision(dir: string, revset = '@'): Promise<string> {
  const result = await runJj(dir, ['log', '-r', revset, '--no-graph', '-T', 'commit_id ++ "\\n"']);
  expect(result.exitCode).toBe(0);
  return result.stdout.trim();
}

/**
 * Helper to check if a branch exists
 */
async function branchExistsInRepo(dir: string, branchName: string): Promise<boolean> {
  const result = await runGit(dir, ['rev-parse', '--verify', branchName]);
  return result.exitCode === 0;
}

describe.skipIf(!process.env.SLOW_TESTS)('findUniqueBranchName', () => {
  let tempDir: string;

  beforeEach(async () => {
    clearAllGitCaches();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-prepare-test-'));
    await initGitRepository(tempDir);
  });

  afterEach(async () => {
    clearAllGitCaches();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  test('returns original name when branch does not exist (Git)', async () => {
    const branchName = await findUniqueBranchName(tempDir, 'new-feature', false);
    expect(branchName).toBe('new-feature');
  });

  test('returns suffixed name when branch exists (Git)', async () => {
    // Create a branch with the base name
    await runGit(tempDir, ['checkout', '-b', 'feature-branch']);
    await runGit(tempDir, ['checkout', 'main']);

    const branchName = await findUniqueBranchName(tempDir, 'feature-branch', false);
    expect(branchName).toBe('feature-branch-2');
  });

  test('handles multiple existing suffixes correctly (Git)', async () => {
    // Create branches with base name and multiple suffixes
    await runGit(tempDir, ['checkout', '-b', 'task-123']);
    await runGit(tempDir, ['checkout', 'main']);
    await runGit(tempDir, ['checkout', '-b', 'task-123-2']);
    await runGit(tempDir, ['checkout', 'main']);
    await runGit(tempDir, ['checkout', '-b', 'task-123-3']);
    await runGit(tempDir, ['checkout', 'main']);

    const branchName = await findUniqueBranchName(tempDir, 'task-123', false);
    expect(branchName).toBe('task-123-4');
  });

  test('returns original name for non-conflicting branch (Git)', async () => {
    // Create a branch that should not conflict
    await runGit(tempDir, ['checkout', '-b', 'other-feature']);
    await runGit(tempDir, ['checkout', 'main']);

    const branchName = await findUniqueBranchName(tempDir, 'my-feature', false);
    expect(branchName).toBe('my-feature');
  });
});

describe.skipIf(!process.env.SLOW_TESTS)('findUniqueBranchName with Jujutsu', () => {
  let tempDir: string;
  let hasJj = false;

  beforeEach(async () => {
    clearAllGitCaches();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-jj-test-'));

    // Check if jj is available
    const jjCheck = Bun.spawn(['jj', '--version'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const exitCode = await jjCheck.exited;
    hasJj = exitCode === 0;

    if (hasJj) {
      await initJjRepository(tempDir);
    }
  });

  afterEach(async () => {
    clearAllGitCaches();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  test('returns original name when bookmark does not exist (Jujutsu)', async () => {
    if (!hasJj) {
      console.log('Skipping Jujutsu test - jj not installed');
      return;
    }

    const branchName = await findUniqueBranchName(tempDir, 'new-feature', true);
    expect(branchName).toBe('new-feature');
  });

  test('returns suffixed name when bookmark exists (Jujutsu)', async () => {
    if (!hasJj) {
      console.log('Skipping Jujutsu test - jj not installed');
      return;
    }

    // Create a bookmark
    const setBookmark = Bun.spawn(['jj', 'bookmark', 'set', 'feature-branch'], {
      cwd: tempDir,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    await setBookmark.exited;

    const branchName = await findUniqueBranchName(tempDir, 'feature-branch', true);
    expect(branchName).toBe('feature-branch-2');
  });
});

describe.skipIf(!process.env.SLOW_TESTS)('prepareExistingWorkspace', () => {
  let tempDir: string;
  let remoteDir: string;

  beforeEach(async () => {
    clearAllGitCaches();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-prepare-test-'));
    remoteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-remote-'));

    // Create a bare remote repository
    await runGit(remoteDir, ['init', '--bare']);

    // Initialize the workspace as a clone of the "remote"
    await initGitRepository(tempDir);
    await runGit(tempDir, ['remote', 'add', 'origin', remoteDir]);
    await runGit(tempDir, ['push', '-u', 'origin', 'main']);
  });

  afterEach(async () => {
    clearAllGitCaches();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
    if (remoteDir) {
      await fs.rm(remoteDir, { recursive: true, force: true });
    }
  });

  test('successfully fetches, checks out base, creates branch (Git)', async () => {
    const result = await prepareExistingWorkspace(tempDir, {
      branchName: 'new-task-branch',
      createBranch: true,
    });

    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.actualBranchName).toBe('new-task-branch');

    // Verify the branch was created and checked out
    const currentBranch = await getCurrentBranch(tempDir);
    expect(currentBranch).toBe('new-task-branch');
  });

  test('uses specified --from-branch instead of auto-detected trunk', async () => {
    // Create a develop branch
    await runGit(tempDir, ['checkout', '-b', 'develop']);
    await fs.writeFile(path.join(tempDir, 'develop-file.txt'), 'develop content');
    await runGit(tempDir, ['add', '.']);
    await runGit(tempDir, ['commit', '-m', 'Develop commit']);
    await runGit(tempDir, ['push', '-u', 'origin', 'develop']);
    await runGit(tempDir, ['checkout', 'main']);

    const result = await prepareExistingWorkspace(tempDir, {
      baseBranch: 'develop',
      branchName: 'feature-from-develop',
      createBranch: true,
    });

    expect(result.success).toBe(true);
    expect(result.actualBranchName).toBe('feature-from-develop');

    // Verify the branch was created and includes develop content
    const currentBranch = await getCurrentBranch(tempDir);
    expect(currentBranch).toBe('feature-from-develop');

    // Check that develop-file.txt exists (inherited from develop branch)
    const fileExists = await fs
      .access(path.join(tempDir, 'develop-file.txt'))
      .then(() => true)
      .catch(() => false);
    expect(fileExists).toBe(true);
  });

  test('recreates a stale local-only branch with the original name', async () => {
    // Create a local-only branch with the intended name
    await runGit(tempDir, ['checkout', '-b', 'task-456']);
    await runGit(tempDir, ['checkout', 'main']);

    const result = await prepareExistingWorkspace(tempDir, {
      branchName: 'task-456',
      createBranch: true,
    });

    expect(result.success).toBe(true);
    expect(result.actualBranchName).toBe('task-456');

    const currentBranch = await getCurrentBranch(tempDir);
    expect(currentBranch).toBe('task-456');
  });

  test('missing remote skips fetch and continues', async () => {
    await runGit(tempDir, ['remote', 'remove', 'origin']);

    const result = await prepareExistingWorkspace(tempDir, {
      branchName: 'new-branch',
      createBranch: true,
    });

    expect(result.success).toBe(true);
    expect(result.actualBranchName).toBe('new-branch');
  });

  test('fetch failure aborts by default', async () => {
    await runGit(tempDir, ['remote', 'set-url', 'origin', path.join(tempDir, 'missing-remote')]);

    const result = await prepareExistingWorkspace(tempDir, {
      branchName: 'new-branch',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Failed to fetch from remote');
  });

  test('fetch failure continues with warning when ALLOW_OFFLINE is set', async () => {
    // Save original env value
    const originalAllowOffline = process.env.ALLOW_OFFLINE;

    try {
      // Set ALLOW_OFFLINE
      process.env.ALLOW_OFFLINE = 'true';

      await runGit(tempDir, ['remote', 'set-url', 'origin', path.join(tempDir, 'missing-remote')]);

      const result = await prepareExistingWorkspace(tempDir, {
        branchName: 'offline-branch',
        createBranch: true,
      });

      expect(result.success).toBe(true);
      expect(result.actualBranchName).toBe('offline-branch');
    } finally {
      // Restore original env value
      if (originalAllowOffline === undefined) {
        delete process.env.ALLOW_OFFLINE;
      } else {
        process.env.ALLOW_OFFLINE = originalAllowOffline;
      }
    }
  });

  test('handles checkout failure for invalid base branch', async () => {
    const result = await prepareExistingWorkspace(tempDir, {
      baseBranch: 'nonexistent-branch',
      branchName: 'new-branch',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Failed to checkout base branch');
    expect(result.error).toContain('nonexistent-branch');
  });

  test('falls back to trunk for a missing parent base when recreating a stale branch', async () => {
    await runGit(tempDir, ['checkout', '-b', 'stale-child-branch']);
    await runGit(tempDir, ['checkout', 'main']);

    const result = await prepareExistingWorkspace(tempDir, {
      baseBranch: 'missing-parent-branch',
      branchName: 'stale-child-branch',
      createBranch: true,
      fallbackToTrunkOnMissingBase: true,
      baseBranchSource: 'parent',
    });

    expect(result).toEqual({
      success: true,
      actualBranchName: 'stale-child-branch',
      fellBackToTrunk: true,
    });
    expect(await getCurrentBranch(tempDir)).toBe('stale-child-branch');
    expect(await getCommitHash(tempDir, 'stale-child-branch')).toBe(
      await getCommitHash(tempDir, 'main')
    );
  });

  test('handles an existing local-only branch by recreating it', async () => {
    // When only a stale local branch exists, the function should recreate it with the same name

    // Create the base branch
    await runGit(tempDir, ['checkout', '-b', 'test-branch-999']);
    await runGit(tempDir, ['checkout', 'main']);

    // The function should succeed with a suffixed name
    const result = await prepareExistingWorkspace(tempDir, {
      branchName: 'test-branch-999',
      createBranch: true,
    });

    expect(result.success).toBe(true);
    expect(result.actualBranchName).toBe('test-branch-999');
  });

  test('handles branch creation failure with invalid branch name', async () => {
    // Git rejects branch names starting with '-' (looks like an option)
    const result = await prepareExistingWorkspace(tempDir, {
      branchName: '-invalid-branch',
      createBranch: true,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Failed to create branch');
    expect(result.error).toContain('-invalid-branch');
  });

  test('successfully works with default trunk branch detection', async () => {
    // Just use the default - should detect 'main'
    const result = await prepareExistingWorkspace(tempDir, {
      branchName: 'auto-trunk-branch',
      createBranch: true,
    });

    expect(result.success).toBe(true);
    expect(result.actualBranchName).toBe('auto-trunk-branch');

    const currentBranch = await getCurrentBranch(tempDir);
    expect(currentBranch).toBe('auto-trunk-branch');
  });

  test('fast-forwards the base branch from origin before creating a new branch', async () => {
    const remoteRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-prepare-remote-'));
    const remoteDir = path.join(remoteRoot, 'origin.git');
    const peerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-prepare-peer-'));
    const peerDir = path.join(peerRoot, 'peer');

    try {
      expect(
        (await runGit(remoteRoot, ['init', '--bare', '--initial-branch=main', remoteDir])).exitCode
      ).toBe(0);
      const addRemoteResult = await runGit(tempDir, ['remote', 'add', 'origin', remoteDir]);
      if (addRemoteResult.exitCode !== 0) {
        expect((await runGit(tempDir, ['remote', 'set-url', 'origin', remoteDir])).exitCode).toBe(
          0
        );
      }
      expect((await runGit(tempDir, ['push', '-u', 'origin', 'main'])).exitCode).toBe(0);

      await cloneGitRepository(remoteDir, peerDir);
      expect((await runGit(peerDir, ['config', 'user.email', 'test@example.com'])).exitCode).toBe(
        0
      );
      expect((await runGit(peerDir, ['config', 'user.name', 'Test User'])).exitCode).toBe(0);

      await fs.writeFile(path.join(peerDir, 'REMOTE_CHANGE.md'), 'new base content\n');
      expect((await runGit(peerDir, ['add', 'REMOTE_CHANGE.md'])).exitCode).toBe(0);
      expect((await runGit(peerDir, ['commit', '-m', 'Remote update'])).exitCode).toBe(0);
      expect((await runGit(peerDir, ['push', 'origin', 'main'])).exitCode).toBe(0);

      const result = await prepareExistingWorkspace(tempDir, {
        branchName: 'branch-from-updated-main',
        createBranch: true,
      });

      expect(result.success).toBe(true);
      expect(await fs.readFile(path.join(tempDir, 'REMOTE_CHANGE.md'), 'utf8')).toContain(
        'new base content'
      );
      expect(await getCurrentBranch(tempDir)).toBe('branch-from-updated-main');
    } finally {
      await fs.rm(remoteRoot, { recursive: true, force: true });
      await fs.rm(peerRoot, { recursive: true, force: true });
    }
  });

  test('creates a new branch locally in the execution workspace', async () => {
    const primaryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-primary-prepare-'));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-exec-prepare-'));

    try {
      await cloneGitRepository(remoteDir, primaryDir);
      await runGit(primaryDir, ['config', 'user.email', 'test@example.com']);
      await runGit(primaryDir, ['config', 'user.name', 'Test User']);

      await cloneGitRepository(remoteDir, workspaceDir);
      await runGit(workspaceDir, ['config', 'user.email', 'test@example.com']);
      await runGit(workspaceDir, ['config', 'user.name', 'Test User']);

      const result = await prepareExistingWorkspace(workspaceDir, {
        branchName: 'separate-primary-local-branch',
        createBranch: true,
      });

      expect(result).toEqual({
        success: true,
        actualBranchName: 'separate-primary-local-branch',
      });
      expect(await getCurrentBranch(workspaceDir)).toBe('separate-primary-local-branch');
      expect(await branchExistsInRepo(primaryDir, 'separate-primary-local-branch')).toBe(false);

      const remoteBranch = await runGit(remoteDir, [
        'rev-parse',
        '--verify',
        'refs/heads/separate-primary-local-branch',
      ]);
      expect(remoteBranch.exitCode).not.toBe(0);
    } finally {
      await fs.rm(primaryDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  test('checks out an existing remote branch in the execution workspace', async () => {
    const primaryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-primary-existing-'));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-exec-existing-'));

    try {
      await runGit(tempDir, ['checkout', '-b', 'already-remote']);
      await fs.writeFile(path.join(tempDir, 'already-remote.txt'), 'remote branch content');
      await runGit(tempDir, ['add', '.']);
      await runGit(tempDir, ['commit', '-m', 'Add remote branch content']);
      const remoteBranchCommit = await getCommitHash(tempDir);
      await runGit(tempDir, ['push', '-u', 'origin', 'already-remote']);
      await runGit(tempDir, ['checkout', 'main']);

      await cloneGitRepository(remoteDir, primaryDir);
      await runGit(primaryDir, ['config', 'user.email', 'test@example.com']);
      await runGit(primaryDir, ['config', 'user.name', 'Test User']);

      await cloneGitRepository(remoteDir, workspaceDir);
      await runGit(workspaceDir, ['config', 'user.email', 'test@example.com']);
      await runGit(workspaceDir, ['config', 'user.name', 'Test User']);

      const result = await prepareExistingWorkspace(workspaceDir, {
        branchName: 'already-remote',
        createBranch: true,
      });

      expect(result).toEqual({
        success: true,
        actualBranchName: 'already-remote',
        reusedExistingBranch: true,
      });
      expect(await getCurrentBranch(workspaceDir)).toBe('already-remote');
      expect(await getCommitHash(workspaceDir)).toBe(remoteBranchCommit);
      await expect(
        fs.readFile(path.join(workspaceDir, 'already-remote.txt'), 'utf-8')
      ).resolves.toBe('remote branch content');
    } finally {
      await fs.rm(primaryDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  test('reuses an existing remote branch even when a local branch with the same name does not exist', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-exec-reuse-remote-'));

    try {
      await runGit(tempDir, ['checkout', '-b', 'already-remote']);
      await fs.writeFile(path.join(tempDir, 'already-remote.txt'), 'remote branch content');
      await runGit(tempDir, ['add', '.']);
      await runGit(tempDir, ['commit', '-m', 'Add remote branch content']);
      await runGit(tempDir, ['push', '-u', 'origin', 'already-remote']);
      await runGit(tempDir, ['checkout', 'main']);

      await cloneGitRepository(remoteDir, workspaceDir);
      await runGit(workspaceDir, ['config', 'user.email', 'test@example.com']);
      await runGit(workspaceDir, ['config', 'user.name', 'Test User']);

      const result = await prepareExistingWorkspace(workspaceDir, {
        branchName: 'already-remote',
        createBranch: true,
      });

      expect(result).toEqual({
        success: true,
        actualBranchName: 'already-remote',
        reusedExistingBranch: true,
      });
      expect(await getCurrentBranch(workspaceDir)).toBe('already-remote');

      const remoteFileExists = await fs
        .access(path.join(workspaceDir, 'already-remote.txt'))
        .then(() => true)
        .catch(() => false);
      expect(remoteFileExists).toBe(true);
    } finally {
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  test('preserves the primary local-only branch and recreates execution work on the original branch', async () => {
    const primaryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-primary-local-reuse-'));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-exec-local-reuse-'));

    try {
      await cloneGitRepository(remoteDir, primaryDir);
      await runGit(primaryDir, ['config', 'user.email', 'test@example.com']);
      await runGit(primaryDir, ['config', 'user.name', 'Test User']);

      await cloneGitRepository(remoteDir, workspaceDir);
      await runGit(workspaceDir, ['config', 'user.email', 'test@example.com']);
      await runGit(workspaceDir, ['config', 'user.name', 'Test User']);
      await runGit(workspaceDir, ['checkout', '-b', 'local-only-branch']);
      await fs.writeFile(path.join(workspaceDir, 'local-only.txt'), 'execution workspace branch');
      await runGit(workspaceDir, ['add', '.']);
      await runGit(workspaceDir, ['commit', '-m', 'Create local-only execution branch']);
      const workspaceStaleCommit = await getCommitHash(workspaceDir);
      await runGit(workspaceDir, ['checkout', 'main']);
      const workspaceMainCommit = await getCommitHash(workspaceDir);

      await runGit(primaryDir, ['checkout', '-b', 'local-only-branch']);
      await fs.writeFile(path.join(primaryDir, 'local-only.txt'), 'primary workspace branch');
      await runGit(primaryDir, ['add', '.']);
      await runGit(primaryDir, ['commit', '-m', 'Create primary local-only branch']);
      const primaryBranchCommitBefore = await getCommitHash(primaryDir);
      await runGit(primaryDir, ['checkout', 'main']);

      const result = await prepareExistingWorkspace(workspaceDir, {
        branchName: 'local-only-branch',
        createBranch: true,
      });

      expect(result).toEqual({
        success: true,
        actualBranchName: 'local-only-branch',
      });
      expect(result.reusedExistingBranch).toBeFalsy();
      expect(await getCurrentBranch(workspaceDir)).toBe('local-only-branch');
      expect(await getCommitHash(workspaceDir)).toBe(workspaceMainCommit);
      expect(await getCommitHash(workspaceDir, 'local-only-branch')).toBe(workspaceMainCommit);
      expect(workspaceStaleCommit).not.toBe(workspaceMainCommit);
      expect(await getCommitHash(primaryDir, 'local-only-branch')).toBe(primaryBranchCommitBefore);
      expect(await branchExistsInRepo(primaryDir, 'local-only-branch')).toBe(true);
      expect(await branchExistsInRepo(workspaceDir, 'local-only-branch')).toBe(true);
      const inheritedFileExists = await fs
        .access(path.join(workspaceDir, 'local-only.txt'))
        .then(() => true)
        .catch(() => false);
      expect(inheritedFileExists).toBe(false);
    } finally {
      await fs.rm(primaryDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  test('ignores a stale local-only branch that exists only in primary', async () => {
    const primaryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-primary-only-stale-'));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-exec-only-stale-'));

    try {
      await cloneGitRepository(remoteDir, primaryDir);
      await runGit(primaryDir, ['config', 'user.email', 'test@example.com']);
      await runGit(primaryDir, ['config', 'user.name', 'Test User']);

      await cloneGitRepository(remoteDir, workspaceDir);
      await runGit(workspaceDir, ['config', 'user.email', 'test@example.com']);
      await runGit(workspaceDir, ['config', 'user.name', 'Test User']);
      const workspaceMainCommit = await getCommitHash(workspaceDir);

      await runGit(primaryDir, ['checkout', '-b', 'primary-only-stale-branch']);
      await fs.writeFile(path.join(primaryDir, 'primary-only.txt'), 'primary stale branch');
      await runGit(primaryDir, ['add', '.']);
      await runGit(primaryDir, ['commit', '-m', 'Create primary-only local branch']);
      const primaryBranchCommitBefore = await getCommitHash(primaryDir);
      await runGit(primaryDir, ['checkout', 'main']);

      const result = await prepareExistingWorkspace(workspaceDir, {
        branchName: 'primary-only-stale-branch',
        createBranch: true,
      });

      expect(result).toEqual({
        success: true,
        actualBranchName: 'primary-only-stale-branch',
      });
      expect(result.reusedExistingBranch).toBeFalsy();
      expect(await getCurrentBranch(workspaceDir)).toBe('primary-only-stale-branch');
      expect(await getCommitHash(workspaceDir)).toBe(workspaceMainCommit);
      expect(await getCommitHash(workspaceDir, 'primary-only-stale-branch')).toBe(
        workspaceMainCommit
      );
      expect(await getCommitHash(primaryDir, 'primary-only-stale-branch')).toBe(
        primaryBranchCommitBefore
      );
      expect(await branchExistsInRepo(primaryDir, 'primary-only-stale-branch')).toBe(true);
      const inheritedFileExists = await fs
        .access(path.join(workspaceDir, 'primary-only.txt'))
        .then(() => true)
        .catch(() => false);
      expect(inheritedFileExists).toBe(false);
    } finally {
      await fs.rm(primaryDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  test('fast-forwards an existing local execution branch from origin', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-exec-local-ff-'));

    try {
      await runGit(tempDir, ['checkout', '-b', 'shared-branch']);
      await fs.writeFile(path.join(tempDir, 'shared.txt'), 'initial');
      await runGit(tempDir, ['add', '.']);
      await runGit(tempDir, ['commit', '-m', 'Create shared branch']);
      await runGit(tempDir, ['push', '-u', 'origin', 'shared-branch']);
      await runGit(tempDir, ['checkout', 'main']);

      await cloneGitRepository(remoteDir, workspaceDir);
      await runGit(workspaceDir, ['config', 'user.email', 'test@example.com']);
      await runGit(workspaceDir, ['config', 'user.name', 'Test User']);
      await runGit(workspaceDir, ['checkout', 'shared-branch']);
      await runGit(workspaceDir, ['checkout', 'main']);

      const otherCloneDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-other-clone-'));
      try {
        await cloneGitRepository(remoteDir, otherCloneDir);
        await runGit(otherCloneDir, ['config', 'user.email', 'test@example.com']);
        await runGit(otherCloneDir, ['config', 'user.name', 'Test User']);
        await runGit(otherCloneDir, ['checkout', 'shared-branch']);
        await fs.writeFile(path.join(otherCloneDir, 'shared.txt'), 'updated remotely');
        await runGit(otherCloneDir, ['add', '.']);
        await runGit(otherCloneDir, ['commit', '-m', 'Update shared branch']);
        await runGit(otherCloneDir, ['push', 'origin', 'shared-branch']);
      } finally {
        await fs.rm(otherCloneDir, { recursive: true, force: true });
      }

      const result = await prepareExistingWorkspace(workspaceDir, {
        branchName: 'shared-branch',
        createBranch: true,
      });

      expect(result).toEqual({
        success: true,
        actualBranchName: 'shared-branch',
        reusedExistingBranch: true,
      });
      expect(await getCurrentBranch(workspaceDir)).toBe('shared-branch');
      await expect(fs.readFile(path.join(workspaceDir, 'shared.txt'), 'utf-8')).resolves.toBe(
        'updated remotely'
      );
    } finally {
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  test('force-resets a divergent local execution branch from origin', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-exec-diverged-'));

    try {
      await runGit(tempDir, ['checkout', '-b', 'shared-branch']);
      await fs.writeFile(path.join(tempDir, 'shared.txt'), 'initial');
      await runGit(tempDir, ['add', '.']);
      await runGit(tempDir, ['commit', '-m', 'Create shared branch']);
      await runGit(tempDir, ['push', '-u', 'origin', 'shared-branch']);
      await runGit(tempDir, ['checkout', 'main']);

      await cloneGitRepository(remoteDir, workspaceDir);
      await runGit(workspaceDir, ['config', 'user.email', 'test@example.com']);
      await runGit(workspaceDir, ['config', 'user.name', 'Test User']);
      await runGit(workspaceDir, ['checkout', 'shared-branch']);
      await fs.writeFile(path.join(workspaceDir, 'shared.txt'), 'local divergent change');
      await runGit(workspaceDir, ['add', '.']);
      await runGit(workspaceDir, ['commit', '-m', 'Diverge locally']);
      await runGit(workspaceDir, ['checkout', 'main']);

      const otherCloneDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-other-diverged-'));
      try {
        await cloneGitRepository(remoteDir, otherCloneDir);
        await runGit(otherCloneDir, ['config', 'user.email', 'test@example.com']);
        await runGit(otherCloneDir, ['config', 'user.name', 'Test User']);
        await runGit(otherCloneDir, ['checkout', 'shared-branch']);
        await fs.writeFile(path.join(otherCloneDir, 'shared.txt'), 'remote canonical change');
        await runGit(otherCloneDir, ['add', '.']);
        await runGit(otherCloneDir, ['commit', '-m', 'Advance remote branch']);
        await runGit(otherCloneDir, ['push', 'origin', 'shared-branch']);
      } finally {
        await fs.rm(otherCloneDir, { recursive: true, force: true });
      }

      const result = await prepareExistingWorkspace(workspaceDir, {
        branchName: 'shared-branch',
        createBranch: true,
      });

      expect(result).toEqual({
        success: true,
        actualBranchName: 'shared-branch',
        reusedExistingBranch: true,
      });
      expect(await getCurrentBranch(workspaceDir)).toBe('shared-branch');
      await expect(fs.readFile(path.join(workspaceDir, 'shared.txt'), 'utf-8')).resolves.toBe(
        'remote canonical change'
      );
    } finally {
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  test('recreates a local-only execution branch without suffixing', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-exec-local-suffix-'));

    try {
      await cloneGitRepository(remoteDir, workspaceDir);
      await runGit(workspaceDir, ['config', 'user.email', 'test@example.com']);
      await runGit(workspaceDir, ['config', 'user.name', 'Test User']);
      await runGit(workspaceDir, ['checkout', '-b', 'local-only-branch']);
      await fs.writeFile(path.join(workspaceDir, 'local-only.txt'), 'execution workspace branch');
      await runGit(workspaceDir, ['add', '.']);
      await runGit(workspaceDir, ['commit', '-m', 'Create local-only execution branch']);
      const staleWorkspaceCommit = await getCommitHash(workspaceDir);
      await runGit(workspaceDir, ['checkout', 'main']);
      const workspaceMainCommit = await getCommitHash(workspaceDir);

      const result = await prepareExistingWorkspace(workspaceDir, {
        branchName: 'local-only-branch',
        createBranch: true,
      });

      expect(result).toEqual({
        success: true,
        actualBranchName: 'local-only-branch',
      });
      expect(result.reusedExistingBranch).toBeFalsy();
      expect(await getCurrentBranch(workspaceDir)).toBe('local-only-branch');
      expect(await getCommitHash(workspaceDir)).toBe(workspaceMainCommit);
      expect(await getCommitHash(workspaceDir, 'local-only-branch')).toBe(workspaceMainCommit);
      expect(await branchExistsInRepo(workspaceDir, 'local-only-branch-2')).toBe(false);
      expect(staleWorkspaceCommit).not.toBe(workspaceMainCommit);
      const inheritedFileExists = await fs
        .access(path.join(workspaceDir, 'local-only.txt'))
        .then(() => true)
        .catch(() => false);
      expect(inheritedFileExists).toBe(false);
    } finally {
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  test('reuses an exact branch name even when a suffixed variant exists on remote', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-exec-remote-suffix-'));

    try {
      await runGit(tempDir, ['checkout', '-b', 'local-only-branch-2']);
      await fs.writeFile(path.join(tempDir, 'remote-suffix.txt'), 'remote branch');
      await runGit(tempDir, ['add', '.']);
      await runGit(tempDir, ['commit', '-m', 'Create remote suffix branch']);
      await runGit(tempDir, ['push', '-u', 'origin', 'local-only-branch-2']);
      await runGit(tempDir, ['checkout', 'main']);

      await cloneGitRepository(remoteDir, workspaceDir);
      await runGit(workspaceDir, ['config', 'user.email', 'test@example.com']);
      await runGit(workspaceDir, ['config', 'user.name', 'Test User']);
      await runGit(workspaceDir, ['checkout', '-b', 'local-only-branch']);
      await fs.writeFile(path.join(workspaceDir, 'local-only.txt'), 'execution workspace branch');
      await runGit(workspaceDir, ['add', '.']);
      await runGit(workspaceDir, ['commit', '-m', 'Create local-only execution branch']);
      await runGit(workspaceDir, ['checkout', 'main']);

      const result = await prepareExistingWorkspace(workspaceDir, {
        branchName: 'local-only-branch',
        createBranch: true,
      });

      expect(result).toEqual({
        success: true,
        actualBranchName: 'local-only-branch',
      });
      expect(await getCurrentBranch(workspaceDir)).toBe('local-only-branch');
    } finally {
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!process.env.SLOW_TESTS)('prepareExistingWorkspace with Jujutsu', () => {
  let tempDir: string;
  let hasJj = false;

  beforeEach(async () => {
    clearAllGitCaches();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-jj-prepare-'));

    // Check if jj is available
    const jjCheck = Bun.spawn(['jj', '--version'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const exitCode = await jjCheck.exited;
    hasJj = exitCode === 0;

    if (hasJj) {
      await initJjRepository(tempDir);
    }
  });

  afterEach(async () => {
    clearAllGitCaches();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  test('successfully fetches, creates new change with bookmark (Jujutsu)', async () => {
    if (!hasJj) {
      console.log('Skipping Jujutsu test - jj not installed');
      return;
    }

    // Set ALLOW_OFFLINE since we don't have a real remote in this test
    const originalAllowOffline = process.env.ALLOW_OFFLINE;

    try {
      process.env.ALLOW_OFFLINE = 'true';

      const result = await prepareExistingWorkspace(tempDir, {
        baseBranch: 'main',
        branchName: 'jj-feature',
        createBranch: true,
      });

      expect(result.success).toBe(true);
      expect(result.actualBranchName).toBe('jj-feature');

      // Verify the bookmark was created
      const bookmarkList = Bun.spawn(['jj', 'bookmark', 'list'], {
        cwd: tempDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [exitCode, stdout] = await Promise.all([
        bookmarkList.exited,
        new Response(bookmarkList.stdout as ReadableStream).text(),
      ]);

      expect(exitCode).toBe(0);
      expect(stdout).toContain('jj-feature');
    } finally {
      if (originalAllowOffline === undefined) {
        delete process.env.ALLOW_OFFLINE;
      } else {
        process.env.ALLOW_OFFLINE = originalAllowOffline;
      }
    }
  });

  test('reuses a local-only bookmark when there is no remote (Jujutsu)', async () => {
    if (!hasJj) {
      console.log('Skipping Jujutsu test - jj not installed');
      return;
    }

    // Set ALLOW_OFFLINE since we don't have a real remote
    const originalAllowOffline = process.env.ALLOW_OFFLINE;

    try {
      process.env.ALLOW_OFFLINE = 'true';

      // Create the bookmark first
      const setBookmark = Bun.spawn(['jj', 'bookmark', 'set', 'task-789'], {
        cwd: tempDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      await setBookmark.exited;

      const result = await prepareExistingWorkspace(tempDir, {
        baseBranch: 'main',
        branchName: 'task-789',
        createBranch: true,
      });

      expect(result.success).toBe(true);
      // No remote and no fetch — local-only branch is not considered stale, so it gets reused
      expect(result.actualBranchName).toBe('task-789');
      expect(result.reusedExistingBranch).toBe(true);
    } finally {
      if (originalAllowOffline === undefined) {
        delete process.env.ALLOW_OFFLINE;
      } else {
        process.env.ALLOW_OFFLINE = originalAllowOffline;
      }
    }
  });

  test('skips new change creation when createBranch is false (Jujutsu)', async () => {
    if (!hasJj) {
      console.log('Skipping Jujutsu test - jj not installed');
      return;
    }

    const originalAllowOffline = process.env.ALLOW_OFFLINE;

    try {
      process.env.ALLOW_OFFLINE = 'true';

      const result = await prepareExistingWorkspace(tempDir, {
        baseBranch: 'main',
        branchName: 'jj-no-branch',
        createBranch: false,
      });

      expect(result.success).toBe(true);
      expect(result.actualBranchName).toBe('main');

      const bookmarkList = Bun.spawn(['jj', 'bookmark', 'list'], {
        cwd: tempDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [listExit, listOutput] = await Promise.all([
        bookmarkList.exited,
        new Response(bookmarkList.stdout as ReadableStream).text(),
      ]);

      expect(listExit).toBe(0);
      expect(listOutput).toContain('main');
      expect(listOutput).not.toContain('jj-no-branch');

      const currentBookmarks = Bun.spawn(['jj', 'log', '-r', '@', '-T', 'bookmarks'], {
        cwd: tempDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [logExit, logOutput] = await Promise.all([
        currentBookmarks.exited,
        new Response(currentBookmarks.stdout as ReadableStream).text(),
      ]);

      expect(logExit).toBe(0);
      expect(logOutput).not.toContain('jj-no-branch');
    } finally {
      if (originalAllowOffline === undefined) {
        delete process.env.ALLOW_OFFLINE;
      } else {
        process.env.ALLOW_OFFLINE = originalAllowOffline;
      }
    }
  });

  test('removes files ignored on the previous branch after switching branches (Jujutsu)', async () => {
    if (!hasJj) {
      console.log('Skipping Jujutsu test - jj not installed');
      return;
    }

    const originalAllowOffline = process.env.ALLOW_OFFLINE;

    try {
      process.env.ALLOW_OFFLINE = 'true';

      expect((await runJj(tempDir, ['new', 'main'])).exitCode).toBe(0);
      await fs.writeFile(path.join(tempDir, '.gitignore'), 'generated files/\n');
      expect((await runJj(tempDir, ['commit', '-m', 'Ignore generated files'])).exitCode).toBe(0);
      expect(
        (await runJj(tempDir, ['bookmark', 'set', '-r', '@-', 'ignores-generated-files'])).exitCode
      ).toBe(0);

      const generatedFile = path.join(tempDir, 'generated files', 'output\nfile.txt');
      await fs.mkdir(path.dirname(generatedFile), { recursive: true });
      await fs.writeFile(generatedFile, 'branch-specific output');
      expect((await runJj(tempDir, ['status', '--color', 'never'])).stdout).toContain(
        'The working copy has no changes.'
      );

      expect(
        (await runJj(tempDir, ['config', 'set', '--repo', 'snapshot.max-new-file-size', '1']))
          .exitCode
      ).toBe(0);

      const result = await prepareExistingWorkspace(tempDir, {
        baseBranch: 'main',
        branchName: 'unused',
        createBranch: false,
      });

      expect(result).toEqual({ success: true, actualBranchName: 'main' });
      await expect(fs.access(generatedFile)).rejects.toThrow();
      expect((await runJj(tempDir, ['status', '--color', 'never'])).stdout).toContain(
        'The working copy has no changes.'
      );
    } finally {
      if (originalAllowOffline === undefined) {
        delete process.env.ALLOW_OFFLINE;
      } else {
        process.env.ALLOW_OFFLINE = originalAllowOffline;
      }
    }
  });

  test('recreates a stale local-only bookmark from origin when the local base conflicts (Jujutsu)', async () => {
    if (!hasJj) {
      console.log('Skipping Jujutsu test - jj not installed');
      return;
    }

    const remoteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-jj-remote-reuse-'));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-jj-clone-reuse-'));

    try {
      expect((await runGit(remoteDir, ['init', '--bare', '--initial-branch=main'])).exitCode).toBe(
        0
      );
      expect((await runJj(tempDir, ['git', 'remote', 'add', 'origin', remoteDir])).exitCode).toBe(
        0
      );
      expect(
        (await runJj(tempDir, ['git', 'push', '--remote', 'origin', '--bookmark', 'main'])).exitCode
      ).toBe(0);

      await cloneJjRepository(remoteDir, workspaceDir);
      expect((await runJj(workspaceDir, ['git', 'fetch'])).exitCode).toBe(0);
      expect((await runJj(workspaceDir, ['new', 'main'])).exitCode).toBe(0);
      await fs.writeFile(path.join(workspaceDir, 'stale.txt'), 'stale jj work');
      expect((await runJj(workspaceDir, ['commit', '-m', 'Stale local bookmark'])).exitCode).toBe(
        0
      );
      expect(
        (await runJj(workspaceDir, ['bookmark', 'set', '-r', '@-', 'stale-bookmark'])).exitCode
      ).toBe(0);
      const staleRevision = await getJjRevision(workspaceDir, 'stale-bookmark');

      expect(
        (await runJj(workspaceDir, ['bookmark', 'track', 'main', '--remote', 'origin'])).exitCode
      ).toBe(0);
      expect(
        (await runJj(workspaceDir, ['bookmark', 'set', '-r', 'stale-bookmark', 'main'])).exitCode
      ).toBe(0);
      expect((await runJj(tempDir, ['new', 'main'])).exitCode).toBe(0);
      await fs.writeFile(path.join(tempDir, 'remote.txt'), 'remote trunk work');
      expect((await runJj(tempDir, ['commit', '-m', 'Advance remote trunk'])).exitCode).toBe(0);
      expect((await runJj(tempDir, ['bookmark', 'set', '-r', '@-', 'main'])).exitCode).toBe(0);
      expect(
        (await runJj(tempDir, ['git', 'push', '--remote', 'origin', '--bookmark', 'main'])).exitCode
      ).toBe(0);
      expect((await runJj(workspaceDir, ['git', 'fetch'])).exitCode).toBe(0);
      expect((await runJj(workspaceDir, ['log', '-r', 'main'])).stderr).toContain('is conflicted');

      const result = await prepareExistingWorkspace(workspaceDir, {
        baseBranch: 'main',
        branchName: 'stale-bookmark',
        createBranch: true,
      });

      expect(result.success).toBe(true);
      expect(result.actualBranchName).toBe('stale-bookmark');
      expect(result.reusedExistingBranch).toBeFalsy();
      expect(await getJjRevision(workspaceDir, 'stale-bookmark')).toBe(
        await getJjRevision(workspaceDir)
      );
      expect(await getJjRevision(workspaceDir, 'stale-bookmark')).not.toBe(staleRevision);
      expect(await getJjRevision(workspaceDir, '@-')).toBe(
        await getJjRevision(workspaceDir, 'main@origin')
      );

      const staleFileExists = await fs
        .access(path.join(workspaceDir, 'stale.txt'))
        .then(() => true)
        .catch(() => false);
      expect(staleFileExists).toBe(false);
    } finally {
      await fs.rm(remoteDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  }, 15_000);

  describe('resetToRemote', () => {
    let remoteDir: string;
    let seedDir: string;
    let workspaceDir: string;

    async function listLocalBookmarks(dir: string): Promise<string[]> {
      const result = await runJj(dir, [
        'bookmark',
        'list',
        '--color',
        'never',
        '-T',
        'if(!remote, name ++ "\\n")',
      ]);
      expect(result.exitCode).toBe(0);
      return result.stdout.split('\n').filter(Boolean).sort();
    }

    async function visibleCommitsWithDescription(dir: string, text: string): Promise<string> {
      const result = await runJj(dir, [
        'log',
        '-r',
        `description(substring:${JSON.stringify(text)})`,
        '--no-graph',
        '-T',
        'commit_id ++ "\\n"',
      ]);
      expect(result.exitCode).toBe(0);
      return result.stdout.trim();
    }

    beforeEach(async () => {
      if (!hasJj) {
        return;
      }

      remoteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-jj-reset-remote-'));
      seedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-jj-reset-seed-'));
      workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-jj-reset-ws-'));

      expect((await runGit(remoteDir, ['init', '--bare', '--initial-branch=main'])).exitCode).toBe(
        0
      );
      await initGitRepository(seedDir);
      await runGit(seedDir, ['remote', 'add', 'origin', remoteDir]);
      for (const branch of ['di/feature', 'other']) {
        await runGit(seedDir, ['checkout', '-b', branch, 'main']);
        await fs.writeFile(path.join(seedDir, `${branch.replace('/', '-')}.txt`), branch);
        await runGit(seedDir, ['add', '.']);
        await runGit(seedDir, ['commit', '-m', `Remote ${branch}`]);
      }
      await runGit(seedDir, ['checkout', 'main']);
      expect(
        (await runGit(seedDir, ['push', 'origin', 'main', 'di/feature', 'other'])).exitCode
      ).toBe(0);

      await cloneJjRepository(remoteDir, workspaceDir);
      // Repo config overrides any user-level rule so that the test does not depend on it.
      expect(
        (
          await runJj(workspaceDir, [
            'config',
            'set',
            '--repo',
            'remotes.origin.auto-track-bookmarks',
            'di/*',
          ])
        ).exitCode
      ).toBe(0);
      expect((await runJj(workspaceDir, ['git', 'fetch'])).exitCode).toBe(0);

      // Leftover state from an earlier task: a local-only commit with its own bookmark,
      // a local rewrite of a remote branch, and uncommitted changes.
      expect((await runJj(workspaceDir, ['new', 'main'])).exitCode).toBe(0);
      await fs.writeFile(path.join(workspaceDir, 'leftover.txt'), 'leftover');
      expect((await runJj(workspaceDir, ['commit', '-m', 'Leftover local work'])).exitCode).toBe(0);
      expect(
        (await runJj(workspaceDir, ['bookmark', 'set', '-r', '@-', 'leftover'])).exitCode
      ).toBe(0);

      expect(
        (await runJj(workspaceDir, ['bookmark', 'track', 'di/feature', '--remote', 'origin']))
          .exitCode
      ).toBe(0);
      expect((await runJj(workspaceDir, ['new', 'main'])).exitCode).toBe(0);
      await fs.writeFile(path.join(workspaceDir, 'rewrite.txt'), 'local rewrite');
      expect(
        (await runJj(workspaceDir, ['commit', '-m', 'Local rewrite of feature'])).exitCode
      ).toBe(0);
      expect(
        (
          await runJj(workspaceDir, [
            'bookmark',
            'set',
            '--allow-backwards',
            '-r',
            '@-',
            'di/feature',
          ])
        ).exitCode
      ).toBe(0);
      await fs.writeFile(path.join(workspaceDir, 'dirty.txt'), 'uncommitted');
    });

    afterEach(async () => {
      for (const dir of [remoteDir, seedDir, workspaceDir]) {
        if (dir) {
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
    });

    test('uses origin for a conflicted base bookmark without changing the bookmark', async () => {
      await runGit(seedDir, ['checkout', 'di/feature']);
      await fs.writeFile(path.join(seedDir, 'remote-update.txt'), 'remote update');
      await runGit(seedDir, ['add', '.']);
      await runGit(seedDir, ['commit', '-m', 'Advance remote feature']);
      expect((await runGit(seedDir, ['push', 'origin', 'di/feature'])).exitCode).toBe(0);
      expect((await runJj(workspaceDir, ['git', 'fetch'])).exitCode).toBe(0);
      expect((await runJj(workspaceDir, ['log', '-r', 'di/feature'])).exitCode).not.toBe(0);

      const result = await prepareExistingWorkspace(workspaceDir, {
        baseBranch: 'di/feature',
        createBranch: false,
        updateBaseFromRemote: false,
      });

      expect(result.success).toBe(true);
      expect(await getJjRevision(workspaceDir, '@-')).toBe(
        await getJjRevision(workspaceDir, 'di/feature@origin')
      );
      expect((await runJj(workspaceDir, ['log', '-r', 'di/feature'])).exitCode).not.toBe(0);
    });

    test('resets bookmarks and abandons local-only work after a fetch (Jujutsu)', async () => {
      if (!hasJj) {
        console.log('Skipping Jujutsu test - jj not installed');
        return;
      }

      const result = await prepareExistingWorkspace(workspaceDir, {
        baseBranch: 'main',
        branchName: 'new-task',
        createBranch: true,
        resetToRemote: true,
      });

      expect(result.success).toBe(true);
      expect(result.actualBranchName).toBe('new-task');

      // `di/*` matches the auto-track rule and `main` is the trunk. `other` and the
      // leftover bookmark are not restored.
      expect(await listLocalBookmarks(workspaceDir)).toEqual(['di/feature', 'main', 'new-task']);
      expect(await getJjRevision(workspaceDir, 'di/feature')).toBe(
        await getJjRevision(workspaceDir, 'di/feature@origin')
      );
      expect(await getJjRevision(workspaceDir, '@-')).toBe(
        await getJjRevision(workspaceDir, 'main@origin')
      );

      expect(await visibleCommitsWithDescription(workspaceDir, 'Leftover local work')).toBe('');
      expect(await visibleCommitsWithDescription(workspaceDir, 'Local rewrite of feature')).toBe(
        ''
      );
      for (const file of ['leftover.txt', 'rewrite.txt', 'dirty.txt']) {
        await expect(fs.access(path.join(workspaceDir, file))).rejects.toThrow();
      }
    });

    test('resetReusedWorkspaceToRemote leaves a clean Git working copy at the remote trunk (Jujutsu)', async () => {
      if (!hasJj) {
        console.log('Skipping Jujutsu test - jj not installed');
        return;
      }

      // A leftover change to a tracked file blocks `git checkout` in a colocated repo.
      await fs.writeFile(path.join(workspaceDir, 'README.md'), 'leftover edit\n');

      await resetReusedWorkspaceToRemote(workspaceDir);

      const status = await runGit(workspaceDir, ['status', '--porcelain']);
      expect(status.exitCode).toBe(0);
      expect(status.stdout.trim()).toBe('');
      expect((await runGit(workspaceDir, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(
        (await runGit(workspaceDir, ['rev-parse', 'origin/main'])).stdout.trim()
      );
      expect(await visibleCommitsWithDescription(workspaceDir, 'Leftover local work')).toBe('');
      expect(
        (await runGit(workspaceDir, ['checkout', '--detach', 'origin/di/feature'])).exitCode
      ).toBe(0);
    });

    test('keeps local work when the fetch fails in offline mode (Jujutsu)', async () => {
      if (!hasJj) {
        console.log('Skipping Jujutsu test - jj not installed');
        return;
      }

      const originalAllowOffline = process.env.ALLOW_OFFLINE;
      try {
        process.env.ALLOW_OFFLINE = 'true';
        expect(
          (
            await runJj(workspaceDir, [
              'git',
              'remote',
              'set-url',
              'origin',
              path.join(remoteDir, 'missing'),
            ])
          ).exitCode
        ).toBe(0);

        const result = await prepareExistingWorkspace(workspaceDir, {
          baseBranch: 'main',
          branchName: 'new-task',
          createBranch: true,
          resetToRemote: true,
        });

        expect(result.success).toBe(true);
        expect(await listLocalBookmarks(workspaceDir)).toContain('leftover');
        expect(await visibleCommitsWithDescription(workspaceDir, 'Leftover local work')).not.toBe(
          ''
        );
      } finally {
        if (originalAllowOffline === undefined) {
          delete process.env.ALLOW_OFFLINE;
        } else {
          process.env.ALLOW_OFFLINE = originalAllowOffline;
        }
      }
    });
  });
});

describe('resetToRemote (Git)', () => {
  let remoteDir: string;
  let seedDir: string;
  let workspaceDir: string;

  async function revParse(dir: string, rev: string): Promise<string> {
    const result = await runGit(dir, ['rev-parse', rev]);
    expect(result.exitCode).toBe(0);
    return result.stdout.trim();
  }

  async function listLocalBranches(dir: string): Promise<string[]> {
    const result = await runGit(dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    expect(result.exitCode).toBe(0);
    return result.stdout.split('\n').filter(Boolean).sort();
  }

  async function commitFile(dir: string, file: string, message: string): Promise<void> {
    await fs.writeFile(path.join(dir, file), message);
    expect((await runGit(dir, ['add', '.'])).exitCode).toBe(0);
    expect((await runGit(dir, ['commit', '-m', message])).exitCode).toBe(0);
  }

  beforeEach(async () => {
    clearAllGitCaches();
    remoteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-git-reset-remote-'));
    seedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-git-reset-seed-'));
    workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-git-reset-ws-'));
    await fs.rm(workspaceDir, { recursive: true, force: true });

    expect((await runGit(remoteDir, ['init', '--bare', '--initial-branch=main'])).exitCode).toBe(0);
    await initGitRepository(seedDir);
    await runGit(seedDir, ['remote', 'add', 'origin', remoteDir]);
    await runGit(seedDir, ['checkout', '-b', 'feature-base', 'main']);
    await commitFile(seedDir, 'base.txt', 'Remote base v1');
    await runGit(seedDir, ['checkout', 'main']);
    expect((await runGit(seedDir, ['push', 'origin', 'main', 'feature-base'])).exitCode).toBe(0);

    await cloneGitRepository(remoteDir, workspaceDir);
    await runGit(workspaceDir, ['config', 'user.email', 'test@example.com']);
    await runGit(workspaceDir, ['config', 'user.name', 'Test User']);

    // Leftover state from an earlier task: local commits on the base branch and a
    // local-only branch.
    expect((await runGit(workspaceDir, ['checkout', 'feature-base'])).exitCode).toBe(0);
    await commitFile(workspaceDir, 'local.txt', 'Local work on base');
    expect((await runGit(workspaceDir, ['checkout', '-b', 'leftover'])).exitCode).toBe(0);
    await commitFile(workspaceDir, 'leftover.txt', 'Leftover local work');

    // The base branch is rewritten on the remote, so the local copy diverges.
    await runGit(seedDir, ['checkout', 'feature-base']);
    await runGit(seedDir, ['reset', '--hard', 'main']);
    await commitFile(seedDir, 'base.txt', 'Remote base v2');
    expect((await runGit(seedDir, ['push', '--force', 'origin', 'feature-base'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    clearAllGitCaches();
    for (const dir of [remoteDir, seedDir, workspaceDir]) {
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  test('moves diverged branches to the remote and deletes local-only branches', async () => {
    const result = await prepareExistingWorkspace(workspaceDir, {
      baseBranch: 'feature-base',
      branchName: 'new-task',
      createBranch: true,
      resetToRemote: true,
    });

    expect(result.success).toBe(true);
    expect(result.actualBranchName).toBe('new-task');
    expect(await listLocalBranches(workspaceDir)).toEqual(['feature-base', 'main', 'new-task']);
    expect(await revParse(workspaceDir, 'feature-base')).toBe(
      await revParse(workspaceDir, 'origin/feature-base')
    );
    expect(await revParse(workspaceDir, 'HEAD')).toBe(
      await revParse(workspaceDir, 'origin/feature-base')
    );
    const branchName = await runGit(workspaceDir, ['branch', '--show-current']);
    expect(branchName.stdout.trim()).toBe('new-task');
  });

  test('resetReusedWorkspaceToRemote stashes uncommitted changes and resets to the remote', async () => {
    await fs.writeFile(path.join(workspaceDir, 'README.md'), 'leftover edit\n');
    await fs.writeFile(path.join(workspaceDir, 'untracked.txt'), 'untracked\n');

    await resetReusedWorkspaceToRemote(workspaceDir);

    const status = await runGit(workspaceDir, ['status', '--porcelain']);
    expect(status.exitCode).toBe(0);
    expect(status.stdout.trim()).toBe('');
    expect(await revParse(workspaceDir, 'HEAD')).toBe(await revParse(workspaceDir, 'origin/main'));
    expect(await listLocalBranches(workspaceDir)).toEqual(['feature-base', 'main']);
    expect(await revParse(workspaceDir, 'feature-base')).toBe(
      await revParse(workspaceDir, 'origin/feature-base')
    );

    const stashList = await runGit(workspaceDir, ['stash', 'list']);
    expect(stashList.stdout).toContain('leftover changes before workspace reuse');
    const stashFiles = await runGit(workspaceDir, [
      'stash',
      'show',
      '--include-untracked',
      '--name-only',
      'stash@{0}',
    ]);
    expect(stashFiles.stdout.split('\n').filter(Boolean).sort()).toEqual([
      'README.md',
      'untracked.txt',
    ]);
  });

  test('stashes files that become unignored after switching to remote trunk', async () => {
    await commitFile(workspaceDir, '.gitignore', 'generated.txt\n');
    const generatedFile = path.join(workspaceDir, 'generated.txt');
    await fs.writeFile(generatedFile, 'leftover file\n');

    expect((await runGit(workspaceDir, ['status', '--porcelain'])).stdout).toBe('');
    await resetReusedWorkspaceToRemote(workspaceDir);

    await expect(fs.access(generatedFile)).rejects.toThrow();
    expect((await runGit(workspaceDir, ['status', '--porcelain'])).stdout).toBe('');
    expect((await runGit(workspaceDir, ['show', 'stash@{0}^3:generated.txt'])).stdout).toBe(
      'leftover file\n'
    );
  });

  test('fails on the diverged base branch without resetToRemote', async () => {
    const result = await prepareExistingWorkspace(workspaceDir, {
      baseBranch: 'feature-base',
      branchName: 'new-task',
      createBranch: true,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Failed to update base branch');
  });

  test('keeps local branches when the fetch fails in offline mode', async () => {
    const originalAllowOffline = process.env.ALLOW_OFFLINE;
    try {
      process.env.ALLOW_OFFLINE = 'true';
      expect(
        (
          await runGit(workspaceDir, [
            'remote',
            'set-url',
            'origin',
            path.join(remoteDir, 'missing'),
          ])
        ).exitCode
      ).toBe(0);

      const result = await prepareExistingWorkspace(workspaceDir, {
        baseBranch: 'main',
        branchName: 'new-task',
        createBranch: true,
        resetToRemote: true,
      });

      expect(result.success).toBe(true);
      expect(await listLocalBranches(workspaceDir)).toContain('leftover');
    } finally {
      if (originalAllowOffline === undefined) {
        delete process.env.ALLOW_OFFLINE;
      } else {
        process.env.ALLOW_OFFLINE = originalAllowOffline;
      }
    }
  });
});

describe.skipIf(!process.env.SLOW_TESTS)('branch preparation behavior', () => {
  let tempDir: string;
  let remoteDir: string;

  beforeEach(async () => {
    clearAllGitCaches();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-reuse-test-'));
    remoteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-reuse-remote-'));

    // Create a bare remote repository
    await runGit(remoteDir, ['init', '--bare']);

    // Initialize the workspace as a clone of the "remote"
    await initGitRepository(tempDir);
    await runGit(tempDir, ['remote', 'add', 'origin', remoteDir]);
    await runGit(tempDir, ['push', '-u', 'origin', 'main']);
  });

  afterEach(async () => {
    clearAllGitCaches();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
    if (remoteDir) {
      await fs.rm(remoteDir, { recursive: true, force: true });
    }
  });

  test('recreates a stale local branch instead of reusing it', async () => {
    // Create a local-only branch with some work on it
    await runGit(tempDir, ['checkout', '-b', 'my-plan-branch']);
    await fs.writeFile(path.join(tempDir, 'plan-work.txt'), 'work in progress');
    await runGit(tempDir, ['add', '.']);
    await runGit(tempDir, ['commit', '-m', 'Plan work']);
    const staleCommit = await getCommitHash(tempDir);
    await runGit(tempDir, ['checkout', 'main']);
    const mainCommit = await getCommitHash(tempDir);

    const result = await prepareExistingWorkspace(tempDir, {
      branchName: 'my-plan-branch',
      createBranch: true,
    });

    expect(result.success).toBe(true);
    expect(result.actualBranchName).toBe('my-plan-branch');
    expect(result.reusedExistingBranch).toBeFalsy();

    const currentBranch = await getCurrentBranch(tempDir);
    expect(currentBranch).toBe('my-plan-branch');
    expect(await getCommitHash(tempDir)).toBe(mainCommit);
    expect(await getCommitHash(tempDir, 'my-plan-branch')).toBe(mainCommit);
    expect(staleCommit).not.toBe(mainCommit);

    // Verify the stale branch content is not preserved
    const fileExists = await fs
      .access(path.join(tempDir, 'plan-work.txt'))
      .then(() => true)
      .catch(() => false);
    expect(fileExists).toBe(false);
  });

  test('creates new branch with exact name when not local and not remote', async () => {
    const result = await prepareExistingWorkspace(tempDir, {
      branchName: 'brand-new-branch',
      createBranch: true,
    });

    expect(result.success).toBe(true);
    expect(result.actualBranchName).toBe('brand-new-branch');
    expect(result.reusedExistingBranch).toBeFalsy();

    const currentBranch = await getCurrentBranch(tempDir);
    expect(currentBranch).toBe('brand-new-branch');
  });

  test('reuses branch when it exists only on remote', async () => {
    // Create a branch, push it to remote, then delete it locally
    await runGit(tempDir, ['checkout', '-b', 'remote-only-branch']);
    await fs.writeFile(path.join(tempDir, 'remote-work.txt'), 'remote content');
    await runGit(tempDir, ['add', '.']);
    await runGit(tempDir, ['commit', '-m', 'Remote work']);
    await runGit(tempDir, ['push', '-u', 'origin', 'remote-only-branch']);
    await runGit(tempDir, ['checkout', 'main']);
    await runGit(tempDir, ['branch', '-D', 'remote-only-branch']);

    // Fetch so remote refs are available
    await runGit(tempDir, ['fetch', 'origin']);

    const result = await prepareExistingWorkspace(tempDir, {
      branchName: 'remote-only-branch',
      createBranch: true,
    });

    expect(result.success).toBe(true);
    // Remote branch should be reused as-is.
    expect(result.actualBranchName).toBe('remote-only-branch');
    expect(result.reusedExistingBranch).toBe(true);

    const currentBranch = await getCurrentBranch(tempDir);
    expect(currentBranch).toBe('remote-only-branch');
  });

  test('recreates a stale local branch', async () => {
    // Create a local-only branch
    await runGit(tempDir, ['checkout', '-b', 'existing-branch']);
    await fs.writeFile(path.join(tempDir, 'stale.txt'), 'stale branch content');
    await runGit(tempDir, ['add', '.']);
    await runGit(tempDir, ['commit', '-m', 'Local-only stale work']);
    const staleCommit = await getCommitHash(tempDir);
    await runGit(tempDir, ['checkout', 'main']);
    const mainCommit = await getCommitHash(tempDir);

    const result = await prepareExistingWorkspace(tempDir, {
      branchName: 'existing-branch',
      createBranch: true,
    });

    expect(result.success).toBe(true);
    expect(result.actualBranchName).toBe('existing-branch');
    expect(await getCurrentBranch(tempDir)).toBe('existing-branch');
    expect(await getCommitHash(tempDir)).toBe(mainCommit);
    expect(await getCommitHash(tempDir, 'existing-branch')).toBe(mainCommit);
    expect(await branchExistsInRepo(tempDir, 'existing-branch-2')).toBe(false);
    expect(staleCommit).not.toBe(mainCommit);
    const staleFileExists = await fs
      .access(path.join(tempDir, 'stale.txt'))
      .then(() => true)
      .catch(() => false);
    expect(staleFileExists).toBe(false);
  });

  test('pulls latest from remote when reusing existing branch', async () => {
    // Create a branch and push it
    await runGit(tempDir, ['checkout', '-b', 'shared-branch']);
    await fs.writeFile(path.join(tempDir, 'initial.txt'), 'initial');
    await runGit(tempDir, ['add', '.']);
    await runGit(tempDir, ['commit', '-m', 'Initial on branch']);
    await runGit(tempDir, ['push', '-u', 'origin', 'shared-branch']);

    // Simulate a remote update: clone, commit, push from another clone
    const otherCloneDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-other-clone-'));
    try {
      await cloneGitRepository(remoteDir, otherCloneDir);
      await runGit(otherCloneDir, ['checkout', 'shared-branch']);
      await fs.writeFile(path.join(otherCloneDir, 'remote-update.txt'), 'from remote');
      await runGit(otherCloneDir, ['add', '.']);
      await runGit(otherCloneDir, ['commit', '-m', 'Remote update']);
      await runGit(otherCloneDir, ['push', 'origin', 'shared-branch']);
    } finally {
      await fs.rm(otherCloneDir, { recursive: true, force: true });
    }

    // Go back to main so prepareExistingWorkspace can check out the branch
    await runGit(tempDir, ['checkout', 'main']);

    const result = await prepareExistingWorkspace(tempDir, {
      branchName: 'shared-branch',
      createBranch: true,
    });

    expect(result.success).toBe(true);
    expect(result.actualBranchName).toBe('shared-branch');

    // The remote update should have been pulled
    const fileExists = await fs
      .access(path.join(tempDir, 'remote-update.txt'))
      .then(() => true)
      .catch(() => false);
    expect(fileExists).toBe(true);
  });
});

describe.skipIf(!process.env.SLOW_TESTS)('findUniqueBranchName with checkRemote', () => {
  let tempDir: string;
  let remoteDir: string;

  beforeEach(async () => {
    clearAllGitCaches();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-unique-remote-test-'));
    remoteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-unique-remote-'));

    await runGit(remoteDir, ['init', '--bare']);
    await initGitRepository(tempDir);
    await runGit(tempDir, ['remote', 'add', 'origin', remoteDir]);
    await runGit(tempDir, ['push', '-u', 'origin', 'main']);
  });

  afterEach(async () => {
    clearAllGitCaches();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
    if (remoteDir) {
      await fs.rm(remoteDir, { recursive: true, force: true });
    }
  });

  test('returns original name when branch not on local or remote', async () => {
    const name = await findUniqueBranchName(tempDir, 'fresh-branch', false, {
      checkRemote: true,
    });
    expect(name).toBe('fresh-branch');
  });

  test('suffixes when branch exists only on remote', async () => {
    // Create and push a branch, then delete locally
    await runGit(tempDir, ['checkout', '-b', 'remote-branch']);
    await fs.writeFile(path.join(tempDir, 'file.txt'), 'content');
    await runGit(tempDir, ['add', '.']);
    await runGit(tempDir, ['commit', '-m', 'commit']);
    await runGit(tempDir, ['push', '-u', 'origin', 'remote-branch']);
    await runGit(tempDir, ['checkout', 'main']);
    await runGit(tempDir, ['branch', '-D', 'remote-branch']);
    await runGit(tempDir, ['fetch', 'origin']);

    const name = await findUniqueBranchName(tempDir, 'remote-branch', false, {
      checkRemote: true,
    });
    expect(name).toBe('remote-branch-2');
  });

  test('does not check remote when checkRemote is false', async () => {
    // Create and push a branch, then delete locally
    await runGit(tempDir, ['checkout', '-b', 'remote-branch']);
    await fs.writeFile(path.join(tempDir, 'file.txt'), 'content');
    await runGit(tempDir, ['add', '.']);
    await runGit(tempDir, ['commit', '-m', 'commit']);
    await runGit(tempDir, ['push', '-u', 'origin', 'remote-branch']);
    await runGit(tempDir, ['checkout', 'main']);
    await runGit(tempDir, ['branch', '-D', 'remote-branch']);
    await runGit(tempDir, ['fetch', 'origin']);

    // Without checkRemote, it should not detect the remote branch
    const name = await findUniqueBranchName(tempDir, 'remote-branch', false);
    expect(name).toBe('remote-branch');
  });
});

describe.skipIf(!process.env.SLOW_TESTS)('findUniqueRemoteBranchName', () => {
  let tempDir: string;
  let remoteDir: string;

  beforeEach(async () => {
    clearAllGitCaches();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-unique-remote-only-test-'));
    remoteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-unique-remote-only-remote-'));

    await runGit(remoteDir, ['init', '--bare']);
    await initGitRepository(tempDir);
    await runGit(tempDir, ['remote', 'add', 'origin', remoteDir]);
    await runGit(tempDir, ['push', '-u', 'origin', 'main']);
  });

  afterEach(async () => {
    clearAllGitCaches();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
    if (remoteDir) {
      await fs.rm(remoteDir, { recursive: true, force: true });
    }
  });

  test('returns original name when no remote collision exists', async () => {
    const name = await findUniqueRemoteBranchName(tempDir, 'fresh-remote-branch', false);
    expect(name).toBe('fresh-remote-branch');
  });

  test('returns suffixed name when the remote branch exists', async () => {
    await runGit(tempDir, ['checkout', '-b', 'remote-branch']);
    await fs.writeFile(path.join(tempDir, 'file.txt'), 'content');
    await runGit(tempDir, ['add', '.']);
    await runGit(tempDir, ['commit', '-m', 'commit']);
    await runGit(tempDir, ['push', '-u', 'origin', 'remote-branch']);
    await runGit(tempDir, ['checkout', 'main']);
    await runGit(tempDir, ['branch', '-D', 'remote-branch']);
    await runGit(tempDir, ['fetch', 'origin']);

    const name = await findUniqueRemoteBranchName(tempDir, 'remote-branch', false);
    expect(name).toBe('remote-branch-2');
  });
});
