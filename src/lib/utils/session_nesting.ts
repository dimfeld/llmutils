import type { SessionData, SessionGroup } from '#lib/types/session.js';
import { isSessionRunning } from './session_status.js';

/** A chat ID has more than one session when the connection of an earlier process is still in the list. */
function indexByChatId(sessions: Iterable<SessionData>): Map<string, SessionData> {
  const byChatId = new Map<string, SessionData>();
  for (const session of sessions) {
    const chatId = session.sessionInfo.projectChatId;
    if (!chatId) continue;
    const existing = byChatId.get(chatId);
    if (!existing || (!isSessionRunning(existing.status) && isSessionRunning(session.status))) {
      byChatId.set(chatId, session);
    }
  }
  return byChatId;
}

/** The session that started this one, or null when it is not in the list. */
export function findParentSession(
  session: SessionData,
  sessions: Iterable<SessionData>
): SessionData | null {
  if (!session.parentChatId) return null;
  return indexByChatId(sessions).get(session.parentChatId) ?? null;
}

/** The sessions in the list that this session started, oldest first. */
export function listChildSessions(
  session: SessionData,
  sessions: Iterable<SessionData>
): SessionData[] {
  const chatId = session.sessionInfo.projectChatId;
  if (!chatId) return [];
  return [...sessions]
    .filter((candidate) => candidate.parentChatId === chatId)
    .sort((a, b) => a.connectedAt.localeCompare(b.connectedAt));
}

/**
 * Moves each child session directly below its parent, also when the parent is in another group. A
 * child whose parent is not in the list stays in its own group. Each session stays in the result
 * exactly one time, and a group that has no sessions left is removed.
 */
export function nestChildSessions(
  groups: readonly SessionGroup[],
  compare: (a: SessionData, b: SessionData) => number
): SessionGroup[] {
  const sessions = groups.flatMap((group) => group.sessions);
  const byChatId = indexByChatId(sessions);
  const children = new Map<SessionData, SessionData[]>();
  const roots = new Set<SessionData>();
  for (const session of sessions) {
    const parent = session.parentChatId ? byChatId.get(session.parentChatId) : undefined;
    if (!parent) {
      roots.add(session);
      continue;
    }
    const siblings = children.get(parent);
    if (siblings) siblings.push(session);
    else children.set(parent, [session]);
  }
  for (const siblings of children.values()) siblings.sort(compare);

  const placed = new Set<SessionData>();
  const branches = new Map<SessionData, Array<{ session: SessionData; level: number }>>();
  const placeBranch = (root: SessionData): void => {
    const branch: Array<{ session: SessionData; level: number }> = [];
    const visit = (session: SessionData, level: number): void => {
      if (placed.has(session)) return;
      placed.add(session);
      branch.push({ session, level });
      for (const child of children.get(session) ?? []) visit(child, level + 1);
    };
    visit(root, 0);
    branches.set(root, branch);
  };
  for (const root of roots) placeBranch(root);
  // Only cycles and the sessions below them are left. The first one that is found becomes a root.
  for (const session of sessions) {
    if (!placed.has(session)) placeBranch(session);
  }

  return groups.flatMap((group) => {
    const rows = group.sessions.flatMap((session) => branches.get(session) ?? []);
    if (rows.length === 0) return [];
    return [
      {
        ...group,
        sessions: rows.map((row) => row.session),
        nestingLevels: new Map(
          rows.flatMap(({ session, level }) =>
            level > 0 ? [[session.connectionId, level] as const] : []
          )
        ),
      },
    ];
  });
}
