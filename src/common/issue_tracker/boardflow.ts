/**
 * Boardflow issue tracker client.
 *
 * A Boardflow issue is a thread. The issue description is the first message of the thread,
 * and the comments are the other messages. Boardflow has no sub-issues and no attached
 * documents, so this client does not implement `fetchIssueWithChildren` or `fetchIssueDocuments`.
 */

import { debugLog } from '../../logging.ts';
import {
  BOARDFLOW_OPEN_STATUSES,
  BoardflowApi,
  BoardflowApiError,
  type BoardflowActorRef,
  type BoardflowIssueStatus,
  type BoardflowMe,
  type BoardflowMessage,
  type BoardflowPersonRef,
  type BoardflowProject,
  type BoardflowThreadDetail,
  type BoardflowThreadSummary,
} from '../boardflow/api.ts';
import { boardflowIssueUrl, parseBoardflowIssueIdentifier } from '../boardflow/identifiers.ts';
import type {
  CommentData,
  IssueData,
  IssueStateTransitionResult,
  IssueTrackerClient,
  IssueTrackerConfig,
  IssueWithComments,
  LinkedIssueRef,
  ParsedIssueIdentifier,
  UserData,
} from './types.ts';

/** Statuses from which the agent moves an issue to `in_progress`. */
const READY_TO_START_STATUSES: BoardflowIssueStatus[] = ['triage', 'open'];

function actorToUser(actor: BoardflowActorRef): UserData {
  return {
    id: actor.person?.id ?? actor.id,
    login: actor.person?.handle,
    name: actor.label || actor.display_name,
  };
}

function personToUser(person: BoardflowPersonRef): UserData {
  return { id: person.id, login: person.handle, name: person.display_name };
}

function messageToComment(message: BoardflowMessage): CommentData {
  return {
    id: message.id,
    body: message.body,
    user: actorToUser(message.author),
    createdAt: message.created_at,
    updatedAt: message.edited_at ?? undefined,
    htmlUrl: message.url,
  };
}

export class BoardflowIssueTrackerClient implements IssueTrackerClient {
  private readonly api: BoardflowApi;
  private me: Promise<BoardflowMe> | undefined;

  constructor(
    private readonly config: IssueTrackerConfig,
    api?: BoardflowApi
  ) {
    if (!api && !config.boardflow) {
      throw new Error('Boardflow is not configured. Set BOARD_URL or run `board setup`.');
    }
    this.api = api ?? new BoardflowApi(config.boardflow!);
  }

  parseIssueIdentifier(spec: string): ParsedIssueIdentifier | null {
    return parseBoardflowIssueIdentifier(spec);
  }

  getDisplayName(): string {
    return 'Boardflow';
  }

  getConfig(): IssueTrackerConfig {
    return this.config;
  }

  async fetchIssue(identifier: string): Promise<IssueWithComments> {
    const parsed = this.requireIdentifier(identifier);
    debugLog(`Fetching Boardflow issue ${parsed.identifier}`);

    let thread: BoardflowThreadDetail;
    try {
      thread = await this.fetchThread(parsed.identifier);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to fetch Boardflow issue ${parsed.identifier}: ${message}`, {
        cause: error,
      });
    }

    const messages = await this.fetchAllMessages(thread);
    const [description, ...comments] = messages;

    return {
      issue: await this.threadToIssue(thread, description?.body),
      comments: comments.map(messageToComment),
    };
  }

  async fetchAllOpenIssues(): Promise<IssueData[]> {
    debugLog('Fetching all open Boardflow issues');
    const threads = await this.api.list<BoardflowThreadSummary>('/issues', {
      status: BOARDFLOW_OPEN_STATUSES,
      limit: 200,
    });
    return threads.filter((thread) => thread.issue).map((thread) => this.summaryToIssue(thread));
  }

  async transitionIssueToInProgressIfReady(
    identifier: string
  ): Promise<IssueStateTransitionResult> {
    const parsed = this.requireIdentifier(identifier);

    try {
      // Retry once if somebody else changed the issue between the read and the update.
      for (let attempt = 0; ; attempt++) {
        const thread = await this.fetchThread(parsed.identifier);
        const issue = thread.issue!;
        if (!READY_TO_START_STATUSES.includes(issue.status)) {
          return {
            identifier: issue.identifier,
            fromState: issue.status,
            changed: false,
            reason: 'not-ready-state',
          };
        }

        // An unassigned issue is assigned to the person that the credentials represent.
        const assignee = issue.assignee ? null : await this.myPerson();
        const body: Record<string, unknown> = { version: thread.version, status: 'in_progress' };
        if (assignee) {
          body.assignee_person_id = assignee.id;
        }

        try {
          await this.api.request('PATCH', `/issues/${encodeURIComponent(issue.identifier)}`, {
            body,
          });
        } catch (error) {
          if (error instanceof BoardflowApiError && error.status === 409 && attempt === 0) {
            continue;
          }
          throw error;
        }

        debugLog(`Moved Boardflow issue ${issue.identifier} from ${issue.status} to in_progress`);
        const result: IssueStateTransitionResult = {
          identifier: issue.identifier,
          fromState: issue.status,
          toState: 'in_progress',
          changed: true,
        };
        if (assignee) {
          result.assignedTo = assignee.display_name;
        }
        return result;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to update Boardflow issue ${parsed.identifier} status: ${message}`, {
        cause: error,
      });
    }
  }

  /** The person that the credentials represent, or null for a team automation. */
  private async myPerson(): Promise<BoardflowPersonRef | null> {
    this.me ??= this.api.me();
    try {
      return (await this.me).person;
    } catch (error) {
      this.me = undefined;
      throw error;
    }
  }

  private requireIdentifier(identifier: string): ParsedIssueIdentifier {
    const parsed = this.parseIssueIdentifier(identifier);
    if (!parsed) {
      throw new Error(`Invalid Boardflow issue identifier: ${identifier}`);
    }
    return parsed;
  }

  /** Fetch an issue by key, number or thread ID. Throws if the thread is not an issue. */
  private async fetchThread(identifier: string): Promise<BoardflowThreadDetail> {
    const thread = await this.api.request<BoardflowThreadDetail>(
      'GET',
      `/threads/${encodeURIComponent(identifier)}`
    );
    if (!thread.issue) {
      throw new Error(`Boardflow thread ${identifier} is a discussion, not an issue`);
    }
    return thread;
  }

  private async fetchAllMessages(thread: BoardflowThreadDetail): Promise<BoardflowMessage[]> {
    if (!thread.messages_truncated) {
      return thread.messages;
    }
    const messages = await this.api.list<BoardflowMessage>(
      `/threads/${encodeURIComponent(thread.id)}/messages`,
      { limit: 500 }
    );
    return messages.sort((a, b) => a.position - b.position);
  }

  private async fetchProject(projectId: string): Promise<BoardflowProject | undefined> {
    try {
      return await this.api.request<BoardflowProject>(
        'GET',
        `/projects/${encodeURIComponent(projectId)}`
      );
    } catch (error) {
      debugLog(`Could not fetch Boardflow project ${projectId}: ${String(error)}`);
      return undefined;
    }
  }

  private issueUrl(identifier: string): string {
    return boardflowIssueUrl(this.api.baseUrl, identifier);
  }

  private summaryToIssue(thread: BoardflowThreadSummary, body?: string): IssueData {
    const issue = thread.issue!;
    return {
      id: thread.id,
      number: issue.identifier,
      title: thread.title,
      body,
      htmlUrl: this.issueUrl(issue.identifier),
      state: issue.status,
      user: actorToUser(thread.author),
      assignees: issue.assignee ? [personToUser(issue.assignee)] : [],
      labels: thread.labels.map((label) => ({
        id: label.id,
        name: label.name,
        color: label.color ?? undefined,
      })),
      createdAt: issue.created_at,
      updatedAt: issue.updated_at,
      project: thread.project ? { name: thread.project.name } : undefined,
    };
  }

  private async threadToIssue(thread: BoardflowThreadDetail, body?: string): Promise<IssueData> {
    const issue = this.summaryToIssue(thread, body);

    const blockedBy: LinkedIssueRef[] = thread.relationships
      .filter((relationship) => relationship.type === 'blocked_by' && relationship.thread.issue)
      .map((relationship) => ({
        id: relationship.thread.id,
        identifier: relationship.thread.issue!.identifier,
        title: relationship.thread.title,
        url: this.issueUrl(relationship.thread.issue!.identifier),
      }));
    if (blockedBy.length > 0) {
      issue.blockedBy = blockedBy;
    }

    if (thread.project) {
      const project = await this.fetchProject(thread.project.id);
      issue.project = {
        name: thread.project.name,
        description: project?.description ?? undefined,
      };
    }

    return issue;
  }
}

export function createBoardflowClient(config: IssueTrackerConfig): IssueTrackerClient {
  return new BoardflowIssueTrackerClient(config);
}
