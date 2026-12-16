import type { Database } from 'bun:sqlite';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

export interface SlackDailyDigestMessageRow {
  workspace: string;
  channel: string;
  repo_full_name: string;
  digest_date: string;
  slack_channel: string;
  slack_ts: string;
  created_at: string;
  updated_at: string;
}

export interface UpsertSlackDailyDigestMessageInput {
  workspace: string;
  channel: string;
  repoFullName: string;
  digestDate: string;
  slackChannel: string;
  slackTs: string;
}

export function getSameDaySlackDailyDigestMessage(
  db: Database,
  workspace: string,
  channel: string,
  repoFullName: string,
  digestDate: string
): SlackDailyDigestMessageRow | undefined {
  const row = db
    .prepare(
      `
        SELECT
          workspace,
          channel,
          repo_full_name,
          digest_date,
          slack_channel,
          slack_ts,
          created_at,
          updated_at
        FROM slack_daily_digest_message
        WHERE workspace = ?
          AND channel = ?
          AND repo_full_name = ?
          AND digest_date = ?
      `
    )
    .get(workspace, channel, repoFullName, digestDate) as SlackDailyDigestMessageRow | null;

  return row ?? undefined;
}

export function getLatestSlackDailyDigestMessageBeforeDate(
  db: Database,
  workspace: string,
  channel: string,
  repoFullName: string,
  beforeDigestDate: string
): SlackDailyDigestMessageRow | undefined {
  const row = db
    .prepare(
      `
        SELECT
          workspace,
          channel,
          repo_full_name,
          digest_date,
          slack_channel,
          slack_ts,
          created_at,
          updated_at
        FROM slack_daily_digest_message
        WHERE workspace = ?
          AND channel = ?
          AND repo_full_name = ?
          AND digest_date < ?
        ORDER BY digest_date DESC, updated_at DESC
        LIMIT 1
      `
    )
    .get(workspace, channel, repoFullName, beforeDigestDate) as SlackDailyDigestMessageRow | null;

  return row ?? undefined;
}

export function getLatestSlackDailyDigestMessage(
  db: Database,
  workspace: string,
  channel: string,
  repoFullName: string
): SlackDailyDigestMessageRow | undefined {
  const row = db
    .prepare(
      `
        SELECT
          workspace,
          channel,
          repo_full_name,
          digest_date,
          slack_channel,
          slack_ts,
          created_at,
          updated_at
        FROM slack_daily_digest_message
        WHERE workspace = ?
          AND channel = ?
          AND repo_full_name = ?
        ORDER BY digest_date DESC, updated_at DESC
        LIMIT 1
      `
    )
    .get(workspace, channel, repoFullName) as SlackDailyDigestMessageRow | null;

  return row ?? undefined;
}

export function upsertSlackDailyDigestMessage(
  db: Database,
  input: UpsertSlackDailyDigestMessageInput
): void {
  const upsertInTransaction = db.transaction(
    (nextInput: UpsertSlackDailyDigestMessageInput): void => {
      db.prepare(
        `
          INSERT INTO slack_daily_digest_message (
            workspace,
            channel,
            repo_full_name,
            digest_date,
            slack_channel,
            slack_ts
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(workspace, channel, repo_full_name, digest_date) DO UPDATE SET
            slack_channel = excluded.slack_channel,
            slack_ts = excluded.slack_ts,
            updated_at = ${SQL_NOW_ISO_UTC}
        `
      ).run(
        nextInput.workspace,
        nextInput.channel,
        nextInput.repoFullName,
        nextInput.digestDate,
        nextInput.slackChannel,
        nextInput.slackTs
      );
    }
  );

  upsertInTransaction.immediate(input);
}

/** Returns the Slack timestamps of all digest messages that tim stored for one Slack channel ID. */
export function getSlackDailyDigestMessageTimestamps(
  db: Database,
  workspace: string,
  slackChannel: string
): Set<string> {
  const rows = db
    .prepare(
      'SELECT slack_ts FROM slack_daily_digest_message WHERE workspace = ? AND slack_channel = ?'
    )
    .all(workspace, slackChannel) as Array<{ slack_ts: string }>;

  return new Set(rows.map((row) => row.slack_ts));
}

/**
 * Moves a stored message to a new digest date, so a message that is reused on a later day keeps a
 * single row. The caller must make sure that no message is stored for the new date.
 */
export function moveSlackDailyDigestMessageToDate(
  db: Database,
  message: SlackDailyDigestMessageRow,
  digestDate: string
): void {
  db.prepare(
    `
      UPDATE slack_daily_digest_message
      SET digest_date = ?, updated_at = ${SQL_NOW_ISO_UTC}
      WHERE workspace = ?
        AND channel = ?
        AND repo_full_name = ?
        AND digest_date = ?
    `
  ).run(
    digestDate,
    message.workspace,
    message.channel,
    message.repo_full_name,
    message.digest_date
  );
}
