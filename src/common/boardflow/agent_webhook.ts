/**
 * Boardflow agent webhook events, as the tim webhook relay stores them.
 *
 * Boardflow sends signed events to the webhook of an agent when work for that agent happens
 * (see the "Agent webhooks" section of the Boardflow API docs). The relay checks the signature
 * and stores the raw body with the event type `boardflow.<type>`. The web server reads it in the
 * same ingest pass as the GitHub events.
 */

export const BOARDFLOW_WEBHOOK_EVENT_TYPE_PREFIX = 'boardflow.';

export type BoardflowAgentEventType =
  | 'issue.delegated'
  | 'issue.undelegated'
  | 'issue.message_created'
  | 'issue.status_changed'
  | 'kb_integration.queued'
  | 'ping';

const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set<BoardflowAgentEventType>([
  'issue.delegated',
  'issue.undelegated',
  'issue.message_created',
  'issue.status_changed',
  'kb_integration.queued',
  'ping',
]);

export interface BoardflowAgentEventActor {
  actorId: string;
  displayName: string;
  personHandle: string | null;
}

export interface BoardflowAgentEventIssue {
  number: number;
  identifier: string;
  threadId: string;
  title: string;
  url: string;
  /** The status when Boardflow sent the event, not when the event happened. */
  status: string;
  category: string | null;
  delegateActorId: string | null;
  assigneePersonId: string | null;
  version: number;
}

export interface BoardflowAgentEventChange {
  from: string | null;
  to: string | null;
}

export interface BoardflowAgentEvent {
  /** The Boardflow activity event ID. For a ping, the ID of the test delivery. */
  id: string;
  /** The activity event sequence number. Null for a ping. */
  seq: number | null;
  type: BoardflowAgentEventType;
  createdAt: string;
  agent: { actorId: string; displayName: string };
  /** Who made the change. Null for a ping. */
  actor: BoardflowAgentEventActor | null;
  /** Null for a ping and for `kb_integration.queued`. */
  issue: BoardflowAgentEventIssue | null;
  /** Only for `issue.message_created`. */
  message: { id: string; authorActorId: string; body: string } | null;
  changes: Record<string, BoardflowAgentEventChange>;
  /**
   * The delegation action that the person chose. Only in `issue.delegated`, and only when the
   * agent has delegation actions and the person chose one.
   */
  action: BoardflowDelegationAction | null;
  /** Only for `kb_integration.queued`. */
  kbQueue?: BoardflowKbQueueEvent;
}

/** A handoff that entered the KB integration queue of Boardflow. */
export interface BoardflowKbQueueEvent {
  integrationId: string;
  /** The issue key or the project name of the handoff, for logs. */
  source: string;
  /** The stored prompt that tells the agent what to do, or null when nobody set it. */
  prompt: string | null;
}

export interface BoardflowDelegationAction {
  /** The value that the agent acts on, such as `run`. */
  value: string;
  /** The label that the person saw. */
  label: string;
}

function parseAction(value: unknown): BoardflowDelegationAction | null {
  const action = asRecord(value);
  if (!action || typeof action.value !== 'string' || !action.value) {
    return null;
  }
  return { value: action.value, label: stringOrNull(action.label) ?? action.value };
}

export function isBoardflowWebhookEventType(eventType: string): boolean {
  return eventType.startsWith(BOARDFLOW_WEBHOOK_EVENT_TYPE_PREFIX);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseActor(value: unknown): BoardflowAgentEventActor | null {
  const actor = asRecord(value);
  if (!actor || typeof actor.actor_id !== 'string') {
    return null;
  }
  const person = asRecord(actor.person);
  return {
    actorId: actor.actor_id,
    displayName: stringOrNull(actor.display_name) ?? actor.actor_id,
    personHandle: person ? stringOrNull(person.handle) : null,
  };
}

function parseIssue(value: unknown): BoardflowAgentEventIssue | null {
  const issue = asRecord(value);
  if (
    !issue ||
    typeof issue.number !== 'number' ||
    typeof issue.identifier !== 'string' ||
    typeof issue.thread_id !== 'string'
  ) {
    return null;
  }
  return {
    number: issue.number,
    identifier: issue.identifier,
    threadId: issue.thread_id,
    title: stringOrNull(issue.title) ?? issue.identifier,
    url: stringOrNull(issue.url) ?? '',
    status: stringOrNull(issue.status) ?? 'unknown',
    category: stringOrNull(issue.category),
    delegateActorId: stringOrNull(issue.delegate_actor_id),
    assigneePersonId: stringOrNull(issue.assignee_person_id),
    version: typeof issue.version === 'number' ? issue.version : 0,
  };
}

function parseChanges(value: unknown): Record<string, BoardflowAgentEventChange> {
  const changes = asRecord(value);
  if (!changes) {
    return {};
  }
  const result: Record<string, BoardflowAgentEventChange> = {};
  for (const [key, raw] of Object.entries(changes)) {
    const change = asRecord(raw);
    if (change) {
      result[key] = { from: stringOrNull(change.from), to: stringOrNull(change.to) };
    }
  }
  return result;
}

function parseKbQueue(body: Record<string, unknown>): BoardflowKbQueueEvent | null {
  const integration = asRecord(body.integration);
  if (!integration || typeof integration.id !== 'string') {
    return null;
  }
  const prompt = stringOrNull(body.prompt);
  return {
    integrationId: integration.id,
    source:
      stringOrNull(asRecord(integration.issue)?.identifier) ??
      stringOrNull(asRecord(integration.project)?.name) ??
      integration.id,
    prompt: prompt?.trim() ? prompt : null,
  };
}

/**
 * Parse a relay event into a Boardflow agent event. Returns null for an unknown event type or a
 * body that does not have the required fields. An issue event must have an issue, and a KB queue
 * event must have an integration.
 */
export function parseBoardflowAgentEvent(
  eventType: string,
  payloadJson: string
): BoardflowAgentEvent | null {
  const type = isBoardflowWebhookEventType(eventType)
    ? eventType.slice(BOARDFLOW_WEBHOOK_EVENT_TYPE_PREFIX.length)
    : eventType;
  if (!KNOWN_EVENT_TYPES.has(type)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return null;
  }

  const body = asRecord(parsed);
  const agent = asRecord(body?.agent);
  if (!body || typeof body.id !== 'string' || !agent || typeof agent.actor_id !== 'string') {
    return null;
  }

  const issue = parseIssue(body.issue);
  const kbQueue = type === 'kb_integration.queued' ? parseKbQueue(body) : null;
  if (type === 'kb_integration.queued' ? !kbQueue : type !== 'ping' && !issue) {
    return null;
  }

  const message = asRecord(body.message);

  return {
    id: body.id,
    seq: typeof body.seq === 'number' ? body.seq : null,
    type: type as BoardflowAgentEventType,
    createdAt: stringOrNull(body.created_at) ?? new Date().toISOString(),
    agent: {
      actorId: agent.actor_id,
      displayName: stringOrNull(agent.display_name) ?? agent.actor_id,
    },
    actor: parseActor(body.actor),
    issue,
    message:
      message && typeof message.id === 'string' && typeof message.body === 'string'
        ? {
            id: message.id,
            authorActorId: stringOrNull(message.author_actor_id) ?? '',
            body: message.body,
          }
        : null,
    changes: parseChanges(body.changes),
    action: type === 'issue.delegated' ? parseAction(body.action) : null,
    ...(kbQueue ? { kbQueue } : {}),
  };
}
