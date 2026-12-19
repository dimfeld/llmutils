<script lang="ts">
  import AppWindow from '@lucide/svelte/icons/app-window';
  import Download from '@lucide/svelte/icons/download';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Upload from '@lucide/svelte/icons/upload';
  import { toast } from 'svelte-sonner';

  import type { PlanDetailView } from '$lib/server/db_queries.js';
  import type { ChatExecutorOption, ChatPrompt } from '$tim/configSchema.js';
  import { DEFAULT_CHAT_EXECUTOR_OPTIONS } from '$lib/utils/chat_executor_options.js';
  import type { PlanReviewListItem } from '$lib/server/plans_browser.js';
  import type { PrStatusRow } from '$tim/db/pr_status.js';
  import { renderMarkdown } from '$lib/utils/markdown_parser.js';
  import { formatRelativeTime } from '$lib/utils/time.js';
  import { onDestroy, untrack } from 'svelte';
  import { afterNavigate, invalidateAll } from '$app/navigation';
  import { queuePlanForAutoRun, updatePlanMetadata } from '$lib/remote/plan_metadata.remote.js';
  import { extractPlanMetadataErrorMessage } from './plan_metadata_form_utils.js';
  import {
    startGenerate,
    startAgent,
    startChat,
    startRebase,
    startMerge,
    startReview,
    startAutoreview,
    startShell,
    startUpdateDocs,
    startCreatePr,
    startPrStack,
    startPlanReviewGuide,
    startProof,
    startUploadArtifacts,
    finishPlanQuick,
  } from '$lib/remote/plan_actions.remote.js';
  import {
    isPlanEligibleForMerge,
    type DevelopmentWorkflow,
  } from '$lib/utils/merge_eligibility.js';
  import { isPlanEligibleForProofWithConfigured } from '$lib/utils/proof_eligibility.js';
  import { hasUploadableArtifacts } from '$lib/utils/artifact_upload_eligibility.js';
  import { isProofArtifact } from '$tim/artifacts/proof.js';
  import ProofSummaryLine from './proof/ProofSummaryLine.svelte';
  import ProofCurrencyStatus from './proof/ProofCurrencyStatus.svelte';
  import {
    removeReviewIssue,
    convertReviewIssueToTask,
    convertAllReviewIssuesToTasks,
    clearReviewIssues,
  } from '$lib/remote/review_issue_actions.remote.js';
  import { getPlanSyncStatus } from '$lib/remote/sync_status.remote.js';
  import { getEntityBadgeState } from './sync_indicator_state.js';
  import { useSessionWindows } from '$lib/stores/session_windows.svelte.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import StatusBadge from './StatusBadge.svelte';
  import PlanPrReadinessBadge from './PlanPrReadinessBadge.svelte';
  import PriorityBadge from './PriorityBadge.svelte';
  import RunChildrenPanel from './RunChildrenPanel.svelte';
  import { isAgentEligibleChild } from './run_children_panel/eligibility.js';
  import PrStatusSection from './PrStatusSection.svelte';
  import CopyButton from './CopyButton.svelte';
  import IssueLinkButtons from './IssueLinkButtons.svelte';
  import { toIssueLinks } from '$lib/utils/issue_links.js';
  import PlanArtifactsList from './PlanArtifactsList.svelte';
  import PlanArtifactUploader from './PlanArtifactUploader.svelte';
  import { Button, buttonVariants } from '$lib/components/ui/button/index.js';
  import { Textarea } from '$lib/components/ui/textarea/index.js';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import ChatOptionsDialog from './ChatOptionsDialog.svelte';
  import * as Collapsible from '$lib/components/ui/collapsible/index.js';
  import ActionButtonWithDropdown, { type ActionItem } from './ActionButtonWithDropdown.svelte';

  let {
    plan,
    reviews = [],
    projectId,
    projectName,
    tab = 'plans',
    proofConfigured = false,
    mediaHostConfigured = false,
    developmentWorkflow = 'pr-based',
    chatExecutorOptions = DEFAULT_CHAT_EXECUTOR_OPTIONS,
    chatPrompts = [],
    prFixExecutorOptions = DEFAULT_CHAT_EXECUTOR_OPTIONS,
    autoRunEnabled = false,
  }: {
    plan: PlanDetailView;
    reviews?: PlanReviewListItem[];
    projectId: string;
    projectName?: string;
    tab?: string;
    proofConfigured?: boolean;
    mediaHostConfigured?: boolean;
    developmentWorkflow?: DevelopmentWorkflow;
    chatExecutorOptions?: ChatExecutorOption[];
    chatPrompts?: ChatPrompt[];
    prFixExecutorOptions?: ChatExecutorOption[];
    autoRunEnabled?: boolean;
  } = $props();

  const sessionManager = useSessionManager();
  const sessionWindows = useSessionWindows();

  let planSyncQuery = $derived(plan.uuid ? getPlanSyncStatus({ planUuid: plan.uuid }) : null);
  let planSyncStatus = $derived(planSyncQuery?.current ?? null);
  let planSyncBadge = $derived(getEntityBadgeState(planSyncStatus));

  const INELIGIBLE_STATUSES = new Set([
    'done',
    'needs_review',
    'review_deferred',
    'reviewed',
    'cancelled',
    'deferred',
    'recently_done',
  ]);

  let isIneligible = $derived(INELIGIBLE_STATUSES.has(plan.displayStatus));
  let hasTasks = $derived(plan.tasks.length > 0);
  let isTasklessEpic = $derived(plan.epic && !hasTasks);
  let hasIncompleteTasks = $derived(plan.taskCounts.done < plan.taskCounts.total);
  let tasksOpen = $derived(plan.taskCounts.done < plan.taskCounts.total);
  let isBlocked = $derived(plan.displayStatus === 'blocked');
  let isSimplePlan = $derived(plan.simple === true);
  let isPending = $derived(plan.displayStatus === 'pending');
  let canQueuePlan = $derived(
    autoRunEnabled &&
      !plan.epic &&
      plan.status === 'pending' &&
      (plan.taskCounts.total === 0 || plan.taskCounts.done < plan.taskCounts.total)
  );

  function isVisiblePrStatus(status: Pick<PrStatusRow, 'state' | 'merged_at'>): boolean {
    return status.state !== 'closed' || status.merged_at !== null;
  }

  let visiblePrStatuses = $derived(plan.prStatuses.filter((pr) => isVisiblePrStatus(pr.status)));
  let hiddenPrStatusUrls = $derived(
    new Set(
      plan.prStatuses.filter((pr) => !isVisiblePrStatus(pr.status)).map((pr) => pr.status.pr_url)
    )
  );
  let visiblePullRequests = $derived(
    plan.pullRequests.filter((prUrl) => !hiddenPrStatusUrls.has(prUrl))
  );

  let canRenderRunChildren = $derived(
    plan.epic === true &&
      (plan.children?.length ?? 0) > 0 &&
      (plan.children ?? []).some(isAgentEligibleChild)
  );

  let actionConfig = $derived.by(() => {
    // needs_review plans and taskless epics: show "Finish" as primary button
    // If finish executor work is needed (docs or lessons not yet applied), show "Update Docs" instead
    let showFinish = plan.displayStatus === 'needs_review' || isTasklessEpic;
    let showUpdateDocs =
      plan.displayStatus === 'needs_review' && plan.canUpdateDocs && !isTasklessEpic;

    // Plans with incomplete tasks: show single "Run Agent" button
    let showAgentOnly = hasTasks && hasIncompleteTasks && !isIneligible && !showFinish;
    // Plans without tasks: show "Run Agent" as primary + "Generate" as a separate action button
    let showGenerateWithAgent = !hasTasks && !isIneligible && !showFinish;

    // done plans with pending doc updates: show "Update Docs" in dropdown
    // Use raw status (not displayStatus) since recently-done plans render as 'recently_done'
    let showUpdateDocsInDropdown = !isTasklessEpic && plan.status === 'done' && plan.canUpdateDocs;

    const chatItem: ActionItem = {
      label: 'Chat',
      startingLabel: 'Starting…',
      onclick: () => (chatDialogOpen = true),
      colorClass:
        'bg-slate-200 text-slate-800 hover:bg-slate-300 dark:bg-slate-700 dark:text-slate-100 dark:hover:bg-slate-600',
      starting: startingChat,
    };
    const reviewDeferralItem: ActionItem = {
      label: plan.status === 'review_deferred' ? 'Resume review' : 'Defer review',
      startingLabel: 'Saving…',
      onclick: handleReviewDeferral,
      colorClass: '',
      starting: changingReviewStatus,
    };
    const agentItem: ActionItem = {
      label: 'Run Agent',
      startingLabel: 'Starting…',
      onclick: handleRunAgent,
      colorClass: '',
      starting: startingAgent,
    };
    const generateItem: ActionItem = {
      label: 'Generate',
      startingLabel: 'Starting…',
      onclick: handleGenerate,
      colorClass:
        'bg-blue-600 text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600',
      starting: startingGenerate,
    };
    const finishItem: ActionItem = {
      label: 'Finish',
      startingLabel: 'Starting…',
      onclick: handleFinish,
      colorClass:
        'bg-amber-600 text-white hover:bg-amber-700 dark:bg-amber-500 dark:hover:bg-amber-600',
      starting: startingFinish,
    };
    const rebaseItem: ActionItem = {
      label: 'Rebase',
      startingLabel: 'Starting Rebase…',
      onclick: handleRebase,
      colorClass: '',
      starting: startingRebase,
    };
    const mergeItem: ActionItem = {
      label: 'Merge to Main',
      startingLabel: 'Starting Merge…',
      onclick: handleMerge,
      colorClass: '',
      starting: startingMerge,
    };
    const reviewItem: ActionItem = {
      label: 'Review',
      startingLabel: 'Starting Review…',
      onclick: handleReview,
      colorClass: '',
      starting: startingReview,
    };
    const autoreviewItem: ActionItem = {
      label: 'Autoreview',
      startingLabel: 'Starting Autoreview…',
      onclick: handleAutoreview,
      colorClass: '',
      starting: startingAutoreview,
    };
    const shellItem: ActionItem = {
      label: 'Shell',
      startingLabel: 'Starting Shell…',
      onclick: handleShell,
      colorClass: '',
      starting: startingShell,
    };
    const createPrItem: ActionItem = {
      label: 'Create PR',
      startingLabel: 'Starting PR Creation…',
      onclick: handleCreatePr,
      colorClass: '',
      starting: startingCreatePr,
    };
    const prStackItem: ActionItem = {
      label: 'Split PR',
      startingLabel: 'Starting PR split…',
      onclick: handlePrStack,
      colorClass: '',
      starting: startingPrStack,
    };
    const finishNoMarkDoneItem: ActionItem = {
      label: 'Update Docs',
      startingLabel: 'Starting Updating Docs…',
      onclick: handleUpdateDocs,
      colorClass: '',
      starting: startingFinish,
    };
    const proofItem: ActionItem = {
      label: 'Generate Proof',
      startingLabel: 'Starting Proof…',
      onclick: handleProof,
      colorClass: '',
      starting: startingProof,
    };
    const uploadArtifactsItem: ActionItem = {
      label: 'Upload artifacts to PR',
      startingLabel: 'Starting upload…',
      onclick: handleUploadArtifacts,
      colorClass: '',
      starting: startingUploadArtifacts,
    };

    let primary: ActionItem | null = null;
    let menuItems: ActionItem[] = [];
    let fixedActions: ActionItem[] = [autoreviewItem, shellItem];

    if (showUpdateDocs) {
      // Show "Update Docs" as primary, with "Finish" in dropdown
      primary = finishNoMarkDoneItem;
      if (isEligibleForRebase) menuItems.push(rebaseItem);
      if (isEligibleForMerge) menuItems.push(mergeItem);
      if (isEligibleForCreatePr) menuItems.push(createPrItem);
      if (isEligibleForPrStack) menuItems.push(prStackItem);
      if (isEligibleForReview) menuItems.push(reviewItem);
      menuItems.push(finishItem);
      if (isEligibleForProof) menuItems.push(proofItem);
      if (isEligibleForUploadArtifacts) menuItems.push(uploadArtifactsItem);
    } else if (showFinish) {
      // Show "Finish" as primary (marks plan as done)
      primary = finishItem;
      if (isEligibleForRebase) menuItems.push(rebaseItem);
      if (isEligibleForMerge) menuItems.push(mergeItem);
      if (isEligibleForCreatePr) menuItems.push(createPrItem);
      if (isEligibleForPrStack) menuItems.push(prStackItem);
      if (isEligibleForReview) menuItems.push(reviewItem);
      if (isEligibleForProof) menuItems.push(proofItem);
      if (isEligibleForUploadArtifacts) menuItems.push(uploadArtifactsItem);
    } else if (showAgentOnly) {
      // Surface "Run Agent" as its own standalone button (not buried in the dropdown).
      fixedActions = [agentItem, autoreviewItem, shellItem];
      if (isEligibleForRebase) menuItems.push(rebaseItem);
      if (isEligibleForCreatePr) menuItems.push(createPrItem);
      if (isEligibleForPrStack) menuItems.push(prStackItem);
      if (isEligibleForProof) menuItems.push(proofItem);
      if (isEligibleForUploadArtifacts) menuItems.push(uploadArtifactsItem);
    } else if (showGenerateWithAgent) {
      if (isSimplePlan) {
        // Surface "Run Agent" as its own standalone button (not buried in the dropdown).
        fixedActions = [agentItem, autoreviewItem, shellItem];
        if (isEligibleForRebase) menuItems.push(rebaseItem);
        if (isEligibleForCreatePr) menuItems.push(createPrItem);
        if (isEligibleForPrStack) menuItems.push(prStackItem);
        if (isEligibleForProof) menuItems.push(proofItem);
        if (isEligibleForUploadArtifacts) menuItems.push(uploadArtifactsItem);
      } else {
        // Taskless, non-simple plans should be generated before running an agent, so surface
        // only "Generate" as a standalone button and omit "Run Agent" entirely.
        fixedActions = [generateItem, autoreviewItem, shellItem];
        if (isEligibleForRebase) menuItems.push(rebaseItem);
        if (isEligibleForCreatePr) menuItems.push(createPrItem);
        if (isEligibleForPrStack) menuItems.push(prStackItem);
        if (isEligibleForProof) menuItems.push(proofItem);
        if (isEligibleForUploadArtifacts) menuItems.push(uploadArtifactsItem);
      }
    } else {
      primary = shellItem;
      fixedActions = [autoreviewItem];
      if (isEligibleForRebase) menuItems.push(rebaseItem);
      if (isEligibleForMerge) menuItems.push(mergeItem);
      if (isEligibleForCreatePr) menuItems.push(createPrItem);
      if (isEligibleForPrStack) menuItems.push(prStackItem);
      if (showUpdateDocsInDropdown) {
        menuItems.push(finishNoMarkDoneItem);
      }
      if (isEligibleForProof) menuItems.push(proofItem);
      if (isEligibleForUploadArtifacts) menuItems.push(uploadArtifactsItem);
    }

    if (plan.status === 'needs_review' || plan.status === 'review_deferred') {
      menuItems.push(reviewDeferralItem);
    }

    // Pending plans haven't produced work to review yet, so hide Autoreview.
    if (isPending) {
      fixedActions = fixedActions.filter((action) => action !== autoreviewItem);
    }

    fixedActions.push(chatItem);

    return { primary, menuItems, fixedActions };
  });

  // Active session detection is independent of eligibility so the "Running" link
  // remains visible even if the plan transitions to an ineligible status.
  // Matches any active session on the plan (command-agnostic), consistent with
  // server-side duplicate prevention.
  let activeSession = $derived.by(() => {
    for (const session of sessionManager.sessions.values()) {
      if (session.status === 'active' && session.sessionInfo.planUuid === plan.uuid) {
        return {
          connectionId: session.connectionId,
          command: session.sessionInfo.command,
        };
      }
    }
    return null;
  });

  const REBASE_ELIGIBLE_STATUSES = new Set(['in_progress', 'needs_review', 'reviewed', 'done']);
  let isEligibleForRebase = $derived(REBASE_ELIGIBLE_STATUSES.has(plan.status));

  let isEligibleForMerge = $derived(isPlanEligibleForMerge(plan, developmentWorkflow));

  let isEligibleForReview = $derived(plan.status === 'needs_review');

  const CREATE_PR_ELIGIBLE_STATUSES = new Set(['in_progress', 'needs_review', 'reviewed', 'done']);
  const PR_STACK_ELIGIBLE_STATUSES = new Set(['in_progress', 'needs_review', 'reviewed', 'done']);
  let isEligibleForCreatePr = $derived(
    CREATE_PR_ELIGIBLE_STATUSES.has(plan.status) &&
      !plan.epic &&
      visiblePrStatuses.length === 0 &&
      visiblePullRequests.length === 0
  );
  let isEligibleForPrStack = $derived(
    PR_STACK_ELIGIBLE_STATUSES.has(plan.status) &&
      !plan.epic &&
      plan.branch !== null &&
      (plan.prStatuses.length > 0 || plan.pullRequests.length > 0)
  );

  let startingGenerate = $state(false);
  let startingAgent = $state(false);
  let startingRebase = $state(false);
  let startingMerge = $state(false);
  let startingReview = $state(false);
  let startingAutoreview = $state(false);
  let startingShell = $state(false);
  let startingChat = $state(false);
  let startingFinish = $state(false);
  let startingCreatePr = $state(false);
  let startingPrStack = $state(false);
  let reviewGuideRunning: 'full' | 'guide-only' | false = $state(false);
  let artifactDialogOpen = $state(false);
  let startingProof = $state(false);
  let startingUploadArtifacts = $state(false);
  let queueingPlan = $state(false);
  let activeArtifactCount = $derived(
    (plan.artifacts ?? []).filter((a) => a.deletedAt === null).length
  );
  let proofHref = $derived(`/projects/${projectId}/plans/${plan.uuid}/artifacts`);
  let proofArtifactCount = $derived(
    (plan.artifacts ?? []).filter((a) => a.deletedAt === null && isProofArtifact(a.message)).length
  );
  let issueLinks = $derived(toIssueLinks(plan.linkedIssueUrls));
  let hasLinkedPr = $derived((plan.pullRequests ?? []).length > 0);
  let isEligibleForUploadArtifacts = $derived(
    mediaHostConfigured && hasUploadableArtifacts(plan) && hasLinkedPr
  );

  let hasInProgressReview = $derived(
    reviews.some((r) => r.status === 'pending' || r.status === 'in_progress')
  );

  const REVIEW_GUIDE_LAUNCH_TIMEOUT_MS = 30_000;
  let reviewGuideResetTimeout: ReturnType<typeof setTimeout> | null = null;

  function clearReviewGuideResetTimeout() {
    if (reviewGuideResetTimeout) {
      clearTimeout(reviewGuideResetTimeout);
      reviewGuideResetTimeout = null;
    }
  }

  async function handleStartReviewGuide(guideOnly: boolean = false) {
    if (reviewGuideRunning || hasInProgressReview) return;
    const actionPlanUuid = plan.uuid;
    reviewGuideRunning = guideOnly ? 'guide-only' : 'full';
    errorMessage = null;
    successMessage = null;
    try {
      await startPlanReviewGuide({ projectId: plan.projectId, planId: plan.planId, guideOnly });
      if (actionPlanUuid !== plan.uuid) return;
      successMessage = { text: 'Review guide started' };
      setStartedSuccessfully();
      await invalidateAll();
      // After the loader refreshes, hasInProgressReview drives the disabled
      // state. If the new review row materialized, clear the optimistic flag
      // immediately so subsequent transitions (in_progress -> complete) re-enable
      // the button without waiting on the safety net.
      if (hasInProgressReview) {
        reviewGuideRunning = false;
      } else {
        // Safety net: if the spawned process fails before inserting an
        // in-progress review row, hasInProgressReview will never become true.
        // Always reset the flag after a short delay; hasInProgressReview
        // provides the ongoing disabled state when the row does exist.
        clearReviewGuideResetTimeout();
        reviewGuideResetTimeout = setTimeout(() => {
          reviewGuideRunning = false;
          reviewGuideResetTimeout = null;
        }, REVIEW_GUIDE_LAUNCH_TIMEOUT_MS);
      }
    } catch (err) {
      applyStartError(actionPlanUuid, err);
      reviewGuideRunning = false;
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

  function prNumberFromUrl(prUrl: string): number | null {
    try {
      const url = new URL(prUrl);
      const segments = url.pathname.split('/').filter(Boolean);
      const prNumber =
        segments[2] === 'pull' || segments[2] === 'pulls' ? Number(segments[3]) : NaN;
      return Number.isInteger(prNumber) && prNumber > 0 ? prNumber : null;
    } catch {
      return null;
    }
  }

  function reviewGuideHref(review: {
    id: number;
    pr_url: string | null;
    plan_uuid: string | null;
  }): string {
    if (review.pr_url) {
      const prNumber = prNumberFromUrl(review.pr_url);
      if (prNumber != null) {
        return `/projects/${projectId}/prs/${prNumber}/reviews/${review.id}`;
      }
    }

    return `/projects/${projectId}/plans/${review.plan_uuid ?? plan.uuid}/reviews/${review.id}`;
  }

  let chatDialogOpen = $state(false);
  let cancelChatSessionWait: (() => void) | null = null;
  let startedSuccessfully = $state(false);
  let errorMessage: string | null = $state(null);
  let successMessage: { text: string; connectionId?: string } | null = $state(null);
  let reviewIssueSubmitting: number | 'all' | 'clear' | null = $state(null);
  let hideDispositionedReviewIssues = $state(false);
  let editingNote = $state(false);
  let noteDraft = $state(untrack(() => plan.note ?? ''));
  let changingReviewStatus = $state(false);

  async function handleReviewDeferral(): Promise<void> {
    if (changingReviewStatus) return;
    const status = plan.status === 'needs_review' ? 'review_deferred' : 'needs_review';
    changingReviewStatus = true;
    try {
      await updatePlanMetadata({ projectId: plan.projectId, planUuid: plan.uuid, status });
      await invalidateAll();
      toast.success(status === 'review_deferred' ? 'Review deferred' : 'Review resumed');
    } catch (err) {
      toast.error(extractPlanMetadataErrorMessage(err));
    } finally {
      changingReviewStatus = false;
    }
  }

  let savingNote = $state(false);
  let noteErrorMessage: string | null = $state(null);
  let noteDirty = $derived(noteDraft.trim() !== (plan.note ?? '').trim());
  let canSaveNote = $derived(editingNote && noteDirty && !savingNote);

  function startNoteEdit() {
    noteDraft = plan.note ?? '';
    noteErrorMessage = null;
    editingNote = true;
  }

  function cancelNoteEdit() {
    noteDraft = plan.note ?? '';
    noteErrorMessage = null;
    editingNote = false;
  }

  async function handleSaveNote() {
    if (!canSaveNote) return;
    savingNote = true;
    noteErrorMessage = null;
    try {
      await updatePlanMetadata({
        projectId: plan.projectId,
        planUuid: plan.uuid,
        note: noteDraft || null,
      });
      await invalidateAll();
      editingNote = false;
      toast.success('Note saved');
    } catch (err) {
      noteErrorMessage = extractPlanMetadataErrorMessage(err);
    } finally {
      savingNote = false;
    }
  }

  function handleNoteKeydown(event: KeyboardEvent) {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      void handleSaveNote();
    }
  }

  async function handleRemoveReviewIssue(index: number) {
    if (reviewIssueSubmitting !== null) return;
    reviewIssueSubmitting = index;
    try {
      await removeReviewIssue({ planUuid: plan.uuid, issueIndex: index });
      await invalidateAll();
    } catch (err) {
      toast.error(`Failed to remove issue: ${(err as Error).message}`);
    } finally {
      reviewIssueSubmitting = null;
    }
  }

  async function handleConvertToTask(index: number) {
    if (reviewIssueSubmitting !== null) return;
    reviewIssueSubmitting = index;
    try {
      await convertReviewIssueToTask({ planUuid: plan.uuid, issueIndex: index });
      await invalidateAll();
    } catch (err) {
      toast.error(`Failed to convert issue to task: ${(err as Error).message}`);
    } finally {
      reviewIssueSubmitting = null;
    }
  }

  async function handleConvertAllToTasks() {
    if (reviewIssueSubmitting !== null) return;
    reviewIssueSubmitting = 'all';
    try {
      await convertAllReviewIssuesToTasks({ planUuid: plan.uuid });
      await invalidateAll();
    } catch (err) {
      toast.error(`Failed to convert issues to tasks: ${(err as Error).message}`);
    } finally {
      reviewIssueSubmitting = null;
    }
  }

  async function handleClearReviewIssues() {
    if (reviewIssueSubmitting !== null) return;
    if (!confirm('Clear all review issues? This cannot be undone.')) return;
    reviewIssueSubmitting = 'clear';
    try {
      await clearReviewIssues({ planUuid: plan.uuid });
      await invalidateAll();
    } catch (err) {
      toast.error(`Failed to clear issues: ${(err as Error).message}`);
    } finally {
      reviewIssueSubmitting = null;
    }
  }

  onDestroy(() => {
    clearReviewGuideResetTimeout();
    cancelChatSessionWait?.();
  });

  afterNavigate(({ from, to }) => {
    if (from && to && from.url.pathname !== to.url.pathname) {
      startingGenerate = false;
      startingAgent = false;
      startingRebase = false;
      startingMerge = false;
      startingReview = false;
      startingAutoreview = false;
      startingShell = false;
      startingChat = false;
      startingFinish = false;
      startingCreatePr = false;
      reviewGuideRunning = false;
      clearReviewGuideResetTimeout();
      startingProof = false;
      chatDialogOpen = false;
      startedSuccessfully = false;
      reviewIssueSubmitting = null;
      editingNote = false;
      noteDraft = plan.note ?? '';
      savingNote = false;
      noteErrorMessage = null;
      clearStartedTimeout();
      errorMessage = null;
      successMessage = null;
    }
  });

  let startedSuccessfullyTimeout: ReturnType<typeof setTimeout> | null = null;

  function clearStartedTimeout() {
    if (startedSuccessfullyTimeout) {
      clearTimeout(startedSuccessfullyTimeout);
      startedSuccessfullyTimeout = null;
    }
  }

  $effect(() => {
    if (activeSession) {
      startedSuccessfully = false;
      clearStartedTimeout();
    }
    return () => clearStartedTimeout();
  });

  function setStartedSuccessfully() {
    startedSuccessfully = true;
    if (startedSuccessfullyTimeout) {
      clearTimeout(startedSuccessfullyTimeout);
    }
    startedSuccessfullyTimeout = setTimeout(() => {
      startedSuccessfully = false;
      startedSuccessfullyTimeout = null;
    }, 30_000);
  }

  type StartActionResult =
    | { status: 'started'; planId?: number }
    | { status: 'already_running'; connectionId?: string };

  /**
   * Applies the success banner/disabled state for a launched action, but only if the user is still
   * viewing the plan the action was started for. Without this guard a slow action launched on one
   * plan can resolve after the user navigates to another plan and clobber the new plan's state
   * (showing a stale "… started" banner and disabling its buttons). afterNavigate resets the
   * tracking state on navigation; this stops a late resolution from re-setting it.
   */
  function applyStartResult(
    actionPlanUuid: string,
    result: StartActionResult,
    startedText: string
  ): void {
    if (actionPlanUuid !== plan.uuid) return;
    if (result.status === 'already_running') {
      successMessage = {
        text: 'A session is already running for this plan',
        connectionId: result.connectionId,
      };
    } else {
      successMessage = { text: startedText };
    }
    setStartedSuccessfully();
  }

  /** Guards a late-resolving action's error message the same way applyStartResult guards success. */
  function applyStartError(actionPlanUuid: string, err: unknown): void {
    if (actionPlanUuid !== plan.uuid) return;
    errorMessage = `${err as Error}`;
  }

  function findActiveChatSession(planUuid: string): string | null {
    const session = (sessionManager.sessionsByPlanUuid.get(planUuid) ?? []).find(
      (candidate) => candidate.status === 'active' && candidate.sessionInfo.command === 'chat'
    );
    return session?.connectionId ?? null;
  }

  function waitForActiveChatSession(planUuid: string): Promise<string | null> {
    cancelChatSessionWait?.();

    const existingConnectionId = findActiveChatSession(planUuid);
    if (existingConnectionId) {
      return Promise.resolve(existingConnectionId);
    }

    return new Promise((resolve) => {
      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | null = null;
      let unsubscribe: (() => void) | null = null;

      const finish = (connectionId: string | null) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        unsubscribe?.();
        if (cancelChatSessionWait === cancel) cancelChatSessionWait = null;
        resolve(connectionId);
      };

      const cancel = () => finish(null);
      cancelChatSessionWait = cancel;
      unsubscribe = sessionManager.onEvent(() => {
        const connectionId = findActiveChatSession(planUuid);
        if (connectionId) finish(connectionId);
      });
      timeout = setTimeout(() => finish(null), 30_000);

      const connectionId = findActiveChatSession(planUuid);
      if (connectionId) finish(connectionId);
    });
  }

  async function navigateToChatSession(
    actionPlanUuid: string,
    result: StartActionResult
  ): Promise<void> {
    const connectionId =
      result.status === 'already_running' && result.connectionId
        ? result.connectionId
        : await waitForActiveChatSession(actionPlanUuid);
    if (!connectionId || actionPlanUuid !== plan.uuid) return;

    sessionWindows?.open(connectionId);
  }

  async function handleGenerate() {
    const actionPlanUuid = plan.uuid;
    startingGenerate = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startGenerate({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'Generate started');
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingGenerate = false;
    }
  }

  async function handleQueuePlan(): Promise<void> {
    const hasNoTasks = plan.taskCounts.total === 0;
    if (
      hasNoTasks &&
      !confirm('This plan has no tasks. Queue it for automatic execution as a simple plan?')
    ) {
      return;
    }

    queueingPlan = true;
    try {
      await queuePlanForAutoRun({ projectId: plan.projectId, planUuid: plan.uuid });
      toast.success('Plan queued for automatic execution');
      await invalidateAll();
    } catch (err) {
      toast.error(`Failed to queue plan: ${(err as Error).message}`);
    } finally {
      queueingPlan = false;
    }
  }

  let starting = $derived(
    startingGenerate ||
      startingAgent ||
      startingRebase ||
      startingMerge ||
      startingReview ||
      startingAutoreview ||
      startingShell ||
      startingChat ||
      startingFinish ||
      startingCreatePr ||
      startingPrStack ||
      startingProof
  );
  let controlsDisabled = $derived(starting || startedSuccessfully);

  async function handleRunAgent() {
    if (isBlocked && !confirm('This plan has unresolved dependencies. Run agent anyway?')) {
      return;
    }
    const actionPlanUuid = plan.uuid;
    startingAgent = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startAgent({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'Agent started');
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingAgent = false;
    }
  }

  async function handleRebase() {
    const actionPlanUuid = plan.uuid;
    startingRebase = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startRebase({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'Rebase started');
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingRebase = false;
    }
  }

  async function handleMerge() {
    const actionPlanUuid = plan.uuid;
    startingMerge = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startMerge({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'Merge started');
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingMerge = false;
    }
  }

  async function handleReview() {
    const actionPlanUuid = plan.uuid;
    startingReview = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startReview({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'Review started');
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingReview = false;
    }
  }

  async function handleAutoreview() {
    const actionPlanUuid = plan.uuid;
    startingAutoreview = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startAutoreview({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'Autoreview started');
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingAutoreview = false;
    }
  }

  async function handleShell() {
    const actionPlanUuid = plan.uuid;
    startingShell = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startShell({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'Shell started');
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingShell = false;
    }
  }

  async function handleCreatePr() {
    const actionPlanUuid = plan.uuid;
    startingCreatePr = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startCreatePr({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'PR creation started');
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingCreatePr = false;
    }
  }

  async function handlePrStack() {
    const actionPlanUuid = plan.uuid;
    startingPrStack = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startPrStack({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'PR split started');
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingPrStack = false;
    }
  }

  async function handleChat(
    option: ChatExecutorOption,
    initialPrompt: string | undefined,
    title: string | undefined
  ): Promise<void> {
    const actionPlanUuid = plan.uuid;
    chatDialogOpen = false;
    startingChat = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startChat({
        planUuid: actionPlanUuid,
        executor: option.executor,
        model: option.model,
        initialPrompt,
        title,
      });
      applyStartResult(actionPlanUuid, result, 'Chat started');
      await navigateToChatSession(actionPlanUuid, result);
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingChat = false;
    }
  }

  const SEVERITY_ORDER: Record<string, number> = { critical: 0, major: 1, minor: 2, info: 3 };

  function parseLineStart(line: number | string | undefined): number {
    if (line === undefined) return Infinity;
    if (typeof line === 'number') return line;
    return parseInt(line, 10) || Infinity;
  }

  function getReviewIssueState(issue: { state?: string; rejected?: boolean }): string | undefined {
    return issue.state ?? (issue.rejected === true ? 'rejected' : undefined);
  }

  let sortedReviewIssues = $derived(
    plan.reviewIssues
      ? plan.reviewIssues
          .map((issue, originalIndex) => ({ issue, originalIndex }))
          .sort((a, b) => {
            const sevDiff =
              (SEVERITY_ORDER[a.issue.severity] ?? 99) - (SEVERITY_ORDER[b.issue.severity] ?? 99);
            if (sevDiff !== 0) return sevDiff;
            const fileA = a.issue.file ?? '';
            const fileB = b.issue.file ?? '';
            if (fileA !== fileB) return fileA.localeCompare(fileB);
            return parseLineStart(a.issue.line) - parseLineStart(b.issue.line);
          })
      : []
  );
  let displayedReviewIssues = $derived(
    hideDispositionedReviewIssues
      ? sortedReviewIssues.filter(({ issue }) => getReviewIssueState(issue) === undefined)
      : sortedReviewIssues
  );
  let hasHiddenDispositionedReviewIssues = $derived(
    hideDispositionedReviewIssues &&
      (plan.reviewIssues?.some((issue) => getReviewIssueState(issue) !== undefined) ?? false)
  );
  let reviewIssueCounts = $derived.by(() => {
    const issues = plan.reviewIssues ?? [];
    return {
      open: issues.filter((issue) => getReviewIssueState(issue) === undefined).length,
      rejected: issues.filter((issue) => getReviewIssueState(issue) === 'rejected').length,
      nonBlocking: issues.filter((issue) => getReviewIssueState(issue) === 'non-blocking').length,
    };
  });

  let isEligibleForProof = $derived(
    isPlanEligibleForProofWithConfigured(
      {
        status: plan.status,
        taskCounts: plan.taskCounts,
        tasks: plan.tasks,
        epic: plan.epic,
        children: plan.children,
      },
      proofConfigured
    )
  );

  async function handleProof() {
    const actionPlanUuid = plan.uuid;
    startingProof = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startProof({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'Proof generation started');
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingProof = false;
    }
  }

  async function handleUploadArtifacts() {
    const actionPlanUuid = plan.uuid;
    startingUploadArtifacts = true;
    errorMessage = null;
    successMessage = null;
    try {
      const result = await startUploadArtifacts({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'Artifact upload started');
      await invalidateAll();
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingUploadArtifacts = false;
    }
  }

  async function handleUpdateDocs() {
    const actionPlanUuid = plan.uuid;
    startingFinish = true;
    errorMessage = null;
    successMessage = null;
    try {
      if (!(plan.status === 'needs_review' || plan.status === 'done') || isTasklessEpic) {
        throw new Error('Plan is not eligible for doc updates');
      }
      const result = await startUpdateDocs({ planUuid: actionPlanUuid });
      applyStartResult(actionPlanUuid, result, 'Update Docs started');
      await invalidateAll();
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingFinish = false;
    }
  }

  async function handleFinish() {
    const actionPlanUuid = plan.uuid;
    startingFinish = true;
    errorMessage = null;
    successMessage = null;
    try {
      await finishPlanQuick({ planUuid: actionPlanUuid });
      if (actionPlanUuid === plan.uuid) {
        successMessage = { text: 'Plan marked as done' };
      }
      await invalidateAll();
    } catch (err) {
      applyStartError(actionPlanUuid, err);
    } finally {
      startingFinish = false;
    }
  }

  let dependencyEntries = $derived.by(() => {
    const childUuids = new Set(plan.children.map((c) => c.uuid));
    const basePlan = plan.effectiveBasePlan ?? plan.basePlan;
    const siblingUuids = new Set(plan.siblings.map((sibling) => sibling.uuid));
    const entries = plan.dependencies.map((dep) => ({
      dep,
      isBase: basePlan?.uuid === dep.uuid,
      isChild: childUuids.has(dep.uuid),
      isSibling: siblingUuids.has(dep.uuid),
    }));
    if (basePlan && !entries.some((entry) => entry.dep.uuid === basePlan.uuid)) {
      entries.push({
        dep: basePlan,
        isBase: true,
        isChild: childUuids.has(basePlan.uuid),
        isSibling: siblingUuids.has(basePlan.uuid),
      });
    }
    return entries.sort((a, b) => {
      const aPlanId = a.dep.planId ?? Number.POSITIVE_INFINITY;
      const bPlanId = b.dep.planId ?? Number.POSITIVE_INFINITY;
      if (aPlanId !== bPlanId) {
        return aPlanId - bPlanId;
      }
      return a.dep.title?.localeCompare(b.dep.title ?? '') ?? 0;
    });
  });

  let childDependencyEntries = $derived(dependencyEntries.filter((e) => e.isChild));
  let nonChildDependencyEntries = $derived(
    dependencyEntries.filter((e) => !e.isChild && !e.isSibling)
  );
  let nonParentDependents = $derived.by(() => {
    const siblingUuids = new Set(plan.siblings.map((sibling) => sibling.uuid));
    return plan.dependents.filter(
      (dependent) => dependent.uuid !== plan.parent?.uuid && !siblingUuids.has(dependent.uuid)
    );
  });
  let siblingEntries = $derived.by(() => {
    const basePlanUuid = (plan.effectiveBasePlan ?? plan.basePlan)?.uuid;
    const dependentUuids = new Set(plan.dependents.map((dependent) => dependent.uuid));

    return plan.siblingGroup.map((sibling) => ({
      dep: sibling,
      isCurrent: sibling.uuid === plan.uuid,
      isBase: sibling.uuid === basePlanUuid,
      dependsOnCurrent: dependentUuids.has(sibling.uuid),
    }));
  });

  function planUrl(uuid: string, depProjectId?: number | null): string {
    const pid = depProjectId ?? projectId;
    return `/projects/${pid}/${tab}/${uuid}`;
  }

  function formatDate(dateStr: string): string {
    const date = new Date(dateStr);
    return date.toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
</script>

<!-- Sticky plan number + title header -->
<div class="@container sticky top-0 z-10 border-b border-border bg-background px-4 py-3">
  <div class="flex flex-col gap-0.5 @md:flex-row @md:items-center @md:gap-2">
    <div class="flex shrink-0 items-center gap-2">
      <span class="text-sm font-medium text-muted-foreground">#{plan.planId}</span>
      {#if plan.epic}
        <span
          class="rounded-full bg-indigo-100 px-2 py-0.5 text-xs font-medium text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300"
        >
          Epic
        </span>
      {/if}
    </div>
    <h2 class="text-xl font-semibold text-foreground">{plan.title ?? 'Untitled'}</h2>
    {#if planSyncBadge}
      <span
        class={[
          'rounded-full px-2 py-0.5 text-xs font-medium',
          planSyncBadge.tone === 'error'
            ? 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'
            : 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
        ]}
        title={planSyncBadge.title}
      >
        {planSyncBadge.label}
      </span>
    {/if}
  </div>
  {#if projectName}
    <div class="mt-0.5 text-sm text-muted-foreground">{projectName}</div>
  {/if}
</div>

<div
  class="overflow-x-hidden overflow-y-auto px-4 py-4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none"
  role="region"
  aria-label="Plan details"
  tabindex="0"
>
  <div class="space-y-6 pb-4">
    <!-- Status badges + actions -->
    <div>
      <div class="flex flex-wrap items-center gap-2">
        <StatusBadge status={plan.displayStatus} planStatus={plan.status} />
        <PriorityBadge priority={plan.priority} />

        <div class="ml-auto flex flex-wrap items-center gap-2">
          <Button
            href={`/projects/${projectId}/plans/${plan.uuid}/edit`}
            size="xs"
            variant="outline"
            aria-label="Edit plan metadata"
            title="Edit plan metadata"
          >
            <Pencil class="h-3 w-3" />
            Edit
          </Button>
          <IssueLinkButtons
            links={issueLinks}
            class={buttonVariants({ variant: 'outline', size: 'xs' })}
          />
          {#if activeSession}
            <a
              href="/projects/{projectId}/sessions/{activeSession.connectionId}"
              class="inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-sm font-medium transition-colors
              {activeSession.command === 'agent'
                ? 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300 dark:hover:bg-emerald-900/60'
                : activeSession.command === 'chat'
                  ? 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                  : activeSession.command === 'agent-multi'
                    ? 'bg-cyan-100 text-cyan-700 hover:bg-cyan-200 dark:bg-cyan-900/40 dark:text-cyan-300 dark:hover:bg-cyan-900/60'
                    : activeSession.command === 'update-docs'
                      ? 'bg-amber-100 text-amber-700 hover:bg-amber-200 dark:bg-amber-900/40 dark:text-amber-300 dark:hover:bg-amber-900/60'
                      : 'bg-blue-100 text-blue-700 hover:bg-blue-200 dark:bg-blue-900/40 dark:text-blue-300 dark:hover:bg-blue-900/60'}"
            >
              <span
                class="inline-block h-2 w-2 animate-pulse rounded-full {activeSession.command ===
                'agent'
                  ? 'bg-emerald-500'
                  : activeSession.command === 'chat'
                    ? 'bg-slate-400'
                    : activeSession.command === 'agent-multi'
                      ? 'bg-cyan-500'
                      : activeSession.command === 'update-docs'
                        ? 'bg-amber-500'
                        : 'bg-blue-500'}"
              ></span>
              {activeSession.command === 'agent'
                ? 'Agent Running...'
                : activeSession.command === 'generate'
                  ? 'Generating...'
                  : activeSession.command === 'agent-multi'
                    ? 'Agent Multi Running...'
                    : activeSession.command === 'update-docs'
                      ? 'Updating Docs...'
                      : activeSession.command === 'pr-split' || activeSession.command === 'pr-stack'
                        ? 'Splitting PR...'
                        : `${activeSession.command.charAt(0).toUpperCase() + activeSession.command.slice(1)} Running...`}
            </a>
          {:else}
            {@const { primary, menuItems, fixedActions } = actionConfig}
            {#if primary || menuItems.length > 0}
              <ActionButtonWithDropdown
                {primary}
                {menuItems}
                disabled={controlsDisabled}
                size="xs"
              />
            {/if}
            {#if canQueuePlan}
              <Button
                onclick={handleQueuePlan}
                disabled={controlsDisabled || queueingPlan}
                size="xs"
                variant="outline"
              >
                {queueingPlan ? 'Queueing…' : 'Queue Plan'}
              </Button>
            {/if}
            {#each fixedActions as action}
              <Button
                onclick={action.onclick}
                disabled={controlsDisabled}
                size="xs"
                class={action.colorClass}
              >
                {#if action.starting}
                  <span
                    class="inline-block h-2 w-2 animate-spin rounded-full border-2 border-white border-t-transparent"
                  ></span>
                  {action.startingLabel}
                {:else}
                  {action.label}
                {/if}
              </Button>
            {/each}
          {/if}
        </div>
      </div>

      {#if errorMessage}
        <div
          class="mt-2 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-300"
        >
          {errorMessage}
        </div>
      {/if}

      {#if successMessage && !activeSession}
        <div
          class="mt-2 rounded-md bg-green-50 px-3 py-2 text-sm text-green-700 dark:bg-green-900/30 dark:text-green-300"
        >
          {successMessage.text}
          {#if successMessage.connectionId}
            — <a
              href="/projects/{projectId}/sessions/{successMessage.connectionId}"
              class="underline hover:no-underline">View session</a
            >
          {/if}
        </div>
      {/if}
    </div>

    <!-- Run children (epic only) -->
    {#if canRenderRunChildren && activeSession?.command !== 'agent-multi'}
      <RunChildrenPanel
        epicPlanUuid={plan.uuid}
        {projectId}
        {tab}
        children={plan.children}
        externalPlanStatusByUuid={plan.childExternalDependencyStatuses ?? {}}
      />
    {/if}

    <!-- Goal -->
    {#if plan.goal}
      <div>
        <h3 class="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Goal
        </h3>
        <p class="text-sm text-foreground">{plan.goal}</p>
      </div>
    {/if}

    <!-- Note -->
    <div>
      <div class="mb-1 flex items-center gap-2">
        <h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Note</h3>
        {#if !editingNote}
          <Button
            onclick={startNoteEdit}
            size="icon-xs"
            variant="ghost"
            aria-label={plan.note ? 'Edit note' : 'Add note'}
            title={plan.note ? 'Edit note' : 'Add note'}
          >
            <Pencil class="h-3 w-3" />
          </Button>
        {/if}
      </div>
      {#if editingNote}
        <div class="space-y-2">
          <Textarea
            id="plan-note-inline"
            placeholder="Internal note (Markdown supported)"
            bind:value={noteDraft}
            disabled={savingNote}
            aria-label="Plan note"
            onkeydown={handleNoteKeydown}
          />
          <div class="flex items-center gap-2">
            <Button onclick={handleSaveNote} disabled={!canSaveNote} size="xs">
              {savingNote ? 'Saving...' : 'Save'}
            </Button>
            <Button onclick={cancelNoteEdit} disabled={savingNote} size="xs" variant="outline">
              Cancel
            </Button>
            {#if noteErrorMessage}
              <p class="text-sm text-red-600 dark:text-red-400">{noteErrorMessage}</p>
            {/if}
          </div>
        </div>
      {:else if plan.note}
        <div class="plan-rendered-content text-sm text-foreground">
          {@html renderMarkdown(plan.note)}
        </div>
      {:else}
        <p class="text-sm text-muted-foreground">No note</p>
      {/if}
    </div>

    <!-- Tasks -->
    {#if plan.tasks.length > 0}
      <Collapsible.Root bind:open={tasksOpen}>
        <Collapsible.Trigger
          class="flex w-full cursor-pointer items-center justify-between rounded px-0 py-0.5 text-muted-foreground transition-colors hover:text-foreground"
          aria-label="Toggle tasks"
        >
          <h3 class="text-xs font-semibold tracking-wide uppercase">
            Tasks ({plan.taskCounts.done}/{plan.taskCounts.total})
          </h3>
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            class="transition-transform {tasksOpen ? 'rotate-180' : ''}"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </Collapsible.Trigger>
        <Collapsible.Content>
          <ul class="mt-2 space-y-1.5">
            {#each plan.tasks as task (task.id)}
              {@const taskCopyId = `task-${task.id}`}
              {@const taskCopyText = task.description
                ? `${task.title}\n\n${task.description}`
                : task.title}
              <li class="group flex items-start gap-2 text-sm">
                <span class="mt-0.5 shrink-0">
                  {#if task.done}
                    <span class="text-green-600 dark:text-green-400">✓</span>
                  {:else}
                    <span class="text-gray-300 dark:text-gray-500">○</span>
                  {/if}
                </span>
                <div class="min-w-0 flex-1">
                  <span class={task.done ? 'text-muted-foreground' : 'text-foreground'}>
                    {task.title}
                  </span>
                  {#if task.description}
                    <p class="mt-0.5 text-xs text-muted-foreground">{task.description}</p>
                  {/if}
                </div>
                <CopyButton
                  text={taskCopyText}
                  mode="icon"
                  className="mt-0.5 shrink-0 rounded p-0.5 text-muted-foreground transition-opacity hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
                  idleClass="opacity-0 group-hover:opacity-100"
                  copiedClass="opacity-100"
                  iconClass="size-3"
                  title="Copy task"
                  ariaLabel="Copy task"
                />
              </li>
            {/each}
          </ul>
        </Collapsible.Content>
      </Collapsible.Root>
    {/if}

    <!-- Dependencies -->
    {#if nonChildDependencyEntries.length > 0}
      <div>
        <h3 class="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Depends On
        </h3>
        <ul class="space-y-1">
          {#each nonChildDependencyEntries as { dep, isBase } (dep.uuid)}
            <li class="flex items-center gap-2 text-sm">
              <a
                href={planUrl(dep.uuid, dep.projectId)}
                data-sveltekit-preload-data
                class="flex items-center gap-1.5 rounded px-1.5 py-0.5 text-left transition-colors hover:bg-gray-100 dark:hover:bg-gray-800
                {dep.isResolved ? 'text-muted-foreground' : 'text-amber-700 dark:text-amber-400'}"
              >
                {#if dep.planId}
                  <span class="text-xs font-medium">#{dep.planId}</span>
                {/if}
                <span class={dep.isResolved ? 'line-through' : ''}>
                  {dep.title ?? 'Unknown plan'}
                </span>
                {#if isBase}
                  <span
                    class="rounded-full bg-sky-100 px-2 py-0.5 text-xs font-medium text-sky-700 dark:bg-sky-900/40 dark:text-sky-300"
                  >
                    Base Plan
                  </span>
                {/if}
                {#if dep.displayStatus}
                  <StatusBadge status={dep.displayStatus} planStatus={dep.status ?? undefined} />
                {/if}
              </a>
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    <!-- Child dependencies -->
    {#if childDependencyEntries.length > 0}
      <div>
        <h3 class="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Children
        </h3>
        <ul class="space-y-1">
          {#each childDependencyEntries as { dep, isBase } (dep.uuid)}
            <li class="flex items-center gap-2 text-sm">
              <a
                href={planUrl(dep.uuid, dep.projectId)}
                data-sveltekit-preload-data
                class="flex items-center gap-1.5 rounded px-1.5 py-0.5 text-left transition-colors hover:bg-gray-100 dark:hover:bg-gray-800
                {dep.isResolved ? 'text-muted-foreground' : 'text-amber-700 dark:text-amber-400'}"
              >
                {#if dep.planId}
                  <span class="text-xs font-medium">#{dep.planId}</span>
                {/if}
                <span class={dep.isResolved ? 'line-through' : ''}>
                  {dep.title ?? 'Unknown plan'}
                </span>
                {#if isBase}
                  <span
                    class="rounded-full bg-sky-100 px-2 py-0.5 text-xs font-medium text-sky-700 dark:bg-sky-900/40 dark:text-sky-300"
                  >
                    Base Plan
                  </span>
                {/if}
                {#if dep.prReadiness && dep.prReadiness !== 'none'}
                  <PlanPrReadinessBadge readiness={dep.prReadiness} />
                {/if}
                {#if dep.displayStatus}
                  <StatusBadge status={dep.displayStatus} planStatus={dep.status ?? undefined} />
                {/if}
              </a>
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    <!-- Dependents -->
    {#if nonParentDependents.length > 0}
      <div>
        <h3 class="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Depended on by
        </h3>
        <ul class="space-y-1">
          {#each nonParentDependents.sort((a, b) => (a.planId ?? 0) - (b.planId ?? 0)) as dep (dep.uuid)}
            <li class="text-sm">
              <a
                href={planUrl(dep.uuid, dep.projectId)}
                data-sveltekit-preload-data
                class="flex items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors hover:bg-gray-100 dark:hover:bg-gray-800"
              >
                {#if dep.planId}
                  <span class="text-xs font-medium text-muted-foreground">#{dep.planId}</span>
                {/if}
                <span class="text-foreground">{dep.title ?? 'Unknown plan'}</span>
                {#if dep.displayStatus}
                  <StatusBadge status={dep.displayStatus} planStatus={dep.status ?? undefined} />
                {/if}
              </a>
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    <!-- Parent -->
    {#if plan.parent}
      <div>
        <h3 class="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Parent Plan
        </h3>
        <a
          href={planUrl(plan.parent.uuid, plan.parent.projectId)}
          data-sveltekit-preload-data
          class="flex items-center gap-1.5 rounded px-1.5 py-0.5 text-left text-sm transition-colors hover:bg-gray-100 dark:hover:bg-gray-800"
        >
          {#if plan.parent.planId}
            <span class="text-xs font-medium text-muted-foreground">#{plan.parent.planId}</span>
          {/if}
          <span class="text-foreground">{plan.parent.title ?? 'Unknown plan'}</span>
          {#if plan.parent.displayStatus}
            <StatusBadge status={plan.parent.displayStatus} />
          {/if}
        </a>
      </div>
    {/if}

    <!-- Siblings -->
    {#if siblingEntries.length > 0}
      <div>
        <h3 class="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Sibling Plans
        </h3>
        <ul class="space-y-1">
          {#each siblingEntries as { dep, isCurrent, isBase, dependsOnCurrent } (dep.uuid)}
            <li class="text-sm">
              <a
                href={planUrl(dep.uuid, dep.projectId)}
                data-sveltekit-preload-data
                aria-current={isCurrent ? 'page' : undefined}
                class="flex items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors hover:bg-gray-100 dark:hover:bg-gray-800 {isCurrent
                  ? 'bg-gray-100 font-semibold dark:bg-gray-800'
                  : ''}"
              >
                {#if dep.planId}
                  <span class="text-xs font-medium text-muted-foreground">#{dep.planId}</span>
                {/if}
                <span
                  class={dep.isResolved ? 'text-muted-foreground line-through' : 'text-foreground'}
                >
                  {dep.title ?? 'Unknown plan'}
                </span>
                {#if isCurrent}
                  <span class="text-xs font-normal text-muted-foreground">(this plan)</span>
                {/if}
                {#if isBase}
                  <span
                    class="rounded-full bg-sky-100 px-2 py-0.5 text-xs font-medium text-sky-700 dark:bg-sky-900/40 dark:text-sky-300"
                  >
                    Base Plan
                  </span>
                {/if}
                {#if dependsOnCurrent}
                  <span
                    class="rounded-full bg-indigo-100 px-2 py-0.5 text-xs font-medium text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300"
                  >
                    Depends on this
                  </span>
                {/if}
                {#if dep.prReadiness && dep.prReadiness !== 'none'}
                  <PlanPrReadinessBadge readiness={dep.prReadiness} />
                {/if}
                {#if dep.displayStatus}
                  <StatusBadge status={dep.displayStatus} planStatus={dep.status ?? undefined} />
                {/if}
              </a>
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    <!-- Tags -->
    {#if plan.tags.length > 0}
      <div>
        <h3 class="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Tags
        </h3>
        <div class="flex flex-wrap gap-1">
          {#each plan.tags as tag (tag)}
            <span
              class="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600 dark:bg-gray-800 dark:text-gray-300"
              >{tag}</span
            >
          {/each}
        </div>
      </div>
    {/if}

    <!-- Branch -->
    {#if plan.branch || plan.effectiveBaseBranch || plan.basePlanResolutionWarning}
      <div>
        <h3 class="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Branches
        </h3>
        <div class="space-y-1">
          {#if plan.branch}
            <div class="flex items-center gap-1">
              <span class="w-16 text-xs text-muted-foreground">Branch</span>
              <code class="text-xs">{plan.branch}</code>
              <CopyButton
                text={plan.branch}
                mode="icon"
                iconClass="size-3"
                className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
                title="Copy branch name"
                ariaLabel="Copy branch name"
                onCopied={() => toast.success('Branch name copied')}
              />
            </div>
          {/if}
          {#if plan.effectiveBaseBranch}
            <div class="flex items-center gap-1">
              <span class="w-16 text-xs text-muted-foreground">Base</span>
              <code class="text-xs">{plan.effectiveBaseBranch}</code>
              <CopyButton
                text={plan.effectiveBaseBranch}
                mode="icon"
                iconClass="size-3"
                className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground dark:hover:bg-gray-800"
                title="Copy base branch name"
                ariaLabel="Copy base branch name"
                onCopied={() => toast.success('Base branch name copied')}
              />
            </div>
          {/if}
          {#if plan.basePlanResolutionWarning && plan.parent?.uuid !== plan.basePlanResolutionWarning.epic.uuid}
            <div
              class="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-100"
            >
              <div class="font-medium">
                Base plan #{plan.basePlanResolutionWarning.epic.planId} is an unfinished epic.
              </div>
              {#if plan.basePlanResolutionWarning.kind === 'epic_base_terminal_child'}
                <div class="mt-1">
                  The effective base branch shown above comes from the epic, but the correct base is
                  likely the final child:
                  {#each plan.basePlanResolutionWarning.terminalChildren as child, index (child.uuid)}
                    {#if index > 0},
                    {/if}<a
                      class="font-medium underline underline-offset-2 hover:text-amber-700 dark:hover:text-amber-200"
                      href={planUrl(child.uuid, child.projectId)}
                      >#{child.planId} {child.title ?? 'Untitled'}</a
                    >
                  {/each}
                  {#if plan.basePlanResolutionWarning.recommendedBaseBranch}
                    (<code>{plan.basePlanResolutionWarning.recommendedBaseBranch}</code>)
                  {:else}
                    (no branch recorded yet)
                  {/if}.
                </div>
              {:else if plan.basePlanResolutionWarning.kind === 'epic_base_ambiguous'}
                <div class="mt-1">
                  The final child is ambiguous because multiple child plans have no later sibling
                  depending on them:
                  {#each plan.basePlanResolutionWarning.terminalChildren as child, index (child.uuid)}
                    {#if index > 0},
                    {/if}<a
                      class="font-medium underline underline-offset-2 hover:text-amber-700 dark:hover:text-amber-200"
                      href={planUrl(child.uuid, child.projectId)}
                      >#{child.planId} {child.title ?? 'Untitled'}</a
                    >
                  {/each}.
                </div>
              {:else}
                <div class="mt-1">
                  The epic has no child plan that can serve as the final base, so commands that need
                  a base branch may not be able to resolve one correctly.
                </div>
              {/if}
            </div>
          {/if}
        </div>
      </div>
    {/if}

    <!-- Pull Requests -->
    {#if visiblePullRequests.length > 0 || plan.invalidPrUrls.length > 0 || visiblePrStatuses.length > 0}
      <PrStatusSection planUuid={plan.uuid} {projectId} {prFixExecutorOptions} />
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
            disabled={Boolean(reviewGuideRunning) || hasInProgressReview}
            class="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800"
            title="Generate a full review guide with issue extraction"
          >
            {reviewGuideRunning === 'full' ? 'Starting...' : 'Generate Full Guide'}
          </button>
          <button
            type="button"
            onclick={() => handleStartReviewGuide(true)}
            disabled={Boolean(reviewGuideRunning) || hasInProgressReview}
            class="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-100 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-800"
            title="Generate only the review guide prompt output"
          >
            {reviewGuideRunning === 'guide-only' ? 'Starting...' : 'Generate Guide Only'}
          </button>
        </div>
      </div>

      {#if reviews.length > 0}
        <ul class="space-y-1">
          {#each reviews as review (review.id)}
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
                  #{review.id} - {formatRelativeTime(review.created_at)}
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
      {:else}
        <p class="text-xs text-muted-foreground">No review guides yet.</p>
      {/if}
    </div>

    <!-- Assignment -->
    {#if plan.assignment}
      <div>
        <h3 class="text-[11px] font-medium tracking-wide text-muted-foreground">
          Assigned Workspace
        </h3>
        <div class="mt-1 text-xs text-muted-foreground">
          {#each plan.assignment.workspacePaths as wsPath (wsPath)}
            <div class="mt-0.5 flex items-center gap-1">
              <div class="min-w-0 truncate">{wsPath}</div>
            </div>
          {/each}
          {#if plan.assignment.users.length > 0}
            <div class="mt-0.5 text-[11px] text-muted-foreground">
              Users: {plan.assignment.users.join(', ')}
            </div>
          {/if}
        </div>
      </div>
    {/if}

    <!-- Review Issues -->
    {#if plan.reviewIssues && plan.reviewIssues.length > 0}
      <div>
        <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Review Issues ({reviewIssueCounts.open} open, {reviewIssueCounts.nonBlocking} non-blocking,
            {reviewIssueCounts.rejected} rejected)
          </h3>
          <div class="flex items-center gap-1.5">
            <label
              for="hide-dispositioned-review-issues"
              class="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground"
            >
              <input
                id="hide-dispositioned-review-issues"
                type="checkbox"
                bind:checked={hideDispositionedReviewIssues}
                class="rounded border-gray-300 text-amber-600 focus:ring-amber-500 dark:border-gray-600 dark:bg-gray-800"
              />
              Hide dispositioned
            </label>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onclick={handleConvertAllToTasks}
              disabled={reviewIssueSubmitting !== null}
              aria-label="Add all review issues as tasks"
              title="Add all review issues as tasks"
            >
              <Pencil class="size-3" />
              {reviewIssueSubmitting === 'all' ? 'Adding...' : 'Add all as tasks'}
            </Button>
            <button
              type="button"
              onclick={handleClearReviewIssues}
              disabled={reviewIssueSubmitting !== null}
              class="rounded px-2 py-0.5 text-xs text-muted-foreground hover:bg-red-100 hover:text-red-700 disabled:opacity-50 dark:hover:bg-red-950/50 dark:hover:text-red-400"
            >
              {reviewIssueSubmitting === 'clear' ? 'Clearing...' : 'Clear All'}
            </button>
          </div>
        </div>
        {#if displayedReviewIssues.length > 0}
          <ul class="space-y-2">
            {#each displayedReviewIssues as { issue, originalIndex } (originalIndex)}
              {@const reviewIssueState = getReviewIssueState(issue)}
              {@const isRejected = reviewIssueState === 'rejected'}
              {@const isNonBlocking = reviewIssueState === 'non-blocking'}
              {@const severityClass =
                issue.severity === 'critical'
                  ? 'border-red-500 bg-red-50 dark:bg-red-950/30'
                  : issue.severity === 'major'
                    ? 'border-orange-400 bg-orange-50 dark:bg-orange-950/30'
                    : issue.severity === 'minor'
                      ? 'border-yellow-400 bg-yellow-50 dark:bg-yellow-950/30'
                      : 'border-gray-300 bg-gray-50 dark:bg-gray-800/30'}
              {@const severityTextClass =
                issue.severity === 'critical'
                  ? 'text-red-700 dark:text-red-400'
                  : issue.severity === 'major'
                    ? 'text-orange-700 dark:text-orange-400'
                    : issue.severity === 'minor'
                      ? 'text-yellow-700 dark:text-yellow-400'
                      : 'text-gray-500 dark:text-gray-400'}
              {@const issueCopyId = `issue-${originalIndex}`}
              {@const issueCopyText = [
                issue.file
                  ? `${issue.file}${issue.line !== undefined ? `:${issue.line}` : ''}`
                  : null,
                issue.content,
                issue.suggestion ? `Suggestion: ${issue.suggestion}` : null,
              ]
                .filter(Boolean)
                .join('\n\n')}
              <li class="group rounded border-l-2 px-3 py-2 text-sm {severityClass}">
                <div class="flex items-center gap-2">
                  <span class="font-medium {severityTextClass}">{issue.severity}</span>
                  <span class="text-muted-foreground">·</span>
                  <span class="font-medium text-foreground">{issue.category}</span>
                  {#if isRejected}
                    <span
                      class="rounded bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-800 dark:bg-amber-950/50 dark:text-amber-300"
                      title={issue.rejectedReason ?? 'No rejection reason recorded'}
                    >
                      Rejected
                    </span>
                  {/if}
                  {#if isNonBlocking}
                    <span
                      class="rounded bg-blue-100 px-1.5 py-0.5 text-xs font-semibold text-blue-800 dark:bg-blue-950/50 dark:text-blue-300"
                      title={issue.rejectedReason ?? 'No reason recorded'}
                    >
                      Non-blocking
                    </span>
                  {/if}
                  {#if issue.source}
                    <span
                      class="rounded bg-purple-100 px-1 py-0.5 text-xs text-purple-700 dark:bg-purple-950/50 dark:text-purple-400"
                    >
                      {issue.source === 'claude-code' ? 'Claude' : 'Codex'}
                    </span>
                  {/if}
                  {#if issue.file}
                    <span class="font-mono text-xs text-muted-foreground">
                      {issue.file}{issue.line !== undefined ? `:${issue.line}` : ''}
                    </span>
                  {/if}
                  <div class="ml-auto flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onclick={() => handleConvertToTask(originalIndex)}
                      disabled={reviewIssueSubmitting !== null}
                      class="rounded px-1 py-0.5 text-xs text-muted-foreground hover:bg-blue-100 hover:text-blue-700 disabled:opacity-50 dark:hover:bg-blue-950/50 dark:hover:text-blue-400"
                      aria-label="Convert to task"
                      title="Convert to task"
                    >
                      {reviewIssueSubmitting === originalIndex ? '...' : '→ Task'}
                    </button>
                    <CopyButton
                      text={issueCopyText}
                      mode="icon"
                      className="rounded p-0.5 text-muted-foreground transition-opacity hover:bg-black/10 hover:text-foreground dark:hover:bg-white/10"
                      idleClass="opacity-0 group-hover:opacity-100"
                      copiedClass="opacity-100"
                      iconClass="size-3"
                      title="Copy issue"
                      ariaLabel="Copy issue"
                    />
                    <button
                      type="button"
                      onclick={() => handleRemoveReviewIssue(originalIndex)}
                      disabled={reviewIssueSubmitting !== null}
                      class="rounded p-0.5 text-muted-foreground hover:bg-red-100 hover:text-red-700 disabled:opacity-50 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                      aria-label="Dismiss issue"
                      title="Dismiss issue"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="12"
                        height="12"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg
                      >
                    </button>
                  </div>
                </div>
                <div class="plan-rendered-content mt-1 text-foreground">
                  {@html renderMarkdown(issue.content)}
                </div>
                {#if reviewIssueState}
                  <div
                    class="mt-2 rounded px-2 py-1 text-xs {isRejected
                      ? 'bg-amber-50 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200'
                      : 'bg-blue-50 text-blue-900 dark:bg-blue-950/30 dark:text-blue-200'}"
                  >
                    <span class="font-semibold"
                      >{isRejected ? 'Rejection reason:' : 'Non-blocking reason:'}</span
                    >
                    {issue.rejectedReason ?? 'No reason recorded'}
                  </div>
                {/if}
                {#if issue.suggestion}
                  <div class="mt-1 text-xs text-muted-foreground">
                    <span class="font-medium text-green-700 dark:text-green-400">Suggestion:</span>
                    <div class="plan-rendered-content mt-0.5 text-xs text-muted-foreground">
                      {@html renderMarkdown(issue.suggestion)}
                    </div>
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        {:else if hasHiddenDispositionedReviewIssues}
          <p class="text-xs text-muted-foreground">
            All saved review issues have a disposition. Turn off “Hide dispositioned” to show them.
          </p>
        {/if}
      </div>
    {/if}

    <!-- Artifacts -->
    <div class="space-y-2">
      {#if plan.proofSummary}
        <div class="space-y-1" data-testid="plan-proof-summary">
          {#if plan.proofSummary.kind === 'result'}
            <ProofCurrencyStatus
              planUuid={plan.uuid}
              {projectId}
              summary={plan.proofSummary}
              href={proofHref}
              title="View proof"
              canRunProof={isEligibleForProof}
            />
          {:else}
            <ProofSummaryLine
              summary={plan.proofSummary}
              href={plan.proofSummary.kind === 'old_artifacts' ? undefined : proofHref}
              title="View proof"
            />
          {/if}
        </div>
      {/if}
      <div class="flex justify-end gap-2">
        {#if proofArtifactCount > 0 && plan.proofSummary?.kind !== 'result'}
          <Button
            href={proofHref}
            variant="outline"
            size="xs"
            aria-label="View proof"
            title="View proof"
          >
            <AppWindow class="size-3" />
            View proof
          </Button>
        {/if}
        {#if activeArtifactCount > 0}
          <Button
            href={`/api/plans/${plan.uuid}/artifacts/archive`}
            variant="outline"
            size="xs"
            aria-label="Download all artifacts"
            title="Download all artifacts"
          >
            <Download class="size-3" />
            Download ZIP
          </Button>
        {/if}
        <Button
          variant="outline"
          size="xs"
          onclick={() => (artifactDialogOpen = true)}
          aria-label="Add artifact"
        >
          <Upload class="size-3" />
          Add artifact
        </Button>
      </div>
      <PlanArtifactsList artifacts={plan.artifacts ?? []} />
    </div>

    <!-- Details -->
    {#if plan.details}
      <div>
        <h3 class="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Details
        </h3>
        <div class="plan-rendered-content text-sm text-foreground">
          {@html renderMarkdown(plan.details ?? '')}
        </div>
      </div>
    {/if}

    <!-- Timestamps -->
    <div class="space-y-1 text-xs text-muted-foreground">
      <div>Created: {formatDate(plan.createdAt)}</div>
      <div>Updated: {formatDate(plan.updatedAt)}</div>
    </div>
  </div>
</div>

<Dialog.Root bind:open={artifactDialogOpen}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>Add Artifact</Dialog.Title>
      <Dialog.Description>Upload a file and include an optional message.</Dialog.Description>
    </Dialog.Header>
    <PlanArtifactUploader planUuid={plan.uuid} {projectId} />
  </Dialog.Content>
</Dialog.Root>

<ChatOptionsDialog
  open={chatDialogOpen}
  options={chatExecutorOptions}
  prompts={chatPrompts}
  onOpenChange={(open) => (chatDialogOpen = open)}
  onselect={handleChat}
/>
