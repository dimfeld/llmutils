// Sends the pending result records of a remote host to the tim server.
//
// Write messages only with `warn()`. The output of some commands on stdout must be valid JSON or MCP
// protocol data.

import type { Database } from 'bun:sqlite';

import { debugLog, warn } from '../../logging.js';
import { getJobByUuid } from '../db/job.js';
import { getProjectById } from '../db/project.js';
import { readProofRunByRunId } from '../db/proof_run.js';
import type {
  JobResultRecord,
  ProofRunResultRecord,
  ResultRecord,
} from '../plan_server/api_schema.js';
import {
  PlanServerUnavailableError,
  type PlanServerClient,
  type PlanServerWriteRetry,
} from '../plan_server/client.js';
import { getPlanServer } from '../plan_server/mode.js';
import {
  deletePendingResult,
  getPendingResult,
  listPendingResults,
  setPendingResultError,
  type PendingResult,
  type ResultKind,
} from './pending.js';
import { readDraftReviewResult } from './draft_review_result.js';
import { limitReviewRecord, readReviewRecord } from './review_record.js';

interface ResultSender {
  /** Reads the newest local state of the record. Null when the local row does not exist. */
  read: (db: Database, uuid: string) => ResultRecord | null;
  /** Replaces values of the normal write retry, for example for large records. */
  retry?: Partial<PlanServerWriteRetry>;
}

/** To send a new kind of record, add it here, to `resultRecordSchema`, and to the server action. */
const RESULT_SENDERS: Record<Exclude<ResultKind, 'draft-review'>, ResultSender> = {
  job: { read: readJobRecord },
  // A review can have many MB, so an attempt must have more time than the total limit of a write.
  review: {
    read: readReviewRecord,
    retry: { timeoutMs: 5 * 60_000, attemptCanExceedTotal: true },
  },
  'proof-run': { read: readProofRunRecord },
};

function readProofRunRecord(db: Database, runId: string): ProofRunResultRecord | null {
  const read = readProofRunByRunId(db, runId);
  if (!read) return null;
  if ('error' in read) throw new Error(`Cannot send proof run ${runId}: ${read.error}`);
  const project = getProjectById(db, read.run.projectId);
  if (!project) return null;
  return {
    kind: 'proof-run',
    runId: read.run.runId,
    planUuid: read.run.planUuid,
    projectUuid: project.uuid,
    overall: read.run.overall,
    result: read.run.result,
    checkedCommit: read.run.checkedCommit,
    baseCommit: read.run.baseCommit,
    patchFiles: read.run.patchFiles,
    createdAt: read.run.createdAt,
  };
}

function readJobRecord(db: Database, uuid: string): JobResultRecord | null {
  const job = getJobByUuid(db, uuid);
  if (!job) return null;
  const project = job.project_id === null ? null : getProjectById(db, job.project_id);
  return {
    kind: 'job',
    uuid,
    projectUuid: project?.uuid ?? null,
    jobType: job.job_type,
    planId: job.plan_id,
    planUuid: job.plan_uuid,
    planTitle: job.plan_title,
    prUrl: job.pr_url,
    prNumber: job.pr_number,
    workspacePath: job.workspace_path,
    gitRemote: job.git_remote,
    buildSha: job.build_sha,
    buildTime: job.build_time,
    binaryPath: job.binary_path,
    ...(job.launch_request_id ? { launchRequestId: job.launch_request_id } : {}),
    status: job.status,
    startedAt: job.started_at,
    finishedAt: job.finished_at,
  };
}

export interface SendResultsOptions {
  /** Stops the send. The entries that are not sent stay pending. */
  signal?: AbortSignal;
  /** Send only these kinds. */
  kinds?: readonly ResultKind[];
  /** False makes only one attempt for each record. */
  retry?: boolean;
  /** Replaces the size limit of a review with file contents, for example in tests. */
  maxReviewBytes?: number;
}

export interface SendResultsSummary {
  sent: number;
  /** Not sent because the server was not available or the send stopped, or changed during the send. */
  pending: number;
  /** Not sent because of an error of this record. A later send tries it again. */
  refused: number;
}

/*
 * Only one send runs at a time for each database handle. The others wait in `tail`.
 *
 * A caller of `sendPendingResults()` waits for the result, so its send goes first: it stops the
 * background sends that run or wait. Its own pass then sends their records. Thus the caller waits
 * only for the time limit of one send, and an abort of a background send does not stop it.
 */
interface SendState {
  /** Settles after the last send. It never rejects. */
  tail: Promise<unknown>;
  /** Stops all background sends that started until now. */
  background: AbortController;
  /** The background send that waits for its start. It will see each change that exists now. */
  waiting: { signal: AbortSignal | undefined; done: Promise<void> } | null;
  /** The warnings that this process already gave, for example `job <uuid>`. */
  warned: Set<string>;
}

const sendStates = new WeakMap<Database, SendState>();

function getSendState(db: Database): SendState {
  let state = sendStates.get(db);
  if (!state) {
    state = {
      tail: Promise.resolve(),
      background: new AbortController(),
      waiting: null,
      warned: new Set(),
    };
    sendStates.set(db, state);
  }
  return state;
}

function warnOnce(state: SendState, key: string, message: string): void {
  if (state.warned.has(key)) return;
  state.warned.add(key);
  warn(message);
}

/** For a command that waited for a send, but some results are still pending. */
export function warnAboutUnsentResults(reason = ''): void {
  warn(
    `The tim server does not have all results of this machine${reason}. They are saved on this machine, and tim sends them later: with the next tim command, or with \`tim runner\`.`
  );
}

/**
 * Sends the pending results to the server, and waits for the end. It does nothing on a machine that
 * is not a remote host. An unavailable server or a refused record is not an error: see the summary.
 *
 * It stops the background sends. With `kinds`, the other kinds wait for the next background send.
 */
export async function sendPendingResults(
  db: Database,
  options: SendResultsOptions = {}
): Promise<SendResultsSummary> {
  const server = getPlanServer(db);
  if (!server) return { sent: 0, pending: 0, refused: 0 };
  const state = getSendState(db);
  state.background.abort();
  state.background = new AbortController();
  state.waiting = null;
  const send = state.tail.then(() => sendAll(db, server, state, options));
  state.tail = send.catch(() => undefined);
  return send;
}

/**
 * Starts a send with one attempt for each record. The caller does not have to wait. The promise
 * settles at the end of the send and never rejects.
 */
export function sendResultsInBackground(
  db: Database,
  { signal }: Pick<SendResultsOptions, 'signal'> = {}
): Promise<void> {
  const server = getPlanServer(db);
  if (!server) return Promise.resolve();
  const state = getSendState(db);
  if (state.waiting && state.waiting.signal === signal) return state.waiting.done;

  const stop = state.background.signal;
  const run = async (): Promise<void> => {
    if (state.waiting === waiting) state.waiting = null;
    try {
      await sendAll(db, server, state, {
        signal: signal ? AbortSignal.any([signal, stop]) : stop,
        retry: false,
      });
    } catch (err) {
      // For example, a test or the end of the process closed the database. The entries stay.
      debugLog(`Failed to send the pending results: ${err as Error}`);
    }
  };
  const waiting = { signal, done: state.tail.then(run) };
  state.waiting = waiting;
  state.tail = waiting.done;
  return waiting.done;
}

async function sendAll(
  db: Database,
  server: PlanServerClient,
  state: SendState,
  { signal, kinds, retry = true, maxReviewBytes }: SendResultsOptions
): Promise<SendResultsSummary> {
  const summary: SendResultsSummary = { sent: 0, pending: 0, refused: 0 };
  if (signal?.aborted) return summary;
  const entries = listPendingResults(db, kinds);
  for (const [index, { kind, record_uuid }] of entries.entries()) {
    // Read the entry again: a different process can have sent it, or the record changed.
    const entry = getPendingResult(db, kind, record_uuid);
    if (!entry) continue;
    const outcome = await sendEntry(db, server, state, entry, {
      signal,
      retry,
      maxReviewBytes,
    });
    if (outcome === 'stopped') {
      summary.pending += entries.length - index;
      break;
    }
    if (outcome !== 'deleted') summary[outcome] += 1;
  }
  return summary;
}

async function sendEntry(
  db: Database,
  server: PlanServerClient,
  state: SendState,
  entry: PendingResult,
  {
    signal,
    retry,
    maxReviewBytes,
  }: Pick<SendResultsOptions, 'signal' | 'maxReviewBytes'> & { retry: boolean }
): Promise<keyof SendResultsSummary | 'deleted' | 'stopped'> {
  if (signal?.aborted) return 'stopped';
  try {
    if (entry.kind === 'draft-review') {
      const result = readDraftReviewResult(db, entry.record_uuid);
      if (!result) {
        deletePendingResult(db, entry);
        return 'deleted';
      }
      await server.sendDraftReviewResult(result, {
        signal,
        retry: retry ? {} : { retryDelaysMs: [] },
      });
    } else {
      const sender = RESULT_SENDERS[entry.kind];
      let record = sender.read(db, entry.record_uuid);
      if (!record) {
        deletePendingResult(db, entry);
        return 'deleted';
      }
      if (record.kind === 'review') {
        const limited = limitReviewRecord(record, maxReviewBytes);
        if (limited !== record) {
          warnOnce(
            state,
            `size ${record.uuid}`,
            `Review ${record.uuid} is too large for one request to the tim server. tim sends it without the contents of the files. The guide, the issues, and the patches are complete.`
          );
        }
        record = limited;
      }
      await server.writeResult(record, {
        signal,
        retry: { ...sender.retry, ...(retry ? {} : { retryDelaysMs: [] }) },
      });
    }
  } catch (err) {
    if (signal?.aborted || err instanceof PlanServerUnavailableError) return 'stopped';
    const message = err instanceof Error ? err.message : String(err);
    setPendingResultError(db, entry, message);
    const key = `${entry.kind} ${entry.record_uuid}`;
    warnOnce(
      state,
      key,
      `Cannot send the result of ${key} to the tim server: ${message.replace(/\.$/, '')}. The result is saved on this machine, and tim tries again later.`
    );
    return 'refused';
  }
  return deletePendingResult(db, entry) ? 'sent' : 'pending';
}
