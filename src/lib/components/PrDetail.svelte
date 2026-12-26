<script lang="ts">
  import ProofResultLabel from './proof/ProofResultLabel.svelte';
  import ProofSummaryLine from './proof/ProofSummaryLine.svelte';
  import ProofChangesSection from './proof/ProofChangesSection.svelte';
  import { createActionPage, setActionPage } from '#lib/stores/action_page.svelte.js';
  import ActionHostControl from './ActionHostControl.svelte';
  import LaunchStatus from './LaunchStatus.svelte';
  import ProofCurrencyStatus from './proof/ProofCurrencyStatus.svelte';
  import SessionChatButton from './SessionChatButton.svelte';
  import IssueLinkButtons from './IssueLinkButtons.svelte';
  import { getLinkedPlanIssueLinks } from '#lib/utils/issue_links.js';
  import ExecutorChoiceDropdown from './ExecutorChoiceDropdown.svelte';
  import ActiveSessionLink from './ActiveSessionLink.svelte';
  import type { EnrichedProjectPr } from '#lib/remote/project_prs.remote.js';
  import {
    stateBadgeColor,
    stateLabel,
    checksBadgeColor,
    checksLabel,
    labelStyle,
    reviewDecisionBadgeColor,
    reviewDecisionLabel,
  } from '#lib/utils/pr_display.js';
  import PrCheckRunList from './PrCheckRunList.svelte';
  import PrReviewList from './PrReviewList.svelte';
  import PrReviewThreadList from './PrReviewThreadList.svelte';
  import PrDiffTab from './PrDiffTab.svelte';
  import PrDecideAction from './PrDecideAction.svelte';
  import PrFixItemsSection from './PrFixItemsSection.svelte';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import { normalizeGitHubUsername } from '$common/github/username.js';
  import {
    getEffectiveReviewDecision,
    isChangesRequested,
    isPrApproved,
  } from '$common/github/review_requests.js';
  import { formatRelativeTime } from '#lib/utils/time.js';
  import { refreshSinglePrStatus } from '#lib/remote/pr_status.remote.js';
  import { REVIEW_LABEL_NAME } from '$common/github/review_command.js';
  import { getPrContent } from '#lib/remote/project_prs.remote.js';
  import { renderMarkdown } from '#lib/utils/markdown_parser.js';
  import { hasRelevantPrUpdate } from '#lib/utils/pr_update_events.js';
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { isTypingTarget, shouldTogglePrDiff } from '#lib/utils/keyboard_shortcuts.js';
  import {
    startPrAutoreview,
    startFixPrThreads,
    startPrCiFix,
    startPrRebase,
    startPrShell,
    startPrReviewGuide,
  } from '#lib/remote/review_thread_actions.remote.js';
  import { canFixCi } from '#lib/utils/ci_fix_eligibility.js';
  import { prepareDraftPr } from '#lib/remote/pr_shepherd.remote.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import { hasFixableCiFailure, PR_DRAFT_PREPARATION_LABELS } from '#lib/utils/pr_shepherd.js';
  import { isPrRebaseEligible } from '#lib/utils/pr_rebase_eligibility.js';
  import { getPrReviews } from '#lib/remote/pr_reviews.remote.js';
  import {
    getFixButtonState,
    getFixStartResultState,
  } from '#lib/components/pr_fix_launch_state.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { tryCanonicalizePrUrl } from '$common/github/identifier_urls.js';
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import AppWindow from '@lucide/svelte/icons/app-window';
  import CopyButton from './CopyButton.svelte';
  import NeedsReviewerBadge from './NeedsReviewerBadge.svelte';
  import PrMergeQueueBadge from './PrMergeQueueBadge.svelte';
  import PrAutoMergeBadge from './PrAutoMergeBadge.svelte';
  import PrMergedBadge from './PrMergedBadge.svelte';
  import PrReviewActionsMenu from './PrReviewActionsMenu.svelte';
  import type { PrReviewActionTarget } from '#lib/utils/pr_review_actions.js';
  import { useBoardflowProjects } from '#lib/utils/pr_review_context.js';
  import { buildLinearReviewDeepLink } from '#lib/utils/linear_review_deep_link.js';
  import type { ChatExecutorOption, ChatPrompt } from '$tim/configSchema.js';
  import type { PrDetailTab } from '#lib/utils/pr_detail_tab.js';
  import { DEFAULT_CHAT_EXECUTOR_OPTIONS } from '#lib/utils/chat_executor_options.js';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import Layers from '@lucide/svelte/icons/layers';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';

  const sessionManager = useSessionManager();

  let {
    pr,
    projectId,
    username = null,
    tokenConfigured = false,
    allPrs = [],
    chatExecutorOptions: serverChatExecutorOptions = DEFAULT_CHAT_EXECUTOR_OPTIONS,
    chatPrompts: serverChatPrompts = [],
    prFixExecutorOptions: serverPrFixExecutorOptions = DEFAULT_CHAT_EXECUTOR_OPTIONS,
    tab = 'overview',
    focusThreadId = null,
  }: {
    pr: EnrichedProjectPr;
    projectId: string;
    username?: string | null;
    tokenConfigured?: boolean;
    allPrs?: EnrichedProjectPr[];
    chatExecutorOptions?: ChatExecutorOption[];
    chatPrompts?: ChatPrompt[];
    prFixExecutorOptions?: ChatExecutorOption[];
    /** The open tab, from the `tab` query parameter. */
    tab?: PrDetailTab;
    /** The review thread to show on the diff tab, from the `thread` query parameter. */
    focusThreadId?: string | null;
  } = $props();

  const usesBoardflow = useBoardflowProjects();

  const actionPage = createActionPage(
    () => ({ projectId: pr.projectId, prNumber: pr.status.pr_number }),
    { watch: true, providerActions: 'Chat' }
  );
  setActionPage(actionPage);
  const { host, launch } = actionPage;
  // Managed machines run only the chat of a pull request.
  let launchBlocked = $derived(
    host.problem !== null || host.unsupportedReason !== null || launch.blocked
  );
  let chatExecutorOptions = $derived(host.config?.chatExecutors ?? serverChatExecutorOptions);
  let chatPrompts = $derived(host.config?.chatPrompts ?? serverChatPrompts);
  let prFixExecutorOptions = $derived(host.config?.prFixExecutors ?? serverPrFixExecutorOptions);

  // The diff stays mounted after the first visit, so its scroll position and filters survive a
  // visit to the overview. The value is the PR it was opened for.
  let diffOpenedFor = $state<string | null>(null);
  let diffMounted = $derived(tab === 'diff' || diffOpenedFor === pr.status.pr_url);
  $effect(() => {
    if (tab === 'diff') diffOpenedFor = pr.status.pr_url;
  });

  let root = $state<HTMLElement>();

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (!shouldTogglePrDiff(event, root) || isTypingTarget(event)) return;
    event.preventDefault();
    void goto(tab === 'diff' ? '?' : '?tab=diff', { reset: false });
  }

  interface ChainEntry {
    pr: EnrichedProjectPr;
    isCurrent: boolean;
  }

  function buildPrChain(currentPr: EnrichedProjectPr, prs: EnrichedProjectPr[]): ChainEntry[] {
    const currentRepo = `${currentPr.status.owner}/${currentPr.status.repo}`;
    const samePrs = prs.filter(
      (p) =>
        `${p.status.owner}/${p.status.repo}` === currentRepo &&
        p.status.pr_number !== currentPr.status.pr_number
    );

    const byHeadBranch = new Map<string, EnrichedProjectPr>();
    const byBaseBranch = new Map<string, EnrichedProjectPr[]>();
    for (const p of samePrs) {
      if (p.status.head_branch) byHeadBranch.set(p.status.head_branch, p);
      if (p.status.base_branch) {
        const list = byBaseBranch.get(p.status.base_branch) ?? [];
        list.push(p);
        byBaseBranch.set(p.status.base_branch, list);
      }
    }

    const visited = new Set<number>([currentPr.status.pr_number]);

    const ancestors: EnrichedProjectPr[] = [];
    let node = currentPr;
    while (node.status.base_branch) {
      const parent = byHeadBranch.get(node.status.base_branch);
      if (!parent || visited.has(parent.status.pr_number)) break;
      visited.add(parent.status.pr_number);
      ancestors.unshift(parent);
      node = parent;
    }

    const descendants: EnrichedProjectPr[] = [];
    node = currentPr;
    while (node.status.head_branch) {
      const children = (byBaseBranch.get(node.status.head_branch) ?? []).filter(
        (c) => !visited.has(c.status.pr_number)
      );
      if (children.length === 0) break;
      const child = children[0];
      visited.add(child.status.pr_number);
      descendants.push(child);
      node = child;
    }

    return [
      ...ancestors.map((p) => ({ pr: p, isCurrent: false })),
      { pr: currentPr, isCurrent: true },
      ...descendants.map((p) => ({ pr: p, isCurrent: false })),
    ];
  }

  let prChain = $derived(buildPrChain(pr, allPrs));
  let stackMenuOpen = $state(false);
  let mobileHeaderOpen = $state(false);

  let refreshing = $state(false);
  let reviewGuideRunning: 'full' | 'guide-only' | false = $state(false);
  let fixStarting = $state(false);
  let ciFixStarting = $state(false);
  let rebaseStarting = $state(false);
  let autoreviewStarting = $state(false);
  let shellStarting = $state(false);
  let fixLaunched = $state(false);
  let ciFixLaunched = $state(false);
  let rebaseLaunched = $state(false);
  let preparingPrUrl = $state<string | null>(null);
  let preparing = $derived(preparingPrUrl === pr.status.pr_url);
  let actionError = $state<string | null>(null);
  // let graphitePrUrl = $derived(
  //   `https://app.graphite.com/github/pr/${pr.status.owner}/${pr.status.repo}/${pr.status.pr_number}`
  // );
  let linearPrReviewUrl = $derived(
    buildLinearReviewDeepLink({
      boardflow: usesBoardflow(pr.projectId),
      prUrl: pr.status.pr_url,
      prNumber: pr.status.pr_number,
    })
  );
  let linkedPlanUuids = $derived(pr.linkedPlans.map((plan) => plan.planUuid));
  let issueLinks = $derived(getLinkedPlanIssueLinks(pr.linkedPlans));
  let reviews = $derived(await getPrReviews({ prUrl: pr.status.pr_url, linkedPlanUuids }));
  let prContent = $derived(await getPrContent({ prUrl: pr.status.pr_url }));

  onMount(() => {
    return sessionManager.onEvent((eventName, event) => {
      const prUrl = pr.status.pr_url;
      if (eventName === 'pr:updated' && hasRelevantPrUpdate(event, [prUrl])) {
        void getPrContent({ prUrl }).refresh();
      }
    });
  });
  let latestCompletedReview = $derived(reviews?.find((r) => r.status === 'complete') ?? null);
  let hasNewCommitsSinceReview = $derived(
    pr.status.head_sha != null &&
      latestCompletedReview != null &&
      latestCompletedReview.reviewed_sha != null &&
      pr.status.head_sha !== latestCompletedReview.reviewed_sha
  );
  let sortedLinkedPlans = $derived([...pr.linkedPlans].sort((a, b) => a.planId - b.planId));
  let hasRequiredChecks = $derived((pr.requiredCheckNames ?? []).length > 0);
  let showAllChecks = $state(false);
  let visibleChecks = $derived(
    hasRequiredChecks && !showAllChecks
      ? pr.checks.filter((c) => (pr.requiredCheckNames ?? []).includes(c.name))
      : pr.checks
  );
  let pendingRequestedReviewers = $derived(getPendingRequestedReviewers(pr));

  // Get planUuid if there's exactly one linked plan, otherwise undefined
  let planUuid = $derived(pr.linkedPlans.length === 1 ? pr.linkedPlans[0].planUuid : undefined);
  let effectiveReviewDecision = $derived(getEffectiveReviewDecision(pr));
  let unresolvedReviewThreadCount = $derived(
    pr.reviewThreads?.filter((t) => !t.thread.is_resolved).length ?? 0
  );
  let isOwnPr = $derived(isOwnedByCurrentUser(pr));
  let canRequestReviews = $derived(tokenConfigured && pr.status.state === 'open');
  let reviewActionTarget = $derived(toReviewActionTarget(pr));
  // Other open PRs in the same stack, so that the review menu can apply the same actions to them.
  let stackReviewActionTargets = $derived(
    prChain
      .filter(
        (entry) =>
          !entry.isCurrent &&
          entry.pr.status.state === 'open' &&
          entry.pr.status.owner === pr.status.owner &&
          entry.pr.status.repo === pr.status.repo
      )
      .map((entry) => toReviewActionTarget(entry.pr))
  );
  let canFixUnresolvedThreads = $derived(isOwnPr && unresolvedReviewThreadCount > 0);
  // No thread is unresolved, but a reviewer still requests changes. A PR fix session then uses
  // the resolved threads and the reviews to find what is left.
  let canAddressRequestedChanges = $derived(
    isOwnPr &&
      pr.status.state === 'open' &&
      unresolvedReviewThreadCount === 0 &&
      isChangesRequested(pr)
  );
  // Do not offer a CI fix when only checks from ciFix.ignoredChecks fail.
  let showFixCi = $derived(canFixCi({ isOwnPr, status: pr.status }) && hasFixableCiFailure(pr));
  let showFixConflicts = $derived(isPrRebaseEligible(pr));
  let canonicalPrUrl = $derived(tryCanonicalizePrUrl(pr.status.pr_url));
  let activeSessionId = $derived.by(() => {
    if (!canonicalPrUrl) {
      return null;
    }

    const result = sessionManager.hasActiveSessionForPr(canonicalPrUrl);
    return result.active ? (result.connectionId ?? '') : null;
  });
  let ciFixActiveSessionId = $derived.by(() => {
    if (!canonicalPrUrl) {
      return null;
    }

    const result = sessionManager.hasActiveSessionForPr(canonicalPrUrl, 'ci-fix');
    return result.active ? (result.connectionId ?? '') : null;
  });
  let rebaseActiveSessionId = $derived.by(() => {
    if (!canonicalPrUrl) {
      return null;
    }

    const result = sessionManager.hasActiveSessionForPr(canonicalPrUrl, 'pr-rebase');
    return result.active ? (result.connectionId ?? '') : null;
  });
  let sessionActive = $derived(activeSessionId !== null);
  let ciFixSessionActive = $derived(ciFixActiveSessionId !== null);
  let rebaseSessionActive = $derived(rebaseActiveSessionId !== null);
  let fixButtonState = $derived(
    getFixButtonState({
      refreshing,
      fixStarting,
      fixLaunched,
      sessionActive,
      activeSessionId,
    })
  );
  let ciFixButtonState = $derived(
    getFixButtonState(
      {
        refreshing,
        fixStarting: ciFixStarting,
        fixLaunched: ciFixLaunched,
        sessionActive: ciFixSessionActive,
        activeSessionId: ciFixActiveSessionId,
      },
      'Fix CI'
    )
  );
  let rebaseButtonState = $derived(
    getFixButtonState(
      {
        refreshing,
        fixStarting: rebaseStarting,
        fixLaunched: rebaseLaunched,
        sessionActive: rebaseSessionActive,
        activeSessionId: rebaseActiveSessionId,
      },
      'Fix Conflicts'
    )
  );

  $effect(() => {
    if (sessionActive && fixLaunched) {
      fixLaunched = false;
    }
  });

  $effect(() => {
    if (ciFixSessionActive && ciFixLaunched) {
      ciFixLaunched = false;
    }
  });

  $effect(() => {
    if (rebaseSessionActive && rebaseLaunched) {
      rebaseLaunched = false;
    }
  });

  // Reset optimistic launch state when navigating to a different PR.
  $effect(() => {
    void pr.status.pr_number;
    fixLaunched = false;
    fixStarting = false;
    ciFixLaunched = false;
    ciFixStarting = false;
    rebaseLaunched = false;
    rebaseStarting = false;
    autoreviewStarting = false;
    shellStarting = false;
    actionError = null;
  });

  $effect(() => {
    if (!fixLaunched) return;
    const timer = setTimeout(() => {
      fixLaunched = false;
    }, 30_000);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (!ciFixLaunched) return;
    const timer = setTimeout(() => {
      ciFixLaunched = false;
    }, 30_000);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (!rebaseLaunched) return;
    const timer = setTimeout(() => {
      rebaseLaunched = false;
    }, 30_000);
    return () => clearTimeout(timer);
  });

  async function handleRefresh() {
    actionError = null;
    refreshing = true;
    try {
      await refreshSinglePrStatus({ prUrl: pr.status.pr_url });
      // Trigger a revalidation by reloading the page data
      location.reload();
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    } finally {
      refreshing = false;
    }
  }

  async function handleStartFix(option: ChatExecutorOption) {
    if (
      !(canFixUnresolvedThreads || canAddressRequestedChanges) ||
      fixStarting ||
      fixLaunched ||
      sessionActive
    ) {
      return;
    }

    const requestPrNumber = pr.status.pr_number;
    actionError = null;
    fixStarting = true;
    try {
      const result = await launch.run('Fix', () =>
        startFixPrThreads({
          projectId: Number(projectId),
          prNumber: requestPrNumber,
          executor: option.executor,
          model: option.model,
          ...host.request,
        })
      );
      // The launch status of the page shows an error.
      if (!result || result.status === 'unknown' || pr.status.pr_number !== requestPrNumber) return;
      const fixResultState = getFixStartResultState(result.status, 'pr');
      fixLaunched = fixResultState.fixLaunched;
      actionError = fixResultState.message;
    } catch (err) {
      if (pr.status.pr_number !== requestPrNumber) return;
      actionError = err instanceof Error ? err.message : String(err);
    } finally {
      if (pr.status.pr_number === requestPrNumber) {
        fixStarting = false;
      }
    }
  }

  async function handleStartCiFix() {
    if (!showFixCi || ciFixStarting || ciFixLaunched || ciFixSessionActive) {
      return;
    }

    const requestPrNumber = pr.status.pr_number;
    actionError = null;
    ciFixStarting = true;
    try {
      const result = await launch.run('CI fix', () =>
        startPrCiFix({
          projectId: Number(projectId),
          prNumber: requestPrNumber,
          ...host.request,
        })
      );
      // The launch status of the page shows an error.
      if (!result || result.status === 'unknown' || pr.status.pr_number !== requestPrNumber) return;
      const fixResultState = getFixStartResultState(result.status, 'pr');
      ciFixLaunched = fixResultState.fixLaunched;
      actionError = fixResultState.message;
    } catch (err) {
      if (pr.status.pr_number !== requestPrNumber) return;
      actionError = err instanceof Error ? err.message : String(err);
    } finally {
      if (pr.status.pr_number === requestPrNumber) {
        ciFixStarting = false;
      }
    }
  }

  async function handleStartRebase() {
    if (!showFixConflicts || rebaseStarting || rebaseLaunched || rebaseSessionActive) {
      return;
    }

    const requestPrNumber = pr.status.pr_number;
    actionError = null;
    rebaseStarting = true;
    try {
      const result = await launch.run('Conflict fix', () =>
        startPrRebase({
          projectId: Number(projectId),
          prNumber: requestPrNumber,
          ...host.request,
        })
      );
      // The launch status of the page shows an error.
      if (!result || result.status === 'unknown' || pr.status.pr_number !== requestPrNumber) return;
      const fixResultState = getFixStartResultState(result.status, 'pr');
      rebaseLaunched = fixResultState.fixLaunched;
      actionError = fixResultState.message;
    } catch (err) {
      if (pr.status.pr_number !== requestPrNumber) return;
      actionError = err instanceof Error ? err.message : String(err);
    } finally {
      if (pr.status.pr_number === requestPrNumber) {
        rebaseStarting = false;
      }
    }
  }

  async function handlePrepareDraft(): Promise<void> {
    const prUrl = pr.status.pr_url;
    actionError = null;
    preparingPrUrl = prUrl;
    try {
      await prepareDraftPr({ projectId: pr.projectId, prNumber: pr.status.pr_number });
    } catch (err) {
      if (pr.status.pr_url === prUrl) {
        actionError = extractRemoteErrorMessage(err);
      }
    } finally {
      if (preparingPrUrl === prUrl) {
        preparingPrUrl = null;
      }
    }
  }

  async function handleStartReviewGuide(guideOnly: boolean = false) {
    if (reviewGuideRunning) {
      return;
    }

    actionError = null;
    reviewGuideRunning = guideOnly ? 'guide-only' : 'full';
    try {
      await launch.run('Review guide', () =>
        startPrReviewGuide({
          projectId: pr.projectId,
          prNumber: pr.status.pr_number,
          guideOnly,
          ...host.request,
        })
      );
    } finally {
      reviewGuideRunning = false;
    }
  }

  async function handleStartAutoreview() {
    if (autoreviewStarting || sessionActive) {
      return;
    }

    const requestPrNumber = pr.status.pr_number;
    actionError = null;
    autoreviewStarting = true;
    try {
      const result = await launch.run('Autoreview', () =>
        startPrAutoreview({
          projectId: Number(projectId),
          prNumber: requestPrNumber,
          ...host.request,
        })
      );
      // The launch status of the page shows an error.
      if (!result || result.status === 'unknown' || pr.status.pr_number !== requestPrNumber) return;
      actionError =
        result.status === 'already_running' ? 'A session is already running for this PR' : null;
    } catch (err) {
      if (pr.status.pr_number !== requestPrNumber) return;
      actionError = err instanceof Error ? err.message : String(err);
    } finally {
      if (pr.status.pr_number === requestPrNumber) {
        autoreviewStarting = false;
      }
    }
  }

  async function handleStartShell() {
    if (shellStarting || sessionActive) {
      return;
    }

    const requestPrNumber = pr.status.pr_number;
    actionError = null;
    shellStarting = true;
    try {
      const result = await launch.run('Shell', () =>
        startPrShell({
          projectId: Number(projectId),
          prNumber: requestPrNumber,
          ...host.request,
        })
      );
      // The launch status of the page shows an error.
      if (!result || result.status === 'unknown' || pr.status.pr_number !== requestPrNumber) return;
      actionError =
        result.status === 'already_running' ? 'A session is already running for this PR' : null;
    } catch (err) {
      if (pr.status.pr_number !== requestPrNumber) return;
      actionError = err instanceof Error ? err.message : String(err);
    } finally {
      if (pr.status.pr_number === requestPrNumber) {
        shellStarting = false;
      }
    }
  }

  function reviewGuideStatusLabel(status: string): string {
    return status === 'complete'
      ? 'Complete'
      : status === 'error'
        ? 'Error'
        : status === 'in_progress'
          ? 'Running'
          : 'Pending';
  }

  function reviewGuideHref(review: {
    id: number;
    pr_url: string | null;
    plan_uuid: string | null;
  }): string {
    if (review.pr_url) {
      return `/projects/${projectId}/prs/${pr.status.pr_number}/reviews/${review.id}`;
    }

    return `/projects/${projectId}/plans/${review.plan_uuid ?? planUuid}/reviews/${review.id}`;
  }

  function parseRequestedReviewers(requestedReviewers: string | null): string[] {
    if (!requestedReviewers) {
      return [];
    }

    try {
      const parsed: unknown = JSON.parse(requestedReviewers);
      return Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === 'string')
        : [];
    } catch {
      return [];
    }
  }

  function isOwnedByCurrentUser(pr: EnrichedProjectPr): boolean {
    if (!username || !pr.status.author) {
      return false;
    }
    return normalizeGitHubUsername(pr.status.author) === normalizeGitHubUsername(username);
  }

  function toReviewActionTarget(pr: EnrichedProjectPr): PrReviewActionTarget {
    return {
      owner: pr.status.owner,
      repo: pr.status.repo,
      prNumber: pr.status.pr_number,
      prUrl: pr.status.pr_url,
      title: pr.status.title,
      draft: Boolean(pr.status.draft),
      canToggleDraft: tokenConfigured && pr.status.state === 'open' && isOwnedByCurrentUser(pr),
      hasTimReviewLabel: pr.labels.some((label) => label.name.toLowerCase() === REVIEW_LABEL_NAME),
      exclude: [
        ...(pr.status.author ? [pr.status.author] : []),
        ...getPendingRequestedReviewers(pr),
      ],
    };
  }

  function getPendingRequestedReviewers(pr: EnrichedProjectPr): string[] {
    const reviewersByName = new Map<string, string>();

    for (const reviewer of parseRequestedReviewers(pr.status.requested_reviewers)) {
      reviewersByName.set(normalizeGitHubUsername(reviewer), reviewer);
    }

    for (const request of pr.reviewRequests) {
      const isCurrentlyRequested =
        request.requested_at !== null &&
        (request.removed_at === null || request.requested_at > request.removed_at);

      if (isCurrentlyRequested) {
        reviewersByName.set(normalizeGitHubUsername(request.reviewer), request.reviewer);
      }
    }

    for (const review of pr.reviews) {
      if (review.state === 'PENDING') {
        continue;
      }

      reviewersByName.delete(normalizeGitHubUsername(review.author));
    }

    return [...reviewersByName.values()].sort((a, b) => a.localeCompare(b));
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div bind:this={root} class="flex h-full min-h-0 flex-col overflow-hidden">
  <div class="shrink-0 space-y-2 px-6 pt-6">
    <!-- Header -->
    {#if tab === 'diff'}
      <button
        type="button"
        class="flex w-full items-center justify-between text-left text-sm font-medium text-muted-foreground sm:hidden"
        aria-expanded={mobileHeaderOpen}
        onclick={() => (mobileHeaderOpen = !mobileHeaderOpen)}
      >
        <span class="min-w-0 truncate">#{pr.status.pr_number} {pr.status.title ?? 'Untitled'}</span>
        <ChevronDown class="ml-2 size-4 shrink-0" />
      </button>
    {/if}
    <div
      class={[
        'flex flex-wrap items-start gap-2',
        tab === 'diff' && !mobileHeaderOpen && 'hidden sm:flex',
      ]}
    >
      <div class="min-w-0 flex-[1_1_20rem]">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="min-w-0 text-lg font-semibold break-words text-foreground">
            <span class="text-muted-foreground">#{pr.status.pr_number}</span>
            {pr.status.title ?? 'Untitled'}
          </h2>
          {#if prChain.length > 1}
            <Popover.Root bind:open={stackMenuOpen}>
              <Popover.Trigger
                class="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label="Open PR stack"
              >
                <Layers class="size-3.5" />
                {prChain.findIndex((entry) => entry.isCurrent) + 1}/{prChain.length}
                <ChevronDown class="size-3" />
              </Popover.Trigger>
              <Popover.Content align="start" class="w-80 max-w-[calc(100vw-2rem)] p-2">
                <div class="px-2 py-1 text-sm font-semibold">PR Stack</div>
                <ul class="max-h-96 overflow-y-auto">
                  {#each [...prChain].reverse() as entry (entry.pr.status.pr_number)}
                    <li>
                      <a
                        href="/projects/{entry.pr.projectId}/prs/{entry.pr.status.pr_number}"
                        onclick={() => (stackMenuOpen = false)}
                        aria-current={entry.isCurrent ? 'page' : undefined}
                        class="block rounded-md px-2 py-1.5 text-sm hover:bg-muted {entry.isCurrent
                          ? 'bg-muted font-medium'
                          : ''}"
                      >
                        <span class="block truncate">{entry.pr.status.title ?? 'Untitled'}</span>
                        <span class="block truncate text-xs text-muted-foreground">
                          #{entry.pr.status.pr_number} · {entry.pr.status.head_branch ?? ''}
                        </span>
                      </a>
                    </li>
                  {/each}
                </ul>
              </Popover.Content>
            </Popover.Root>
          {/if}
        </div>
        <div
          class="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-xs text-muted-foreground"
        >
          <span class="min-w-0 break-all">{pr.status.head_branch}</span>
          <CopyButton
            text={pr.status.head_branch ?? ''}
            disabled={!pr.status.head_branch}
            mode="icon"
            iconClass="size-3"
            className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
            title="Copy head branch"
            ariaLabel="Copy head branch"
            onCopyError={(message) => (actionError = message)}
          />
          <span class="min-w-0 break-all text-foreground/60"
            >{pr.status.base_branch ? `→ ${pr.status.base_branch}` : ''}</span
          >
        </div>
      </div>
      <div class="flex max-w-full flex-wrap items-center gap-1">
        {#if pr.canRequestDraftPreparation}
          <button
            type="button"
            class="rounded-md border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
            disabled={preparing}
            onclick={handlePrepareDraft}
          >
            {preparing ? 'Queuing…' : 'Prepare Draft'}
          </button>
        {:else if pr.draftPreparation}
          <a
            href="/projects/{pr.projectId}/shepherd"
            class="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:underline"
          >
            {PR_DRAFT_PREPARATION_LABELS[pr.draftPreparation.state]}
          </a>
          {#if pr.draftPreparation.note}
            <span class="text-xs break-words text-muted-foreground">{pr.draftPreparation.note}</span
            >
          {/if}
        {/if}
        <a
          href={pr.status.pr_url}
          target="_blank"
          rel="noopener noreferrer"
          class="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
          title="View in GitHub"
          aria-label={`View PR #${pr.status.pr_number} in GitHub`}
        >
          View in GitHub
        </a>
        <!-- <a
          href={graphitePrUrl}
          target="_blank"
          rel="noopener noreferrer"
          class="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
          title="View in Graphite"
          aria-label={`View PR #${pr.status.pr_number} in Graphite`}
        >
          View in Graphite
        </a> -->
        {#if linearPrReviewUrl}
          <a
            href={linearPrReviewUrl}
            target="_blank"
            rel="noopener noreferrer"
            class="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
            title={`View in ${usesBoardflow(pr.projectId) ? 'Boardflow' : 'Linear Review'}`}
            aria-label={`View PR #${pr.status.pr_number} in ${usesBoardflow(pr.projectId) ? 'Boardflow' : 'Linear Review'}`}
          >
            View in {usesBoardflow(pr.projectId) ? 'Boardflow' : 'Linear Review'}
          </a>
        {/if}
        <IssueLinkButtons
          links={issueLinks}
          class="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
        />
        {#if showFixConflicts}
          {#if rebaseButtonState.activeSessionId}
            <ActiveSessionLink
              {projectId}
              connectionId={rebaseButtonState.activeSessionId}
              class="rounded-md px-2 py-1 text-xs font-medium text-red-700 transition-colors hover:bg-red-50 hover:text-red-900 dark:text-red-400 dark:hover:bg-red-950/30 dark:hover:text-red-300"
            />
          {:else}
            <button
              onclick={handleStartRebase}
              disabled={rebaseButtonState.disabled || launchBlocked}
              class="rounded-md px-2 py-1 text-xs font-medium text-red-700 transition-colors hover:bg-red-50 hover:text-red-900 disabled:cursor-not-allowed disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-950/30 dark:hover:text-red-300"
              title="Start a session that rebases this PR onto its base branch and resolves the conflicts"
              aria-label="Fix merge conflicts"
            >
              {rebaseButtonState.label}
            </button>
          {/if}
        {/if}
        {#if canAddressRequestedChanges}
          {#if fixButtonState.activeSessionId}
            <ActiveSessionLink
              {projectId}
              connectionId={fixButtonState.activeSessionId}
              class="rounded-md px-2 py-1 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-50 hover:text-amber-900 dark:text-amber-400 dark:hover:bg-amber-950/30 dark:hover:text-amber-300"
            />
          {:else}
            <ExecutorChoiceDropdown
              label={fixButtonState.label === 'Fix Unresolved'
                ? 'Address Requested Changes'
                : fixButtonState.label}
              options={prFixExecutorOptions}
              disabled={fixButtonState.disabled || launchBlocked}
              onselect={handleStartFix}
              buttonClass="rounded-md px-2 py-1 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-50 hover:text-amber-900 disabled:cursor-not-allowed disabled:opacity-50 dark:text-amber-400 dark:hover:bg-amber-950/30 dark:hover:text-amber-300"
              ariaLabel="Start a session to address the requested changes"
            />
          {/if}
        {/if}
        {#key pr.status.pr_url}
          <PrDecideAction
            projectId={String(pr.projectId)}
            prUrl={pr.status.pr_url}
            class="rounded-md px-2 py-1 text-xs font-medium"
          />
        {/key}
        <button
          onclick={handleStartAutoreview}
          disabled={autoreviewStarting || sessionActive || launchBlocked}
          class="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800"
          title="Run autoreview for this PR"
        >
          {autoreviewStarting ? 'Starting...' : 'Autoreview'}
        </button>
        <SessionChatButton
          target={{ projectId, prNumber: pr.status.pr_number }}
          {chatExecutorOptions}
          {chatPrompts}
          buttonClass="rounded-md text-xs font-medium text-muted-foreground hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
        />
        <button
          onclick={handleStartShell}
          disabled={shellStarting || sessionActive || launchBlocked}
          class="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800"
          title="Open a tim shell for this PR"
        >
          {shellStarting ? 'Starting...' : 'Shell'}
        </button>
        {#if canRequestReviews}
          <PrReviewActionsMenu
            target={reviewActionTarget}
            stackTargets={stackReviewActionTargets}
            {projectId}
          />
        {/if}
        <button
          onclick={handleRefresh}
          disabled={refreshing}
          class="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800"
          title="Refresh PR data"
        >
          <RefreshCw class="size-4 {refreshing ? 'animate-spin' : ''}" />
        </button>
      </div>
    </div>

    <ActionHostControl {host} class="mt-2 justify-end" />
    <LaunchStatus {launch} {projectId} class="mt-2" />

    {#if actionError}
      <div
        class="rounded-md bg-red-50 p-3 text-sm text-red-800 dark:bg-red-900/20 dark:text-red-300"
      >
        {actionError}
      </div>
    {/if}

    <nav class="flex gap-1 border-b border-border" aria-label="Pull request views">
      {#each [{ id: 'overview', label: 'Overview', href: '?' }, { id: 'diff', label: pr.status.changed_files != null ? `Diff (${pr.status.changed_files})` : 'Diff', href: '?tab=diff' }] as item (item.id)}
        <a
          href={item.href}
          data-sveltekit-reset="false"
          title={item.id === 'diff' ? 'Show or hide the diff (Alt+D)' : undefined}
          aria-current={tab === item.id ? 'page' : undefined}
          class="-mb-px border-b-2 px-3 py-1.5 text-sm transition-colors {tab === item.id
            ? 'border-foreground font-medium text-foreground'
            : 'border-transparent text-muted-foreground hover:text-foreground'}"
        >
          {item.label}
        </a>
      {/each}
    </nav>
  </div>

  {#if diffMounted}
    <div class={['min-h-0 flex-1 px-6 pt-3 pb-4', tab !== 'diff' && 'hidden']}>
      {#if pr.status.head_sha}
        {#key pr.status.pr_url}
          <PrDiffTab
            prUrl={pr.status.pr_url}
            headSha={pr.status.head_sha}
            threads={pr.reviewThreads ?? []}
            {username}
            submitAsCommentOnly={isOwnedByCurrentUser(pr)}
            {planUuid}
            active={tab === 'diff'}
            {focusThreadId}
          />
        {/key}
      {:else}
        <p class="text-sm text-muted-foreground">
          The head commit of this PR is not known. Refresh the PR data to see the diff.
        </p>
      {/if}
    </div>
  {/if}

  <div
    class={[
      'min-h-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-6 pt-4 pb-10 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset',
      tab !== 'overview' && 'hidden',
    ]}
    role="region"
    aria-label="Pull request details"
    tabindex="0"
  >
    <!-- Badges -->
    <div class="flex flex-wrap items-center gap-1.5">
      {#if pr.status.state === 'merged' && pr.status.merged_at}
        <PrMergedBadge mergedAt={pr.status.merged_at} />
      {:else}
        <span
          class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium {stateBadgeColor(
            pr.status.state,
            pr.status.draft
          )}"
        >
          {stateLabel(pr.status.state, pr.status.draft)}
        </span>
      {/if}
      {#if pr.status.state === 'open' && pr.status.merge_queue_enqueued_at}
        <PrMergeQueueBadge enqueuedAt={pr.status.merge_queue_enqueued_at} />
      {:else if pr.status.state === 'open' && pr.status.auto_merge_enabled_at}
        <PrAutoMergeBadge
          enabledAt={pr.status.auto_merge_enabled_at}
          mergeMethod={pr.status.auto_merge_method}
        />
      {/if}
      <span
        class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium {checksBadgeColor(
          pr.status.check_rollup_state
        )}"
      >
        {checksLabel(pr.status.check_rollup_state)}
      </span>
      {#if pr.currentUserReviewRequestLabel}
        <span
          class="inline-flex items-center rounded-full bg-yellow-100 px-2 py-0.5 text-xs font-medium text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300"
        >
          {pr.currentUserReviewRequestLabel}
        </span>
      {:else if effectiveReviewDecision}
        <span
          class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium {reviewDecisionBadgeColor(
            effectiveReviewDecision
          )}"
        >
          {reviewDecisionLabel(effectiveReviewDecision)}
        </span>
      {/if}
      {#if pr.status.mergeable === 'CONFLICTING'}
        <span
          class="inline-flex items-center rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800 dark:bg-red-900/30 dark:text-red-300"
        >
          Conflicts
        </span>
      {:else if (pr.status.behind_by ?? 0) > 0}
        <span
          class="inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700 dark:bg-gray-800 dark:text-gray-300"
        >
          {pr.status.behind_by} behind {pr.status.base_branch ?? 'base'}
        </span>
      {/if}
      {#if pr.shepherd}
        <a
          href="/projects/{projectId}/shepherd"
          class="inline-flex items-center rounded-full bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-800 hover:underline dark:bg-blue-900/30 dark:text-blue-300"
        >
          Watched
        </a>
      {/if}
      {#if pr.currentUserPushedAfterReview}
        <span
          class="inline-flex items-center rounded-full bg-orange-100 px-2 py-0.5 text-xs font-medium text-orange-800 dark:bg-orange-900/30 dark:text-orange-300"
        >
          New commits since your review
        </span>
      {/if}
    </div>

    <!-- Labels -->
    {#if pr.labels.length > 0}
      <div class="flex flex-wrap gap-1">
        {#each pr.labels as label (label.name)}
          <span
            class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium"
            style={labelStyle(label.color)}
          >
            {label.name}
          </span>
        {/each}
      </div>
    {/if}

    <!-- Author -->
    {#if pr.status.author}
      <div class="text-sm text-muted-foreground">
        Opened by <span class="font-medium text-foreground">{pr.status.author}</span>
      </div>
    {/if}

    <!-- Last push -->
    {#if pr.status.latest_commit_pushed_at}
      <div class="text-sm text-muted-foreground">
        Last push: <span class="font-medium text-foreground"
          >{formatRelativeTime(pr.status.latest_commit_pushed_at)}</span
        >
      </div>
    {/if}

    <!-- Diff stats -->
    {#if pr.status.additions != null && pr.status.deletions != null && pr.status.changed_files != null}
      <div class="text-sm text-muted-foreground">
        {pr.status.changed_files} file{pr.status.changed_files === 1 ? '' : 's'} changed,
        <span class="text-green-600 dark:text-green-400">+{pr.status.additions}</span>
        /
        <span class="text-red-600 dark:text-red-400">-{pr.status.deletions}</span>
      </div>
    {/if}

    <!-- Linked Plans -->
    {#if pr.linkedPlans.length > 0}
      <div>
        <h3 class="mb-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Linked Plans
        </h3>
        <ul class="space-y-1">
          {#each sortedLinkedPlans as plan (plan.planUuid)}
            <li class="flex flex-wrap items-center gap-2">
              <a
                href="/projects/{projectId}/plans/{plan.planUuid}"
                class="text-sm text-blue-600 hover:underline dark:text-blue-400"
              >
                #{plan.planId}
                {#if plan.title}
                  {plan.title}
                {/if}
              </a>
              {#if plan.proof?.kind === 'result'}
                <ProofCurrencyStatus
                  planUuid={plan.planUuid}
                  {projectId}
                  summary={plan.proof}
                  prUrl={pr.status.pr_url}
                  href="/projects/{projectId}/plans/{plan.planUuid}/artifacts"
                  title={`View proof for plan #${plan.planId}`}
                  compact
                />
                <div class="w-full">
                  <ProofChangesSection planUuid={plan.planUuid} prUrl={pr.status.pr_url} />
                </div>
              {:else if plan.proof && plan.proof.kind !== 'old_artifacts'}
                <ProofSummaryLine
                  summary={plan.proof}
                  href="/projects/{projectId}/plans/{plan.planUuid}/artifacts"
                  title={`View proof for plan #${plan.planId}`}
                  compact
                />
              {:else if plan.hasProof}
                {#if plan.proof}
                  <ProofResultLabel summary={plan.proof} />
                {/if}
                <a
                  href="/projects/{projectId}/plans/{plan.planUuid}/artifacts"
                  class="inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
                  title="View proof"
                  aria-label={`View proof for plan #${plan.planId}`}
                >
                  <AppWindow class="size-3" />
                  View proof
                </a>
              {/if}
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    <!-- PR Stack -->
    {#if prChain.length > 1}
      {@const currentIndex = prChain.findIndex((e) => e.isCurrent)}
      <div>
        <h3 class="mb-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          PR Stack
        </h3>
        <ul class="space-y-0.5">
          {#each prChain as entry, i (entry.pr.status.pr_number)}
            {@const entryApproved = isPrApproved(entry.pr)}
            {@const entryUnresolvedThreads =
              entry.pr.reviewThreads?.filter((t) => !t.thread.is_resolved).length ?? 0}
            <li
              class="flex min-w-0 items-baseline gap-1.5 rounded px-1.5 py-1 text-xs {entry.isCurrent
                ? 'bg-gray-100 dark:bg-gray-800'
                : 'hover:bg-gray-100/50 dark:hover:bg-gray-800/50'}"
            >
              <span class="shrink-0 text-muted-foreground">
                {entry.isCurrent ? '→' : i < currentIndex ? '↑' : '↓'}
              </span>
              {#if entry.isCurrent}
                <span class="min-w-0 flex-1 truncate font-medium text-foreground">
                  #{entry.pr.status.pr_number}
                  {entry.pr.status.title ?? 'Untitled'}
                  {#each entry.pr.linkedPlans as plan (plan.planUuid)}
                    <span class="mx-1 text-muted-foreground">|</span><a
                      href="/projects/{entry.pr.projectId}/plans/{plan.planUuid}"
                      class="text-blue-600 hover:underline dark:text-blue-400"
                      >Plan #{plan.planId}</a
                    >
                  {/each}
                </span>
              {:else}
                <span class="min-w-0 flex-1 truncate">
                  <a
                    href="/projects/{entry.pr.projectId}/prs/{entry.pr.status.pr_number}"
                    class="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    #{entry.pr.status.pr_number}
                    {entry.pr.status.title ?? 'Untitled'}
                  </a>
                  {#each entry.pr.linkedPlans as plan (plan.planUuid)}
                    <span class="mx-1 text-muted-foreground">|</span><a
                      href="/projects/{entry.pr.projectId}/plans/{plan.planUuid}"
                      class="text-blue-600 hover:underline dark:text-blue-400"
                      >Plan #{plan.planId}</a
                    >
                  {/each}
                </span>
              {/if}
              {#if entryApproved && entry.pr.status.review_decision !== 'CHANGES_REQUESTED'}
                <span
                  class="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium {reviewDecisionBadgeColor(
                    'APPROVED'
                  )}"
                >
                  {reviewDecisionLabel('APPROVED')}
                </span>
              {/if}
              {#if entry.pr.currentUserReviewRequestLabel}
                <span
                  class="shrink-0 rounded-full bg-yellow-100 px-1.5 py-0.5 text-[10px] font-medium text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300"
                >
                  {entry.pr.currentUserReviewRequestLabel}
                </span>
              {:else if entry.pr.status.review_decision === 'CHANGES_REQUESTED'}
                <span
                  class="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium {reviewDecisionBadgeColor(
                    entry.pr.status.review_decision
                  )}"
                >
                  {reviewDecisionLabel(entry.pr.status.review_decision)}
                </span>
              {:else if !entryApproved && entry.pr.status.draft}
                <span
                  class="shrink-0 rounded-full bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-700 dark:bg-gray-800 dark:text-gray-300"
                >
                  Draft
                </span>
              {:else if !entryApproved && entry.pr.currentUserNeedsReviewRequest}
                <NeedsReviewerBadge compact />
              {:else if !entryApproved && entry.pr.status.state === 'open'}
                <span
                  class="shrink-0 rounded-full bg-yellow-100 px-1.5 py-0.5 text-[10px] font-medium text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300"
                >
                  Open
                </span>
              {/if}
              {#if entry.pr.status.state === 'open' && entry.pr.status.merge_queue_enqueued_at}
                <PrMergeQueueBadge enqueuedAt={entry.pr.status.merge_queue_enqueued_at} compact />
              {:else if entry.pr.status.state === 'open' && entry.pr.status.auto_merge_enabled_at}
                <PrAutoMergeBadge
                  enabledAt={entry.pr.status.auto_merge_enabled_at}
                  mergeMethod={entry.pr.status.auto_merge_method}
                  compact
                />
              {/if}
              {#if entryUnresolvedThreads > 0}
                <span
                  class="shrink-0 rounded-full bg-orange-100 px-1.5 py-0.5 text-[10px] font-medium text-orange-800 dark:bg-orange-900/30 dark:text-orange-300"
                  title="{entryUnresolvedThreads} unresolved review thread{entryUnresolvedThreads ===
                  1
                    ? ''
                    : 's'}"
                >
                  {entryUnresolvedThreads} unresolved
                </span>
              {/if}
              <span class="shrink-0 font-mono text-[10px] text-muted-foreground/70">
                {entry.pr.status.head_branch ?? ''}
              </span>
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    <PrFixItemsSection prUrl={pr.status.pr_url} headBranch={pr.status.head_branch} />

    <!-- Description -->
    {#if prContent.body}
      <details open>
        <summary
          class="cursor-pointer text-xs font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
        >
          Description
        </summary>
        <div class="plan-rendered-content mt-1.5 pl-2 text-sm text-foreground">
          {@html renderMarkdown(prContent.body)}
        </div>
      </details>
    {/if}

    <!-- Review Guide Comment -->
    {#if prContent.reviewGuideComment}
      <details open>
        <summary
          class="cursor-pointer text-xs font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
        >
          <span class="inline-flex items-center gap-2">
            Review Guide Comment
            {#if prContent.reviewGuideComment.url}
              <a
                href={prContent.reviewGuideComment.url}
                target="_blank"
                rel="noopener noreferrer"
                class="font-medium text-blue-600 normal-case hover:underline dark:text-blue-400"
              >
                View on GitHub
              </a>
            {/if}
            {#if prContent.reviewGuideComment.updatedAt}
              <span class="font-normal normal-case">
                updated {formatRelativeTime(prContent.reviewGuideComment.updatedAt)}
              </span>
            {/if}
          </span>
        </summary>
        <div class="plan-rendered-content mt-1.5 pl-2 text-sm text-foreground">
          {@html renderMarkdown(prContent.reviewGuideComment.body)}
        </div>
      </details>
    {/if}

    <!-- Check Runs -->
    {#if pr.checks.length > 0 || showFixCi}
      <details open>
        <summary
          class="cursor-pointer text-xs font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
        >
          <span class="inline-flex items-center gap-2">
            {hasRequiredChecks && !showAllChecks
              ? `${visibleChecks.length} of ${pr.checks.length} check${pr.checks.length === 1 ? '' : 's'} (required)`
              : `${pr.checks.length} check${pr.checks.length === 1 ? '' : 's'}`}
            {#if hasRequiredChecks}
              <button
                type="button"
                onclick={(e) => {
                  e.preventDefault();
                  showAllChecks = !showAllChecks;
                }}
                class="rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground normal-case hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
              >
                {showAllChecks ? 'Required only' : 'Show all'}
              </button>
            {/if}
          </span>
        </summary>
        <div class="mt-1.5 pl-2">
          {#if showFixCi}
            <div class="mb-2 flex justify-end">
              {#if ciFixButtonState.activeSessionId}
                <ActiveSessionLink
                  {projectId}
                  connectionId={ciFixButtonState.activeSessionId}
                  class="rounded-md px-2 py-1 text-xs font-medium text-red-700 transition-colors hover:bg-red-50 hover:text-red-900 dark:text-red-400 dark:hover:bg-red-950/30 dark:hover:text-red-300"
                />
              {:else}
                <button
                  onclick={handleStartCiFix}
                  disabled={ciFixButtonState.disabled || launchBlocked}
                  class="rounded-md px-2 py-1 text-xs font-medium text-red-700 transition-colors hover:bg-red-50 hover:text-red-900 disabled:cursor-not-allowed disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-950/30 dark:hover:text-red-300"
                  aria-label="Fix failing CI checks"
                >
                  {ciFixButtonState.label}
                </button>
              {/if}
            </div>
          {/if}
          {#if pr.checks.length === 0}
            <p class="text-sm text-muted-foreground">No check runs are recorded.</p>
          {/if}
          <PrCheckRunList checks={visibleChecks} requiredCheckNames={pr.requiredCheckNames ?? []} />
        </div>
      </details>
    {/if}

    <!-- Reviews -->
    {#if pr.reviews.length > 0 || pendingRequestedReviewers.length > 0}
      <details open>
        <summary
          class="cursor-pointer text-xs font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
        >
          {pr.reviews.length} review{pr.reviews.length === 1 ? '' : 's'}
          {#if pendingRequestedReviewers.length > 0}
            · {pendingRequestedReviewers.length} requested
          {/if}
        </summary>
        <div class="mt-1.5 pl-2">
          {#if pr.reviews.length > 0}
            <PrReviewList reviews={pr.reviews} />
          {/if}
          {#if pendingRequestedReviewers.length > 0}
            <div class={pr.reviews.length > 0 ? 'mt-2' : ''}>
              <ul class="space-y-1">
                {#each pendingRequestedReviewers as reviewer (reviewer)}
                  <li class="flex items-center gap-2 text-sm">
                    <span class="shrink-0 text-yellow-600 dark:text-yellow-400">◌</span>
                    <span class="min-w-0 flex-1 text-foreground">{reviewer}</span>
                    <span class="shrink-0 text-right text-xs text-yellow-600 dark:text-yellow-400">
                      Requested
                    </span>
                  </li>
                {/each}
              </ul>
            </div>
          {/if}
        </div>
      </details>
    {/if}

    <!-- Review Guides -->
    <div>
      <div class="mb-1.5 flex items-center justify-start gap-2">
        <h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Review Guides
        </h3>
        <div class="flex items-center gap-1">
          <button
            type="button"
            onclick={() => handleStartReviewGuide(false)}
            disabled={Boolean(reviewGuideRunning) || launchBlocked}
            class="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800"
            title="Generate a full review guide with issue extraction"
          >
            {reviewGuideRunning === 'full' ? 'Starting...' : 'Generate Full Guide'}
          </button>
          <button
            type="button"
            onclick={() => handleStartReviewGuide(true)}
            disabled={Boolean(reviewGuideRunning) || launchBlocked}
            class="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800"
            title="Generate only the review guide prompt output"
          >
            {reviewGuideRunning === 'guide-only' ? 'Starting...' : 'Generate Guide Only'}
          </button>
        </div>
      </div>

      {#if hasNewCommitsSinceReview}
        <div
          class="mb-2 flex items-center gap-1.5 rounded-md bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800 dark:bg-amber-900/20 dark:text-amber-300"
        >
          <AlertTriangle class="size-3 shrink-0" />
          New commits since last review
        </div>
      {/if}

      {#if reviews && reviews.length > 0}
        <ul class="space-y-1">
          {#each reviews as review, i (review.id)}
            {@const statusColor =
              review.status === 'complete'
                ? 'text-green-600 dark:text-green-400'
                : review.status === 'error'
                  ? 'text-red-600 dark:text-red-400'
                  : review.status === 'in_progress'
                    ? 'text-blue-600 dark:text-blue-400'
                    : 'text-muted-foreground'}
            <li
              class="flex items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-gray-100 dark:hover:bg-gray-800"
            >
              <a href={reviewGuideHref(review)} class="flex min-w-0 flex-1 items-center gap-2">
                <span class="min-w-0 flex-1 truncate text-foreground tabular-nums">
                  #{reviews.length - i} - {formatRelativeTime(review.created_at)}
                </span>
                {#if review.status === 'complete'}
                  <span class="shrink-0 text-xs text-muted-foreground">
                    {review.unresolved_count}/{review.issue_count} open
                  </span>
                {/if}
                <span class="shrink-0 text-xs {statusColor}">
                  {reviewGuideStatusLabel(review.status)}
                </span>
              </a>
            </li>
          {/each}
        </ul>
      {:else if reviews}
        <p class="text-xs text-muted-foreground">No review guides generated yet.</p>
      {/if}
    </div>

    <!-- Review Threads -->
    {#if pr.reviewThreads?.length}
      <details open>
        <summary
          class="cursor-pointer text-xs font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
        >
          {pr.reviewThreads.length} review thread{pr.reviewThreads.length === 1 ? '' : 's'}
          {#if unresolvedReviewThreadCount > 0}
            <span class="text-amber-600 dark:text-amber-400">
              ({unresolvedReviewThreadCount} unresolved)
            </span>
          {/if}
        </summary>
        <div class="mt-1.5 pl-2">
          {#if canFixUnresolvedThreads}
            <div class="mb-2 flex justify-end">
              {#if fixButtonState.activeSessionId}
                <ActiveSessionLink
                  {projectId}
                  connectionId={fixButtonState.activeSessionId}
                  class="rounded-md px-2 py-1 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-50 hover:text-amber-900 dark:text-amber-400 dark:hover:bg-amber-950/30 dark:hover:text-amber-300"
                />
              {:else}
                <ExecutorChoiceDropdown
                  label={fixButtonState.label}
                  options={prFixExecutorOptions}
                  disabled={fixButtonState.disabled || launchBlocked}
                  onselect={handleStartFix}
                  buttonClass="rounded-md px-2 py-1 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-50 hover:text-amber-900 disabled:cursor-not-allowed disabled:opacity-50 dark:text-amber-400 dark:hover:bg-amber-950/30 dark:hover:text-amber-300"
                  ariaLabel="Fix all unresolved review threads"
                />
              {/if}
            </div>
          {/if}
          <PrReviewThreadList
            threads={pr.reviewThreads}
            prUrl={pr.status.pr_url}
            {planUuid}
            currentUsername={username}
            diffHref={(thread) => `?tab=diff&thread=${encodeURIComponent(thread.thread.thread_id)}`}
          />
        </div>
      </details>
    {/if}

    <!-- Last fetched -->
    {#if pr.status.last_fetched_at}
      <div class="text-xs text-muted-foreground/70">
        Last updated: {new Date(pr.status.last_fetched_at).toLocaleString()}
      </div>
    {/if}
  </div>
</div>
