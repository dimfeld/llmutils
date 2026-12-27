import type { Database } from 'bun:sqlite';

import type { AgentEvent } from '../agent_events.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * The transitions of project objects that agents can report, such as a PR that became ready to
 * merge. Producers in any process store them, and the web server routes them to the agent
 * conversations (`AgentEventReports`). Local only.
 *
 * The event key is the identity of the transition, not of an inbox item, so that a webhook, a poll,
 * and a repeated write of the same change give one event.
 */
export interface ProjectEventInput {
  eventKey: string;
  projectId: number | null;
  category: AgentEvent;
  /** Events of one object that wait together become one message. */
  objectKey: string;
  subject: string;
  status: string;
  /** The source link in the message text. */
  link: string;
  /** The link that the conversation view shows. */
  workHref: string;
  workLabel: string;
}

export interface ProjectEventRow {
  event_key: string;
  project_id: number | null;
  category: AgentEvent;
  object_key: string;
  subject: string;
  status: string;
  link: string;
  work_href: string;
  work_label: string;
  created_at: string;
  routed_at: string | null;
  /** The report that has this event. Null when the category is not selected. */
  delivery_id: string | null;
}

/** Store a transition. Returns false when it is stored already. */
export function recordProjectEvent(db: Database, event: ProjectEventInput): boolean {
  return (
    db
      .prepare(
        `INSERT INTO project_event
           (event_key, project_id, category, object_key, subject, status, link, work_href,
            work_label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(event_key) DO NOTHING`
      )
      .run(
        event.eventKey,
        event.projectId,
        event.category,
        event.objectKey,
        event.subject,
        event.status,
        event.link,
        event.workHref,
        event.workLabel
      ).changes > 0
  );
}

export function getProjectEvent(db: Database, eventKey: string): ProjectEventRow | null {
  return db
    .prepare<ProjectEventRow, [string]>('SELECT * FROM project_event WHERE event_key = ?')
    .get(eventKey);
}

export function listUnroutedProjectEvents(db: Database): ProjectEventRow[] {
  return db
    .prepare<ProjectEventRow, []>(
      'SELECT * FROM project_event WHERE routed_at IS NULL ORDER BY rowid'
    )
    .all();
}

export function setProjectEventRouted(
  db: Database,
  eventKey: string,
  deliveryId: string | null
): void {
  db.prepare(
    `UPDATE project_event SET routed_at = ${SQL_NOW_ISO_UTC}, delivery_id = ? WHERE event_key = ?`
  ).run(deliveryId, eventKey);
}

/** The pull request of an event. */
export interface PrEventTarget {
  projectId: number | null;
  prUrl: string;
  prNumber: number;
  /** `owner/repo`. */
  repo: string;
  title: string | null;
}

/**
 * Store an event of a pull request. `key` identifies the transition among the events of this pull
 * request.
 */
export function recordPrEvent(
  db: Database,
  pr: PrEventTarget,
  event: {
    key: string;
    category: AgentEvent;
    status: string;
  }
): boolean {
  return recordProjectEvent(db, {
    eventKey: `pr:${pr.prUrl}:${event.key}`,
    projectId: pr.projectId,
    category: event.category,
    objectKey: `pr:${pr.prUrl}`,
    subject: `PR ${pr.repo}#${pr.prNumber}${pr.title ? `: ${pr.title}` : ''}`,
    status: event.status,
    link: pr.prUrl,
    workHref: pr.projectId === null ? pr.prUrl : `/projects/${pr.projectId}/prs/${pr.prNumber}`,
    workLabel: 'Open PR',
  });
}

/**
 * The key of a review or a comment, from its author and time. The review event and the inbox
 * signal of one review get the same key.
 */
export function prFeedbackKey(actor: string, at: string): string {
  return `feedback:${actor.toLowerCase()}:${new Date(at).toISOString()}`;
}

/**
 * Store a change of the CI state of a pull request. A failure is one event until the checks pass
 * again, so a later failure is a new event, and a repeated report of one failure is not. Pending
 * checks change nothing.
 *
 * `at` is the time of the observed state, for a source that can deliver an old state again. A
 * failure that is older than the recorded recovery changes nothing. Omit it for the current state.
 */
export function recordPrCiState(
  db: Database,
  pr: PrEventTarget,
  state: 'failing' | 'passing',
  detail?: string | null,
  at?: string
): boolean {
  return db
    .transaction((): boolean => {
      const events = db
        .prepare<Pick<ProjectEventRow, 'event_key' | 'created_at'>, [string]>(
          `SELECT event_key, created_at FROM project_event
           WHERE object_key = ? AND category = 'prCiStatus' ORDER BY rowid`
        )
        .all(`pr:${pr.prUrl}`);
      const latest = events.at(-1);
      const isFailing = latest?.event_key.endsWith(':failed') ?? false;
      if (isFailing === (state === 'failing')) return false;
      const failed = state === 'failing';
      // Without a failure, the latest event is a recovery.
      if (failed && at && latest && Date.parse(latest.created_at) > Date.parse(at)) return false;
      return recordPrEvent(db, pr, {
        key: `ci:${events.length + 1}:${failed ? 'failed' : 'recovered'}`,
        category: 'prCiStatus',
        status: failed
          ? `CI failed${detail ? `: ${detail}` : ''}`
          : 'CI recovered. The checks pass again.',
      });
    })
    .immediate();
}
