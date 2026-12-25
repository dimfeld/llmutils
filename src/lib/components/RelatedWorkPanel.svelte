<script lang="ts">
  import type { RelatedWork, RelatedWorkState } from '#lib/types/related_work.js';
  import { formatMessageTimestamp } from '#lib/utils/message_formatting.js';

  /**
   * The sessions and actions that one agent conversation started. A side column on wide screens,
   * and a collapsed list below the conversation on narrow ones.
   */
  let {
    work,
    error = null,
  }: {
    /** Without it, the list of the selected conversation loads. */
    work: RelatedWork | undefined;
    error?: string | null;
  } = $props();

  const STATE_LABELS: Record<RelatedWorkState, string> = {
    queued: 'Queued',
    unconfirmed: 'Unconfirmed',
    running: 'Running',
    needs_input: 'Needs input',
    idle: 'Idle',
    offline: 'Host offline',
    cancelled: 'Cancelled',
    failed: 'Failed',
    finished: 'Finished',
  };

  const STATE_CLASSES: Record<RelatedWorkState, string> = {
    queued: 'bg-muted text-muted-foreground',
    unconfirmed: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
    running: 'bg-blue-500/15 text-blue-800 dark:text-blue-300',
    needs_input: 'bg-violet-500/15 text-violet-800 dark:text-violet-300',
    idle: 'bg-green-500/15 text-green-800 dark:text-green-300',
    offline: 'bg-orange-500/15 text-orange-800 dark:text-orange-300',
    cancelled: 'bg-muted text-muted-foreground',
    failed: 'bg-red-500/15 text-red-800 dark:text-red-300',
    finished: 'bg-green-500/15 text-green-800 dark:text-green-300',
  };

  /** Only for narrow screens. */
  let open = $state(false);
</script>

<aside
  class="flex shrink-0 flex-col border-t border-border pb-(--safe-bottom) lg:min-h-0 lg:w-80 lg:border-t-0 lg:border-l lg:pb-0"
  aria-label="Related work"
>
  <button
    type="button"
    class="px-4 py-2 text-left text-sm font-semibold hover:bg-muted lg:hidden"
    aria-expanded={open}
    onclick={() => (open = !open)}
  >
    Related work{work ? ` (${work.total})` : ''}
  </button>
  <h2 class="hidden border-b border-border px-4 py-2 text-sm font-semibold lg:block">
    Related work
  </h2>
  <div
    class={[
      'max-h-[40vh] min-h-0 overflow-y-auto px-4 py-2 text-sm [overflow-wrap:anywhere] lg:block lg:max-h-none lg:flex-1',
      !open && 'hidden',
    ]}
  >
    {#if error}
      <p role="alert" class="pb-2 text-red-700 dark:text-red-400">
        The related work did not load: {error}
      </p>
    {/if}
    {#if !work}
      {#if !error}
        <p class="text-muted-foreground">Loading…</p>
      {/if}
    {:else if work.entries.length === 0}
      <p class="text-muted-foreground">This conversation did not start any work.</p>
    {:else}
      <ul class="flex flex-col gap-3">
        {#each work.entries as entry (entry.id)}
          <li class="min-w-0 rounded-md border border-border p-2">
            <div class="flex items-start justify-between gap-2">
              <span class="min-w-0 font-medium text-foreground">{entry.title}</span>
              <span
                class={[
                  'shrink-0 rounded-full px-2 py-0.5 text-xs font-medium',
                  STATE_CLASSES[entry.state],
                ]}
                data-testid="work-state"
              >
                {STATE_LABELS[entry.state]}
              </span>
            </div>
            <div class="mt-0.5 text-xs text-muted-foreground">
              {entry.kind === 'chat' ? 'Chat' : 'Action'} · {entry.project ?? 'No project'} · {entry.host}
              ·
              <time datetime={entry.createdAt}>{formatMessageTimestamp(entry.createdAt)}</time>
            </div>
            {#if entry.prompt}
              <p class="mt-1 line-clamp-3 text-muted-foreground" title={entry.prompt}>
                {entry.prompt}
              </p>
            {/if}
            {#if entry.error}
              <p class="mt-1 text-red-700 dark:text-red-400">{entry.error}</p>
            {/if}
            {#if entry.result}
              <div
                class="mt-1 max-h-32 overflow-y-auto border-l-2 border-border pl-2 whitespace-pre-wrap"
              >
                {entry.result}
              </div>
            {/if}
            {#if entry.link}
              <a
                href={entry.link.href}
                class="mt-1 inline-block text-primary underline-offset-2 hover:underline"
              >
                {entry.link.label}
              </a>
            {/if}
          </li>
        {/each}
      </ul>
      {#if work.total > work.entries.length}
        <p class="mt-2 text-xs text-muted-foreground">
          Only the newest {work.entries.length} of {work.total} are shown.
        </p>
      {/if}
    {/if}
  </div>
</aside>
