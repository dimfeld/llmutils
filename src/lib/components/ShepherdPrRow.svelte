<script lang="ts">
  import X from '@lucide/svelte/icons/x';
  import { createActionPage } from '#lib/stores/action_page.svelte.js';
  import ActionHostControl from './ActionHostControl.svelte';
  import LaunchStatus from './LaunchStatus.svelte';
  import ActiveSessionLink from './ActiveSessionLink.svelte';
  import CopyButton from './CopyButton.svelte';
  import ExecutorChoiceDropdown from './ExecutorChoiceDropdown.svelte';
  import IssueLinkButtons from './IssueLinkButtons.svelte';
  import NeedsReviewerBadge from './NeedsReviewerBadge.svelte';
  import PrMergeQueueBadge from './PrMergeQueueBadge.svelte';
  import PrAutoMergeBadge from './PrAutoMergeBadge.svelte';
  import StackMergeDialog from './StackMergeDialog.svelte';
  import { getProofStatus } from '#lib/remote/proof_currency.remote.js';
  import ProofSummaryLine from './proof/ProofSummaryLine.svelte';
  import type {
    ShepherdOpenPr,
    PrDraftPreparationSummary,
  } from '#lib/remote/project_prs.remote.js';
  import {
    addPrStackToShepherdBot,
    markPrReadyForReview,
    removePrStackFromShepherdBot,
    rerunCancelledPrChecks,
    prepareDraftPr,
    retryPrDraftPreparation,
    setPrShepherded,
    updateShepherdedPrBranch,
  } from '#lib/remote/pr_shepherd.remote.js';
  import {
    startFixPrThreads,
    startPrCiFix,
    startPrRebase,
  } from '#lib/remote/review_thread_actions.remote.js';
  import { getFixButtonState, getFixStartResultState } from './pr_fix_launch_state.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { tryCanonicalizePrUrl } from '$common/github/identifier_urls.js';
  import type { ChatExecutorOption } from '$tim/configSchema.js';
  import { DEFAULT_CHAT_EXECUTOR_OPTIONS } from '#lib/utils/chat_executor_options.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import { useBoardflowProjects } from '#lib/utils/pr_review_context.js';
  import { buildLinearReviewDeepLink } from '#lib/utils/linear_review_deep_link.js';
  import { getLinkedPlanIssueLinks } from '#lib/utils/issue_links.js';
  import {
    PR_DRAFT_PREPARATION_LABELS,
    PR_SHEPHERD_STATUS_LABELS,
    type PrShepherdStatus,
  } from '#lib/utils/pr_shepherd.js';

  type LaunchAction = 'fix' | 'ci' | 'rebase';

  let {
    pr,
    depth = 0,
    projectName = null,
    prFixExecutorOptions = DEFAULT_CHAT_EXECUTOR_OPTIONS,
    inStack = false,
    tokenConfigured = false,
  }: {
    pr: ShepherdOpenPr;
    depth?: number;
    projectName?: string | null;
    prFixExecutorOptions?: ChatExecutorOption[];
    /** True when the row is part of a stack. The stack header then has the bot removal button. */
    inStack?: boolean;
    tokenConfigured?: boolean;
  } = $props();

  const usesBoardflow = useBoardflowProjects();

  const sessionManager = useSessionManager();

  let shepherded = $derived(pr.shepherd !== null);
  let botEnabled = $derived(pr.shepherd?.botEnabled === true);
  // A stack is shown in the watched list when any of its PRs is watched. Make the Watch button
  // stand out for the other PRs in the stack that are ready for review, so they are not missed.
  let highlightWatch = $derived(
    inStack && !shepherded && pr.status.state === 'open' && !pr.status.draft
  );
  let evaluation = $derived(pr.evaluation);
  let preparation = $derived(pr.draftPreparation);
  let openDecisionCount = $derived(preparation?.openDecisionCount ?? 0);
  let attentionKinds = $derived(new Set(evaluation.attention.map((item) => item.kind)));
  // Show approval even when checks, conflicts, or other problems block the merge. The
  // "Ready to merge" status already includes approval, so skip the badge there.
  let showApprovedBadge = $derived(
    pr.status.state === 'open' && evaluation.status !== 'ready' && pr.approved
  );
  let projectIdParam = $derived(String(pr.projectId));
  let canonicalPrUrl = $derived(tryCanonicalizePrUrl(pr.status.pr_url));
  let linearPrReviewUrl = $derived(
    buildLinearReviewDeepLink({
      boardflow: usesBoardflow(pr.projectId),
      prUrl: pr.status.pr_url,
      prNumber: pr.status.pr_number,
    })
  );

  let issueLinks = $derived(getLinkedPlanIssueLinks(pr.linkedPlans));
  /** The linked plans with a stored proof result. */
  let proofPlans = $derived(
    pr.linkedPlans.flatMap((plan) =>
      plan.proof?.kind === 'result' ? [{ plan, proof: plan.proof }] : []
    )
  );

  let nearViewport = $state(false);

  function observeProofRow(node: Element): () => void {
    const observer = new IntersectionObserver(
      ([entry]): void => {
        nearViewport = entry.isIntersecting;
      },
      { rootMargin: '400px' }
    );
    observer.observe(node);
    return (): void => observer.disconnect();
  }

  // The query key stays the same when a refresh brings in a new PR head or manual checks.
  let previousPlans: Set<string> | undefined;
  $effect((): void => {
    if (!nearViewport) {
      previousPlans = undefined;
      return;
    }
    const visiblePlans = new Set<string>();
    for (const { plan } of proofPlans) {
      const planUuid = plan.planUuid;
      visiblePlans.add(planUuid);
      if (previousPlans?.has(planUuid)) {
        void getProofStatus({ planUuid, prUrl: pr.status.pr_url }).refresh();
      }
    }
    previousPlans = visiblePlans;
  });

  /** The row shows an action that starts a process on a host. */
  let hasHostActions = $derived(
    shepherded &&
      (
        [
          'conflicts',
          'ci_failed',
          'unresolved_threads',
          'changes_requested',
          'behind_base',
        ] as const
      ).some((kind) => attentionKinds.has(kind))
  );
  const actionPage = createActionPage(
    () => (hasHostActions ? { projectId: pr.projectId, prNumber: pr.status.pr_number } : null),
    { providerActions: null }
  );
  const { host } = actionPage;
  const launchState = actionPage.launch;
  let launchBlocked = $derived(host.problem !== null || launchState.blocked);
  let fixExecutorOptions = $derived(host.config?.prFixExecutors ?? prFixExecutorOptions);

  let starting = $state<Record<LaunchAction, boolean>>({ fix: false, ci: false, rebase: false });
  let launched = $state<Record<LaunchAction, boolean>>({ fix: false, ci: false, rebase: false });
  let updatingBranch = $state<'rebase' | 'merge' | null>(null);
  let rerunningChecks = $state(false);
  let markingReady = $state(false);
  let requestingPreparation = $state(false);
  let actionMessage = $state<string | null>(null);
  let togglingShepherd = $state(false);
  let togglingBot = $state(false);
  let actionError = $state<string | null>(null);

  function activeSessionFor(command?: string): string | null {
    if (!canonicalPrUrl) {
      return null;
    }
    const result = sessionManager.hasActiveSessionForPr(canonicalPrUrl, command);
    return result.active ? (result.connectionId ?? '') : null;
  }

  let fixSessionId = $derived(activeSessionFor());
  let ciSessionId = $derived(activeSessionFor('ci-fix'));
  let rebaseSessionId = $derived(activeSessionFor('pr-rebase'));

  let fixButton = $derived(
    getFixButtonState({
      refreshing: false,
      fixStarting: starting.fix,
      fixLaunched: launched.fix,
      sessionActive: fixSessionId !== null,
      activeSessionId: fixSessionId,
    })
  );
  let ciButton = $derived(
    getFixButtonState(
      {
        refreshing: false,
        fixStarting: starting.ci,
        fixLaunched: launched.ci,
        sessionActive: ciSessionId !== null,
        activeSessionId: ciSessionId,
      },
      'Fix CI'
    )
  );
  let rebaseButton = $derived(
    getFixButtonState(
      {
        refreshing: false,
        fixStarting: starting.rebase,
        fixLaunched: launched.rebase,
        sessionActive: rebaseSessionId !== null,
        activeSessionId: rebaseSessionId,
      },
      'Fix Conflicts'
    )
  );

  // Clear the optimistic "launched" state when the session shows up, or after 30 seconds.
  $effect(() => {
    if (fixSessionId !== null) launched.fix = false;
    if (ciSessionId !== null) launched.ci = false;
    if (rebaseSessionId !== null) launched.rebase = false;
  });

  $effect(() => {
    if (!launched.fix && !launched.ci && !launched.rebase) return;
    const timer = setTimeout(() => {
      launched = { fix: false, ci: false, rebase: false };
    }, 30_000);
    return () => clearTimeout(timer);
  });

  async function launch(
    action: LaunchAction,
    label: string,
    start: () => Promise<{ status: 'started' | 'already_running' | 'unknown' }>
  ): Promise<void> {
    if (starting[action] || launched[action]) {
      return;
    }
    actionError = null;
    starting[action] = true;
    try {
      // The launch status of the row shows an error or an unknown result.
      const result = await launchState.run(label, start);
      if (!result || result.status === 'unknown') return;
      const state = getFixStartResultState(result.status, 'pr');
      launched[action] = state.fixLaunched;
      actionError = state.message;
    } finally {
      starting[action] = false;
    }
  }

  function handleFixReviews(option: ChatExecutorOption): void {
    void launch('fix', 'Fix', () =>
      startFixPrThreads({
        projectId: pr.projectId,
        prNumber: pr.status.pr_number,
        executor: option.executor,
        model: option.model,
        ...host.request,
      })
    );
  }

  function handleFixCi(): void {
    void launch('ci', 'CI fix', () =>
      startPrCiFix({ projectId: pr.projectId, prNumber: pr.status.pr_number, ...host.request })
    );
  }

  function handleFixConflicts(): void {
    void launch('rebase', 'Conflict fix', () =>
      startPrRebase({ projectId: pr.projectId, prNumber: pr.status.pr_number, ...host.request })
    );
  }

  async function handleUpdateBranch(method: 'rebase' | 'merge'): Promise<void> {
    if (updatingBranch) {
      return;
    }
    actionError = null;
    updatingBranch = method;
    try {
      const request = () =>
        updateShepherdedPrBranch({
          projectId: pr.projectId,
          prNumber: pr.status.pr_number,
          method,
          ...(method === 'rebase' ? host.request : {}),
        });
      // Only a rebase of a stack starts a process on a host. GitHub does the merge.
      const result =
        method === 'rebase' ? await launchState.run('Stack rebase', request) : await request();
      if (result && result.status !== 'updated' && result.status !== 'unknown') {
        // The PR has stacked PRs, so the server started a rebase session for the whole stack.
        const state = getFixStartResultState(result.status, 'pr');
        launched.rebase = state.fixLaunched;
        actionError = state.message;
      }
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    } finally {
      updatingBranch = null;
    }
  }

  async function handleRerunCancelledChecks(): Promise<void> {
    if (rerunningChecks) {
      return;
    }
    actionError = null;
    actionMessage = null;
    rerunningChecks = true;
    try {
      const result = await rerunCancelledPrChecks({
        projectId: pr.projectId,
        prNumber: pr.status.pr_number,
      });
      actionMessage = result.message;
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    } finally {
      rerunningChecks = false;
    }
  }

  async function handleMarkReady(): Promise<void> {
    if (markingReady) {
      return;
    }
    actionError = null;
    actionMessage = null;
    markingReady = true;
    try {
      await markPrReadyForReview({
        projectId: pr.projectId,
        prNumber: pr.status.pr_number,
      });
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    } finally {
      markingReady = false;
    }
  }

  async function handlePreparation(retry: boolean): Promise<void> {
    if (requestingPreparation) {
      return;
    }
    actionError = null;
    actionMessage = null;
    requestingPreparation = true;
    try {
      const request = retry ? retryPrDraftPreparation : prepareDraftPr;
      await request({
        projectId: pr.projectId,
        prNumber: pr.status.pr_number,
      });
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    } finally {
      requestingPreparation = false;
    }
  }

  async function handleToggleShepherd(): Promise<void> {
    if (togglingShepherd) {
      return;
    }
    actionError = null;
    togglingShepherd = true;
    try {
      await setPrShepherded({
        projectId: pr.projectId,
        prNumber: pr.status.pr_number,
        shepherded: !shepherded,
      });
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    } finally {
      togglingShepherd = false;
    }
  }

  async function handleToggleBot(): Promise<void> {
    if (togglingBot) {
      return;
    }
    actionError = null;
    togglingBot = true;
    try {
      const target = { projectId: pr.projectId, prNumber: pr.status.pr_number };
      if (botEnabled) {
        await removePrStackFromShepherdBot(target);
      } else {
        await addPrStackToShepherdBot(target);
      }
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    } finally {
      togglingBot = false;
    }
  }

  function statusBadgeClass(status: PrShepherdStatus): string {
    switch (status) {
      case 'needs_attention':
        return 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300';
      case 'ready':
        return 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300';
      case 'in_merge_queue':
        return 'bg-purple-100 text-purple-800 dark:bg-purple-900/30 dark:text-purple-300';
      case 'waiting_checks':
      case 'waiting_review':
        return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300';
      default:
        return 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300';
    }
  }

  function preparationBadgeClass(state: PrDraftPreparationSummary['state']): string {
    switch (state) {
      case 'prepared':
        return 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300';
      case 'failed':
        return 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300';
      default:
        return 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300';
    }
  }

  const actionButtonClass =
    'rounded-md border px-2 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50';
  const redAction = `${actionButtonClass} border-red-200 text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:text-red-400 dark:hover:bg-red-950/30`;
  const amberAction = `${actionButtonClass} border-amber-200 text-amber-700 hover:bg-amber-50 dark:border-amber-900/60 dark:text-amber-400 dark:hover:bg-amber-950/30`;
  const neutralAction = `${actionButtonClass} border-border text-muted-foreground hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800`;
  const primaryAction = `${actionButtonClass} border-green-600 bg-green-600 text-white hover:bg-green-700 dark:border-green-700 dark:bg-green-700 dark:hover:bg-green-600`;
  const skyAction = `${actionButtonClass} border-sky-400 bg-sky-50 text-sky-700 hover:bg-sky-100 dark:border-sky-700 dark:bg-sky-950/30 dark:text-sky-300 dark:hover:bg-sky-900/40`;
</script>

<li
  {@attach proofPlans.length ? observeProofRow : undefined}
  class="flex flex-col gap-1.5 py-2.5 pr-3 {shepherded ? '' : 'opacity-70'}"
  style="padding-left: {depth > 0 ? 2 : 0.75}rem"
>
  <div class="flex min-w-0 items-center gap-2">
    {#if depth > 0}
      <span class="shrink-0 text-xs text-muted-foreground" aria-hidden="true">↳</span>
    {/if}
    {#if shepherded}
      <span
        class="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium {preparation
          ? preparationBadgeClass(preparation.state)
          : statusBadgeClass(evaluation.status)}"
      >
        {preparation
          ? PR_DRAFT_PREPARATION_LABELS[preparation.state]
          : PR_SHEPHERD_STATUS_LABELS[evaluation.status]}
      </span>
      {#if openDecisionCount > 0}
        <a
          href="#decisions"
          class="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 hover:underline dark:bg-amber-900/30 dark:text-amber-300"
        >
          {openDecisionCount} open {openDecisionCount === 1 ? 'decision' : 'decisions'}
        </a>
      {/if}
    {:else}
      <span
        class="shrink-0 rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-medium text-gray-600 dark:bg-gray-800 dark:text-gray-400"
      >
        Not watched
      </span>
      {#if pr.status.state === 'open' && pr.status.merge_queue_enqueued_at}
        <PrMergeQueueBadge enqueuedAt={pr.status.merge_queue_enqueued_at} compact />
      {/if}
    {/if}
    {#if pr.status.state === 'open' && pr.status.auto_merge_enabled_at && !pr.status.merge_queue_enqueued_at}
      <PrAutoMergeBadge
        enabledAt={pr.status.auto_merge_enabled_at}
        mergeMethod={pr.status.auto_merge_method}
        compact
      />
    {/if}
    {#if showApprovedBadge}
      <span
        class="shrink-0 rounded-full bg-green-100 px-2 py-0.5 text-[11px] font-medium text-green-800 dark:bg-green-900/30 dark:text-green-300"
      >
        Approved
      </span>
    {/if}
    {#if botEnabled}
      <span
        class="shrink-0 rounded-full bg-sky-100 px-2 py-0.5 text-[11px] font-medium text-sky-800 dark:bg-sky-900/30 dark:text-sky-300"
        title="The shepherd bot watches this PR"
      >
        Bot
      </span>
    {/if}
    {#if pr.currentUserNeedsReviewRequest}
      <NeedsReviewerBadge compact />
    {/if}
    <a
      href="/projects/{pr.projectId}/prs/{pr.status.pr_number}"
      class="min-w-0 flex-1 truncate text-sm text-foreground hover:underline"
    >
      <span class="text-muted-foreground">#{pr.status.pr_number}</span>
      {pr.status.title ?? 'Untitled'}
    </a>
    {#if projectName}
      <span class="shrink-0 text-xs text-muted-foreground">{projectName}</span>
    {/if}
    {#if tokenConfigured && !inStack && pr.status.state === 'open'}
      <StackMergeDialog projectId={pr.projectId} prNumbers={[pr.status.pr_number]} />
    {/if}
    {#if pr.status.state === 'open' && (!botEnabled || !inStack)}
      <button
        type="button"
        onclick={handleToggleBot}
        disabled={togglingBot}
        class="{botEnabled ? neutralAction : skyAction} shrink-0"
        title={botEnabled
          ? 'Stop the shepherd bot from watching this PR'
          : depth > 0
            ? 'Let the shepherd bot watch this PR and the PRs below it in the stack'
            : 'Let the shepherd bot watch this PR'}
      >
        {#if togglingBot}
          {botEnabled ? 'Removing...' : 'Adding...'}
        {:else if botEnabled}
          Remove from Bot
        {:else}
          {depth > 0 ? 'Add to Bot (from root)' : 'Add to Bot'}
        {/if}
      </button>
    {/if}
    <button
      type="button"
      onclick={handleToggleShepherd}
      disabled={togglingShepherd}
      class={shepherded
        ? 'shrink-0 rounded p-1 text-muted-foreground hover:bg-gray-100 hover:text-foreground disabled:opacity-50 dark:hover:bg-gray-800'
        : highlightWatch
          ? amberAction
          : neutralAction}
      title={shepherded
        ? 'Remove from the shepherd list'
        : highlightWatch
          ? 'This PR is ready for review but is not watched. Add it to the shepherd list'
          : 'Add to the shepherd list'}
      aria-label={shepherded
        ? `Remove PR #${pr.status.pr_number} from the shepherd list`
        : `Add PR #${pr.status.pr_number} to the shepherd list`}
    >
      {#if shepherded}
        <X class="size-3.5" />
      {:else}
        {togglingShepherd ? 'Adding...' : 'Watch'}
      {/if}
    </button>
  </div>

  {#if pr.status.head_branch}
    <div class="flex min-w-0 pl-1">
      <CopyButton
        text={pr.status.head_branch}
        mode="text"
        label={pr.status.head_branch}
        className="max-w-full cursor-pointer truncate text-left font-mono text-[11px] text-muted-foreground/70 hover:text-foreground hover:underline"
        copiedClass="text-emerald-600 dark:text-emerald-400"
        failedClass="text-red-600 dark:text-red-400"
        title="Copy branch name"
        ariaLabel={`Copy branch name ${pr.status.head_branch}`}
      />
    </div>
  {/if}

  {#each proofPlans as { plan, proof: stored } (plan.planUuid)}
    {@const status = nearViewport
      ? getProofStatus({ planUuid: plan.planUuid, prUrl: pr.status.pr_url })
      : null}
    {@const proof = status?.current ?? stored}
    <div class="flex min-w-0 flex-wrap items-center gap-x-2 pl-1" data-testid="shepherd-proof">
      <ProofSummaryLine
        summary={proof}
        compact
        href="/projects/{pr.projectId}/plans/{plan.planUuid}/artifacts"
        title={proofPlans.length > 1 ? `Plan ${plan.planId}` : undefined}
      />
      {#if proof.openGaps > 0}
        <span class="text-xs text-amber-700 dark:text-amber-300">
          {proof.openGaps} open {proof.openGaps === 1 ? 'gap' : 'gaps'}
        </span>
      {/if}
    </div>
  {/each}

  {#if shepherded && preparation?.note}
    <p class="pl-1 text-xs break-words text-muted-foreground">{preparation.note}</p>
  {/if}

  {#if shepherded && preparation?.error}
    <p class="pl-1 text-xs break-words text-red-700 dark:text-red-400">{preparation.error}</p>
  {/if}

  <div class="flex flex-wrap items-center gap-1.5 pl-1">
    {#if shepherded}
      {#if preparation?.state === 'failed'}
        <button
          type="button"
          class={redAction}
          disabled={requestingPreparation}
          onclick={() => handlePreparation(true)}
          aria-label={`Retry the preparation of PR #${pr.status.pr_number}`}
        >
          {requestingPreparation ? 'Retrying...' : 'Retry'}
        </button>
      {/if}

      {#each evaluation.attention as item (item.kind)}
        <span
          class="rounded px-1.5 py-0.5 text-[11px] {item.blocking
            ? 'bg-red-50 text-red-700 dark:bg-red-950/30 dark:text-red-300'
            : 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300'}"
        >
          {item.label}
        </span>
      {/each}

      {#if attentionKinds.has('conflicts')}
        {#if rebaseButton.activeSessionId}
          <ActiveSessionLink
            projectId={projectIdParam}
            connectionId={rebaseButton.activeSessionId}
            class={redAction}
          />
        {:else}
          <button
            type="button"
            class={redAction}
            disabled={rebaseButton.disabled || launchBlocked}
            onclick={handleFixConflicts}
          >
            {rebaseButton.label}
          </button>
        {/if}
      {/if}

      {#if attentionKinds.has('ci_failed')}
        {#if ciButton.activeSessionId}
          <ActiveSessionLink
            projectId={projectIdParam}
            connectionId={ciButton.activeSessionId}
            class={redAction}
          />
        {:else}
          <button
            type="button"
            class={redAction}
            disabled={ciButton.disabled || launchBlocked}
            onclick={handleFixCi}
          >
            {ciButton.label}
          </button>
        {/if}
      {/if}

      {#if attentionKinds.has('checks_cancelled')}
        <button
          type="button"
          class={evaluation.attention.some(
            (item) => item.kind === 'checks_cancelled' && item.blocking
          )
            ? redAction
            : neutralAction}
          disabled={rerunningChecks}
          onclick={handleRerunCancelledChecks}
          title="Run the cancelled GitHub Actions checks again"
        >
          {rerunningChecks ? 'Rerunning...' : 'Rerun Cancelled'}
        </button>
      {/if}

      {#if attentionKinds.has('unresolved_threads')}
        {#if fixButton.activeSessionId}
          <ActiveSessionLink
            projectId={projectIdParam}
            connectionId={fixButton.activeSessionId}
            class={amberAction}
          />
        {:else}
          <ExecutorChoiceDropdown
            label={fixButton.label === 'Fix Unresolved' ? 'Fix Review Comments' : fixButton.label}
            options={fixExecutorOptions}
            disabled={fixButton.disabled || launchBlocked}
            onselect={handleFixReviews}
            buttonClass={amberAction}
            ariaLabel="Fix the unresolved review comments"
          />
        {/if}
      {:else if attentionKinds.has('changes_requested')}
        <!-- No thread is unresolved, but a reviewer still requests changes. The PR fix session
             finds what is left from the resolved threads and the reviews. -->
        {#if fixButton.activeSessionId}
          <ActiveSessionLink
            projectId={projectIdParam}
            connectionId={fixButton.activeSessionId}
            class={amberAction}
          />
        {:else}
          <ExecutorChoiceDropdown
            label={fixButton.label === 'Fix Unresolved'
              ? 'Address Requested Changes'
              : fixButton.label}
            options={fixExecutorOptions}
            disabled={fixButton.disabled || launchBlocked}
            onselect={handleFixReviews}
            buttonClass={amberAction}
            ariaLabel="Start a session to address the requested changes"
          />
        {/if}
        <a href={pr.status.pr_url} target="_blank" rel="noopener noreferrer" class={amberAction}>
          View Review
        </a>
      {/if}

      {#if attentionKinds.has('behind_base')}
        {#if rebaseButton.activeSessionId && !attentionKinds.has('conflicts')}
          <ActiveSessionLink
            projectId={projectIdParam}
            connectionId={rebaseButton.activeSessionId}
            class={neutralAction}
          />
        {:else}
          <button
            type="button"
            class={neutralAction}
            disabled={updatingBranch !== null || rebaseButton.disabled || launchBlocked}
            onclick={() => handleUpdateBranch('rebase')}
            title="Rebase this PR and the PRs stacked on top of it on the base branch. This starts new CI runs."
          >
            {#if updatingBranch === 'rebase'}
              Rebasing...
            {:else if launched.rebase}
              Rebase Started
            {:else}
              Rebase on Base
            {/if}
          </button>
        {/if}
        <button
          type="button"
          class={neutralAction}
          disabled={updatingBranch !== null || rebaseButton.disabled}
          onclick={() => handleUpdateBranch('merge')}
          title="Merge the base branch into this PR with GitHub. This starts new CI runs."
        >
          {updatingBranch === 'merge' ? 'Merging...' : 'Merge Base In'}
        </button>
      {/if}
    {/if}

    {#if pr.canRequestDraftPreparation}
      <button
        type="button"
        class={neutralAction}
        disabled={requestingPreparation}
        onclick={() => handlePreparation(false)}
        aria-label={`Prepare PR #${pr.status.pr_number}`}
      >
        {requestingPreparation ? 'Queuing…' : 'Prepare'}
      </button>
    {/if}

    {#if pr.status.state === 'open' && pr.status.draft}
      <button
        type="button"
        class={preparation?.state === 'prepared' ? primaryAction : neutralAction}
        disabled={markingReady}
        onclick={handleMarkReady}
        title="Mark this draft PR as ready for review on GitHub"
        aria-label={`Mark PR #${pr.status.pr_number} as ready for review`}
      >
        {markingReady ? 'Marking Ready...' : 'Mark Ready for Review'}
      </button>
    {/if}

    <a
      href={pr.status.pr_url}
      target="_blank"
      rel="noopener noreferrer"
      class={neutralAction}
      title="View in GitHub"
      aria-label={`View PR #${pr.status.pr_number} in GitHub`}
    >
      View in GitHub
    </a>
    {#if linearPrReviewUrl}
      <a
        href={linearPrReviewUrl}
        target="_blank"
        rel="noopener noreferrer"
        class={neutralAction}
        title={`View in ${usesBoardflow(pr.projectId) ? 'Boardflow' : 'Linear Review'}`}
        aria-label={`View PR #${pr.status.pr_number} in ${usesBoardflow(pr.projectId) ? 'Boardflow' : 'Linear Review'}`}
      >
        View in {usesBoardflow(pr.projectId) ? 'Boardflow' : 'Linear Review'}
      </a>
    {/if}
    <IssueLinkButtons links={issueLinks} class={neutralAction} />
  </div>

  {#if hasHostActions}
    <ActionHostControl {host} compact class="pl-1" />
    <LaunchStatus launch={launchState} projectId={projectIdParam} class="pl-1 text-xs" />
  {/if}

  {#if actionError}
    <p class="pl-1 text-xs text-red-700 dark:text-red-400">{actionError}</p>
  {:else if actionMessage}
    <p class="pl-1 text-xs text-muted-foreground">{actionMessage}</p>
  {/if}
</li>
