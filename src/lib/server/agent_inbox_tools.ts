import type { Database } from 'bun:sqlite';
import type * as z from 'zod/v4';

import type { TimConfig } from '$tim/configSchema.js';
import type { AgentScope } from '$tim/db/agent_scope.js';
import {
  getBoardflowInboxItemsByIds,
  listOpenBoardflowInboxThreads,
} from '$tim/db/boardflow_inbox.js';
import {
  getInboxItemsByIds,
  getScheduledTaskRunId,
  listRecentInboxItems,
  markInboxItemsRead,
  type InboxItemKind,
  type InboxItemRow,
} from '$tim/db/inbox_item.js';
import { getProjectById, listProjects, type Project } from '$tim/db/project.js';
import {
  getResultCommandState,
  getScheduledTask,
  getScheduledTaskRun,
  listScheduledTaskRunProposals,
  listScheduledTaskRuns,
  listScheduledTasks,
  type ScheduledTaskProposalRow,
  type ScheduledTaskRunRow,
} from '$tim/db/scheduled_task.js';
import {
  SESSION_TOOL_LIMITS,
  type acknowledgeBoardflowItemsArgumentsSchema,
  type listInboxArgumentsSchema,
  type listScheduledTasksArgumentsSchema,
  type markInboxReadArgumentsSchema,
  type readScheduledTaskArgumentsSchema,
} from '$tim/executors/shared/session_management_tools.js';

import {
  acknowledgeBoardflowInboxItems,
  resolveBoardflowInboxTarget,
  type BoardflowApiFactory,
} from './boardflow_inbox.js';
import type { SessionManager } from './session_manager.js';
import { projectLabel, resolveScopedProject } from './session_tool_targets.js';

const MAX_LISTED_ITEMS = 100;
const MAX_MESSAGE_CHARACTERS = 2_000;

const SOURCE_LABELS: Record<InboxItemKind, string> = {
  review_requested: 'PR review request',
  pr_comment: 'PR comment',
  review_thread_reply: 'PR review reply',
  pr_merged: 'PR merged',
  pr_approved: 'PR approved',
  ci_failure: 'CI failure',
  merge_queue_removed: 'PR removed from the merge queue',
  pr_conflicts: 'PR conflicts',
  pr_ready_to_merge: 'PR ready to merge',
  shepherd_bot: 'PR shepherd',
  pr_draft_prepared: 'PR draft prepared',
  correct_report: 'Correct report',
  scheduled_task_result: 'Scheduled task result',
};

export interface AgentInboxToolsDeps {
  db: Database;
  config?: TimConfig;
  manager: SessionManager;
  createBoardflowApi?: BoardflowApiFactory;
}

/**
 * The inbox and scheduled task tools of the agents. The overseer uses all items, and a project agent
 * only those of its project. An item outside the scope is the same as an item that does not exist.
 * An item without a project belongs to no project agent, so only the overseer sees it.
 */
export class AgentInboxTools {
  private readonly db: Database;

  constructor(
    private readonly deps: AgentInboxToolsDeps,
    private readonly scope: AgentScope
  ) {
    this.db = deps.db;
  }

  /** It changes no read or acknowledgment state. */
  list(args: z.infer<typeof listInboxArgumentsSchema>): string {
    const project = this.selectProject(args.project);
    const rows = listRecentInboxItems(this.db, {
      projectId: project?.id ?? 'all',
      includeRead: args.includeRead,
      limit: MAX_LISTED_ITEMS + 1,
    });
    const lines = rows.slice(0, MAX_LISTED_ITEMS).map((row) => this.formatInboxItem(row));
    if (rows.length > MAX_LISTED_ITEMS) {
      lines.push(`The list is cut. It shows the newest ${MAX_LISTED_ITEMS} items.`);
    }
    return [
      'Local inbox items (mark them with MarkTimInboxRead):',
      ...(lines.length > 0 ? lines : ['none']),
      '',
      ...this.formatBoardflow(project),
    ].join('\n');
  }

  listScheduledTasks(args: z.infer<typeof listScheduledTasksArgumentsSchema>): string {
    const selected = this.selectProject(args.project);
    const lines = (selected ? [selected] : listProjects(this.db)).flatMap((project) =>
      listScheduledTasks(this.db, project.id).map((task) => {
        const [run] = listScheduledTaskRuns(this.db, task.id, 1);
        const latest = run
          ? `latest run: ID ${run.id}, ${run.status}, started ${run.started_at}`
          : 'no runs yet';
        return `- Scheduled task ID ${task.id}: ${task.name} [${task.enabled ? 'on' : 'off'}] project: ${projectLabel(project)}, schedule: ${task.cron} (${task.timezone}), next: ${task.next_run_at ?? 'none'}, ${latest}`;
      })
    );
    return lines.length > 0 ? lines.join('\n') : 'There are no scheduled tasks.';
  }

  readScheduledTask(args: z.infer<typeof readScheduledTaskArgumentsSchema>): string {
    if (args.runId !== undefined) {
      const run = getScheduledTaskRun(this.db, args.runId);
      if (!run || !this.isInScope(run.project_id)) {
        throw new Error(`Scheduled task run ${args.runId} not found.`);
      }
      return this.formatRun(run);
    }
    const task = getScheduledTask(this.db, args.scheduledTaskId!);
    if (!task || !this.isInScope(task.project_id)) {
      throw new Error(`Scheduled task ${args.scheduledTaskId} not found.`);
    }
    const [run] = listScheduledTaskRuns(this.db, task.id, 1);
    return run
      ? this.formatRun(run)
      : `Scheduled task ${task.id} (${task.name}) has no runs yet, so there is no result.`;
  }

  markRead(args: z.infer<typeof markInboxReadArgumentsSchema>): string {
    const items = getInboxItemsByIds(this.db, args.ids);
    requireAllIds(
      args.ids,
      items.filter((item) => this.isInScope(item.project_id)),
      'Local inbox items'
    );
    const projectIds = markInboxItemsRead(this.db, args.ids);
    this.deps.manager.emitInboxUpdate(projectIds);
    return `Marked as read: ${args.ids.join(', ')}.`;
  }

  /** Acknowledges in Boardflow first, so that a failure leaves the items open. */
  async acknowledgeBoardflow(
    args: z.infer<typeof acknowledgeBoardflowItemsArgumentsSchema>
  ): Promise<string> {
    const target = this.boardflowTarget();
    requireAllIds(
      args.ids,
      target ? getBoardflowInboxItemsByIds(this.db, target.projectId, args.ids) : [],
      'Boardflow items'
    );
    const { projectId } = target!;
    try {
      await acknowledgeBoardflowInboxItems(this.db, projectId, args.ids, {
        createApi: this.deps.createBoardflowApi,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Could not acknowledge in Boardflow, so the items stay open. Try again later: ${reason}`,
        { cause: err }
      );
    }
    this.deps.manager.emitInboxUpdate([projectId]);
    return `Acknowledged in Boardflow: ${args.ids.join(', ')}.`;
  }

  /** The named project, or the own one of a project agent. Null means all projects. */
  private selectProject(reference: string | undefined): Project | null {
    return this.scope.kind === 'all' && !reference
      ? null
      : resolveScopedProject(this.db, this.scope, reference);
  }

  private isInScope(projectId: number | null): boolean {
    return this.scope.kind === 'all' || projectId === this.scope.projectId;
  }

  /** The Boardflow inbox, when it is configured and its project is in the scope. */
  private boardflowTarget(): { projectId: number } | null {
    const target = resolveBoardflowInboxTarget(this.db, this.deps.config ?? {});
    return target && this.isInScope(target.projectId) ? target : null;
  }

  private formatProjectName(projectId: number | null): string {
    return projectId === null ? 'none' : projectLabel(getProjectById(this.db, projectId)!);
  }

  private formatInboxItem(row: InboxItemRow): string {
    const runId = getScheduledTaskRunId(row);
    return [
      `- ID ${row.id} [${SOURCE_LABELS[row.kind]}] ${row.read_at ? 'read' : 'unread'}, project: ${this.formatProjectName(row.project_id)}, last event: ${row.last_event_at}`,
      row.pr_title && `  Title: ${row.pr_title}`,
      row.pr_url && `  PR: ${row.pr_url}`,
      row.actor && `  From: ${row.actor}`,
      row.summary && `  Summary: ${row.summary}`,
      runId !== null && `  Scheduled task run ID: ${runId} (see ReadTimScheduledTask)`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  private formatBoardflow(project: Project | null): string[] {
    const target = this.boardflowTarget();
    if (!target || (project && project.id !== target.projectId)) return [];
    const projectName = this.formatProjectName(target.projectId);
    // As in the web inbox, a snoozed thread is not work for now.
    const lines = listOpenBoardflowInboxThreads(this.db, target.projectId).flatMap(
      ({ thread, items }) =>
        items.map((item) =>
          [
            `- ID ${item.id} [Boardflow ${item.reason}] open, project: ${projectName}, created: ${item.board_created_at}`,
            `  Thread: ${thread.title}${thread.issue_identifier ? ` (${thread.issue_identifier})` : ''}`,
            item.actor_label && `  From: ${item.actor_label}`,
            item.detail && `  Change: ${item.detail}`,
            (item.message_body ?? item.excerpt) &&
              `  Message: ${cutEnd(item.message_body ?? item.excerpt!, MAX_MESSAGE_CHARACTERS)}`,
            `  URL: ${item.url}`,
          ]
            .filter(Boolean)
            .join('\n')
        )
    );
    const shown = lines.slice(0, MAX_LISTED_ITEMS);
    return [
      'Open Boardflow items (acknowledge them with AcknowledgeTimBoardflowItems). These IDs are separate from the local IDs:',
      ...(shown.length > 0 ? shown : ['none']),
      ...(shown.length < lines.length
        ? [`The list is cut. It shows ${shown.length} of ${lines.length} items.`]
        : []),
    ];
  }

  private formatRun(run: ScheduledTaskRunRow): string {
    const task = getScheduledTask(this.db, run.scheduled_task_id)!;
    const lines = [
      `Scheduled task ${task.id}: ${task.name}`,
      `Project: ${this.formatProjectName(run.project_id)}`,
      `Run ${run.id}: ${run.status} (${run.reason}), started ${run.started_at}, ended ${run.finished_at ?? 'not yet'}`,
    ];
    if (run.status === 'completed') {
      lines.push(
        `Nothing to report: ${run.nothing_to_report ? 'yes' : 'no'}`,
        `Summary: ${run.summary ?? 'none'}`
      );
      if (run.data !== null) lines.push(`Data: ${JSON.stringify(run.data)}`);
    } else if (run.status === 'running') {
      lines.push('The run has no result yet.');
    } else {
      lines.push('The run has no result.', `Error: ${run.error ?? 'none recorded'}`);
    }

    const commandState = getResultCommandState(run);
    if (commandState) {
      lines.push(
        `Result command: ${commandState}, exit code: ${run.command_exit_code ?? 'none'}`,
        ...(run.command_error ? [`Result command error: ${run.command_error}`] : []),
        ...(run.command_output ? [`Result command output:\n${run.command_output}`] : [])
      );
    }

    const proposals = listScheduledTaskRunProposals(this.db, run.id);
    lines.push('Proposals:', ...(proposals.length > 0 ? proposals.map(formatProposal) : ['none']));

    return cutEnd(lines.join('\n'), SESSION_TOOL_LIMITS.readDefaultCharacters);
  }
}

function cutEnd(text: string, limit: number): string {
  return text.length <= limit
    ? text
    : `${text.slice(0, limit)}\n[The text is cut. It shows ${limit} of ${text.length} characters.]`;
}

function formatProposal(proposal: ScheduledTaskProposalRow): string {
  return [
    `- Proposal ${proposal.id} [${proposal.type}, ${proposal.state}]: ${JSON.stringify(proposal.edited_payload ?? proposal.original_payload)}`,
    proposal.error && `  Error: ${proposal.error}`,
    proposal.result && `  Result: ${proposal.result.label}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Throws, before anything changes, when an ID has no item. */
function requireAllIds(
  ids: readonly number[],
  found: ReadonlyArray<{ id: number }>,
  label: string
): void {
  const foundIds = new Set(found.map((item) => item.id));
  const missing = ids.filter((id) => !foundIds.has(id));
  if (missing.length > 0) {
    throw new Error(`${label} not found, so nothing was changed: ${missing.join(', ')}.`);
  }
}
