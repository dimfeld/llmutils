/**
 * Generic issue tracker interfaces to support GitHub, Linear and Boardflow
 *
 * These interfaces abstract away platform-specific details to provide
 * a common API for working with issues and comments from different
 * issue tracking services.
 */

import type { BoardflowCredentials } from '../boardflow/credentials.ts';

/**
 * User information for issues and comments
 */
export interface UserData {
  /** User ID (string for GitHub, string for Linear) */
  id: string;
  /** Username or login name */
  login?: string;
  /** Display name */
  name?: string;
  /** User avatar URL */
  avatarUrl?: string;
  /** Email address (if available) */
  email?: string;
}

/**
 * Short reference to another issue, such as one that blocks this issue
 */
export interface LinkedIssueRef {
  /** Unique identifier */
  id: string;
  /** Issue key, such as "TEAM-123" */
  identifier: string;
  /** Issue title */
  title: string;
  /** URL to view the issue in the web interface */
  url: string;
}

/**
 * Generic issue data structure that works for both GitHub and Linear
 */
export interface IssueData {
  /** Unique identifier (string to support both numeric GitHub IDs and Linear UUIDs) */
  id: string;
  /** Issue number (GitHub) or key (Linear, e.g., "TEAM-123") */
  number: string | number;
  /** Issue title */
  title: string;
  /** Issue body/description */
  body?: string;
  /** URL to view the issue in the web interface */
  htmlUrl: string;
  /** Issue state (open, closed, etc.) */
  state: string;
  /** Issue creator */
  user?: UserData;
  /** Issue assignees */
  assignees?: UserData[];
  /** Issue labels/tags */
  labels?: Array<{
    id: string;
    name: string;
    color?: string;
  }>;
  /** When the issue was created */
  createdAt: string;
  /** When the issue was last updated */
  updatedAt: string;
  /** Whether this is a pull request (GitHub specific) */
  pullRequest?: boolean;
  /** Issues that block this issue (Linear "blocked by" relations) */
  blockedBy?: LinkedIssueRef[];
  /** Project information (if the issue belongs to a project) */
  project?: {
    /** Project name/title */
    name: string;
    /** Project description */
    description?: string;
  };
}

/**
 * Generic comment data structure for both GitHub and Linear
 */
export interface CommentData {
  /** Unique identifier */
  id: string;
  /** Comment body */
  body: string;
  /** Comment author */
  user?: UserData;
  /** When the comment was created */
  createdAt: string;
  /** When the comment was last updated */
  updatedAt?: string;
  /** URL to view the comment (if available) */
  htmlUrl?: string;
}

/**
 * Combined issue with comments data structure
 */
export interface IssueWithComments {
  /** The issue data */
  issue: IssueData;
  /** Array of comments on the issue */
  comments: CommentData[];
  /** Children issues (subissues) if fetched hierarchically */
  children?: IssueWithComments[];
}

/**
 * Native issue-tracker document content linked to an issue or its project
 */
export interface IssueDocument {
  /** Unique document identifier */
  id: string;
  /** Document title */
  title: string;
  /** URL to view the document in the web interface */
  url: string;
  /** Markdown document content */
  content: string;
  /** Whether the document was linked directly to the issue or its project */
  source: 'issue' | 'project';
}

/**
 * Result of attempting to move an issue into an active working state.
 */
export interface IssueStateTransitionResult {
  /** Issue identifier, such as TEAM-123 */
  identifier: string;
  /** Previous workflow state name */
  fromState: string;
  /** Target workflow state name when changed */
  toState?: string;
  /** Whether the issue was updated */
  changed: boolean;
  /** Name of the person the issue was assigned to, when the transition also assigned it */
  assignedTo?: string;
  /** Why the issue was not updated */
  reason?: 'not-ready-state' | 'target-state-missing';
  /** Result of moving the parent issue, when the issue was moved and it has a parent */
  parent?: IssueStateTransitionResult | { identifier: string; error: string };
}

export interface IssueTrackerUploadFileInput {
  filename: string;
  contentType: string;
  size: number;
  body: BodyInit;
  metaData?: Record<string, unknown>;
}

export interface IssueTrackerUploadedFile {
  filename: string;
  contentType: string;
  size: number;
  assetUrl: string;
}

export interface IssueTrackerUpsertCommentResult {
  id: string;
  updated: boolean;
}

/**
 * Parsed issue identifier information
 */
export interface ParsedIssueIdentifier {
  /** The identifier string (issue number or key) */
  identifier: string;
  /** Owner/organization name (GitHub) or workspace slug (Linear) */
  owner?: string;
  /** Repository name (GitHub) or team key (Linear) */
  repo?: string;
  /** Full URL if the spec was a URL */
  url?: string;
}

/**
 * Configuration for issue tracker instances
 */
/** The issue trackers that tim supports. */
export const ISSUE_TRACKER_TYPES = ['github', 'linear', 'boardflow'] as const;

export type IssueTrackerType = (typeof ISSUE_TRACKER_TYPES)[number];

/** The name of each tracker, for messages and the web interface. */
export const ISSUE_TRACKER_DISPLAY_NAMES: Record<IssueTrackerType, string> = {
  github: 'GitHub',
  linear: 'Linear',
  boardflow: 'Boardflow',
};

export interface IssueTrackerConfig {
  /** The type of issue tracker */
  type: IssueTrackerType;
  /** API key or token for authentication */
  apiKey?: string;
  /** Base URL for the API (optional, uses defaults if not provided) */
  baseUrl?: string;
  /** Additional configuration options */
  options?: Record<string, any>;
  /** Boardflow API credentials (Boardflow only) */
  boardflow?: BoardflowCredentials;
}

/**
 * Generic interface for issue tracker clients
 *
 * This interface must be implemented by both GitHub and Linear
 * clients to provide a consistent API for the application.
 */
export interface IssueTrackerClient {
  /**
   * Fetch a single issue with its comments
   * @param identifier - The issue identifier (number, key, or URL)
   * @returns Promise resolving to issue with comments
   */
  fetchIssue(identifier: string): Promise<IssueWithComments>;

  /**
   * Fetch a single issue with its comments and children (subissues) recursively
   * @param identifier - The issue identifier (number, key, or URL)
   * @returns Promise resolving to issue with comments and children
   */
  fetchIssueWithChildren?(identifier: string): Promise<IssueWithComments>;

  /**
   * Fetch native documents linked to an issue and related issue metadata
   * @param identifier - The issue identifier (number, key, or URL)
   * @returns Promise resolving to linked issue documents
   */
  fetchIssueDocuments?(identifier: string): Promise<IssueDocument[]>;

  /**
   * Move an issue to an active working state when it is still waiting to be started.
   * Trackers that do not support workflow state transitions can omit this method.
   */
  transitionIssueToInProgressIfReady?(identifier: string): Promise<IssueStateTransitionResult>;

  /**
   * Upload a file directly to the issue tracker's native file storage.
   * Trackers that do not support direct uploads can omit this method.
   */
  uploadFile?(input: IssueTrackerUploadFileInput): Promise<IssueTrackerUploadedFile>;

  /**
   * Update an existing marked issue comment or create one when no marker is found.
   * Trackers that do not support issue comments can omit this method.
   */
  upsertCommentByMarker?(
    identifier: string,
    marker: string,
    body: string
  ): Promise<IssueTrackerUpsertCommentResult>;

  /**
   * Fetch all open issues (without comments)
   * @returns Promise resolving to array of issues
   */
  fetchAllOpenIssues(): Promise<IssueData[]>;

  /**
   * Parse an issue identifier and extract relevant information
   * @param spec - The issue specifier (number, key, URL, etc.)
   * @returns Parsed identifier info or null if invalid
   */
  parseIssueIdentifier(spec: string): ParsedIssueIdentifier | null;

  /**
   * Get the display name for this issue tracker type
   */
  getDisplayName(): string;

  /**
   * Get the configuration for this client
   */
  getConfig(): IssueTrackerConfig;
}

/**
 * Factory function type for creating issue tracker clients
 */
export type IssueTrackerClientFactory = (config: IssueTrackerConfig) => IssueTrackerClient;

/**
 * Registry of available issue tracker client factories
 */
export type IssueTrackerRegistry = Record<IssueTrackerType, IssueTrackerClientFactory>;
