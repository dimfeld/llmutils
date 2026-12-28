<script lang="ts">
  import { onMount } from 'svelte';
  import { getStackDecisions } from '#lib/remote/pr_decisions.remote.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { getDecideDescription, getDecideLabel } from '#lib/utils/pr_decide_target.js';
  import { isPrFixSessionChange } from '#lib/utils/pr_fix_events.js';
  import { shouldRefreshProjectPrs } from '#lib/utils/pr_update_events.js';
  import ActiveSessionLink from './ActiveSessionLink.svelte';
  import PrDecideDialog from './PrDecideDialog.svelte';
  import { PrDecideLauncher } from './pr_decide_launcher.svelte.js';

  /**
   * The Decide button of one PR, for pages that do not show the decisions of the stack. It shows
   * nothing when the PR and the PRs below it have no open decisions. Use a `{#key}` block when the
   * PR can change, so that a session that starts for one PR does not affect a different PR.
   */
  let {
    projectId,
    prUrl,
    class: className = '',
  }: {
    projectId: string;
    prUrl: string;
    class?: string;
  } = $props();

  const sessionManager = useSessionManager();

  // `current` and not `await`: the page must not wait for this button, or fail because of it.
  let query = $derived(getStackDecisions({ projectId }));
  let stacks = $derived(query.current ?? []);
  let stack = $derived(stacks.find((entry) => entry.prs.some((pr) => pr.prUrl === prUrl)) ?? null);
  let pr = $derived(stack?.prs.find((entry) => entry.prUrl === prUrl) ?? null);
  const launcher = new PrDecideLauncher(() => stack);

  onMount(() =>
    sessionManager.onEvent((eventName, event) => {
      if (
        isPrFixSessionChange(eventName, event) ||
        (eventName === 'pr:updated' && shouldRefreshProjectPrs(event, projectId))
      ) {
        void query.refresh().catch(() => {});
      }
    })
  );

  const amber =
    'text-amber-700 transition-colors hover:bg-amber-50 hover:text-amber-900 dark:text-amber-400 dark:hover:bg-amber-950/30 dark:hover:text-amber-300';
</script>

{#if stack && pr}
  {#if launcher.activeSession?.connectionId}
    <ActiveSessionLink
      projectId={String(stack.projectId)}
      connectionId={launcher.activeSession.connectionId}
      class={`${amber} ${className}`}
    />
  {:else}
    <button
      type="button"
      onclick={() => pr && launcher.openDialog(pr)}
      disabled={launcher.disabled}
      title={getDecideDescription(pr)}
      class={[amber, 'disabled:cursor-not-allowed disabled:opacity-50', className]}
    >
      {launcher.launch ? 'Starting...' : getDecideLabel(pr)}
    </button>
  {/if}
  <PrDecideDialog {stack} {launcher} />
{/if}
