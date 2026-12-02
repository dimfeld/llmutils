/**
 * A small client for the Boardflow REST API (`<BOARD_URL>/api/v1`).
 *
 * Only the fields that tim uses are typed here. The full API is described at
 * `<BOARD_URL>/api/v1/openapi.json`.
 */

import type { BoardflowCredentials } from './credentials.ts';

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

export type BoardflowIssuePriority = 'urgent' | 'high' | 'medium' | 'low' | 'none';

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

export interface BoardflowProject {
  id: string;
  name: string;
  description: string | null;
}

export interface BoardflowMe {
  actor: BoardflowActorRef;
  person: BoardflowPersonRef | null;
}

interface ListResponse<T> {
  data: T[];
  next_cursor: string | null;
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

export class BoardflowApi {
  constructor(private readonly credentials: BoardflowCredentials) {}

  get baseUrl(): string {
    return this.credentials.baseUrl;
  }

  /** Send a request and return the `data` of the response. */
  async request<T>(
    method: string,
    apiPath: string,
    options: { query?: Record<string, QueryValue>; body?: unknown } = {}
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

  private async send(
    method: string,
    apiPath: string,
    options: { query?: Record<string, QueryValue>; body?: unknown }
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

    const response = await fetch(url, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: 'manual',
    });

    if (response.status >= 300 && response.status < 400) {
      throw new BoardflowApiError(
        `Boardflow rejected the credentials (HTTP ${response.status} redirect from Cloudflare Access). ` +
          'Check BOARD_CLIENT_ID and BOARD_CLIENT_SECRET, or run `board setup`.',
        response.status
      );
    }

    const text = await response.text();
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
