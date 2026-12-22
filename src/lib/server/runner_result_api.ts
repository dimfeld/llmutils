// The action `result-write` of the runner HTTP API. A remote host sends its result records with it:
// records that only one process of the host writes, for example a job. See `docs/runner.md`.
//
// Use only the `db` of the context here, and never `getDatabase()`.

import { storeRemoteJob } from '$tim/db/job.js';
import type {
  JobResultRecord,
  ResultWriteRequest,
  ResultWriteResponse,
} from '$tim/plan_server/api_schema.js';
import { enqueueShepherdBotTriggerForRemoteJob } from '$tim/shepherd_bot/triggers.js';

import type { RunnerApiContext } from './runner_api.js';
import { RunnerApiError } from './runner_api_error.js';

type ToServerTime = (hostTime: string) => string;

/**
 * Returns a function that changes a time of the host clock to a time of the server clock. The host
 * sets `sentAt` immediately before the request, so the difference to `now` is the error of its clock.
 * This also makes the times of a late send correct.
 */
export function createServerTimeConverter(sentAt: string, now: Date = new Date()): ToServerTime {
  const differenceMs = now.getTime() - Date.parse(sentAt);
  return (hostTime) => new Date(Date.parse(hostTime) + differenceMs).toISOString();
}

/** Stores one record in one transaction. A repeated request changes nothing. */
export function writeResult(
  context: RunnerApiContext,
  { sentAt, record }: ResultWriteRequest
): ResultWriteResponse {
  const toServerTime = createServerTimeConverter(sentAt);
  context.db
    .transaction(() => {
      switch (record.kind) {
        case 'job':
          return writeJob(context, record, toServerTime);
      }
    })
    .immediate();
  return { ok: true };
}

function writeJob(
  { db, host }: RunnerApiContext,
  record: JobResultRecord,
  toServerTime: ToServerTime
): void {
  const stored = storeRemoteJob(db, host.host_id, {
    ...record,
    startedAt: toServerTime(record.startedAt),
    finishedAt: record.finishedAt && toServerTime(record.finishedAt),
  });
  if (!stored) {
    throw new RunnerApiError(409, `Job ${record.uuid} belongs to a different machine.`);
  }
  if (!stored.justEnded) return;
  // The job is more important than the trigger, so an error here must not reject the request.
  try {
    enqueueShepherdBotTriggerForRemoteJob(db, stored.job);
  } catch (err) {
    console.warn(
      `[runner_api] Failed to queue a shepherd bot trigger for job ${stored.job.id}`,
      err
    );
  }
}
