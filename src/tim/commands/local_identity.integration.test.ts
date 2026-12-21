import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { log } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { listProjects, type Project } from '../db/project.js';
import { getPrimaryWorkspacePath } from '../db/workspace.js';
import { resolvePlanByNumericId } from '../plans.js';
import { handleAddCommand } from './add.js';
import { handleListCommand } from './list.js';

vi.mock('../../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logging.js')>();
  return { ...actual, log: vi.fn(), warn: vi.fn(), writeStdout: vi.fn() };
});

const command = { parent: { opts: () => ({}) } };

async function createNoRemoteRepository(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await $`git init -b main`.cwd(dir).quiet();
}

async function listOutput(): Promise<string> {
  vi.mocked(log).mockClear();
  await handleListCommand({}, command);
  return vi
    .mocked(log)
    .mock.calls.map((args) => args.join(' '))
    .join('\n');
}

describe('projects for repositories without a remote', () => {
  let tempRoot: string;
  let originalCwd: string;
  let originalXdgConfigHome: string | undefined;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-local-id-')));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'config');
    originalCwd = process.cwd();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.mocked(log).mockClear();
    clearAllTimCaches();
    closeDatabaseForTesting();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  test('tim add in a new repository creates one local__ project that later commands find', async () => {
    const repoDir = path.join(tempRoot, 'fresh-repo');
    await createNoRemoteRepository(repoDir);
    process.chdir(repoDir);

    await handleListCommand({}, command);
    expect(listProjects(getDatabase())).toHaveLength(0);

    await handleAddCommand(['First', 'Plan'], {}, command);

    const projects = listProjects(getDatabase());
    expect(projects).toHaveLength(1);
    const project = projects[0];
    expect(project.repository_id).toBe(`local__${project.uuid}`);
    expect(project.repository_id).not.toContain('fresh-repo');
    expect(project.kind).toBe('repository');
    expect(project.origin).toBe('created');
    expect(getPrimaryWorkspacePath(getDatabase(), project.id)).toBe(repoDir);

    const identity = await getRepositoryIdentity({ cwd: repoDir });
    expect(identity.source).toBe('local');
    expect(identity.repositoryId).toBe(project.repository_id);

    await handleAddCommand(['Second', 'Plan'], {}, command);
    expect(listProjects(getDatabase())).toHaveLength(1);

    const output = await listOutput();
    expect(output).toContain('First Plan');
    expect(output).toContain('Second Plan');
    expect((await resolvePlanByNumericId(2, repoDir)).plan.title).toBe('Second Plan');
  });

  test('two repositories with the same folder name get separate projects', async () => {
    const repoA = path.join(tempRoot, 'a', 'same-name');
    const repoB = path.join(tempRoot, 'b', 'same-name');
    await createNoRemoteRepository(repoA);
    await createNoRemoteRepository(repoB);

    process.chdir(repoA);
    await handleAddCommand(['Plan', 'In', 'A'], {}, command);
    clearAllTimCaches();
    process.chdir(repoB);
    await handleAddCommand(['Plan', 'In', 'B'], {}, command);

    const projects = listProjects(getDatabase());
    expect(projects).toHaveLength(2);
    for (const project of projects) {
      expect(project.repository_id).not.toContain('same-name');
    }
    const projectFor = (dir: string): Project | undefined =>
      projects.find((project) => getPrimaryWorkspacePath(getDatabase(), project.id) === dir);
    expect(projectFor(repoA)).toBeDefined();
    expect(projectFor(repoB)).toBeDefined();
    expect(projectFor(repoA)?.id).not.toBe(projectFor(repoB)?.id);

    const outputB = await listOutput();
    expect(outputB).toContain('Plan In B');
    expect(outputB).not.toContain('Plan In A');

    clearAllTimCaches();
    process.chdir(repoA);
    const outputA = await listOutput();
    expect(outputA).toContain('Plan In A');
    expect(outputA).not.toContain('Plan In B');
  });
});
