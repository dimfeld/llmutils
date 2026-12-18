<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ActiveSessionLink from './ActiveSessionLink.svelte';
  import PrFixItemText from './PrFixItemText.svelte';
  import { startPrDecide } from '$lib/remote/pr_decisions.remote.js';
  import type { PrDecisionsSummary, StackDecisionsSummary } from '$lib/server/pr_decisions.js';
  import type { SessionData } from '$lib/types/session.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { SHEPHERD_BOT_FIX_COMMANDS } from '$tim/shepherd_bot/fix_commands.js';

  /** After this time without a session, the user can try again. */
  const LAUNCH_TIMEOUT_MS = 30_000;

  let {
    stack,
    projectName = null,
  }: {
    stack: StackDecisionsSummary;
    projectName?: string | null;
  } = $props();

  const sessionManager = useSessionManager();

  // Only one session can run in a stack, so all buttons of the stack share this state.
  let launch = $state.raw<{ prUrl: string; started: boolean } | null>(null);
  let message = $state<string | null>(null);
  /** The session that the server reported when it refused a start. */
  let blockingConnectionId = $state<string | null>(null);
  let launchTimer: ReturnType<typeof setTimeout> | undefined;

  let activeSession = $derived(
    stack.stackPrUrls
      .map((url) => sessionManager.hasActiveSessionForPr(url, [...SHEPHERD_BOT_FIX_COMMANDS]))
      .find((session) => session.active)
  );
  let disabled = $derived(launch !== null || activeSession !== undefined);

  /**
   * null until the user toggles the stack or the sessions load. When the sessions load, a stack
   * with an active session starts collapsed. After that, only the user changes it.
   */
  let userOpen = $state<boolean | null>(null);
  let open = $derived(userOpen ?? activeSession === undefined);
  let decisionCount = $derived(stack.prs.reduce((sum, pr) => sum + pr.decisions.length, 0));

  $effect(() => {
    if (userOpen === null && sessionManager.initialized) {
      userOpen = activeSession === undefined;
    }
  });

  function clearLaunch(): void {
    clearTimeout(launchTimer);
    launch = null;
  }

  // Open the session that a button of this page started. Only `decide` sets `launch`, and the
  // server refuses a start while a different session runs in the stack.
  $effect(() => {
    if (!launch?.started) return;
    const { connectionId } = sessionManager.hasActiveSessionForPr(launch.prUrl, 'pr-decide');
    if (connectionId) {
      clearLaunch();
      void goto(`/projects/${stack.projectId}/sessions/${encodeURIComponent(connectionId)}`);
    }
  });

  onMount(() => {
    const unsubscribe = sessionManager.onEvent((eventName, event) => {
      if (eventName !== 'session:disconnect') return;
      const { session } = event as { session: SessionData };
      const { command, linkedPrUrl } = session.sessionInfo;
      if (command === 'pr-decide' && linkedPrUrl === launch?.prUrl) {
        clearLaunch();
      }
      if (session.connectionId === blockingConnectionId) {
        blockingConnectionId = null;
        message = null;
      }
    });
    return () => {
      unsubscribe();
      clearTimeout(launchTimer);
    };
  });

  async function decide(pr: PrDecisionsSummary): Promise<void> {
    if (disabled) return;
    message = null;
    blockingConnectionId = null;
    launch = { prUrl: pr.prUrl, started: false };
    try {
      const result = await startPrDecide({ projectId: stack.projectId, prNumber: pr.prNumber });
      if (result.status === 'already_running') {
        clearLaunch();
        message = 'A session is already running in this stack';
        blockingConnectionId = result.connectionId ?? null;
        return;
      }
      launch = { prUrl: pr.prUrl, started: true };
      launchTimer = setTimeout(clearLaunch, LAUNCH_TIMEOUT_MS);
    } catch (err) {
      clearLaunch();
      message = extractRemoteErrorMessage(err);
    }
  }
</script>

{#snippet sessionLink(connectionId: string)}
  <ActiveSessionLink
    projectId={String(stack.projectId)}
    {connectionId}
    class="text-xs font-medium text-sky-700 hover:underline dark:text-sky-400"
  />
{/snippet}

<div class="rounded-md border border-amber-300 dark:border-amber-900/60">
  <div
    class={[
      'flex items-center justify-between gap-2 px-3 py-1.5',
      open && 'border-b border-border',
    ]}
  >
    <h3 class="min-w-0 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
      <button
        type="button"
        aria-expanded={open}
        onclick={() => (userOpen = !open)}
        class="-mx-1 inline-flex max-w-full min-w-0 items-center gap-1 rounded px-1 text-left uppercase hover:text-foreground"
      >
        <ChevronRight
          class={['size-3.5 shrink-0 transition-transform', open && 'rotate-90']}
          aria-hidden="true"
        />
        <span class="truncate">
          {stack.stackPrUrls.length > 1
            ? `Stack · ${stack.stackPrUrls.length} PRs`
            : `PR #${stack.prs[0]?.prNumber ?? ''}`}
          · {decisionCount} decision{decisionCount === 1 ? '' : 's'}
          {#if projectName}
            <span class="font-normal normal-case">· {projectName}</span>
          {/if}
        </span>
      </button>
    </h3>
    {#if activeSession?.connectionId}
      {@render sessionLink(activeSession.connectionId)}
    {/if}
  </div>
  {#if message}
    <p class="px-3 pt-2 text-xs text-red-600 dark:text-red-400" role="alert">{message}</p>
    {#if blockingConnectionId && !activeSession}
      <div class="px-3 pt-1">
        {@render sessionLink(blockingConnectionId)}
      </div>
    {/if}
  {/if}

  {#if open}
    <ul class="divide-y divide-border">
      {#each stack.prs as pr (pr.prUrl)}
        <li class="space-y-2 px-3 py-2.5">
          <div class="flex min-w-0 items-center gap-2">
            <div class="min-w-0 flex-1">
              <a
                href="/projects/{stack.projectId}/prs/{pr.prNumber}"
                class="block truncate text-sm text-foreground hover:underline"
              >
                <span class="text-muted-foreground">#{pr.prNumber}</span>
                {pr.title ?? 'Untitled'}
              </a>
              <p class="truncate font-mono text-[11px] text-muted-foreground/70">{pr.branch}</p>
            </div>
            <button
              type="button"
              onclick={() => decide(pr)}
              {disabled}
              title={pr.stacked
                ? `Decide the items of PR #${pr.prNumber} and of all PRs below it`
                : `Decide the items of PR #${pr.prNumber}`}
              class="shrink-0 rounded-md border border-amber-200 px-2 py-1 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-amber-900/60 dark:text-amber-400 dark:hover:bg-amber-950/30"
            >
              {launch?.prUrl === pr.prUrl
                ? 'Starting...'
                : `Decide ${pr.scopeCount}${pr.stacked ? ' (from root)' : ''}`}
            </button>
          </div>

          {#if pr.decisions.length > 0}
            <ul class="space-y-2">
              {#each pr.decisions as decision (decision.id)}
                <li class="rounded-md bg-gray-50 px-3 py-2 dark:bg-gray-900/40">
                  <PrFixItemText item={decision}>
                    {#snippet source()}
                      {#if decision.feedbackPrNumber !== null && decision.feedbackPrNumber !== pr.prNumber}
                        <span>Feedback on #{decision.feedbackPrNumber}</span>
                      {/if}
                      {#if decision.duplicateCount > 0}
                        <span>
                          {decision.duplicateCount} duplicate{decision.duplicateCount === 1
                            ? ''
                            : 's'}
                        </span>
                      {/if}
                    {/snippet}
                  </PrFixItemText>
                </li>
              {/each}
            </ul>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>
