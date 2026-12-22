// Makes the plan data in the local database of a remote host equal to the data of the tim server:
// all data in a refresh, or the data that one write changed.
//
// The local database is only a copy, so the server data always replaces the local plan data.
// Machine-local data stays: workspaces, locks, local paths, base commits, and review notes.
//
// This module writes nothing to a stream. The caller shows the results.

import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';

import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { realpathWorkspacePath } from '../assignments/workspace_path.js';
import { getPlanByUuid, getPlansNotInSet } from '../db/plan.js';
import {
  addPlanCopyProject,
  clearPlanCopyVersion,
  deletePlanCopyProject,
  getPlanCopyProject,
  getPlanCopyTokens,
  hasPlanCopyToken,
  increasePlanCopyGeneration,
  listPlanCopyProjects,
  setPlanCopyRefreshed,
  setPlanCopyToken,
  type PlanCopyProject,
} from '../db/plan_copy.js';
import {
  getProject,
  getProjectById,
  getProjectByUuid,
  listProjects,
  type Project,
} from '../db/project.js';
import { isLocalRepositoryId, localRepositoryIdForUuid } from '../db/project_location.js';
import { getProjectSettings, getProjectSettingWithMetadata } from '../db/project_settings.js';
import { SQL_NOW_ISO_UTC } from '../db/sql_utils.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import {
  findWorkspacesByProjectId,
  getPrimaryWorkspacePath,
  getWorkspaceByPath,
  listAllWorkspaces,
  recordWorkspace,
} from '../db/workspace.js';
import { planKey } from '../sync/entity_keys.js';
import { mergeSnapshot, type PlanSnapshot, type ProjectSnapshot } from '../sync/snapshots.js';
import {
  MAX_PLAN_SNAPSHOTS,
  type ManifestProject,
  type PlanManifestResponse,
  type PlanWriteResponse,
  type TrackedProjectResult,
  type VersionedPlanSnapshot,
} from './api_schema.js';
import type { PlanServerClient, PlanServerRequestOptions } from './client.js';
import { getPlanServer } from './mode.js';

/** How many times the refresh of a project starts again after a merge of a different process. */
const MAX_RESTARTS = 3;

/** Use the UUID for a project with a `local__` repository ID. */
export type PlanProjectReference = { projectUuid: string } | { repositoryId: string };

export interface RefreshPlanDataOptions extends PlanServerRequestOptions {
  /** The project of this directory is tracked. */
  cwd?: string;
  /** Ignore the stored versions, and get all plans of the tracked projects again. */
  full?: boolean;
  /** Refresh only these projects. They do not have to be in the local database. */
  projects?: PlanProjectReference[];
  /**
   * The time limit of each manifest request. The default is `timeoutMs`. The manifest is small, so
   * a short limit finds a server that does not answer. The first copy of a project needs more time.
   */
  manifestTimeoutMs?: number;
}

/**
 * - `updated`: the copy is equal to the server data, and the refresh wrote something.
 * - `unchanged`: the server has no changes since the last refresh.
 * - `partial`: other processes changed the copy during each attempt. The next refresh completes it.
 * - `missing`: the server does not have the project. Its local plan data was removed.
 */
export type ProjectRefreshState = 'updated' | 'unchanged' | 'partial' | 'missing';

export interface ProjectRefreshResult {
  /** Null when only the repository ID is known. */
  projectUuid: string | null;
  /** Null when only the UUID is known. */
  repositoryId: string | null;
  /** For a missing project, the name before the refresh. */
  name: string | null;
  state: ProjectRefreshState;
  storedPlans: number;
  deletedPlans: number;
}

/** The refresh stopped after it stored a part of the data. The next refresh continues. */
export class PlanRefreshInterruptedError extends Error {
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`The copy of the plan data is not complete. ${reason}`, { cause });
    this.name = 'PlanRefreshInterruptedError';
  }
}

export async function refreshPlanData(
  db: Database,
  options: RefreshPlanDataOptions = {}
): Promise<ProjectRefreshResult[]> {
  const server = getPlanServer(db);
  if (!server) throw new Error('The database has no plan server, so it cannot be refreshed.');
  const refresh = new PlanDataRefresh(db, server, options);
  try {
    return await refresh.run();
  } catch (err) {
    throw refresh.storedData ? new PlanRefreshInterruptedError(err) : err;
  }
}

type ServerProject = ProjectSnapshot['project'];
type CopyStates = Map<string, PlanCopyProject>;

interface TrackedProject {
  ref: PlanProjectReference;
  /** The local row before the request, if there is one. */
  local: Project | null;
}

interface MissingProject {
  status: 'missing';
  tracked: TrackedProject;
  deletedPlans: number;
}

interface FoundProject {
  status: 'found';
  result: Exclude<TrackedProjectResult, { status: 'missing' }>;
  project: ServerProject;
  /** The generation before the manifest request. */
  generation: number;
}

function refKey(ref: PlanProjectReference): string {
  return 'projectUuid' in ref ? `uuid:${ref.projectUuid}` : `repository:${ref.repositoryId}`;
}

function refForLocalProject(project: Project, states: CopyStates): PlanProjectReference {
  // Before the first refresh, the local UUID can be different from the server UUID. But a
  // `local__` ID is valid only on one machine, so never send it.
  return states.has(project.uuid) || isLocalRepositoryId(project.repository_id)
    ? { projectUuid: project.uuid }
    : { repositoryId: project.repository_id };
}

interface DirectoryProject {
  local: Project | null;
  /** Null for a project without a Git remote. Such a project always has a local row. */
  repositoryId: string | null;
}

/** Finds the project of a directory. Returns null for a directory without a project. */
async function findDirectoryProject(db: Database, cwd: string): Promise<DirectoryProject | null> {
  const identity = await getRepositoryIdentity({ cwd, db });
  if (identity.source === 'local') {
    return { local: getProjectById(db, identity.projectId), repositoryId: null };
  }
  if (identity.source === 'remote') {
    const { repositoryId } = identity;
    return { local: getProject(db, repositoryId), repositoryId };
  }
  return null;
}

/**
 * The time of the last complete refresh of the project of a directory. Null when its first copy is
 * not complete. For a directory whose project is not in the copy, this is the newest time of all
 * projects.
 */
export async function getLastRefreshTime(db: Database, cwd: string): Promise<string | null> {
  const project = (await findDirectoryProject(db, cwd))?.local;
  const states = listPlanCopyProjects(db);
  const state = project && states.get(project.uuid);
  if (state) return state.last_refreshed_at;
  const times = [...states.values()].flatMap((row) => row.last_refreshed_at ?? []);
  return times.sort().at(-1) ?? null;
}

/**
 * Finds the projects whose plan data this host copies. This only reads the database.
 * They are the project of `cwd`, the projects with a workspace, and the projects with a copy.
 */
async function selectTrackedProjects(
  db: Database,
  { cwd, projects }: Pick<RefreshPlanDataOptions, 'cwd' | 'projects'>
): Promise<TrackedProject[]> {
  const directoryProject =
    projects === undefined && cwd !== undefined ? await findDirectoryProject(db, cwd) : null;

  const states = listPlanCopyProjects(db);
  const tracked = new Map<string, TrackedProject>();
  const add = (local: Project | null, ref?: PlanProjectReference): void => {
    const usedRef = local ? refForLocalProject(local, states) : ref;
    if (usedRef) tracked.set(refKey(usedRef), { ref: usedRef, local });
  };

  if (projects) {
    for (const ref of projects) {
      const local =
        'projectUuid' in ref
          ? getProjectByUuid(db, ref.projectUuid)
          : getProject(db, ref.repositoryId);
      add(local, ref);
    }
    return [...tracked.values()];
  }

  if (directoryProject) {
    const { local, repositoryId } = directoryProject;
    add(local, repositoryId === null ? undefined : { repositoryId });
  }
  const workspaceProjectIds = new Set(listAllWorkspaces(db).map((row) => row.project_id));
  for (const project of listProjects(db)) {
    if (workspaceProjectIds.has(project.id) || states.has(project.uuid)) add(project);
  }
  return [...tracked.values()];
}

function isEqualProject(local: Project, server: ServerProject): boolean {
  // The snapshot can omit the metadata fields. The merge keeps the local value of such a field.
  const isEqual = (localValue: string | null, serverValue: string | null | undefined): boolean =>
    serverValue === undefined || localValue === serverValue;
  return (
    local.uuid === server.uuid &&
    local.repository_id === server.repositoryId &&
    local.remote_url === server.remoteUrl &&
    local.remote_label === server.remoteLabel &&
    // The merge keeps a higher local value.
    local.highest_plan_id >= server.highestPlanId &&
    isEqual(local.name, server.name) &&
    isEqual(local.description, server.description) &&
    isEqual(local.kind, server.kind) &&
    isEqual(local.origin, server.origin) &&
    isEqual(local.archived_at, server.archivedAt)
  );
}

/** The real path of each ready location whose directory exists on this host, by project UUID. */
function readLocationPaths(projects: ManifestProject[]): Map<string, string> {
  const paths = new Map<string, string>();
  for (const { project, location } of projects) {
    if (location?.state !== 'ready') continue;
    if (!fs.statSync(location.path, { throwIfNoEntry: false })?.isDirectory()) continue;
    paths.set(project.project.uuid, realpathWorkspacePath(location.path));
  }
  return paths;
}

/** Deletes plans with their references. The rows of their version tokens are deleted too. */
function deletePlans(db: Database, projectUuid: string, planUuids: string[]): void {
  const deletedAt = new Date().toISOString();
  for (const planUuid of planUuids) {
    mergeSnapshot(db, { type: 'plan_deleted', projectUuid, planUuid, deletedAt });
  }
}

/** Returns the number of deleted plans. */
function deletePlansNotInSet(db: Database, project: Project, planUuids: Set<string>): number {
  const plans = getPlansNotInSet(db, project.id, planUuids);
  deletePlans(
    db,
    project.uuid,
    plans.map(({ uuid }) => uuid)
  );
  return plans.length;
}

/**
 * Call this for plans that the server has, before the merges. With an old local tombstone, the
 * merge of a different plan would drop its reference to such a plan.
 */
function clearPlanTombstones(db: Database, planUuids: string[]): void {
  const clearTombstone = db.prepare(
    "DELETE FROM sync_tombstone WHERE entity_type = 'plan' AND entity_key = ?"
  );
  for (const uuid of planUuids) clearTombstone.run(planKey(uuid));
}

/**
 * A guard for a merge that runs although another process merged data after the request. That
 * process can have stored a newer plan, and an older snapshot must not replace it. A plan without
 * a token did not come from the server, so it is never newer.
 *
 * Do not use this guard when no other process merged data. A local change also increases the
 * revision. With the guard, such a change would stay forever, also after a full refresh.
 */
function hasNewerPlan(db: Database, { plan }: PlanSnapshot): boolean {
  const local = getPlanByUuid(db, plan.uuid);
  return local !== null && local.revision > plan.revision && hasPlanCopyToken(db, plan.uuid);
}

/** Merges plans and stores their version tokens. Returns the plans that it merged. */
function mergePlans(
  db: Database,
  projectUuid: string,
  plans: VersionedPlanSnapshot[],
  { keepNewer }: { keepNewer: boolean }
): VersionedPlanSnapshot[] {
  const merged = plans.filter(({ snapshot }) => !(keepNewer && hasNewerPlan(db, snapshot)));
  for (const { snapshot, version } of merged) {
    mergeSnapshot(db, snapshot);
    setPlanCopyToken(db, { planUuid: snapshot.plan.uuid, projectUuid, versionToken: version });
  }
  return merged;
}

function deleteSettingsNotInSet(db: Database, project: Project, settings: Set<string>): void {
  for (const setting of Object.keys(getProjectSettings(db, project.id))) {
    if (settings.has(setting)) continue;
    mergeSnapshot(db, {
      type: 'project_setting',
      projectUuid: project.uuid,
      setting,
      deleted: true,
    });
  }
}

/**
 * Removes the server data of a project that the server does not have. The row stays, because
 * workspaces and other machine-local records refer to it. Returns the number of deleted plans.
 */
function removeProjectPlanData(db: Database, project: Project): number {
  const deletedPlans = deletePlansNotInSet(db, project, new Set());
  deleteSettingsNotInSet(db, project, new Set());
  if (project.name !== null || project.origin !== 'discovered') {
    db.prepare(
      `UPDATE project SET name = NULL, origin = 'discovered', updated_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
    ).run(project.id);
  }
  deletePlanCopyProject(db, project.uuid);
  return deletedPlans;
}

/** Adds or moves the workspace rows, so that the directories of this host find their projects. */
function mergeLocations(db: Database, locationPaths: Map<string, string>): void {
  for (const [projectUuid, workspacePath] of locationPaths) {
    const project = getProjectByUuid(db, projectUuid);
    if (!project) continue;
    const workspace = getWorkspaceByPath(db, workspacePath);
    if (!workspace) {
      const hasPrimary = getPrimaryWorkspacePath(db, project.id) !== null;
      recordWorkspace(db, {
        projectId: project.id,
        workspacePath,
        workspaceType: hasPrimary ? 'standard' : 'primary',
      });
    } else if (workspace.project_id !== project.id) {
      // Two server projects can have the same location. Then the row stays, or it would move at
      // each refresh.
      const owner = getProjectById(db, workspace.project_id);
      if (owner && locationPaths.get(owner.uuid) === workspacePath) continue;
      recordWorkspace(db, { projectId: project.id, workspacePath });
    }
  }
}

class PlanDataRefresh {
  /** True after a transaction changed the local database. */
  storedData = false;

  constructor(
    private readonly db: Database,
    private readonly server: PlanServerClient,
    private readonly options: RefreshPlanDataOptions
  ) {}

  async run(): Promise<ProjectRefreshResult[]> {
    const { db, options } = this;
    const firstTracked = await selectTrackedProjects(db, options);
    const passes = await this.getAndMergeManifest(firstTracked, options.projects !== undefined);

    // The first response can add tracked projects: a location on this host adds a workspace, and
    // a project that was made again on the server has a new UUID.
    const requestedKeys = new Set(firstTracked.map(({ ref }) => refKey(ref)));
    const foundUuids = new Set(
      passes.flatMap((pass) => (pass.status === 'found' ? [pass.project.uuid] : []))
    );
    const newTracked = (await selectTrackedProjects(db, options)).filter(
      ({ ref, local }) => !requestedKeys.has(refKey(ref)) && !(local && foundUuids.has(local.uuid))
    );
    if (newTracked.length > 0) {
      passes.push(...(await this.getAndMergeManifest(newTracked, true)));
    }

    // Two references can be for the same project.
    const found = new Map<string, FoundProject>();
    const missing = new Map<string | number, MissingProject>();
    for (const pass of passes) {
      if (pass.status === 'found') {
        found.set(pass.project.uuid, pass);
        continue;
      }
      const key = pass.tracked.local?.id ?? refKey(pass.tracked.ref);
      if (!missing.has(key)) missing.set(key, pass);
    }
    for (const projectUuid of found.keys()) {
      const local = getProjectByUuid(db, projectUuid);
      if (local) missing.delete(local.id);
    }

    const results: ProjectRefreshResult[] = [];
    for (const pass of found.values()) results.push(await this.refreshProject(pass));
    for (const pass of missing.values()) results.push(this.missingResult(pass));
    return results;
  }

  /** Runs `write` in one immediate transaction, so that no other process writes between its reads. */
  private transaction<T>(write: () => T): T {
    const countChanges = (): number =>
      (this.db.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
    const before = countChanges();
    const result = this.db.transaction(write).immediate();
    if (countChanges() > before) this.storedData = true;
    return result;
  }

  /**
   * Gets a manifest, and merges the metadata and the locations of its projects. Returns one entry
   * for each tracked project. With `onlyTracked`, local projects that are not in the manifest and
   * not in `tracked` stay as they are.
   */
  private async getAndMergeManifest(
    tracked: TrackedProject[],
    onlyTracked: boolean
  ): Promise<Array<FoundProject | MissingProject>> {
    // Read the generations before the request, to find a merge of another process after it.
    const states = listPlanCopyProjects(this.db);
    const manifest = await this.server.getManifest(
      {
        trackedProjects: tracked.map(({ ref }) => ({
          ...ref,
          knownVersion:
            'projectUuid' in ref && !this.options.full
              ? (states.get(ref.projectUuid)?.version ?? null)
              : null,
        })),
      },
      { ...this.options, timeoutMs: this.options.manifestTimeoutMs ?? this.options.timeoutMs }
    );
    const locationPaths = readLocationPaths(manifest.projects);
    const deletedPlans = this.transaction(() => {
      const deleted = this.mergeProjects(manifest, tracked, states, onlyTracked);
      mergeLocations(this.db, locationPaths);
      // From now on, an interrupted first copy is different from a project that is not on the server.
      for (const result of manifest.trackedProjects) {
        if (result.status !== 'missing') addPlanCopyProject(this.db, result.projectUuid);
      }
      return deleted;
    });

    const projects = new Map(
      manifest.projects.map(({ project }) => [project.project.uuid, project])
    );
    return tracked.map((entry, index): FoundProject | MissingProject => {
      const result = manifest.trackedProjects[index];
      if (!result || result.status === 'missing') {
        return {
          status: 'missing',
          tracked: entry,
          deletedPlans: (entry.local && deletedPlans.get(entry.local.id)) ?? 0,
        };
      }
      const project = projects.get(result.projectUuid)?.project;
      if (!project) {
        throw new Error(
          `The answer of the server has no metadata of project ${result.projectUuid}`
        );
      }
      return {
        status: 'found',
        result,
        project,
        generation: states.get(result.projectUuid)?.generation ?? 0,
      };
    });
  }

  /**
   * Makes the local projects equal to the projects of the manifest. Call this in a transaction.
   * Returns the number of deleted plans of each local project that the server does not have.
   */
  private mergeProjects(
    manifest: PlanManifestResponse,
    tracked: TrackedProject[],
    states: CopyStates,
    onlyTracked: boolean
  ): Map<number, number> {
    const { db } = this;
    const locals = listProjects(db);
    const byUuid = new Map(locals.map((project) => [project.uuid, project]));
    const byRepositoryId = new Map(locals.map((project) => [project.repository_id, project]));
    const serverProjects = manifest.projects.map(({ project }) => project.project);
    // Another process stored the project after the request, so the manifest can be older.
    const changedSinceRequest = ({ uuid }: Project): boolean =>
      getPlanCopyProject(db, uuid).generation !== (states.get(uuid)?.generation ?? 0);

    // Match all projects before the first write, because names and repository IDs can be exchanged.
    const serverByLocalId = new Map<number, ServerProject>();
    for (const server of serverProjects) {
      const local = byUuid.get(server.uuid);
      if (local) serverByLocalId.set(local.id, server);
    }
    const merges: Array<{ server: ServerProject; local: Project | undefined }> = [];
    /** Rows with the repository ID of a server project that has a different row with its UUID. */
    const displaced = new Map<number, { row: Project; owner: Project }>();
    for (const server of serverProjects) {
      const sameUuid = byUuid.get(server.uuid);
      let sameRepository = byRepositoryId.get(server.repositoryId);
      if (sameRepository && serverByLocalId.has(sameRepository.id)) sameRepository = undefined;
      if (sameUuid) {
        if (sameRepository) {
          displaced.set(sameRepository.id, { row: sameRepository, owner: sameUuid });
        }
        merges.push({ server, local: sameUuid });
      } else if (!sameRepository || !changedSinceRequest(sameRepository)) {
        if (sameRepository) serverByLocalId.set(sameRepository.id, server);
        merges.push({ server, local: sameRepository });
      }
      // Otherwise another process gave the row a newer UUID. The next manifest has it too.
    }

    const missingIds = new Set(
      tracked.flatMap(({ local }, index) =>
        local && manifest.trackedProjects[index]?.status === 'missing' ? [local.id] : []
      )
    );
    const notOnServer = locals.filter(
      (local) =>
        !serverByLocalId.has(local.id) &&
        (!onlyTracked || missingIds.has(local.id) || displaced.has(local.id)) &&
        !changedSinceRequest(local)
    );

    for (const { row, owner } of displaced.values()) {
      for (const workspace of findWorkspacesByProjectId(db, row.id)) {
        recordWorkspace(db, { projectId: owner.id, workspacePath: workspace.workspace_path });
      }
      this.setRepositoryId(row, localRepositoryIdForUuid(row.uuid));
    }
    const deletedPlans = new Map(
      notOnServer.map((project) => [project.id, removeProjectPlanData(db, project)])
    );

    // Names and repository IDs are unique. Remove the values that change before the merges, so
    // that no merge finds its new value in a different row.
    const serverNames = new Set(merges.map(({ server }) => server.name?.toLowerCase()));
    const clearName = db.prepare('UPDATE project SET name = NULL WHERE id = ?');
    for (const local of locals) {
      if (local.name === null) continue;
      const server = serverByLocalId.get(local.id);
      const changes = server
        ? server.name !== undefined && server.name !== local.name
        : serverNames.has(local.name.toLowerCase());
      if (changes) clearName.run(local.id);
    }
    for (const { server, local } of merges) {
      if (local && local.repository_id !== server.repositoryId) {
        this.setRepositoryId(local, `moving__${local.uuid}`);
      }
    }

    for (const { server, local } of merges) {
      if (local && isEqualProject(local, server)) continue;
      if (local && local.uuid !== server.uuid) deletePlanCopyProject(db, local.uuid);
      mergeSnapshot(db, { type: 'project', project: server });
    }
    return deletedPlans;
  }

  private setRepositoryId(project: Project, repositoryId: string): void {
    this.db
      .prepare('UPDATE project SET repository_id = ? WHERE id = ?')
      .run(repositoryId, project.id);
  }

  /** Makes the plans and settings of one project equal to the server data. */
  private async refreshProject(first: FoundProject): Promise<ProjectRefreshResult> {
    const { db } = this;
    const projectUuid = first.project.uuid;
    /** The version tokens of the plans that this run stored. */
    const stored = new Map<string, string>();
    let pass = first;
    for (let restarts = 0; ; restarts += 1) {
      const isLastPass = restarts > MAX_RESTARTS;
      const merged = await this.mergeProjectData(pass, stored, isLastPass);
      if (merged) {
        return {
          projectUuid,
          repositoryId: pass.project.repositoryId,
          name: pass.project.name ?? null,
          state: merged.state === 'unchanged' && stored.size > 0 ? 'updated' : merged.state,
          storedPlans: stored.size,
          deletedPlans: merged.deletedPlans,
        };
      }

      const tracked = { ref: { projectUuid }, local: getProjectByUuid(db, projectUuid) };
      const [next] = await this.getAndMergeManifest([tracked], true);
      if (next.status === 'missing') return this.missingResult(next);
      pass = next;
    }
  }

  private missingResult({ tracked, deletedPlans }: MissingProject): ProjectRefreshResult {
    const { ref, local } = tracked;
    return {
      projectUuid: local?.uuid ?? ('projectUuid' in ref ? ref.projectUuid : null),
      repositoryId: local?.repository_id ?? ('repositoryId' in ref ? ref.repositoryId : null),
      name: local?.name ?? null,
      state: 'missing',
      storedPlans: 0,
      deletedPlans,
    };
  }

  /**
   * Merges the plans and settings of one manifest result. Returns null, and stops, when another
   * process merged data of the project after the manifest request. Then the plan list can be too
   * old, and it could remove a new plan.
   *
   * The last pass does not do this check, so that a busy project cannot block a refresh. It
   * deletes nothing, does not replace newer data, and stores no project version. Thus the next
   * refresh gets the list again and completes the work.
   */
  private async mergeProjectData(
    { result, generation, project: { uuid: projectUuid } }: FoundProject,
    stored: Map<string, string>,
    isLastPass: boolean
  ): Promise<{ state: ProjectRefreshState; deletedPlans: number } | null> {
    const { db } = this;
    if (result.status === 'unchanged') {
      setPlanCopyRefreshed(db, projectUuid);
      return { state: 'unchanged', deletedPlans: 0 };
    }

    /** The return value of a pass that is not complete. */
    const stopped = isLastPass ? { state: 'partial' as const, deletedPlans: 0 } : null;
    let expectedGeneration = generation;
    let clearedTombstones = false;
    /** Returns false, and writes nothing, when the pass must stop. */
    const commit = (write: (project: Project) => void): boolean =>
      this.transaction(() => {
        const project = getProjectByUuid(db, projectUuid);
        const current = getPlanCopyProject(db, projectUuid).generation;
        if (!project || (!isLastPass && current !== expectedGeneration)) return false;
        expectedGeneration = increasePlanCopyGeneration(db, projectUuid);
        if (!clearedTombstones) {
          clearPlanTombstones(
            db,
            result.plans.map(({ uuid }) => uuid)
          );
          clearedTombstones = true;
        }
        write(project);
        return true;
      });

    const tokens = getPlanCopyTokens(db, projectUuid);
    const neededPlans = result.plans.filter(
      ({ uuid, version }) =>
        tokens.get(uuid) !== version || (this.options.full && stored.get(uuid) !== version)
    );
    for (let start = 0; start < neededPlans.length; start += MAX_PLAN_SNAPSHOTS) {
      const group = neededPlans.slice(start, start + MAX_PLAN_SNAPSHOTS);
      // The server deleted the `missingPlanUuids` after it made the list. Its project version is
      // thus new, and the next refresh deletes these plans here.
      const { plans } = await this.server.getSnapshots(
        { projectUuid, planUuids: group.map(({ uuid }) => uuid) },
        this.options
      );
      const merged = commit(() => {
        // Only the last pass does not check the generation.
        const mergedPlans = mergePlans(db, projectUuid, plans, { keepNewer: isLastPass });
        for (const { snapshot, version } of mergedPlans) stored.set(snapshot.plan.uuid, version);
      });
      if (!merged) return stopped;
    }

    let deletedPlans = 0;
    const completed = commit((project) => {
      for (const setting of result.settings) {
        if (isLastPass) {
          const local = getProjectSettingWithMetadata(db, project.id, setting.setting);
          if (local && local.revision > setting.revision) continue;
        }
        mergeSnapshot(db, setting);
      }
      if (isLastPass) {
        // The version of another process can be stored now. Clear it, or the next refresh could
        // find no change.
        setPlanCopyRefreshed(db, projectUuid, null);
        return;
      }
      deleteSettingsNotInSet(db, project, new Set(result.settings.map(({ setting }) => setting)));
      deletedPlans = deletePlansNotInSet(
        db,
        project,
        new Set(result.plans.map(({ uuid }) => uuid))
      );
      setPlanCopyRefreshed(db, projectUuid, result.version);
    });
    if (!completed || isLastPass) return stopped;
    return { state: 'updated', deletedPlans };
  }
}

/**
 * Puts the response of a plan write in the copy. `expectedGeneration` is the generation of the
 * project before the first request of the write.
 *
 * A response that arrives late can put an older state in the copy, for example a plan that another
 * process just deleted. The next refresh corrects this, because the project version is cleared.
 */
export async function mergePlanWriteResponse(
  db: Database,
  response: PlanWriteResponse,
  expectedGeneration: number
): Promise<void> {
  const { project, plans, deletedPlanUuids, settings } = response;
  const projectUuid = project.project.uuid;
  const merge = db.transaction(() => {
    const local = getProjectByUuid(db, projectUuid);
    if (!local || !isEqualProject(local, project.project)) mergeSnapshot(db, project);
    for (const setting of settings) mergeSnapshot(db, setting);

    clearPlanTombstones(
      db,
      plans.map(({ snapshot }) => snapshot.plan.uuid)
    );
    // Delete first, so that the plans do not get a reference to a deleted plan.
    deletePlans(db, projectUuid, deletedPlanUuids);
    const { generation } = getPlanCopyProject(db, projectUuid);
    mergePlans(db, projectUuid, plans, { keepNewer: generation !== expectedGeneration });

    increasePlanCopyGeneration(db, projectUuid);
    clearPlanCopyVersion(db, projectUuid);
  });
  try {
    await retryOnSqliteBusy(() => merge.immediate(), { label: 'merge of a plan write' });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `The server saved the change, but the local copy was not updated: ${reason.replace(/\.$/, '')}. Do not do the change again. Run \`tim runner refresh\` to update the copy.`,
      { cause: err }
    );
  }
}
