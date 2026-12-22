<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ActiveSessionLink from './ActiveSessionLink.svelte';
  import PrDecideDialog from './PrDecideDialog.svelte';
  import PrFixItemText from './PrFixItemText.svelte';
  import { PrDecideLauncher } from './pr_decide_launcher.svelte.js';
  import type { StackDecisionsSummary } from '$lib/server/pr_decisions.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import {
    getDecideDescription,
    getDecideLabel,
    getStackDecideTarget,
  } from '$lib/utils/pr_decide_target.js';

  let {
    stack,
    projectName = null,
  }: {
    stack: StackDecisionsSummary;
    projectName?: string | null;
  } = $props();

  const sessionManager = useSessionManager();

  const launcher = new PrDecideLauncher(() => stack);
  let activeSession = $derived(launcher.activeSession);

  /**
   * null until the user toggles the stack or the sessions load. When the sessions load, a stack
   * with an active session starts collapsed. After that, only the user changes it.
   */
  let userOpen = $state<boolean | null>(null);
  let open = $derived(userOpen ?? activeSession === undefined);
  let decisionCount = $derived(stack.prs.reduce((sum, pr) => sum + pr.decisions.length, 0));
  let stackTarget = $derived(getStackDecideTarget(stack));
  let coversStack = $derived(stackTarget?.scopeCount === decisionCount);

  $effect(() => {
    if (userOpen === null && sessionManager.initialized) {
      userOpen = activeSession === undefined;
    }
  });
</script>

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
      <ActiveSessionLink
        projectId={String(stack.projectId)}
        connectionId={activeSession.connectionId}
        class="text-xs font-medium text-sky-700 hover:underline dark:text-sky-400"
      />
    {:else if stack.stackPrUrls.length > 1 && stackTarget}
      {@const target = stackTarget}
      <button
        type="button"
        onclick={() => launcher.openDialog(target)}
        disabled={launcher.disabled || !coversStack}
        title={coversStack
          ? 'Decide all open items in this stack'
          : 'Use the PR buttons to decide items on separate branches'}
        class="shrink-0 rounded-md border border-amber-200 px-2 py-1 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-amber-900/60 dark:text-amber-400 dark:hover:bg-amber-950/30"
      >
        Decide stack
      </button>
    {/if}
  </div>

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
              onclick={() => launcher.openDialog(pr)}
              disabled={launcher.disabled}
              title={getDecideDescription(pr)}
              class="shrink-0 rounded-md border border-amber-200 px-2 py-1 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-amber-900/60 dark:text-amber-400 dark:hover:bg-amber-950/30"
            >
              {launcher.launch?.prUrl === pr.prUrl ? 'Starting...' : getDecideLabel(pr)}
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

<PrDecideDialog {stack} {launcher} />
