import { SvelteMap } from 'svelte/reactivity';

const STORAGE_KEY = 'tim:boardflow-inbox-drafts';

/** What the user typed for a thread. */
export interface BoardflowReplyDraft {
  /** The reply text. Undefined while the user did not change the suggested reply. */
  text?: string;
  /** The message that the reply answers, after the user chose one or started to type. */
  target?: string;
}

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function parseDrafts(json: string | null): Array<[number, BoardflowReplyDraft]> {
  if (!json) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const drafts: Array<[number, BoardflowReplyDraft]> = [];
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const id = Number(key);
    if (!Number.isInteger(id) || !value || typeof value !== 'object') continue;
    const { text, target } = value as Record<string, unknown>;
    drafts.push([
      id,
      {
        ...(typeof text === 'string' ? { text } : {}),
        ...(typeof target === 'string' ? { target } : {}),
      },
    ]);
  }
  return drafts;
}

/**
 * The replies that the user typed but did not send, by thread. They stay in the browser storage,
 * so that a reload or a visit to another page does not lose them.
 */
export class BoardflowReplyDrafts {
  readonly #drafts: SvelteMap<number, BoardflowReplyDraft>;
  readonly #storage: DraftStorage | null;

  constructor(storage: DraftStorage | null) {
    this.#storage = storage;
    let stored: string | null = null;
    try {
      stored = storage?.getItem(STORAGE_KEY) ?? null;
    } catch {
      // The browser can block the storage. Then the drafts stay in memory only.
    }
    this.#drafts = new SvelteMap(parseDrafts(stored));
  }

  get(threadId: number): BoardflowReplyDraft | undefined {
    return this.#drafts.get(threadId);
  }

  text(threadId: number): string | undefined {
    return this.#drafts.get(threadId)?.text;
  }

  target(threadId: number): string | undefined {
    return this.#drafts.get(threadId)?.target;
  }

  set(threadId: number, draft: BoardflowReplyDraft): void {
    this.#drafts.set(threadId, draft);
    this.#save();
  }

  update(threadId: number, changes: BoardflowReplyDraft): void {
    this.set(threadId, { ...this.#drafts.get(threadId), ...changes });
  }

  /** Forget the text, but keep the message that the reply answers. */
  clearText(threadId: number): void {
    const draft = this.#drafts.get(threadId);
    if (!draft) return;
    if (draft.target === undefined) this.delete(threadId);
    else this.set(threadId, { target: draft.target });
  }

  delete(threadId: number): void {
    if (this.#drafts.delete(threadId)) this.#save();
  }

  /** Forget the drafts of threads that are no longer in the inbox. */
  keepOnly(threadIds: ReadonlySet<number>): void {
    let changed = false;
    for (const id of [...this.#drafts.keys()]) {
      if (!threadIds.has(id)) changed = this.#drafts.delete(id) || changed;
    }
    if (changed) this.#save();
  }

  #save(): void {
    try {
      if (this.#drafts.size === 0) this.#storage?.removeItem(STORAGE_KEY);
      else this.#storage?.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(this.#drafts)));
    } catch {
      // The storage is full or blocked. The drafts stay in memory.
    }
  }
}
