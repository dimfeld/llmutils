<script lang="ts">
  import { onMount } from 'svelte';
  import PrDecisionStack from './PrDecisionStack.svelte';
  import { getStackDecisions } from '$lib/remote/pr_decisions.remote.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { isPrFixSessionChange } from '$lib/utils/pr_fix_events.js';
  import { shouldRefreshProjectPrs } from '$lib/utils/pr_update_events.js';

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
      <h2 class="text-sm font-semibold text-foreground">Decisions ({count})</h2>
      <p class="text-xs text-muted-foreground">
        These review items need your decision. Decide starts a session for a PR and all PRs below
        it.
      </p>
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
