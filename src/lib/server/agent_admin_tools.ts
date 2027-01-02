import type { Database } from 'bun:sqlite';
import type * as z from 'zod/v4';

import { getProjectDisplayName } from '$common/project_display.js';
import type { TimConfig } from '$tim/configSchema.js';
import type { ProtectedOperation } from '$tim/db/agent_approval.js';
import { resolveHostReference, type HostRow } from '$tim/db/host.js';
import { getManagedMachineByHostId } from '$tim/db/managed_machine.js';
import {
  getProjectById,
  getProjectByUuid,
  getProjectNameUsername,
  listProjects,
  type Project,
} from '$tim/db/project.js';
import type {
  addHostArgumentsSchema,
  createProjectArgumentsSchema,
  updateProjectArgumentsSchema,
} from '$tim/executors/shared/session_management_tools.js';
import type { ProjectSourceInput } from '$tim/projects/create_project.js';
import { getProjectAgentSettings } from '$tim/project_agent/load.js';

import type { ApprovalAction } from './agent_approvals.js';
import {
  addRunnerHost,
  removeRunnerHost,
  requireRunnerHost,
  revokeRunnerHost,
} from './host_admin.js';
import { listHostViews } from './hosts.js';
import {
  adoptDiscoveredProject,
  changeProjectArchived,
  changeProjectMetadata,
  createProjectFromRequest,
  removeProject,
  summarizeProjectDeletion,
} from './project_admin.js';
import type { ProjectHostSetupDeps } from './project_host_setup.js';
import type { RunnerHub } from './runner_hub.js';
import { projectLabel, resolveProjectReference } from './session_tool_targets.js';

/**
 * The project and host tools of the overseer, and the actions of their approval cards. The caller
 * of this class must verify that the request comes from the overseer.
 */

export interface AgentAdminDeps {
  db: Database;
  config: TimConfig;
  hostSetup: ProjectHostSetupDeps;
  /** Tell the web clients that a host changed. */
  onHostChanged(hostId: string): void;
}

export class AgentAdminTools {
  constructor(private readonly deps: AgentAdminDeps) {}

  listProjects(): string {
    const lines = listProjects(this.deps.db).map((project) => this.formatProject(project));
    return lines.length === 0 ? 'There are no projects.' : lines.join('\n');
  }

  async createProject(args: z.infer<typeof createProjectArgumentsSchema>): Promise<string> {
    const { db, config, hostSetup } = this.deps;
    const source = toProjectSource(args);
    const host = args.host ? resolveHostReference(db, args.host) : null;
    if (args.hostPolicy && !host) {
      throw new Error('Give `hostPolicy` only together with `host`.');
    }
    const { project, action } = await createProjectFromRequest(db, config, hostSetup, {
      source,
      hostId: host?.host_id,
      name: args.name,
      description: args.description || undefined,
      projectAgent: args.projectAgent,
      hostPolicy:
        !args.hostPolicy || !host
          ? undefined
          : args.hostPolicy === 'any'
            ? { mode: 'any' }
            : { mode: args.hostPolicy, hostId: host.host_id },
    });
    const done = { create: 'created', adopt: 'adopted', convert: 'converted' }[action];
    return `The project was ${done}.\n${this.formatProject(project)}`;
  }

  async updateProject(args: z.infer<typeof updateProjectArgumentsSchema>): Promise<string> {
    const { db, config } = this.deps;
    const { id } = resolveAdminProject(db, args.project);
    const { name, description, archived, adopt } = args;
    if (name === undefined && description === undefined && archived === undefined && !adopt) {
      throw new Error('Give at least one change.');
    }
    // Adoption also sets the name. It goes first, so that its refusal writes nothing.
    if (adopt) await adoptDiscoveredProject(db, config, id, name);
    const newName = adopt ? undefined : name;
    if (newName !== undefined || description !== undefined) {
      await changeProjectMetadata(db, config, id, { name: newName, description });
    }
    if (archived !== undefined) await changeProjectArchived(db, config, id, archived);
    return `The project was updated.\n${this.formatProject(getProjectById(db, id)!)}`;
  }

  listHosts(): string {
    const { db, hostSetup } = this.deps;
    const hosts = listHostViews(db, (hostId) => hostSetup.hub?.isOnline(hostId) ?? false);
    if (hosts.length === 0) return 'There are no hosts.';
    return hosts
      .map((host) => {
        const notes = [
          host.managed ? 'managed machine' : '',
          host.ephemeral ? 'ephemeral' : '',
        ].filter(Boolean);
        return `- ${host.name} (ID: ${host.hostId}, ${[host.kind, ...notes].join(', ')}): ${host.state}`;
      })
      .join('\n');
  }

  /** The result never has the token, because it goes into the transcript of the model. */
  addHost(args: z.infer<typeof addHostArgumentsSchema>): string {
    const { host } = addRunnerHost(this.deps.db, args);
    this.deps.onHostChanged(host.host_id);
    return [
      'The host was registered.',
      `Host ID: ${host.host_id}`,
      `Name: ${host.name}`,
      'The enrollment token is secret, so it is not in this result. Tell the user to open the Hosts page of the web interface, and to select "New token" on this host. The page shows the token and the command for the runner machine one time.',
    ].join('\n');
  }

  private formatProject(project: Project): string {
    const { db } = this.deps;
    const displayName = getProjectDisplayName(project, getProjectNameUsername());
    const agent = getProjectAgentSettings(db, project.id).enabled ? 'enabled' : 'disabled';
    return [
      `- ${displayName} (ID: ${project.id}, UUID: ${project.uuid})`,
      `  Repository ID: ${project.repository_id}`,
      `  Origin: ${project.origin ?? 'unknown'}, ${project.archived_at ? 'archived' : 'not archived'}, project agent ${agent}`,
      ...(project.description ? [`  Description: ${project.description}`] : []),
    ].join('\n');
  }
}

function toProjectSource(args: z.infer<typeof createProjectArgumentsSchema>): ProjectSourceInput {
  if (args.source === 'git-url') {
    if (!args.url) throw new Error('Give `url` for a git-url source.');
    return { source: 'git-url', url: args.url, directory: args.directory };
  }
  if (!args.path) throw new Error(`Give \`path\` for a ${args.source} source.`);
  return args.source === 'local'
    ? { source: 'local', path: args.path }
    : { source: 'directory', path: args.path, create: args.create };
}

/**
 * The one project of a reference. A UUID is exact. A reference that names more than one project,
 * for example by the ID of one and the name of another, is refused.
 */
export function resolveAdminProject(db: Database, reference: string): Project {
  const byUuid = getProjectByUuid(db, reference);
  if (byUuid) return byUuid;

  const lower = reference.toLowerCase();
  const username = getProjectNameUsername();
  const matches = listProjects(db).filter(
    (project) =>
      String(project.id) === reference ||
      project.repository_id === reference ||
      project.name?.toLowerCase() === lower ||
      getProjectDisplayName(project, username).toLowerCase() === lower
  );
  if (matches.length > 1) {
    throw new Error(
      [
        `"${reference}" matches more than one project. Give the UUID of one of them:`,
        ...matches.map(
          (project) =>
            `- ${projectLabel(project)} (ID: ${project.id}, UUID: ${project.uuid}, repository ID: ${project.repository_id})`
        ),
      ].join('\n')
    );
  }
  // For no match, this throws with the list of the possible projects.
  return matches[0] ?? resolveProjectReference(db, reference);
}

/** The payload of the operation `delete_project`. */
export interface ProjectDeletion {
  projectUuid: string;
}

/** The payload of the operations `revoke_host` and `remove_host`. */
export interface HostChange {
  hostId: string;
}

const COUNT_LABELS = {
  plans: 'Plans',
  tasks: 'Tasks',
  workspaces: 'Workspaces',
  permissions: 'Permissions',
  reviews: 'Reviews',
  prStatuses: 'PR statuses',
  settings: 'Settings',
  scheduledTasks: 'Scheduled tasks',
  jobs: 'Jobs',
  inboxItems: 'Inbox items',
  proofRuns: 'Proof runs',
  correctionRuns: 'Correction runs',
  otherRecords: 'Other records',
} as const;

function createProjectDeleteAction(
  db: Database,
  config: TimConfig
): ApprovalAction<ProjectDeletion> {
  const requireByUuid = (uuid: string): Project => {
    const project = getProjectByUuid(db, uuid);
    if (!project) throw new Error('The project does not exist any more.');
    return project;
  };
  return {
    resolve: async ({ projectUuid }) => {
      const project = requireByUuid(projectUuid);
      const summary = summarizeProjectDeletion(db, project.id);
      return [
        {
          projectId: project.id,
          title: projectLabel(project),
          details: [
            { label: 'Repository ID', value: project.repository_id },
            { label: 'UUID', value: project.uuid },
            ...Object.entries(COUNT_LABELS).map(([key, label]) => ({
              label,
              value: String(summary[key as keyof typeof COUNT_LABELS]),
            })),
            { label: 'Files on disk', value: 'kept' },
          ],
        },
      ];
    },
    execute: async ({ projectUuid }) => {
      const project = requireByUuid(projectUuid);
      await removeProject(db, config, project.id);
      return {
        success: true,
        text: `Project ${projectLabel(project)} was deleted. Its files on disk were kept.`,
      };
    },
  };
}

function createHostAction(
  db: Database,
  hub: RunnerHub | null,
  operation: 'revoke_host' | 'remove_host',
  onHostChanged: (hostId: string) => void
): ApprovalAction<HostChange> {
  const revoke = operation === 'revoke_host';
  const requireTargetHost = (hostId: string): HostRow => {
    const host = requireRunnerHost(db, hostId);
    if (revoke && host.revoked_at)
      throw new Error(`The token of host ${host.name} is revoked already.`);
    const machine = getManagedMachineByHostId(db, hostId);
    if (!revoke && machine && machine.phase !== 'destroyed') {
      throw new Error(
        `Host ${host.name} belongs to a managed machine that is not destroyed, so it cannot be removed. Revoke its token instead.`
      );
    }
    return host;
  };
  return {
    resolve: async ({ hostId }) => {
      const host = requireTargetHost(hostId);
      return [
        {
          projectId: null,
          title: host.name,
          details: [
            { label: 'Host ID', value: host.host_id },
            { label: 'Registered', value: host.created_at },
            { label: 'Token revoked', value: host.revoked_at ? 'yes' : 'no' },
          ],
        },
      ];
    },
    execute: async ({ hostId }) => {
      const host = requireTargetHost(hostId);
      (revoke ? revokeRunnerHost : removeRunnerHost)(db, hub, hostId);
      onHostChanged(hostId);
      return {
        success: true,
        text: revoke
          ? `The token of host ${host.name} (${hostId}) was revoked.`
          : `Host ${host.name} (${hostId}) was removed.`,
      };
    },
  };
}

export function createAdminApprovalActions(
  db: Database,
  config: TimConfig,
  hub: RunnerHub | null,
  onHostChanged: (hostId: string) => void
): Partial<Record<ProtectedOperation, ApprovalAction<any>>> {
  return {
    delete_project: createProjectDeleteAction(db, config),
    revoke_host: createHostAction(db, hub, 'revoke_host', onHostChanged),
    remove_host: createHostAction(db, hub, 'remove_host', onHostChanged),
  };
}
