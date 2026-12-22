import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { getRepositoryIdentity } from './assignments/workspace_identifier.js';
import { closeDatabaseForTesting, getDatabase } from './db/database.js';
import { getProject } from './db/project.js';
import { recordWorkspace } from './db/workspace.js';
import { materializePlan } from './plan_materialize.js';
import type { PlanSchema, PlanSchemaInput } from './planSchema.js';
import { resolvePlanByNumericId, writePlanToDb } from './plans.js';

export const PLAN_DETAILS = [
  'First paragraph of the plan.',
  'Second paragraph of the plan.',
  'Third paragraph of the plan.',
].join('\n\n');

/**
 * A primary repository and a separate workspace of the same project, with a real remote and a real
 * database. Use it to test commands that give a plan file to a coding agent.
 */
export class PlanRunFixture {
  private constructor(
    readonly tempDir: string,
    readonly repoRoot: string,
    readonly workspaceDir: string,
    private readonly originalEnv: Record<string, string | undefined>
  ) {}

  static readonly branch = 'plan-run-branch';

  static async create(): Promise<PlanRunFixture> {
    const tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-plan-run-')));
    const originalEnv = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    };
    closeDatabaseForTesting();
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');

    const remoteDir = path.join(tempDir, 'remote.git');
    const repoRoot = path.join(tempDir, 'repo');
    const workspaceDir = path.join(tempDir, 'workspace');
    await Bun.$`git init --bare -b main ${remoteDir}`.quiet();
    await Bun.$`git clone ${remoteDir} ${repoRoot}`.quiet();
    await configureGitUser(repoRoot);
    await fs.writeFile(path.join(repoRoot, 'code.txt'), 'original\n');
    await Bun.$`git checkout -B main && git add . && git commit -m init && git push -u origin main`
      .cwd(repoRoot)
      .quiet();
    await Bun.$`git clone ${remoteDir} ${workspaceDir}`.quiet();
    await configureGitUser(workspaceDir);
    await Bun.$`git checkout -b ${PlanRunFixture.branch}`.cwd(workspaceDir).quiet();

    return new PlanRunFixture(tempDir, repoRoot, workspaceDir, originalEnv);
  }

  async destroy(): Promise<void> {
    closeDatabaseForTesting();
    for (const [name, value] of Object.entries(this.originalEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    await fs.rm(this.tempDir, { recursive: true, force: true });
  }

  /** Creates the plan and registers the workspace, so that the commands run the workspace sync. */
  async createPlan(plan: PlanSchemaInput): Promise<void> {
    await writePlanToDb(
      { details: PLAN_DETAILS, ...plan, tasks: plan.tasks ?? [] },
      { cwdForIdentity: this.repoRoot }
    );
    const db = getDatabase();
    const { repositoryId } = await getRepositoryIdentity({ cwd: this.workspaceDir });
    const project = getProject(db, repositoryId);
    if (!project) {
      throw new Error('The workspace does not have the project of the plan');
    }
    recordWorkspace(db, {
      projectId: project.id,
      taskId: 'task-1',
      workspacePath: this.workspaceDir,
      branch: PlanRunFixture.branch,
    });
  }

  /** The result of `setupWorkspace()`, with the plan file as the real function writes it. */
  async setupWorkspaceResult(planId: number): Promise<{
    baseDir: string;
    planFile: string;
    workspaceTaskId: string;
    isNewWorkspace: boolean;
  }> {
    return {
      baseDir: this.workspaceDir,
      planFile: await materializePlan(planId, this.workspaceDir),
      workspaceTaskId: 'task-1',
      isNewWorkspace: false,
    };
  }

  async readPlan(planId: number): Promise<PlanSchema> {
    return (await resolvePlanByNumericId(planId, this.repoRoot)).plan;
  }

  /** Changes the plan in the database, as the web interface or a different process does. */
  async changePlanElsewhere(planId: number, change: (plan: PlanSchema) => void): Promise<void> {
    const plan = await this.readPlan(planId);
    change(plan);
    await writePlanToDb(plan, { cwdForIdentity: this.repoRoot });
  }

  /** The directories in the tim data directory that have a copy of a plan file. */
  async listUnsavedCopies(): Promise<string[]> {
    const parent = path.join(this.tempDir, 'data', 'tim', 'unsaved-plans');
    const names = await fs.readdir(parent).catch(() => []);
    return names.map((name) => path.join(parent, name));
  }
}

async function configureGitUser(repoDir: string): Promise<void> {
  await Bun.$`git config user.email test@example.com && git config user.name Test`
    .cwd(repoDir)
    .quiet();
}

/** Edits a file as a coding agent does. The text must be in the file. */
export async function replaceInFile(
  filePath: string,
  oldText: string,
  newText: string
): Promise<void> {
  const content = await fs.readFile(filePath, 'utf8');
  if (!content.includes(oldText)) {
    throw new Error(`Text not found in ${filePath}: ${oldText}`);
  }
  await fs.writeFile(filePath, content.replace(oldText, newText));
}
