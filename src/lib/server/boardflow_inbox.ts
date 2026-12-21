import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';

import { BoardflowApi, BoardflowApiError } from '$common/boardflow/api.js';
import { getBoardflowCredentials } from '$common/boardflow/credentials.js';
import {
  getBoardflowPullRequestStatus,
  type BoardflowPullRequestStatus,
} from '$common/boardflow/pull_request_status.js';
import { getReviewerPredicate, parseRequestedReviewers } from '$common/github/pr_relevance.js';
import { constructGitHubRepositoryId } from '$common/github/pull_requests.js';
import { normalizeGitHubUsername } from '$common/github/username.js';
import type { TimConfig } from '$tim/configSchema.js';
import {
  cancelBoardflowInboxPreparation,
  claimNextBoardflowInboxPreparation,
  countOpenBoardflowInboxMessageItems,
  failBoardflowInboxPreparation,
  getBoardflowInboxItemsByIds,
  getBoardflowInboxThread,
  listBoardflowInboxItemsForThread,
  listBoardflowInboxItemsNeedingMessageBody,
  listBoardflowInboxThreadsNeedingChat,
  listRunningBoardflowInboxPreparations,
  markBoardflowInboxItemsAcknowledged,
  queueBoardflowInboxPreparations,
  recordBoardflowInboxReply,
  reopenBoardflowInboxItems,
  resolveBoardflowInboxPreparation,
  setBoardflowInboxItemMessageBodies,
  setBoardflowInboxThreadChatId,
  syncBoardflowInboxItems,
  takeFinishedBoardflowInboxPreparations,
  type BoardflowInboxItemRow,
  type BoardflowInboxThreadRow,
} from '$tim/db/boardflow_inbox.js';
import { getPrStatusByProjectAndNumber } from '$tim/db/pr_status.js';
import { getProjectByRepositoryIdIgnoreCase } from '$tim/db/project.js';
import type { PlanRow } from '$tim/db/plan.js';
import { parseIssueUrls } from '$tim/triage_bot/sources.js';
import { parseBoardflowUrl } from '$common/boardflow/identifiers.js';
import {
  resolveBoardflowInboxProjectId,
  resolveBoardflowInboxSettings,
  type BoardflowInboxSettings,
} from '$tim/boardflow_inbox/settings.js';

import { findInboxChatPullRequest } from './boardflow_inbox_chat_branch.js';
import { buildBoardflowInboxChatPrompt } from './boardflow_inbox_chat_prompt.js';
import { createServerLaunchSkipLogger, type ServerLaunchSkipLogger } from './launch_host.js';
import { withRequiredCheckRollupStates } from './required_check_rollup.js';
import {
  spawnBoardflowInboxPrepareProcess,
  spawnProjectChatProcess,
  type ProjectChatLaunch,
  type SpawnTargetProcessResult,
} from './plan_actions.js';

export interface BoardflowLinkedPlan {
  planId: number;
  uuid: string;
  title: string | null;
}

/** The plans that link to Boardflow issues, by the upper-case issue key (`BF-12`). */
export function getBoardflowLinkedPlans(
  plans: ReadonlyArray<Pick<PlanRow, 'plan_id' | 'uuid' | 'title' | 'issue'>>
): Map<string, BoardflowLinkedPlan> {
  const linked = new Map<string, BoardflowLinkedPlan>();
  for (const plan of plans) {
    for (const url of parseIssueUrls(plan.issue)) {
      const parsed = parseBoardflowUrl(url);
      if (!parsed || parsed.identifier.startsWith('t_')) continue;
      const key = parsed.identifier.toUpperCase();
      if (!linked.has(key)) {
        linked.set(key, { planId: plan.plan_id, uuid: plan.uuid, title: plan.title });
      }
    }
  }
  return linked;
}

/** The most threads that one poll reads to get the full text of messages. */
const MAX_MESSAGE_BODY_THREADS_PER_POLL = 10;

/**
 * Fetch and store the full text of the messages of open inbox items. The inbox excerpt of
 * Boardflow is cut, so tim reads the thread. When the thread or the message is gone, the
 * excerpt is stored, so that tim does not try again. Returns true when it stored text.
 */
export async function fetchBoardflowInboxMessageBodies(
  db: Database,
  api: BoardflowApi,
  projectId: number,
  options: { maxThreads?: number } = {}
): Promise<boolean> {
  const byThread = new Map<string, ReturnType<typeof listBoardflowInboxItemsNeedingMessageBody>>();
  for (const item of listBoardflowInboxItemsNeedingMessageBody(db, projectId)) {
    const list = byThread.get(item.thread_id) ?? [];
    list.push(item);
    byThread.set(item.thread_id, list);
  }

  const bodies: Array<{ itemId: number; body: string }> = [];
  const threadIds = [...byThread.keys()].slice(
    0,
    options.maxThreads ?? MAX_MESSAGE_BODY_THREADS_PER_POLL
  );
  for (const threadId of threadIds) {
    const items = byThread.get(threadId)!;
    let messages: Map<string, string>;
    try {
      const thread = await api.getThreadWithAllMessages(threadId);
      messages = new Map(thread.messages.map((message) => [message.id, message.body]));
    } catch (err) {
      if (err instanceof BoardflowApiError && err.status === 404) {
        messages = new Map();
      } else {
        console.warn(`[boardflow_inbox] Could not read the messages of thread ${threadId}`, err);
        continue;
      }
    }
    for (const item of items) {
      bodies.push({ itemId: item.id, body: messages.get(item.message_id) ?? item.excerpt ?? '' });
    }
  }
  setBoardflowInboxItemMessageBodies(db, bodies);
  return bodies.length > 0;
}

const TICK_INTERVAL_MS = 15_000;
/** While a preparation runs, look more often, so that the user hears soon that it is done. */
const PREPARING_TICK_INTERVAL_MS = 3_000;
const INITIAL_DELAY_MS = 20_000;
/** The prepare command writes a heartbeat every 30 seconds. */
const STALE_HEARTBEAT_MS = 3 * 60 * 1000;
/** A preparation that takes longer than this is stopped. */
const MAX_PREPARATION_MS = 20 * 60 * 1000;

export type BoardflowApiFactory = (projectId: number) => Promise<BoardflowApi | null>;

async function defaultCreateApi(projectId: number): Promise<BoardflowApi | null> {
  const credentials = await getBoardflowCredentials(projectId);
  return credentials ? new BoardflowApi(credentials) : null;
}

/** The project that handles the inbox and its settings, or null when it is not configured. */
export function resolveBoardflowInboxTarget(
  db: Database,
  config: Pick<TimConfig, 'boardflowInbox'>
): { projectId: number; settings: BoardflowInboxSettings } | null {
  const settings = resolveBoardflowInboxSettings(config);
  if (!settings) {
    return null;
  }
  const projectId = resolveBoardflowInboxProjectId(db, settings.project);
  return projectId === null ? null : { projectId, settings };
}

export interface BoardflowInboxRunnerStatus {
  configured: boolean;
  projectId: number | null;
  lastPollAt: string | null;
  lastError: string | null;
}

/** A preparation that finished or failed, for the notification. */
export interface BoardflowInboxFinishedPreparation {
  projectId: number;
  threadId: number;
  title: string;
  failed: boolean;
  /** The question or the summary of the agent, or the error. */
  text: string | null;
}

export interface BoardflowInboxRunnerOptions {
  config: Pick<TimConfig, 'boardflowInbox'>;
  createApi?: BoardflowApiFactory;
  spawnPrepare?: (threadRowId: number, cwd: string) => Promise<SpawnTargetProcessResult>;
  startChat?: (launch: ProjectChatLaunch) => Promise<SpawnTargetProcessResult>;
  /** Tell the web clients that the inbox changed. */
  onChange?: (projectIds: number[]) => void;
  /** Tell the web clients that a preparation finished or failed. */
  onPreparationFinished?: (preparation: BoardflowInboxFinishedPreparation) => void;
  isProcessAlive?: (pid: number) => boolean;
  killProcess?: (pid: number) => void;
  now?: () => Date;
  intervalMs?: number;
  initialDelayMs?: number;
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function defaultKillProcess(pid: number): void {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // The process is already gone.
  }
}

/**
 * Polls the Boardflow inbox of the user into the tim DB, starts background preparations for
 * new conversations, and starts chats for direct mentions when the setting is on. All of its
 * durable state is in the DB.
 */
export class BoardflowInboxRunner {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private currentTick: Promise<void> | null = null;
  private started = false;
  private lastPollAt: Date | null = null;
  private lastError: string | null = null;
  private pollRequested = true;
  private readonly serverLaunch: ServerLaunchSkipLogger;
  private selfPersonId: { baseUrl: string; id: string | null } | null = null;

  constructor(
    private readonly db: Database,
    private readonly options: BoardflowInboxRunnerOptions
  ) {
    this.serverLaunch = createServerLaunchSkipLogger(db, '[boardflow_inbox]');
  }

  start(): void {
    this.started = true;
    this.schedule(this.options.initialDelayMs ?? INITIAL_DELAY_MS);
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Poll Boardflow and run a tick soon. */
  kick(): void {
    this.pollRequested = true;
    // A tick that runs now starts the next one itself when it ends.
    if (!this.currentTick) {
      this.schedule(0);
    }
  }

  /** Poll Boardflow now, and wait until it is done, for example when the user presses Refresh. */
  async refresh(): Promise<void> {
    this.pollRequested = true;
    while (this.pollRequested || this.currentTick) {
      await (this.currentTick ?? this.tick());
    }
  }

  getStatus(): BoardflowInboxRunnerStatus {
    const target = resolveBoardflowInboxTarget(this.db, this.options.config);
    return {
      configured: target !== null,
      projectId: target?.projectId ?? null,
      lastPollAt: this.lastPollAt?.toISOString() ?? null,
      lastError: this.lastError,
    };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Set the one timer of the runner. It replaces a timer that is set already. */
  private schedule(delayMs: number): void {
    if (!this.started) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delayMs);
    this.timer.unref?.();
  }

  private nextDelayMs(): number {
    if (this.pollRequested) {
      return 0;
    }
    const interval = this.options.intervalMs ?? TICK_INTERVAL_MS;
    return listRunningBoardflowInboxPreparations(this.db).length > 0
      ? Math.min(interval, PREPARING_TICK_INTERVAL_MS)
      : interval;
  }

  /** Run a tick, or wait for the one that runs. It sets the timer for the next one. */
  tick(): Promise<void> {
    this.currentTick ??= this.runTick().finally(() => {
      this.currentTick = null;
      this.schedule(this.started ? this.nextDelayMs() : 0);
    });
    return this.currentTick;
  }

  private async runTick(): Promise<void> {
    const pollRequested = this.pollRequested;
    this.pollRequested = false;
    const lastError = this.lastError;
    try {
      const target = resolveBoardflowInboxTarget(this.db, this.options.config);
      if (!target) {
        return;
      }
      const changed = new Set<number>();
      if (this.reconcilePreparations()) {
        changed.add(target.projectId);
      }
      const pollDue =
        pollRequested ||
        !this.lastPollAt ||
        this.now().getTime() - this.lastPollAt.getTime() >= target.settings.pollIntervalMs;
      if (pollDue) {
        const pollChanged = await this.poll(target.projectId);
        if (pollChanged || this.lastError !== lastError) {
          changed.add(target.projectId);
        }
      }
      if (target.settings.prepare) {
        queueBoardflowInboxPreparations(this.db, target.projectId);
      }
      // Also start preparations that the user asked for when automatic preparation is off.
      if (await this.startNextPreparation(target.projectId)) {
        changed.add(target.projectId);
      }
      if (target.settings.autoStartChatForMentions) {
        if (await this.startChatsForMentions(target.projectId, target.settings)) {
          changed.add(target.projectId);
        }
      }
      const finished = takeFinishedBoardflowInboxPreparations(this.db, target.projectId);
      if (finished.length > 0) {
        changed.add(target.projectId);
      }
      if (changed.size > 0) {
        this.options.onChange?.([...changed]);
      }
      for (const thread of finished) {
        const failed = thread.prep_status === 'failed';
        this.options.onPreparationFinished?.({
          projectId: target.projectId,
          threadId: thread.id,
          title: thread.title,
          failed,
          text: failed ? thread.prep_error : (thread.question ?? thread.summary),
        });
      }
    } catch (err) {
      console.warn('[boardflow_inbox] Tick failed', err);
    }
  }

  /** Fetch the open inbox items. Returns true when the stored inbox changed. */
  async poll(projectId: number): Promise<boolean> {
    this.lastPollAt = this.now();
    try {
      const api = await (this.options.createApi ?? defaultCreateApi)(projectId);
      if (!api) {
        this.lastError = 'Boardflow is not configured. Set BOARD_URL or run `board setup`.';
        return false;
      }
      const selfPersonId = await this.getSelfPersonId(api);
      const listedAt = new Date().toISOString();
      const page = await api.listInbox({ state: 'unacknowledged' });
      const result = syncBoardflowInboxItems(this.db, projectId, page.items, {
        complete: page.complete,
        selfPersonId,
        listedAt,
      });
      this.lastError = null;
      const storedBodies = await fetchBoardflowInboxMessageBodies(this.db, api, projectId);
      return result.changed || storedBodies;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      console.warn('[boardflow_inbox] Poll failed', err);
      return false;
    }
  }

  private async getSelfPersonId(api: BoardflowApi): Promise<string | null> {
    if (this.selfPersonId?.baseUrl === api.baseUrl) {
      return this.selfPersonId.id;
    }
    const me = await api.me();
    const id = me.person?.id ?? me.actor.person?.id ?? null;
    this.selfPersonId = { baseUrl: api.baseUrl, id };
    return id;
  }

  /**
   * Mark preparations whose process died as failed, and stop preparations of threads whose
   * message items were all handled in the meantime. Returns true when something changed.
   */
  reconcilePreparations(): boolean {
    const now = this.now();
    const isAlive = this.options.isProcessAlive ?? defaultIsProcessAlive;
    const kill = this.options.killProcess ?? defaultKillProcess;
    const staleBefore = new Date(now.getTime() - STALE_HEARTBEAT_MS).toISOString();
    const tooOldBefore = new Date(now.getTime() - MAX_PREPARATION_MS).toISOString();
    let changed = false;

    for (const thread of listRunningBoardflowInboxPreparations(this.db)) {
      if (countOpenBoardflowInboxMessageItems(this.db, thread.id) === 0) {
        if (thread.prep_pid !== null) {
          kill(thread.prep_pid);
        }
        changed = cancelBoardflowInboxPreparation(this.db, thread.id) || changed;
        continue;
      }
      let reason: string | null = null;
      if ((thread.prep_started_at ?? '') < tooOldBefore) {
        if (thread.prep_pid !== null) {
          kill(thread.prep_pid);
        }
        reason = 'The preparation took too long and was stopped';
      } else if ((thread.prep_heartbeat_at ?? '') < staleBefore) {
        // The process can be alive but stuck. Another one must not run next to it.
        if (thread.prep_pid !== null) {
          kill(thread.prep_pid);
        }
        reason = 'The preparation stopped sending heartbeats';
      } else if (thread.prep_pid !== null && !isAlive(thread.prep_pid)) {
        reason = 'The preparation process exited without finishing';
      }
      if (reason) {
        console.warn(`[boardflow_inbox] Preparation of thread ${thread.id} failed: ${reason}`);
        changed = failBoardflowInboxPreparation(this.db, thread.id, reason) || changed;
      }
    }
    return changed;
  }

  /** Start the next pending preparation. One runs at a time. Returns true when one started. */
  async startNextPreparation(projectId: number): Promise<boolean> {
    // Check before the claim, so that the threads of a skipped project stay pending.
    const cwd = this.serverLaunch.check(projectId);
    if (!cwd) {
      return false;
    }
    const thread = claimNextBoardflowInboxPreparation(this.db, projectId);
    if (!thread) {
      return false;
    }
    const spawn = this.options.spawnPrepare ?? spawnBoardflowInboxPrepareProcess;
    try {
      const result = await spawn(thread.id, cwd);
      if (!result.success) {
        failBoardflowInboxPreparation(this.db, thread.id, result.error);
      }
    } catch (err) {
      failBoardflowInboxPreparation(
        this.db,
        thread.id,
        err instanceof Error ? err.message : String(err)
      );
    }
    return true;
  }

  private async startChatsForMentions(
    projectId: number,
    settings: BoardflowInboxSettings
  ): Promise<boolean> {
    const threads = listBoardflowInboxThreadsNeedingChat(this.db, projectId);
    if (threads.length === 0) {
      return false;
    }
    const cwd = this.serverLaunch.check(projectId);
    if (!cwd) {
      return false;
    }
    let started = false;
    for (const thread of threads) {
      try {
        await startBoardflowInboxChat(this.db, thread, {
          cwd,
          executor: settings.chatExecutor,
          // The user is not there to type, so the agent starts the conversation.
          withoutRequest: 'summarize',
          createApi: this.options.createApi,
          startChat: this.options.startChat,
        });
        started = true;
      } catch (err) {
        console.warn(`[boardflow_inbox] Could not start a chat for thread ${thread.id}`, err);
        // Do not try again on every tick. The user can start a chat from the inbox.
        setBoardflowInboxThreadChatId(this.db, thread.id, null);
      }
    }
    return started;
  }
}

export interface BoardflowInboxPullRequest {
  /** `owner/repo`, in lowercase. */
  repository: string;
  number: number;
  githubUrl: string;
}

/** The pull request of a review request, or null for other threads. */
export function getBoardflowInboxPullRequest(
  thread: Pick<BoardflowInboxThreadRow, 'pr_repository' | 'pr_number' | 'pr_github_url'>
): BoardflowInboxPullRequest | null {
  if (!thread.pr_repository || thread.pr_number === null || !thread.pr_github_url) return null;
  return {
    repository: thread.pr_repository,
    number: thread.pr_number,
    githubUrl: thread.pr_github_url,
  };
}

export interface BoardflowPullRequestDetails {
  /**
   * The tim page of the pull request, or null when tim cannot show it. The PR page shows only the
   * stored PRs that the user wrote, reviewed, or is asked directly to review. The project of the
   * PR can be different from the project that handles the inbox.
   */
  href: string | null;
  /** Null when tim does not track the pull request. */
  status: BoardflowPullRequestStatus | null;
}

/** What tim knows about a pull request: its tim page and its status. */
export function getBoardflowPullRequestDetails(
  db: Database,
  pr: Pick<BoardflowInboxPullRequest, 'repository' | 'number'>,
  username: string | null
): BoardflowPullRequestDetails {
  const [owner, repo] = pr.repository.split('/');
  const project = getProjectByRepositoryIdIgnoreCase(db, constructGitHubRepositoryId(owner, repo));
  const stored = project ? getPrStatusByProjectAndNumber(db, project.id, pr.number) : null;
  if (!project || !stored) return { href: null, status: null };
  const [detail] = withRequiredCheckRollupStates(db, [stored]);
  const status = getBoardflowPullRequestStatus(detail, username);
  const href = `/projects/${project.id}/prs/${pr.number}`;
  if (username) {
    const isAuthor =
      detail.status.author !== null &&
      normalizeGitHubUsername(detail.status.author) === normalizeGitHubUsername(username);
    const { isRequestedReviewer, hasSubmittedReview } = getReviewerPredicate(
      parseRequestedReviewers(detail.status.requested_reviewers),
      detail.reviewRequests,
      detail.reviews,
      username
    );
    if (!isAuthor && !isRequestedReviewer && !hasSubmittedReview) return { href: null, status };
  }
  return { href, status };
}

/** The longest session title that `tim chat` gets from the web interface. */
const MAX_CHAT_TITLE_LENGTH = 200;

export interface StartBoardflowInboxChatOptions {
  /** The primary workspace of the project that handles the inbox. */
  cwd: string;
  executor: string;
  model?: string;
  /** What the user typed when they started the chat. */
  request?: string;
  /** What the agent does without a request. See `buildBoardflowInboxChatPrompt`. */
  withoutRequest: 'wait' | 'summarize';
  title?: string;
  /** The reply that the user edited in the inbox. The default is the draft of the preparation. */
  draftReply?: string;
  createApi?: BoardflowApiFactory;
  startChat?: BoardflowInboxRunnerOptions['startChat'];
}

/**
 * Start an interactive chat about a thread and record its chat ID. The chat runs on the trunk
 * branch, or on the branch of an open pull request that is linked to the issue of the thread.
 */
export async function startBoardflowInboxChat(
  db: Database,
  thread: BoardflowInboxThreadRow,
  options: StartBoardflowInboxChatOptions
): Promise<string> {
  const chatId = randomUUID();
  const pullRequest = thread.issue_identifier
    ? await findInboxChatPullRequest(db, thread.project_id, thread.issue_identifier, {
        createApi: options.createApi ?? defaultCreateApi,
      })
    : null;
  const items = listBoardflowInboxItemsForThread(db, thread.id, { openOnly: true });
  const preparation = resolveBoardflowInboxPreparation(thread, items);
  const prompt = buildBoardflowInboxChatPrompt(
    {
      title: thread.title,
      url: thread.url,
      threadId: thread.thread_id,
      issueIdentifier: thread.issue_identifier,
      summary: preparation.summary,
      question: preparation.question,
      draftReply: options.draftReply ?? preparation.draftReply,
      contextNotes: preparation.contextNotes,
      pullRequest: getBoardflowInboxPullRequest(thread),
      items,
    },
    {
      branchPullRequest: pullRequest,
      request: options.request,
      withoutRequest: options.withoutRequest,
    }
  );
  const result = await (options.startChat ?? spawnProjectChatProcess)({
    chatId,
    cwd: options.cwd,
    executor: options.executor,
    model: options.model,
    prompt,
    // Without a title, the web interface shows the chat as "Trunk Chat".
    title:
      options.title || (pullRequest ? thread.title.slice(0, MAX_CHAT_TITLE_LENGTH) : undefined),
    pullRequest,
  });
  if (!result.success) {
    throw new Error(result.error);
  }
  setBoardflowInboxThreadChatId(db, thread.id, chatId);
  return chatId;
}

// ---------------------------------------------------------------------------
// User actions

function requireThread(db: Database, threadRowId: number): BoardflowInboxThreadRow {
  const thread = getBoardflowInboxThread(db, threadRowId);
  if (!thread) {
    throw new Error('Boardflow inbox thread not found');
  }
  return thread;
}

async function requireApi(
  projectId: number,
  createApi: BoardflowApiFactory = defaultCreateApi
): Promise<BoardflowApi> {
  const api = await createApi(projectId);
  if (!api) {
    throw new Error('Boardflow is not configured. Set BOARD_URL or run `board setup`.');
  }
  return api;
}

/**
 * Acknowledge the given items (local IDs) in Boardflow, then locally. Boardflow first, so that a
 * failure leaves them in the inbox. The caller gives the items that the user saw: an item that
 * came in later stays open. Returns the IDs of the items that were open, for an undo.
 */
export async function acknowledgeBoardflowInboxItems(
  db: Database,
  projectId: number,
  itemIds: readonly number[],
  options: { createApi?: BoardflowApiFactory } = {}
): Promise<number[]> {
  const items = getBoardflowInboxItemsByIds(db, projectId, itemIds).filter(
    (item) => item.acknowledged_at === null
  );
  if (items.length === 0) {
    return [];
  }
  const api = await requireApi(projectId, options.createApi);
  await api.acknowledgeInboxItems(items.map((item) => item.board_item_id));
  const ids = items.map((item) => item.id);
  markBoardflowInboxItemsAcknowledged(db, ids);
  return ids;
}

/** Undo an acknowledgement: open the items again in Boardflow, then locally. */
export async function reopenBoardflowItems(
  db: Database,
  projectId: number,
  itemIds: readonly number[],
  options: { createApi?: BoardflowApiFactory } = {}
): Promise<void> {
  const items = getBoardflowInboxItemsByIds(db, projectId, itemIds).filter(
    (item) => item.acknowledged_at !== null
  );
  if (items.length === 0) {
    return;
  }
  const api = await requireApi(projectId, options.createApi);
  await api.unacknowledgeInboxItems(items.map((item) => item.board_item_id));
  reopenBoardflowInboxItems(
    db,
    items.map((item) => item.id)
  );
}

/**
 * The idempotency key of a reply, so that a retry does not post twice. Boardflow keeps keys for
 * 24 hours. The same text can be a new reply to a different message, so the key has the message
 * that the reply answers, or the inbox items when there is no such message.
 */
export function boardflowReplyIdempotencyKey(
  threadRowId: number,
  body: string,
  target: { replyToMessageId?: string; itemIds: readonly number[] }
): string {
  const answers = target.replyToMessageId ?? [...target.itemIds].sort((a, b) => a - b);
  const hash = createHash('sha256')
    .update(JSON.stringify([body, answers]))
    .digest('hex')
    .slice(0, 32);
  return `tim-inbox-${threadRowId}-${hash}`;
}

/**
 * The messages that a reply can answer: the message IDs of the given inbox items that are
 * messages to the user (a mention or a reply on a subscribed thread), newest first and without
 * duplicates. The UI selects the first one by default. `items` must be in the order that
 * `listBoardflowInboxItemsForThread` gives (oldest first).
 */
export function listBoardflowReplyTargets(
  items: Pick<BoardflowInboxItemRow, 'reason' | 'message_id'>[]
): string[] {
  const targets: string[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (
      (item.reason === 'mention' || item.reason === 'subscribed_reply') &&
      item.message_id &&
      !targets.includes(item.message_id)
    ) {
      targets.push(item.message_id);
    }
  }
  return targets;
}

/**
 * Post a reply to the thread, then acknowledge the given items of it (`itemIds`, the local IDs of
 * the items that the user saw). When only the acknowledgement fails, the reply is posted and the
 * result has the error, so that the user does not post it again. The reply is marked as a reply
 * to `replyToMessageId`, which must be the message of a `mention` or `subscribed_reply` item of
 * the thread. Without it, the reply goes to the thread itself. The server does not choose a
 * message: a message that came in after the user saw the inbox cannot be the one they answer.
 */
export async function sendBoardflowInboxReply(
  db: Database,
  threadRowId: number,
  body: string,
  options: {
    createApi?: BoardflowApiFactory;
    replyToMessageId?: string;
    itemIds: readonly number[];
  }
): Promise<{ projectId: number; url: string; acknowledgeError: string | null }> {
  const text = body.trim();
  if (!text) {
    throw new Error('The reply must not be empty');
  }
  const thread = requireThread(db, threadRowId);
  if (!thread.thread_id) {
    throw new Error('This inbox entry is not a thread, so it cannot take a reply');
  }
  const { replyToMessageId } = options;
  // Check against all items, so that an item acknowledged elsewhere is still a valid target.
  if (
    replyToMessageId !== undefined &&
    !listBoardflowReplyTargets(listBoardflowInboxItemsForThread(db, threadRowId)).includes(
      replyToMessageId
    )
  ) {
    throw new Error('The selected message is not a message of this inbox thread');
  }
  const itemIds = listBoardflowInboxItemsForThread(db, threadRowId, { openOnly: true })
    .map((item) => item.id)
    .filter((id) => options.itemIds.includes(id));
  const api = await requireApi(thread.project_id, options.createApi);
  const message = await api.postMessage(thread.thread_id, text, {
    idempotencyKey: boardflowReplyIdempotencyKey(threadRowId, text, { replyToMessageId, itemIds }),
    replyToId: replyToMessageId,
  });
  recordBoardflowInboxReply(db, threadRowId, message.url);
  let acknowledgeError: string | null = null;
  try {
    await acknowledgeBoardflowInboxItems(db, thread.project_id, itemIds, options);
  } catch (err) {
    console.warn(
      `[boardflow_inbox] Could not acknowledge thread ${threadRowId} after a reply`,
      err
    );
    acknowledgeError = err instanceof Error ? err.message : String(err);
  }
  return { projectId: thread.project_id, url: message.url, acknowledgeError };
}
