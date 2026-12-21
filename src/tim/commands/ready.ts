// Command handler for 'tim ready'
// Lists plans ready for work (pending/queued/in_progress with dependencies done)

import chalk from 'chalk';
import fs from 'node:fs';
import * as path from 'path';
import { table, type TableUserConfig } from 'table';

import { log } from '../../logging.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { getProject } from '../db/project.js';
import { getActivePlanWorkspaces } from '../db/workspace_lock.js';
import {
  formatTagsSummary,
  formatWorkspacePath,
  getCombinedTitleFromSummary,
} from '../display_utils.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import { loadPlansFromDb } from '../plans_db.js';
import { READY_PLAN_SORT_FIELDS, isReadyPlan, sortReadyPlans } from '../ready_plans.js';
import type { ReadyPlanSortField } from '../ready_plans.js';
import { getGitRoot } from '../../common/git.js';
import { getLegacyAwareSearchDir } from '../path_resolver.js';
import { findPlanFileOnDisk } from '../plans/find_plan_file.js';
import type { PlanSchema } from '../planSchema.js';
import type {
  GenerateModeRegistrationContext,
  ListReadyPlansArguments,
} from '../mcp/generate_mode.js';
import { isUnderEpic } from '../utils/hierarchy.js';
import { normalizeTags } from '../utils/tags.js';
import { listReadyPlansTool } from '../tools/index.js';
import { isPlanPlanned } from '../plans/plan_state_utils.js';

type ReadyPlan = PlanSchema & {
  /** Workspaces where the plan is active: locked, with `plan_id` naming the plan. */
  activeWorkspaces: string[];
};

interface ReadyDisplayContext {
  currentWorkspace: string | null;
  repoRoot: string;
}

interface ReadyCommandOptions {
  format?: string;
  sort?: string;
  reverse?: boolean;
  pendingOnly?: boolean;
  priority?: string;
  verbose?: boolean;
  user?: string;
  planned?: boolean;
  hasTasks?: boolean;
  tag?: string[];
  epic?: number;
}

const VALID_FORMATS = ['list', 'table', 'json'] as const;
const VALID_SORT_FIELDS = READY_PLAN_SORT_FIELDS;
const VALID_PRIORITIES = ['low', 'medium', 'high', 'urgent', 'maybe'] as const;

/**
 * Get color for priority
 */
function getPriorityColor(priority?: string): (text: string) => string {
  switch (priority) {
    case 'urgent':
      return chalk.red;
    case 'high':
      return chalk.rgb(255, 165, 0); // orange
    case 'medium':
      return chalk.yellow;
    case 'low':
      return chalk.blue;
    case 'maybe':
      return chalk.gray;
    default:
      return chalk.white;
  }
}

/**
 * Get color for status
 */
function getStatusColor(status?: string): (text: string) => string {
  switch (status) {
    case 'in_progress':
      return chalk.yellow;
    case 'pending':
      return chalk.white;
    default:
      return chalk.gray;
  }
}

/**
 * Format dependency list with status indicators
 */
function formatDependencies(
  dependencies: number[] | undefined,
  allPlans: Map<number, ReadyPlan>
): string {
  if (!dependencies || dependencies.length === 0) {
    return chalk.gray('✓ No dependencies');
  }

  const depSummary = dependencies
    .map((id) => {
      // Convert to number if it's a numeric string
      const numericId = typeof id === 'string' ? parseInt(id, 10) : id;
      let dep = allPlans.get(numericId);

      // Try alternate lookup if not found
      if (!dep) {
        dep = allPlans.get(id);
      }

      if (!dep) {
        return `${id} ${chalk.gray('(not found)')}`;
      }

      const status = dep.status || 'pending';
      if (status === 'done') {
        return `${id} ${chalk.green('(done)')}`;
      } else if (status === 'in_progress') {
        return `${id} ${chalk.yellow('(in progress)')}`;
      } else {
        return `${id} (${status})`;
      }
    })
    .join(', ');

  return chalk.green('✓ All dependencies done: ') + depSummary;
}

/**
 * Display plans in list format (default)
 */
function displayListFormat(
  plans: ReadyPlan[],
  allPlans: Map<number, ReadyPlan>,
  verbose: boolean,
  context: ReadyDisplayContext
): void {
  log(chalk.bold(`\n✓ Ready Plans (${plans.length}):\n`));
  log('─'.repeat(80));

  for (const plan of plans) {
    const title = getCombinedTitleFromSummary(plan);
    log(chalk.cyan(`\n[${plan.id}] ${title}`));

    // Status
    const status = plan.status || 'pending';
    const statusColor = getStatusColor(status);
    log(`  Status: ${statusColor(status)}`);

    // Priority
    if (plan.priority) {
      const priorityColor = getPriorityColor(plan.priority);
      log(`  Priority: ${priorityColor(plan.priority)}`);
    }

    const tagsSummary = formatTagsSummary(plan.tags, { emptyValue: 'none' });
    const hasTags = Boolean(plan.tags && plan.tags.length > 0);
    log(`  Tags: ${hasTags ? tagsSummary : chalk.gray(tagsSummary)}`);

    // Task count
    const taskCount = plan.tasks?.length || 0;
    const doneTasks = plan.tasks?.filter((t) => t.done).length || 0;
    const taskDisplay = doneTasks > 0 ? `${taskCount} (${doneTasks} done)` : `${taskCount}`;
    const planned = isPlanPlanned(plan);
    log(`  Planned: ${planned ? chalk.green('yes') : chalk.red('no (needs generate)')}`);
    const taskColor = taskCount === 0 && !planned ? chalk.red : chalk.green;
    log(taskColor(`  Tasks: ${taskDisplay}`));

    // Active workspace
    if (plan.activeWorkspaces.length > 0) {
      const workspaceLabels = plan.activeWorkspaces
        .map((workspace) => formatActiveWorkspace(workspace, context))
        .join(', ');
      log(`  Active in: ${workspaceLabels}`);
    }

    if (plan.assignedTo) {
      log(`  Assigned to: ${plan.assignedTo}`);
    }

    // Dependencies
    log(`  ${formatDependencies(plan.dependencies, allPlans)}`);

    // File path in verbose mode
    if (verbose) {
      const planFile =
        typeof plan.id === 'number' ? findPlanFileOnDisk(plan.id, context.repoRoot) : null;
      if (planFile && fs.existsSync(planFile)) {
        log(chalk.gray(`  File: ${planFile}`));
      }
    }
  }

  log('\n' + '─'.repeat(80));
  log(`\nRun ${chalk.bold('tim agent <id>')} to execute a plan`);
  log(`Run ${chalk.bold('tim show <id>')} to see full details`);
}

/**
 * Display plans in table format
 */
function displayTableFormat(
  plans: ReadyPlan[],
  allPlans: Map<number, ReadyPlan>,
  context: ReadyDisplayContext
): void {
  const tagsColumnWidth = 18;
  const tableData: string[][] = [];

  // Header row
  tableData.push([
    chalk.bold('ID'),
    chalk.bold('Title'),
    chalk.bold('Status'),
    chalk.bold('Priority'),
    chalk.bold('Tags'),
    chalk.bold('Tasks'),
    chalk.bold('Active In'),
    chalk.bold('Deps'),
  ]);

  // Data rows
  for (const plan of plans) {
    const status = plan.status || 'pending';
    const statusColor = getStatusColor(status);

    const priority = plan.priority || '';
    const priorityColor = getPriorityColor(plan.priority);

    const taskCount = plan.tasks?.length || 0;
    const doneTasks = plan.tasks?.filter((t) => t.done).length || 0;
    const taskDisplay = doneTasks > 0 ? `${doneTasks}/${taskCount}` : `${taskCount}`;

    // Active workspace summary
    let workspaceDisplay = '-';
    if (plan.activeWorkspaces.length > 0) {
      const formatted = plan.activeWorkspaces.map((workspace) =>
        formatActiveWorkspace(workspace, context)
      );
      const [first, ...rest] = formatted;
      workspaceDisplay = rest.length > 0 ? `${first} (+${rest.length})` : first;
    }

    // Dependency count
    const depCount = plan.dependencies?.length || 0;
    const depDisplay = depCount > 0 ? `${depCount} done` : '-';

    tableData.push([
      chalk.cyan(plan.id || 'no-id'),
      getCombinedTitleFromSummary(plan),
      statusColor(status),
      priority ? priorityColor(priority) : '-',
      formatTagsSummary(plan.tags, { maxLength: tagsColumnWidth }),
      taskDisplay,
      workspaceDisplay,
      depCount > 0 ? chalk.green(depDisplay) : depDisplay,
    ]);
  }

  // Calculate responsive column widths
  const terminalWidth = process.stdout.columns || 120;
  const workspaceColumnWidth = 22;
  const depsColumnWidth = 12;
  // Columns: ID(6) + Status(12) + Priority(10) + Tags + Tasks(8) + Workspace + Deps + borders(8*3=24)
  const borderPadding = 8 * 3;
  const fixedWidth =
    6 + 12 + 10 + tagsColumnWidth + 8 + workspaceColumnWidth + depsColumnWidth + borderPadding;
  const titleWidth = Math.max(30, terminalWidth - fixedWidth);

  // Configure table
  const tableConfig: TableUserConfig = {
    columns: {
      1: { width: titleWidth, wrapWord: true },
      4: { width: tagsColumnWidth, wrapWord: true },
      6: { width: workspaceColumnWidth, wrapWord: true },
      7: { width: depsColumnWidth, wrapWord: true },
    },
    border: {
      topBody: '─',
      topJoin: '┬',
      topLeft: '┌',
      topRight: '┐',
      bottomBody: '─',
      bottomJoin: '┴',
      bottomLeft: '└',
      bottomRight: '┘',
      bodyLeft: '│',
      bodyRight: '│',
      bodyJoin: '│',
      joinBody: '─',
      joinLeft: '├',
      joinRight: '┤',
      joinJoin: '┼',
    },
  };

  log(table(tableData, tableConfig));
  log(`Showing ${plans.length} ready plan(s)`);
}

/**
 * Display plans in JSON format
 */
async function displayJsonFormat(plans: ReadyPlan[], context: ReadyDisplayContext): Promise<void> {
  const gitRoot = await getGitRoot();

  const result = {
    count: plans.length,
    plans: plans.map((plan) => ({
      id: plan.id,
      title: plan.title || plan.goal || '',
      goal: plan.goal || '',
      priority: plan.priority,
      status: plan.status,
      taskCount: plan.tasks?.length || 0,
      completedTasks: plan.tasks?.filter((t) => t.done).length || 0,
      planned: isPlanPlanned(plan),
      needsGenerate: !isPlanPlanned(plan),
      dependencies: plan.dependencies || [],
      assignedTo: plan.assignedTo,
      filename:
        typeof plan.id === 'number'
          ? (() => {
              const planFile = findPlanFileOnDisk(plan.id, gitRoot);
              return planFile && fs.existsSync(planFile) ? path.relative(gitRoot, planFile) : '';
            })()
          : '',
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
      activeWorkspaces: plan.activeWorkspaces,
      isActive: plan.activeWorkspaces.length > 0,
      currentWorkspace: context.currentWorkspace,
      tags: plan.tags ?? [],
    })),
  };

  log(JSON.stringify(result, null, 2));
}

export async function handleReadyCommand(options: ReadyCommandOptions, command: any) {
  if (options.format && !VALID_FORMATS.includes(options.format as any)) {
    throw new Error(
      `Invalid format: ${options.format}. Valid formats are: ${VALID_FORMATS.join(', ')}`
    );
  }

  if (options.sort && !VALID_SORT_FIELDS.includes(options.sort as ReadyPlanSortField)) {
    throw new Error(
      `Invalid sort field: ${options.sort}. Valid sort fields are: ${VALID_SORT_FIELDS.join(', ')}`
    );
  }

  if (options.priority && !VALID_PRIORITIES.includes(options.priority as any)) {
    throw new Error(
      `Invalid priority: ${options.priority}. Valid priorities are: ${VALID_PRIORITIES.join(', ')}`
    );
  }

  const userFilter =
    typeof options.user === 'string' && options.user.trim().length > 0
      ? options.user.trim()
      : undefined;
  const normalizedUserFilter = userFilter?.toLowerCase();

  const globalOpts = command.parent.opts();
  const config = await loadEffectiveConfig(globalOpts.config);
  const repoRoot = await resolveRepoRoot(globalOpts.config, process.cwd());
  const repository = await getRepositoryIdentity({ cwd: repoRoot });
  const configBaseDir =
    config.isUsingExternalStorage && config.externalRepositoryConfigDir
      ? config.externalRepositoryConfigDir
      : repository.gitRoot;
  const searchDir = getLegacyAwareSearchDir(repository.gitRoot, configBaseDir);

  let rawPlans: Map<number, PlanSchema>;
  ({ plans: rawPlans } = loadPlansFromDb(searchDir, repository.repositoryId));

  const activeWorkspacesByPlan = loadActiveWorkspaces(repository.repositoryId);

  const enrichedPlans = new Map<number, ReadyPlan>();
  for (const [planId, plan] of rawPlans.entries()) {
    enrichedPlans.set(planId, {
      ...plan,
      activeWorkspaces: activeWorkspacesByPlan.get(planId) ?? [],
    });
  }

  const pendingOnly = options.pendingOnly ?? false;
  let readyPlans = Array.from(enrichedPlans.values()).filter((plan) =>
    isReadyPlan(plan, enrichedPlans, pendingOnly)
  );

  if (options.priority) {
    readyPlans = readyPlans.filter((plan) => plan.priority === options.priority);
  }

  if (normalizedUserFilter) {
    readyPlans = readyPlans.filter(
      (plan) => plan.assignedTo?.trim().toLowerCase() === normalizedUserFilter
    );
  }

  const plannedOnly = options.planned || options.hasTasks;
  if (plannedOnly) {
    readyPlans = readyPlans.filter(isPlanPlanned);
  }

  const desiredTags = normalizeTags(options.tag);
  if (desiredTags.length > 0) {
    const tagFilter = new Set(desiredTags);
    readyPlans = readyPlans.filter((plan) => {
      const planTags = normalizeTags(plan.tags);
      if (planTags.length === 0) {
        return false;
      }
      return planTags.some((tag) => tagFilter.has(tag));
    });
  }

  if (options.epic !== undefined) {
    const epicId = options.epic;

    if (!enrichedPlans.has(epicId)) {
      throw new Error(`Epic plan ${epicId} not found`);
    }

    readyPlans = readyPlans.filter(
      (plan) => plan.id === epicId || isUnderEpic(plan, epicId, enrichedPlans)
    );
  }

  if (readyPlans.length === 0) {
    log('No plans are currently ready to execute.');

    if (pendingOnly) {
      log('Try without --pending-only to include in_progress plans.');
    }

    if (userFilter) {
      log(`No ready plans are assigned to user "${userFilter}".`);
    }

    if (plannedOnly) {
      log('Try without --planned to include plans that are not planned yet.');
    }
    return;
  }

  const sortBy = (options.sort as ReadyPlanSortField | undefined) ?? 'priority';
  const reverse = options.reverse ?? false;
  readyPlans = sortReadyPlans(readyPlans, sortBy, reverse);

  const context: ReadyDisplayContext = {
    currentWorkspace: repository.gitRoot,
    repoRoot: repository.gitRoot,
  };

  const format = options.format || 'list';
  switch (format) {
    case 'table':
      displayTableFormat(readyPlans, enrichedPlans, context);
      break;
    case 'json':
      await displayJsonFormat(readyPlans, context);
      break;
    case 'list':
    default:
      displayListFormat(readyPlans, enrichedPlans, options.verbose || false, context);
      break;
  }
}

function formatActiveWorkspace(workspace: string, context: ReadyDisplayContext): string {
  const currentWorkspace = context.currentWorkspace;
  const formatted = currentWorkspace
    ? formatWorkspacePath(workspace, { currentWorkspace })
    : formatWorkspacePath(workspace);
  return currentWorkspace !== null && workspace === currentWorkspace
    ? chalk.green(formatted)
    : chalk.yellow(formatted);
}

function loadActiveWorkspaces(repositoryId: string): Map<number, string[]> {
  const db = getDatabase();
  const project = getProject(db, repositoryId);
  const result = new Map<number, string[]>();
  if (!project) {
    return result;
  }

  for (const [planId, workspaces] of getActivePlanWorkspaces(db, project.id)) {
    result.set(
      planId,
      workspaces.map((workspace) => workspace.workspacePath)
    );
  }
  return result;
}

export async function mcpListReadyPlans(
  args: ListReadyPlansArguments,
  context: GenerateModeRegistrationContext
): Promise<string> {
  const result = await listReadyPlansTool(args, context);
  return result.text;
}
