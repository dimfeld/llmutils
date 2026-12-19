/**
 * A small client for the Boardflow REST API (`<BOARD_URL>/api/v1`).
 *
 * Only the fields that tim uses are typed here. The full API is described at
 * `<BOARD_URL>/api/v1/openapi.json`.
 */

import type { BoardflowCredentials } from './credentials.ts';
import type { BoardflowIssueCategory, BoardflowIssuePriority } from './issue_fields.ts';

export type BoardflowIssueStatus =
  | 'triage'
  | 'open'
  | 'in_progress'
  | 'in_review'
  | 'blocked'
  | 'ready_to_release'
  | 'resolved'
  | 'closed';

/** Issue statuses that are not finished. */
export const BOARDFLOW_OPEN_STATUSES: BoardflowIssueStatus[] = [
  'triage',
  'open',
  'in_progress',
  'in_review',
  'blocked',
];

export type { BoardflowIssueCategory, BoardflowIssuePriority };

export interface BoardflowPersonRef {
  id: string;
  display_name: string;
  handle: string;
}

export interface BoardflowActorRef {
  id: string;
  type: string;
  display_name: string;
  person: BoardflowPersonRef | null;
  label: string;
}

export interface BoardflowIssueMeta {
  number: number;
  identifier: string;
  status: BoardflowIssueStatus;
  priority: BoardflowIssuePriority;
  category: string | null;
  assignee: BoardflowPersonRef | null;
  created_at: string;
  updated_at: string;
}

export interface BoardflowThreadSummary {
  id: string;
  title: string;
  url: string;
  /** Present in current Boardflow versions. */
  category?: BoardflowThreadCategory;
  author: BoardflowActorRef;
  project: { id: string; name: string; status: string } | null;
  labels: Array<{ id: string; name: string; color: string | null }>;
  issue: BoardflowIssueMeta | null;
  created_at: string;
  last_activity_at: string;
  version: number;
}

export interface BoardflowMessage {
  id: string;
  thread_id: string;
  position: number;
  author: BoardflowActorRef;
  body: string;
  created_at: string;
  edited_at: string | null;
  url: string;
}

export interface BoardflowRelationship {
  id: string;
  type: 'related' | 'duplicate_of' | 'duplicated_by' | 'blocks' | 'blocked_by';
  thread: {
    id: string;
    title: string;
    url: string;
    issue: { identifier: string; status: BoardflowIssueStatus } | null;
  };
}

export interface BoardflowThreadDetail extends BoardflowThreadSummary {
  messages: BoardflowMessage[];
  messages_truncated: boolean;
  relationships: BoardflowRelationship[];
}

/** A GitHub pull request that is linked to a Boardflow issue. */
export interface BoardflowIssuePullRequest {
  url: string;
  state: 'unknown' | 'draft' | 'open' | 'merged' | 'closed';
  relation: 'closing' | 'related';
  source: 'auto' | 'manual';
}

export interface BoardflowProject {
  id: string;
  name: string;
  description: string | null;
  /** Present in lists and details of projects. */
  status?: string;
}

export interface BoardflowCreateIssueInput {
  title: string;
  body: string;
  status: 'triage' | 'open';
  priority?: BoardflowIssuePriority;
  category?: BoardflowIssueCategory;
  project_id?: string;
  assignee_person_id?: string;
}

export interface BoardflowProjectUpdateInput {
  body: string;
  /** From 0 to 100. */
  progress?: number;
}

export interface BoardflowProjectUpdate {
  id: string;
  project_id: string;
  url?: string;
}

export interface BoardflowMe {
  actor: BoardflowActorRef;
  person: BoardflowPersonRef | null;
}

interface ListResponse<T> {
  data: T[];
  next_cursor: string | null;
}

export type BoardflowInboxReason =
  | 'mention'
  | 'assignment'
  | 'subscribed_reply'
  | 'status_change'
  | 'subscribed_update'
  | 'review_request';

export type BoardflowThreadCategory =
  | 'discussion'
  | 'question'
  | 'lesson'
  | 'decision'
  | 'announcement'
  | 'proposal';

export interface BoardflowActivityEvent {
  id: string;
  type: string;
  actor: BoardflowActorRef;
  thread_id: string | null;
  message_id: string | null;
  project_id: string | null;
  payload: Record<string, unknown>;
  created_at: string;
}

/** One item of the caller's inbox (`GET /inbox`). */
export interface BoardflowInboxItem {
  id: string;
  reason: BoardflowInboxReason;
  created_at: string;
  read_at: string | null;
  acknowledged_at: string | null;
  event: BoardflowActivityEvent;
  thread: {
    id: string;
    title: string;
    url: string;
    category: BoardflowThreadCategory;
    state: 'open' | 'closed';
    issue: { identifier: string; status: BoardflowIssueStatus } | null;
  } | null;
  project: { id: string; name: string; url: string } | null;
  /** Short text of the related message or update. */
  excerpt: string | null;
  url: string;
}

/** One item of the KB integration queue (`GET /kb/integrations`). Only the fields that tim uses. */
export interface BoardflowKbIntegration {
  id: string;
  state: 'pending' | 'integrated' | 'dismissed';
}

export interface BoardflowInboxPage {
  items: BoardflowInboxItem[];
  /** False when the list stopped at `maxItems` and more items exist. */
  complete: boolean;
}

export class BoardflowApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(message);
    this.name = 'BoardflowApiError';
  }
}

type QueryValue = string | number | boolean | string[] | undefined;

/** A request that takes longer than this fails, so that it does not block a poll loop. */
const REQUEST_TIMEOUT_MS = 30_000;

export class BoardflowApi {
  constructor(
    private readonly credentials: BoardflowCredentials,
    private readonly options: { timeoutMs?: number } = {}
  ) {}

  get baseUrl(): string {
    return this.credentials.baseUrl;
  }

  /** Send a request and return the `data` of the response. */
  async request<T>(
    method: string,
    apiPath: string,
    options: {
      query?: Record<string, QueryValue>;
      body?: unknown;
      headers?: Record<string, string>;
    } = {}
  ): Promise<T> {
    const payload = await this.send(method, apiPath, options);
    return payload.data as T;
  }

  /** Fetch every page of a list endpoint, or stop after `maxItems` items. */
  async list<T>(
    apiPath: string,
    query: Record<string, QueryValue> = {},
    options: { maxItems?: number } = {}
  ): Promise<T[]> {
    const maxItems = options.maxItems ?? Infinity;
    const items: T[] = [];
    let cursor: string | undefined;
    do {
      const page = (await this.send('GET', apiPath, {
        query: { ...query, cursor },
      })) as ListResponse<T>;
      items.push(...page.data);
      cursor = page.next_cursor ?? undefined;
    } while (cursor && items.length < maxItems);
    return items.slice(0, maxItems);
  }

  /** The caller's identity. */
  async me(): Promise<BoardflowMe> {
    return this.request<BoardflowMe>('GET', '/me');
  }

  /**
   * The inbox items of the person that the credentials represent. Reading does not change
   * the read or acknowledged state of the items.
   */
  async listInbox(
    query: { state?: 'unacknowledged' | 'unread' | 'acknowledged' | 'all' } = {},
    options: { maxItems?: number } = {}
  ): Promise<BoardflowInboxPage> {
    const maxItems = options.maxItems ?? 500;
    const items: BoardflowInboxItem[] = [];
    let cursor: string | undefined;
    do {
      const page = (await this.send('GET', '/inbox', {
        query: { state: query.state, limit: 200, cursor },
      })) as ListResponse<BoardflowInboxItem>;
      items.push(...page.data);
      cursor = page.next_cursor ?? undefined;
    } while (cursor && items.length < maxItems);
    return { items: items.slice(0, maxItems), complete: !cursor && items.length <= maxItems };
  }

  /** Mark inbox items as read. This does not acknowledge them. */
  async markInboxItemsRead(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      await this.request('PATCH', `/inbox/${encodeURIComponent(id)}`, { body: { read: true } });
    }
  }

  /** Acknowledge inbox items. This also marks them as read. */
  async acknowledgeInboxItems(ids: readonly string[]): Promise<number> {
    let acknowledged = 0;
    for (let start = 0; start < ids.length; start += 500) {
      const result = await this.request<{ acknowledged: number }>('POST', '/inbox/acknowledge', {
        body: { ids: ids.slice(start, start + 500) },
      });
      acknowledged += result.acknowledged ?? 0;
    }
    return acknowledged;
  }

  /** Put acknowledged inbox items back in the inbox. */
  async unacknowledgeInboxItems(ids: readonly string[]): Promise<void> {
    // One request takes an item and up to 500 others.
    for (let start = 0; start < ids.length; start += 500) {
      const [first, ...others] = ids.slice(start, start + 500);
      await this.request('PATCH', `/inbox/${encodeURIComponent(first)}`, {
        body: { acknowledged: false, ...(others.length > 0 ? { others } : {}) },
      });
    }
  }

  /** The stored prompt for the KB integration agent. */
  async getKbIntegrationPrompt(): Promise<string> {
    const prompt = await this.request<{ body?: string }>('GET', '/prompts/kb_integration');
    return prompt?.body ?? '';
  }

  /** All pending items of the KB integration queue. */
  async listPendingKbIntegrations(): Promise<BoardflowKbIntegration[]> {
    return this.list<BoardflowKbIntegration>('/kb/integrations', { state: 'pending', limit: 200 });
  }

  /** A thread with its first page of messages. */
  async getThread(threadId: string): Promise<BoardflowThreadDetail> {
    return this.request<BoardflowThreadDetail>('GET', `/threads/${encodeURIComponent(threadId)}`);
  }

  /** A thread with all of its messages, oldest first. */
  async getThreadWithAllMessages(threadId: string): Promise<BoardflowThreadDetail> {
    const thread = await this.request<BoardflowThreadDetail>(
      'GET',
      `/threads/${encodeURIComponent(threadId)}`
    );
    if (!thread.messages_truncated) {
      return thread;
    }
    const messages = await this.list<BoardflowMessage>(
      `/threads/${encodeURIComponent(thread.id)}/messages`,
      { limit: 500 }
    );
    return {
      ...thread,
      messages: messages.sort((a, b) => a.position - b.position),
      messages_truncated: false,
    };
  }

  /** The pull requests that are linked to an issue. */
  async getIssuePullRequests(issue: string): Promise<BoardflowIssuePullRequest[]> {
    const detail = await this.request<{ pull_requests?: BoardflowIssuePullRequest[] }>(
      'GET',
      `/issues/${encodeURIComponent(issue)}`
    );
    return detail.pull_requests ?? [];
  }

  /**
   * Link a GitHub pull request to an issue by hand. A hand-set link wins over the references
   * that Boardflow finds in the PR. A closing link changes the issue status like a closing
   * reference does: `in_review` when the PR is open, `ready_to_release` when it is merged.
   */
  async setIssuePullRequest(
    issue: string,
    pullRequestUrl: string,
    relation: 'closing' | 'related' | 'none'
  ): Promise<void> {
    await this.request('PUT', `/issues/${encodeURIComponent(issue)}/pull-requests`, {
      body: { url: pullRequestUrl, relation },
    });
  }

  /**
   * Post a reply to a thread. A retry with the same idempotency key returns the first
   * message and does not post a second one.
   */
  async postMessage(
    threadId: string,
    body: string,
    options: { idempotencyKey: string; replyToId?: string }
  ): Promise<BoardflowMessage> {
    return this.request<BoardflowMessage>(
      'POST',
      `/threads/${encodeURIComponent(threadId)}/messages`,
      {
        body: { body, ...(options.replyToId ? { reply_to_id: options.replyToId } : {}) },
        headers: { 'Idempotency-Key': options.idempotencyKey },
      }
    );
  }

  /** The projects that are not archived. */
  async listProjects(): Promise<BoardflowProject[]> {
    return this.list<BoardflowProject>('/projects', { limit: 200 });
  }

  /** The active people. This endpoint has no pages. */
  async listPeople(): Promise<BoardflowPersonRef[]> {
    return this.list<BoardflowPersonRef>('/people');
  }

  /**
   * Create an issue. A retry with the same idempotency key and the same input returns the first
   * issue. With a different input, the API answers with the code `idempotency_key_reused`.
   */
  async createIssue(
    input: BoardflowCreateIssueInput,
    options: { idempotencyKey: string }
  ): Promise<BoardflowThreadSummary> {
    return this.request<BoardflowThreadSummary>('POST', '/issues', {
      body: input,
      headers: { 'Idempotency-Key': options.idempotencyKey },
    });
  }

  /** Post a status update of a project. The idempotency key works as in `createIssue()`. */
  async postProjectUpdate(
    projectId: string,
    input: BoardflowProjectUpdateInput,
    options: { idempotencyKey: string }
  ): Promise<BoardflowProjectUpdate> {
    return this.request<BoardflowProjectUpdate>(
      'POST',
      `/projects/${encodeURIComponent(projectId)}/updates`,
      { body: input, headers: { 'Idempotency-Key': options.idempotencyKey } }
    );
  }

  private async send(
    method: string,
    apiPath: string,
    options: {
      query?: Record<string, QueryValue>;
      body?: unknown;
      headers?: Record<string, string>;
    }
  ): Promise<any> {
    const url = new URL(`${this.credentials.baseUrl}/api/v1${apiPath}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === undefined) continue;
      url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }

    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'tim',
    };
    if (this.credentials.clientId) headers['CF-Access-Client-Id'] = this.credentials.clientId;
    if (this.credentials.clientSecret) {
      headers['CF-Access-Client-Secret'] = this.credentials.clientSecret;
    }
    if (this.credentials.devIdentity) headers['x-dev-identity'] = this.credentials.devIdentity;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    Object.assign(headers, options.headers);

    const timeoutMs = this.options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new Error(
          `Boardflow API ${method} ${apiPath} did not answer in ${timeoutMs / 1000} seconds`,
          { cause: err }
        );
      }
      throw err;
    }

    if (response.status >= 300 && response.status < 400) {
      throw new BoardflowApiError(
        `Boardflow rejected the credentials (HTTP ${response.status} redirect from Cloudflare Access). ` +
          'Check BOARD_CLIENT_ID and BOARD_CLIENT_SECRET, or run `board setup`.',
        response.status
      );
    }

    let payload: any;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new BoardflowApiError(
        `Boardflow returned a response that is not JSON (HTTP ${response.status}). ` +
          'Cloudflare Access possibly rejected the credentials.',
        response.status
      );
    }

    if (!response.ok) {
      const message = payload?.error?.message ?? `HTTP ${response.status}`;
      throw new BoardflowApiError(
        `Boardflow API ${method} ${apiPath} failed: ${message}`,
        response.status,
        payload?.error?.code
      );
    }

    return payload;
  }
}
