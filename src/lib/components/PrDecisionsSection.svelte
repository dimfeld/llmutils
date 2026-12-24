<script lang="ts">
  import { onMount } from 'svelte';
  import PrDecisionStack from './PrDecisionStack.svelte';
  import { getStackDecisions, startPrDecide } from '#lib/remote/pr_decisions.remote.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { isPrFixSessionChange } from '#lib/utils/pr_fix_events.js';
  import { shouldRefreshProjectPrs } from '#lib/utils/pr_update_events.js';
  import { findActiveStackSession, getStackDecideTarget } from '#lib/utils/pr_decide_target.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';

  let {
    projectId,
    projectNamesById = {},
    emptyMessage = null,
  }: {
    projectId: string;
    /** Set for All Projects, to show the project of each stack. */
    projectNamesById?: Record<number, string>;
    /** Text to show when no decisions are open. Without it, the section shows nothing. */
    emptyMessage?: string | null;
  } = $props();

  const sessionManager = useSessionManager();

  let stacks = $derived(await getStackDecisions({ projectId }));
  let count = $derived(
    stacks.reduce(
      (total, stack) => total + stack.prs.reduce((sum, pr) => sum + pr.decisions.length, 0),
      0
    )
  );

  /** The stacks without a running session, with the PR to start the decide session on. */
  let startableStacks = $derived(
    stacks.flatMap((stack) => {
      const target = getStackDecideTarget(stack);
      const busy = findActiveStackSession(stack, (url, commands) =>
        sessionManager.hasActiveSessionForPr(url, commands)
      );
      return target && !busy ? [{ stack, target }] : [];
    })
  );

  let startingAll = $state(false);
  let startAllMessage = $state<string | null>(null);

  /** Start a decide session for each stack that has no running session, one after the other. */
  async function startAll(): Promise<void> {
    if (startingAll) return;
    startingAll = true;
    startAllMessage = null;
    let started = 0;
    let running = 0;
    const errors: string[] = [];
    try {
      for (const { stack, target } of startableStacks) {
        try {
          // Each stack starts on the host of its project policy.
          const result = await startPrDecide({
            projectId: stack.projectId,
            prNumber: target.prNumber,
          });
          if (result.status === 'unknown') {
            errors.push(`#${target.prNumber}: ${result.message}`);
          } else if (result.status === 'started') {
            started += 1;
          } else {
            running += 1;
          }
        } catch (err) {
          errors.push(`#${target.prNumber}: ${extractRemoteErrorMessage(err)}`);
        }
      }
    } finally {
      startingAll = false;
    }
    startAllMessage = [
      `Started ${started} session${started === 1 ? '' : 's'}.`,
      running > 0
        ? `${running} stack${running === 1 ? ' already has' : 's already have'} a session.`
        : null,
      errors.length > 0 ? `Failed: ${errors.join('; ')}` : null,
    ]
      .filter(Boolean)
      .join(' ');
  }

  onMount(() =>
    sessionManager.onEvent((eventName, event) => {
      if (
        isPrFixSessionChange(eventName, event) ||
        (eventName === 'pr:updated' && shouldRefreshProjectPrs(event, projectId))
      ) {
        void getStackDecisions({ projectId }).refresh();
      }
    })
  );

  /** The section can load after the page, when the browser already looked for the link target. */
  function scrollToLinkTarget(section: HTMLElement): void {
    if (window.location.hash === `#${section.id}`) {
      section.scrollIntoView();
    }
  }
</script>

{#if count > 0}
  <section
    id="decisions"
    aria-label="Decisions"
    class="scroll-mt-4 space-y-3"
    {@attach scrollToLinkTarget}
  >
    <div>
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-sm font-semibold text-foreground">Decisions ({count})</h2>
        {#if startableStacks.length > 0}
          <button
            type="button"
            onclick={startAll}
            disabled={startingAll}
            title="Start a decide session for each stack without a running session. Each session starts on the PR nearest the tip of its stack."
            class="shrink-0 rounded-md border border-amber-200 px-2 py-1 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-amber-900/60 dark:text-amber-400 dark:hover:bg-amber-950/30"
          >
            {startingAll ? 'Starting...' : `Decide all (${startableStacks.length})`}
          </button>
        {/if}
      </div>
      <p class="text-xs text-muted-foreground">
        These review items need your decision. Decide starts a session for a PR and all PRs below
        it.
      </p>
      {#if startAllMessage}
        <p class="mt-1 text-xs text-muted-foreground" role="status">{startAllMessage}</p>
      {/if}
    </div>
    {#each stacks as stack (stack.stackPrUrls[0])}
      <PrDecisionStack {stack} projectName={projectNamesById[stack.projectId] ?? null} />
    {/each}
  </section>
{:else if emptyMessage}
  <p
    class="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground"
  >
    {emptyMessage}
  </p>
{/if}
