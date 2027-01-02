import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as z from 'zod/v4';

import type { RepositoryStorageMetadata } from '../external_storage_utils.js';
import type { WorkspaceInfo } from '../workspace/workspace_info.js';
import { setPermissions } from './permission.js';
import { getOrCreateProject, updateProject } from './project.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';
import type { WorkspaceType } from './workspace.js';
import { recordWorkspace, setWorkspaceIssues } from './workspace.js';

interface RepositoryImportData {
  /** Project data from the legacy `assignments.json` file. Plan assignments are not imported. */
  assignments?: LegacyAssignmentsFile;
  permissions?: SharedPermissionsFile;
  metadata?: RepositoryStorageMetadata;
}

const nonEmptyString = z
  .string()
  .min(1, { message: 'Value must not be empty' })
  .trim()
  .describe('Non-empty string value');

// The legacy assignments.json file also stores project data. tim no longer imports the plan
// assignments in it.
const legacyAssignmentsFileSchema = z
  .object({
    repositoryId: nonEmptyString,
    repositoryRemoteUrl: z.string().min(1).optional().nullable(),
    version: z.number().int().nonnegative(),
    highestPlanId: z.number().int().nonnegative().optional(),
  })
  .passthrough();

type LegacyAssignmentsFile = z.output<typeof legacyAssignmentsFileSchema>;

const sharedPermissionsFileSchema = z
  .object({
    repositoryId: nonEmptyString,
    version: z.number().int().nonnegative(),
    permissions: z.object({
      allow: z.array(z.string()).default([]),
      deny: z.array(z.string()).default([]),
    }),
    updatedAt: z.string().datetime().optional(),
  })
  .passthrough();

type SharedPermissionsFile = z.output<typeof sharedPermissionsFileSchema>;

function readJsonFile(filePath: string): unknown | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function parseAssignmentsFile(filePath: string): LegacyAssignmentsFile | undefined {
  const parsed = readJsonFile(filePath);
  if (!parsed) {
    return undefined;
  }

  const result = legacyAssignmentsFileSchema.safeParse(parsed);
  return result.success ? result.data : undefined;
}

function parsePermissionsFile(filePath: string): SharedPermissionsFile | undefined {
  const parsed = readJsonFile(filePath);
  if (!parsed) {
    return undefined;
  }

  const result = sharedPermissionsFileSchema.safeParse(parsed);
  return result.success ? result.data : undefined;
}

function parseWorkspacesFile(filePath: string): Record<string, WorkspaceInfo> {
  const parsed = readJsonFile(filePath);
  if (!parsed || typeof parsed !== 'object') {
    return {};
  }

  const result: Record<string, WorkspaceInfo> = {};
  for (const [workspacePath, workspaceValue] of Object.entries(parsed)) {
    if (isValidWorkspaceEntry(workspaceValue, workspacePath)) {
      result[workspacePath] = workspaceValue;
    }
  }

  return result;
}

function isValidWorkspaceEntry(entry: unknown, workspacePath: string): entry is WorkspaceInfo {
  if (!entry || typeof entry !== 'object') {
    return false;
  }

  const candidate = entry as Partial<WorkspaceInfo>;
  return (
    typeof candidate.taskId === 'string' &&
    candidate.taskId.length > 0 &&
    typeof candidate.workspacePath === 'string' &&
    candidate.workspacePath.length > 0 &&
    candidate.workspacePath === workspacePath &&
    typeof candidate.createdAt === 'string' &&
    candidate.createdAt.length > 0
  );
}

/** Map legacy isPrimary or current workspaceType from a JSON workspace entry. */
function resolveImportedWorkspaceType(
  workspace: WorkspaceInfo & { isPrimary?: boolean }
): WorkspaceType | undefined {
  if (workspace.workspaceType && workspace.workspaceType !== 'standard') {
    return workspace.workspaceType;
  }
  if ((workspace as unknown as Record<string, unknown>).isPrimary) {
    return 'primary';
  }
  return undefined;
}

function parseRepositoryMetadata(filePath: string): RepositoryStorageMetadata | undefined {
  const parsed = readJsonFile(filePath);
  if (!parsed || typeof parsed !== 'object') {
    return undefined;
  }

  const record = parsed as Partial<RepositoryStorageMetadata>;
  if (
    typeof record.repositoryName !== 'string' ||
    record.repositoryName.length === 0 ||
    typeof record.createdAt !== 'string' ||
    record.createdAt.length === 0 ||
    typeof record.updatedAt !== 'string' ||
    record.updatedAt.length === 0
  ) {
    return undefined;
  }
  if (
    (record.remoteLabel !== undefined && typeof record.remoteLabel !== 'string') ||
    (record.lastGitRoot !== undefined && typeof record.lastGitRoot !== 'string') ||
    (record.externalConfigPath !== undefined && typeof record.externalConfigPath !== 'string') ||
    (record.externalTasksDir !== undefined && typeof record.externalTasksDir !== 'string')
  ) {
    return undefined;
  }

  return {
    repositoryName: record.repositoryName,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    remoteLabel: record.remoteLabel,
    lastGitRoot: record.lastGitRoot,
    externalConfigPath: record.externalConfigPath,
    externalTasksDir: record.externalTasksDir,
  };
}

function getRepositoryIdsFromDirectory(root: string): string[] {
  if (!fs.existsSync(root)) {
    return [];
  }

  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function updateHighestPlanId(db: Database, projectId: number, highestPlanId: number): void {
  db.prepare(
    `
      UPDATE project
      SET
        highest_plan_id = max(highest_plan_id, ?),
        updated_at = ${SQL_NOW_ISO_UTC}
      WHERE id = ?
    `
  ).run(highestPlanId, projectId);
}

function collectRepositoryData(configRoot: string): {
  repositories: Map<string, RepositoryImportData>;
  workspacesByPath: Record<string, WorkspaceInfo>;
} {
  const repositories = new Map<string, RepositoryImportData>();

  const sharedRoot = path.join(configRoot, 'shared');
  for (const repositoryId of getRepositoryIdsFromDirectory(sharedRoot)) {
    const repositoryDir = path.join(sharedRoot, repositoryId);
    const assignments = parseAssignmentsFile(path.join(repositoryDir, 'assignments.json'));
    const permissions = parsePermissionsFile(path.join(repositoryDir, 'permissions.json'));

    if (!assignments && !permissions) {
      continue;
    }

    repositories.set(repositoryId, {
      assignments,
      permissions,
    });
  }

  const workspacesByPath = parseWorkspacesFile(path.join(configRoot, 'workspaces.json'));

  const repositoriesRoot = path.join(configRoot, 'repositories');
  for (const repositoryId of getRepositoryIdsFromDirectory(repositoriesRoot)) {
    const metadata = parseRepositoryMetadata(
      path.join(repositoriesRoot, repositoryId, 'metadata.json')
    );
    if (!metadata) {
      continue;
    }

    const existing = repositories.get(repositoryId) ?? {};
    repositories.set(repositoryId, { ...existing, metadata });
  }

  return { repositories, workspacesByPath };
}

export function shouldRunImport(db: Database): boolean {
  const row = db.prepare('SELECT import_completed FROM schema_version').get() as {
    import_completed: number;
  } | null;
  return row != null && row.import_completed === 0;
}

export function markImportCompleted(db: Database): void {
  db.prepare('UPDATE schema_version SET import_completed = 1').run();
}

export function importFromJsonFiles(db: Database, configRoot: string): void {
  const { repositories, workspacesByPath } = collectRepositoryData(configRoot);

  // Projects from the legacy JSON files were in real use, so they count as created.
  const importInTransaction = db.transaction((): void => {
    const projectIds = new Map<string, number>();

    for (const [workspacePath, workspace] of Object.entries(workspacesByPath)) {
      const repositoryId = workspace.repositoryId?.trim();
      if (!repositoryId) {
        continue;
      }

      const repositoryData = repositories.get(repositoryId);
      const project = getOrCreateProject(db, repositoryId, {
        origin: 'created',
        projectAgent: null,
        remoteUrl: repositoryData?.assignments?.repositoryRemoteUrl ?? null,
        lastGitRoot: repositoryData?.metadata?.lastGitRoot ?? null,
        externalConfigPath: repositoryData?.metadata?.externalConfigPath ?? null,
        externalTasksDir: repositoryData?.metadata?.externalTasksDir ?? null,
        remoteLabel: repositoryData?.metadata?.remoteLabel ?? null,
      });

      projectIds.set(repositoryId, project.id);

      const recordedWorkspace = recordWorkspace(db, {
        projectId: project.id,
        taskId: workspace.taskId || workspacePath,
        workspacePath,
        originalPlanFilePath: workspace.originalPlanFilePath,
        branch: workspace.branch,
        name: workspace.name,
        description: workspace.description,
        planId: workspace.planId ?? null,
        planTitle: workspace.planTitle,
        workspaceType: resolveImportedWorkspaceType(workspace),
      });

      if (workspace.issueUrls && workspace.issueUrls.length > 0) {
        setWorkspaceIssues(db, recordedWorkspace.id, workspace.issueUrls);
      }
    }

    for (const [repositoryId, repositoryData] of repositories.entries()) {
      const projectId =
        projectIds.get(repositoryId) ??
        getOrCreateProject(db, repositoryId, {
          origin: 'created',
          projectAgent: null,
          remoteUrl: repositoryData.assignments?.repositoryRemoteUrl ?? null,
          lastGitRoot: repositoryData.metadata?.lastGitRoot ?? null,
          externalConfigPath: repositoryData.metadata?.externalConfigPath ?? null,
          externalTasksDir: repositoryData.metadata?.externalTasksDir ?? null,
          remoteLabel: repositoryData.metadata?.remoteLabel ?? null,
        }).id;

      projectIds.set(repositoryId, projectId);

      if (repositoryData.metadata || repositoryData.assignments?.repositoryRemoteUrl) {
        updateProject(db, projectId, {
          remoteUrl: repositoryData.assignments?.repositoryRemoteUrl ?? null,
          lastGitRoot: repositoryData.metadata?.lastGitRoot ?? null,
          externalConfigPath: repositoryData.metadata?.externalConfigPath ?? null,
          externalTasksDir: repositoryData.metadata?.externalTasksDir ?? null,
          remoteLabel: repositoryData.metadata?.remoteLabel ?? null,
        });
      }

      if (repositoryData.permissions) {
        setPermissions(db, projectId, {
          allow: repositoryData.permissions.permissions.allow,
          deny: repositoryData.permissions.permissions.deny,
        });
      }

      if (typeof repositoryData.assignments?.highestPlanId === 'number') {
        updateHighestPlanId(db, projectId, repositoryData.assignments.highestPlanId);
      }
    }
  });

  importInTransaction.immediate();
}
