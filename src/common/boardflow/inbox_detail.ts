/**
 * Short, readable details of a Boardflow activity event, such as "In progress → In review"
 * for a status change. The inbox shows them next to the reason of an item, so that the user
 * does not have to open the thread to see what changed.
 */

/** Turn a Boardflow enum value such as `in_review` into "In review". */
export function humanizeBoardflowValue(value: string): string {
  const text = value.replace(/_/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : value;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return 'none';
  }
  if (typeof value === 'string') {
    // Keep free text as it is. Change only enum-like values such as `in_review`.
    return /^[a-z0-9_]+$/.test(value) ? humanizeBoardflowValue(value) : value;
  }
  if (typeof value === 'boolean') {
    return value ? 'yes' : 'no';
  }
  if (typeof value === 'number') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.length ? value.map((entry) => formatValue(entry)).join(', ') : 'none';
  }
  return JSON.stringify(value);
}

/** True for fields that hold internal IDs, which mean nothing to a person. */
function isIdField(field: string): boolean {
  return field === 'id' || field.endsWith('_id') || field.endsWith('_ids');
}

function fieldLabel(field: string): string {
  return humanizeBoardflowValue(field.replace(/_person_id$|_id$|_ids$/, ''));
}

function describeChange(field: string, change: unknown): string {
  const label = fieldLabel(field);
  if (isIdField(field)) {
    return `${label} changed`;
  }
  if (change && typeof change === 'object' && 'to' in change) {
    const { from, to } = change as { from?: unknown; to?: unknown };
    if (field === 'description' || field === 'body') {
      return `${label} changed`;
    }
    return from === undefined
      ? `${label}: ${formatValue(to)}`
      : `${label}: ${formatValue(from)} → ${formatValue(to)}`;
  }
  return `${label} changed`;
}

function describeChanges(changes: unknown): string | null {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    return null;
  }
  const parts = Object.entries(changes as Record<string, unknown>).map(([field, change]) =>
    describeChange(field, change)
  );
  return parts.length ? parts.join('; ') : null;
}

function join(parts: Array<string | null | false | undefined>): string | null {
  const kept = parts.filter((part): part is string => !!part);
  return kept.length ? kept.join(' · ') : null;
}

/**
 * The details of an event, or null when the event has nothing to add to the reason and the
 * excerpt (for example a new message).
 */
export function describeBoardflowEventDetail(
  eventType: string | null | undefined,
  payload: Record<string, unknown> | null | undefined
): string | null {
  if (!eventType || !payload || typeof payload !== 'object') {
    return null;
  }
  switch (eventType) {
    case 'issue.status_changed': {
      const from = str(payload.from);
      const to = str(payload.to);
      const status =
        from && to
          ? `${humanizeBoardflowValue(from)} → ${humanizeBoardflowValue(to)}`
          : to
            ? `Now ${humanizeBoardflowValue(to)}`
            : null;
      const resolution = str(payload.resolution);
      return join([
        status,
        resolution && `Resolution: ${humanizeBoardflowValue(resolution)}`,
        str(payload.resolution_summary),
      ]);
    }
    case 'issue.created':
    case 'issue.promoted': {
      const category = str(payload.category);
      const priority = str(payload.priority);
      const status = str(payload.status);
      return join([
        eventType === 'issue.created'
          ? category
            ? `New ${humanizeBoardflowValue(category).toLowerCase()} issue`
            : 'New issue'
          : 'Promoted to an issue',
        status && `Status: ${humanizeBoardflowValue(status)}`,
        priority && priority !== 'none' && `Priority: ${humanizeBoardflowValue(priority)}`,
      ]);
    }
    case 'thread.created': {
      const category = str(payload.category);
      return category ? `New ${humanizeBoardflowValue(category).toLowerCase()}` : 'New thread';
    }
    case 'link.added': {
      const title = str(payload.title) ?? str(payload.url);
      return title ? `Link added: ${title}` : 'Link added';
    }
    case 'link.removed':
      return 'Link removed';
    case 'relationship.added':
    case 'relationship.removed': {
      const type = str(payload.type);
      const verb = eventType === 'relationship.added' ? 'added' : 'removed';
      return type ? `${humanizeBoardflowValue(type)} relationship ${verb}` : `Relationship ${verb}`;
    }
    case 'milestone.added': {
      const title = str(payload.title);
      const due = str(payload.due_date);
      return join([title ? `Milestone added: ${title}` : 'Milestone added', due && `Due ${due}`]);
    }
    case 'project.created': {
      const name = str(payload.name);
      return name ? `New project: ${name}` : 'New project';
    }
    case 'review.requested': {
      // A request to the person directly has no team, and the reason says enough.
      const team = payload.team as Record<string, unknown> | null | undefined;
      const name = team && typeof team === 'object' ? (str(team.name) ?? str(team.slug)) : null;
      return name ? `For the team ${name}` : null;
    }
    case 'message.created':
    case 'message.edited':
      return null;
    default:
      return describeChanges(payload.changes);
  }
}
