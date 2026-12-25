/** The related work list of an agent conversation. */

export type RelatedWorkState =
  | 'queued'
  | 'unconfirmed'
  | 'running'
  | 'needs_input'
  | 'idle'
  | 'offline'
  | 'cancelled'
  | 'failed'
  | 'finished';

export interface RelatedWorkEntry {
  /** The launch ID of an action, or the chat ID. It does not change with the state. */
  id: string;
  kind: 'chat' | 'action';
  title: string;
  /** `chat`, or the name of the plan or PR action. */
  action: string;
  project: string | null;
  host: string;
  state: RelatedWorkState;
  /** The start of the prompt of a chat. */
  prompt: string | null;
  /** The end of the result. */
  result: string | null;
  error: string | null;
  /** The connection of the session, when the server has one. */
  connectionId: string | null;
  /** The session page, or else the plan or PR page. */
  link: { href: string; label: 'Open session' | 'Open plan' | 'Open PR' } | null;
  createdAt: string;
}

export interface RelatedWork {
  conversationId: string;
  /** Newest first. */
  entries: RelatedWorkEntry[];
  /** The number of entries before the list was cut. */
  total: number;
}
