<script lang="ts">
  import AppWindow from '@lucide/svelte/icons/app-window';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Download from '@lucide/svelte/icons/download';
  import FileDiff from '@lucide/svelte/icons/file-diff';
  import Info from '@lucide/svelte/icons/info';
  import Pencil from '@lucide/svelte/icons/pencil';
  import PanelRightClose from '@lucide/svelte/icons/panel-right-close';
  import PanelRightOpen from '@lucide/svelte/icons/panel-right-open';
  import Wrench from '@lucide/svelte/icons/wrench';
  import { toast } from 'svelte-sonner';
  import { mergeProps } from 'bits-ui';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { exportSessionAsMarkdown, generateExportFilename } from '#lib/utils/session_export.js';

  import type { DisplayMessage, SessionData } from '#lib/types/session.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { useUIState } from '#lib/stores/ui_state.svelte.js';
  import SessionMessage from './SessionMessage.svelte';
  import OpenFollowUpsBadge from './OpenFollowUpsBadge.svelte';
  import { formatMessageTimestamp } from '#lib/utils/message_formatting.js';
  import { sessionDisplayName } from '#lib/utils/session_window_title.js';
  import { summarizeHiddenToolCalls } from '#lib/utils/session_message_visibility.js';
  import { reuseUnchangedMessages } from '#lib/utils/stable_display_messages.js';
  import { mergeConsecutiveOutputMessages } from '#lib/utils/merge_output_messages.js';
  import {
    isEndSessionShortcut,
    isTypingTarget,
    shouldTogglePrDiff,
  } from '#lib/utils/keyboard_shortcuts.js';
  import PromptRenderer from './PromptRenderer.svelte';
  import MessageInput from './MessageInput.svelte';
  import SessionOverflowMenu from './SessionOverflowMenu.svelte';
  import Terminal from './Terminal.svelte';
  import SessionRelations from './SessionRelations.svelte';
  import PlanContentPane from './PlanContentPane.svelte';
  import SessionPrDiffPane from './SessionPrDiffPane.svelte';
  import {
    endSessionAndRefreshPlan,
    forceEndSessionAndRefreshPlan,
    isPlanPaneCollapsed,
    togglePlanPane,
    isLifecycleOutputShown,
    toggleLifecycleOutput,
    isProcessListExpanded,
    toggleProcessList,
    getNarrowScreenPane,
    setNarrowScreenPane,
    isPrDiffOpen,
    setPrDiffOpen,
    type NarrowScreenPane,
  } from './session_detail_state.js';
  import ProcessTree from './ProcessTree.svelte';
  import { isLiveProcess } from './process_tree.js';
  import CopyButton from './CopyButton.svelte';
  import { afterNavigate, refreshAll } from '$app/navigation';
  import { page } from '$app/state';
  import { onDestroy, tick, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { getPlanOpenFollowUpCount } from '#lib/remote/plan_task_counts.remote.js';
  import { getPlanAttentionState } from '#lib/remote/plan_attention_state.remote.js';
  import { queueOrStartAgent } from '#lib/remote/plan_actions.remote.js';
  import { createPtyTicket } from '#lib/remote/session_actions.remote.js';
  import PlanAttentionActions from './PlanAttentionActions.svelte';
  import { createActionPage } from '#lib/stores/action_page.svelte.js';
  import ActionHostControl from './ActionHostControl.svelte';
  import LaunchStatus from './LaunchStatus.svelte';
  import type { PlanAttentionReason } from '#lib/utils/dashboard_attention.js';
  import { resolve } from '$app/paths';
  import * as Tooltip from '#lib/components/ui/tooltip/index.js';
  import { Popover, PopoverContent, PopoverTrigger } from '#lib/components/ui/popover/index.js';

  import { useSessionWindows } from '#lib/stores/session_windows.svelte.js';
  const windows = useSessionWindows();
  let {
    session,
    floating = false,
    backHref,
  }: {
    session: SessionData;
    floating?: boolean;
    /** Where the back link on a small screen goes. Without it there is no back link. */
    backHref?: string;
  } = $props();
  const sessionManager = useSessionManager();
  // Track the id separately so that new session objects for the same session do not
  // close and reopen the transcript stream.
  let transcriptConnectionId = $derived(session.connectionId);
  $effect(() => sessionManager.openSession(transcriptConnectionId));
  const uiState = useUIState();

  // The host state exists only while the page offers to run the agent.
  const { host, launch } = createActionPage(
    () =>
      showRunAgent && session.projectId != null && session.sessionInfo.planUuid
        ? { projectId: session.projectId, planUuid: session.sessionInfo.planUuid }
        : null,
    { watch: true, providerActions: 'Run Agent' }
  );

  let scrollContainer: HTMLDivElement | undefined = $state();
  // Plain variables, not state: the auto-scroll effect writes them. With state, each write makes a new
  // Svelte batch, and that can run the effect again in a loop that blocks the page.
  let isProgrammaticallyScrolled = false;
  let isFirstScroll = true;
  let autoScroll = $state(true);
  let confirmingEndSession = $state(false);
  let endSessionTriggerButton: HTMLButtonElement | undefined = $state();
  let overflowTrigger = $state<HTMLElement | null>(null);
  let confirmEndSessionButton: HTMLButtonElement | undefined = $state();
  let startingAgent = $state(false);
  let startedAgentStatus: 'started' | 'queued' | 'already_running' | null = $state(null);
  let startedAgentTimeout: ReturnType<typeof setTimeout> | null = null;
  const FULLY_RENDERED_MESSAGE_COUNT = 20;

  let renaming = $state(false);
  let renameValue = $state('');
  let renameSaving = $state(false);

  function startRename(): void {
    renameValue = session.sessionInfo.customTitle ?? '';
    renaming = true;
  }

  async function saveRename(): Promise<void> {
    // Blur also fires when the input is removed after Enter or Escape.
    if (!renaming || renameSaving) return;
    const title = renameValue.trim();
    if (title === (session.sessionInfo.customTitle ?? '')) {
      renaming = false;
      return;
    }

    renameSaving = true;
    const renamed = await sessionManager.renameSession(session.connectionId, title || null);
    renameSaving = false;
    if (renamed) {
      renaming = false;
    } else {
      toast.error('Failed to rename session');
    }
  }

  function focusAndSelect(node: HTMLInputElement): void {
    node.focus();
    node.select();
  }

  afterNavigate(({ from, to }) => {
    if (!floating && from && to && from.url.pathname !== to.url.pathname) {
      confirmingEndSession = false;
      isFirstScroll = true;
      isProgrammaticallyScrolled = false;
      autoScroll = true;
    }
  });

  onDestroy(() => {
    clearStartedAgentTimeout();
  });

  /** The last message when the user scrolled up, to show if there are newer ones. */
  let lastSeenMessageId = $state<string | undefined>();

  // Track whether user is near the bottom of the scroll area
  function updateAutoScroll(): void {
    if (!scrollContainer) return;
    const { scrollTop, scrollHeight, clientHeight } = scrollContainer;
    // Consider "at bottom" if within 50px of the bottom
    const atBottom = scrollHeight - scrollTop - clientHeight < 50;
    if (autoScroll && !atBottom) lastSeenMessageId = visibleMessages.at(-1)?.id;
    autoScroll = atBottom;
  }

  function handleScroll() {
    if (!isProgrammaticallyScrolled) updateAutoScroll();
  }

  function handleScrollEnd() {
    if (isProgrammaticallyScrolled && scrollContainer) {
      const { scrollTop, scrollHeight, clientHeight } = scrollContainer;
      // Messages that were off screen had an estimated height, so the bottom can move during the
      // scroll. Follow it until the scroll ends at the real bottom.
      if (scrollHeight - scrollTop - clientHeight >= 50) {
        scrollContainer.scrollTo({ top: scrollHeight, behavior: 'instant' });
        return;
      }
    }
    isProgrammaticallyScrolled = false;
    updateAutoScroll();
  }

  // The user takes over from a smooth scroll. Also, older Safari versions have no scrollend event,
  // so without this the transcript would always jump back to the bottom there.
  function handleUserScroll(): void {
    isProgrammaticallyScrolled = false;
  }

  function scrollToLatest(behavior: ScrollBehavior): void {
    if (!scrollContainer) return;
    autoScroll = true;
    isProgrammaticallyScrolled = true;
    scrollContainer.scrollTo({ top: scrollContainer.scrollHeight, behavior });
  }

  // The on-screen keyboard, a prompt, or a longer draft makes the transcript smaller. Keep the
  // latest message visible then.
  function keepLatestVisible(node: HTMLElement): () => void {
    const observer = new ResizeObserver(() => {
      if (untrack(() => autoScroll)) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }

  // Auto-scroll to bottom when new messages arrive and autoScroll is enabled
  $effect(() => {
    if (autoScroll && scrollContainer) {
      // Access the visible message count to create a dependency
      visibleMessages.length;
      isProgrammaticallyScrolled = true;
      scrollContainer.scrollTo({
        top: scrollContainer.scrollHeight,
        behavior: isFirstScroll ? 'instant' : 'smooth',
      });
      isFirstScroll = false;
    }
  });

  // A hidden container cannot scroll, so scroll again when the narrow-screen
  // pane toggle shows the transcript.
  $effect(() => {
    if (shownPane === 'transcript' && scrollContainer && untrack(() => autoScroll)) {
      isProgrammaticallyScrolled = true;
      scrollContainer.scrollTo({ top: scrollContainer.scrollHeight, behavior: 'instant' });
    }
  });

  $effect(() => {
    session.connectionId;
    clearStartedAgentTimeout();
    startingAgent = false;
    startedAgentStatus = null;
  });

  let statusText = $derived.by(() => {
    switch (session.status) {
      case 'active':
        return 'Active';
      case 'host_offline':
        return 'Host offline';
      case 'offline':
        return 'Offline';
      case 'notification':
        return 'Notification';
    }
  });

  let statusDotClass = $derived.by(() => {
    switch (session.status) {
      case 'active':
        return 'bg-green-400';
      case 'notification':
        return 'bg-blue-400';
      case 'host_offline':
        return 'bg-amber-400';
      case 'offline':
        return 'bg-gray-400';
    }
  });

  let hostLabel = $derived(session.hostId ? session.hostName || session.hostId : null);

  // PTY sessions render a live terminal that talks to the standalone Bun.serve
  // websocket on this port (surfaced by +layout.server.ts), instead of the
  // message list + input box.
  let ptyWebSocketPort = $derived(page.data.ptyWebSocketPort as number);

  let showInput = $derived(
    !session.pty && session.status === 'active' && session.sessionInfo.interactive
  );
  let showEndSession = $derived(session.status === 'active');

  let planLink = $derived.by(() => {
    const uuid = session.sessionInfo.planUuid ?? session.sessionInfo.linkedPlanUuid;
    const projectId = session.projectId != null ? String(session.projectId) : page.params.projectId;
    if (uuid && projectId) {
      return resolve(`/projects/[projectId]/plans/[planId]`, { projectId, planId: uuid });
    }
    return null;
  });

  let displayPlan = $derived.by(() => ({
    id: session.sessionInfo.planId ?? session.sessionInfo.linkedPlanId,
    title: session.sessionInfo.planTitle ?? session.sessionInfo.linkedPlanTitle,
  }));

  let prLink = $derived.by(() => {
    const prNumber = session.sessionInfo.linkedPrNumber;
    const projectId = session.projectId != null ? String(session.projectId) : page.params.projectId;
    if (prNumber != null && projectId) {
      return resolve(`/projects/[projectId]/prs/[prNumber]`, {
        projectId,
        prNumber: String(prNumber),
      });
    }
    return session.sessionInfo.linkedPrUrl ?? null;
  });

  // Do not use `await` for these queries. Every message replaces `session`, and Svelte holds back
  // all updates that depend on a pending `await`, so one slow query would freeze the page.
  let planUuid = $derived(session.sessionInfo.planUuid);
  // A separate value, so that a new message does not parse the plan Markdown again.
  let planContent = $derived(session.planContent);
  let openFollowUpQuery = $derived(planUuid ? getPlanOpenFollowUpCount({ planUuid }) : null);
  let openFollowUpCount = $derived(openFollowUpQuery?.current?.open ?? 0);

  let offlinePlanUuid = $derived(session.status === 'offline' ? planUuid : null);
  let planAttentionQuery = $derived(
    offlinePlanUuid ? getPlanAttentionState({ planUuid: offlinePlanUuid }) : null
  );
  let planAttentionState = $derived(planAttentionQuery?.current ?? null);

  // Work-complete and terminal display statuses. Task done counts do not decide eligibility.
  const RUN_AGENT_INELIGIBLE_STATUSES = new Set([
    'needs_review',
    'review_deferred',
    'reviewed',
    'done',
    'cancelled',
    'deferred',
    'recently_done',
  ]);

  let showRunAgent = $derived.by(() => {
    if (!planAttentionState) return false;
    return (
      planAttentionState.runnable &&
      !planAttentionState.epic &&
      !RUN_AGENT_INELIGIBLE_STATUSES.has(planAttentionState.displayStatus)
    );
  });

  let attentionReasons = $derived.by((): PlanAttentionReason[] => {
    if (!planAttentionState) return [];
    const reasons: PlanAttentionReason[] = [];
    if (planAttentionState.displayStatus === 'needs_attention') {
      reasons.push({ type: 'needs_attention' });
    } else if (planAttentionState.displayStatus === 'needs_review') {
      reasons.push({ type: 'needs_review' });
    } else if (
      planAttentionState.displayStatus === 'in_progress' ||
      planAttentionState.displayStatus === 'ready'
    ) {
      reasons.push({ type: 'agent_finished' });
    }
    return reasons;
  });

  let showLifecycleOutput = $derived(isLifecycleOutputShown(uiState, session.connectionId));
  let lifecycleMessageCount = $derived(
    session.messages.reduce((count, message) => count + (message.origin === 'lifecycle' ? 1 : 0), 0)
  );
  let hasLifecycleOutput = $derived(lifecycleMessageCount > 0);
  let showToolCalls = $derived(
    uiState.getSessionState(session.connectionId).showToolCalls ?? false
  );
  const expandedToolGroups = new SvelteSet<string>();

  function toggleToolGroup(messageId: string): void {
    if (!expandedToolGroups.delete(messageId)) expandedToolGroups.add(messageId);
    // Keep the opened group in view instead of a jump to the latest message.
    lastSeenMessageId = visibleMessages.at(-1)?.id;
    autoScroll = false;
    void tick().then(updateAutoScroll);
  }

  // Plain variable, not state: it only lets each run reuse objects from the previous run.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  let previousVisibleMessagesById = new Map<string, DisplayMessage>();
  let visibleMessages = $derived.by(() => {
    const next = reuseUnchangedMessages(
      mergeConsecutiveOutputMessages(
        summarizeHiddenToolCalls(
          session.messages,
          showLifecycleOutput,
          showToolCalls,
          expandedToolGroups
        )
      ),
      previousVisibleMessagesById
    );
    previousVisibleMessagesById = new Map(next.map((message) => [message.id, message]));
    return next;
  });

  let hasNewerMessages = $derived(!autoScroll && visibleMessages.at(-1)?.id !== lastSeenMessageId);

  // This ensures that we do layout on the final messages, which helps autoscroll to continue to work when adding new
  // messages.
  let fullRenderStartIndex = $derived(
    Math.max(0, visibleMessages.length - FULLY_RENDERED_MESSAGE_COUNT)
  );

  // Only show a message's timestamp when its rendered value differs from the
  // previous visible message from the same agent, to keep source changes clear.
  let timestampVisibility = $derived.by(() => {
    let previous: { timestamp: string; agentName?: string } | null = null;
    return visibleMessages.map((message) => {
      const formatted = formatMessageTimestamp(message.timestamp);
      const show =
        previous === null ||
        formatted !== previous.timestamp ||
        message.agentName !== previous.agentName;
      previous = { timestamp: formatted, agentName: message.agentName };
      return show;
    });
  });

  async function handleRequestEndSession() {
    confirmingEndSession = true;
    await tick();
    confirmEndSessionButton?.focus();
  }

  async function handleCancelEndSession() {
    confirmingEndSession = false;
    await tick();
    // Only one of these shows, because the header has a wide and a narrow layout.
    (endSessionTriggerButton?.checkVisibility()
      ? endSessionTriggerButton
      : overflowTrigger
    )?.focus();
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (prDiffUrl && shouldTogglePrDiff(event, root)) {
      // A reply or comment in the diff is lost when the diff closes.
      if (isTypingTarget(event) && diffPane?.contains(event.target as Node)) return;
      event.preventDefault();
      void togglePrDiff(!diffVisible);
      return;
    }
    if (!showEndSession || !isEndSessionShortcut(event)) return;
    event.preventDefault();
    // Cmd+E opens the confirmation prompt (or refocuses it) instead of ending immediately.
    void handleRequestEndSession();
  }

  function handleConfirmationKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      void handleCancelEndSession();
    }
  }

  async function handleConfirmEndSession() {
    const ended = await endSessionAndRefreshPlan({
      connectionId: session.connectionId,
      refreshAll,
      sessionManager,
    });
    if (ended) confirmingEndSession = false;
  }

  async function handleForceEndSession() {
    const ended = await forceEndSessionAndRefreshPlan({
      connectionId: session.connectionId,
      refreshAll,
      sessionManager,
    });
    if (ended) confirmingEndSession = false;
  }

  function clearStartedAgentTimeout() {
    if (startedAgentTimeout) {
      clearTimeout(startedAgentTimeout);
      startedAgentTimeout = null;
    }
  }

  async function handleRunAgent() {
    if (startingAgent || startedAgentStatus) return;
    startingAgent = true;
    clearStartedAgentTimeout();
    try {
      const planUuid = session.sessionInfo.planUuid!;
      const result = await launch.run('Agent', () =>
        queueOrStartAgent({ planUuid, ...host.providerRequest })
      );
      if (!result || result.status === 'unknown') {
        if (launch.errorMessage) toast.error(`Failed to start agent: ${launch.errorMessage}`);
        return;
      }
      startedAgentStatus = result.status;
      startedAgentTimeout = setTimeout(() => {
        startedAgentStatus = null;
        startedAgentTimeout = null;
      }, 30_000);

      if (result.status === 'started') {
        toast.success('Agent started');
      } else if (result.status === 'queued') {
        toast.success(
          'requestId' in result && result.requestId
            ? 'Agent queued. It waits for a managed machine.'
            : "Agent queued. It runs on the project's policy host."
        );
      } else {
        toast.warning('A session is already running for this plan');
      }

      await refreshAll();
    } catch (err) {
      toast.error(`Failed to start agent: ${(err as Error).message}`);
    } finally {
      startingAgent = false;
    }
  }

  let showPlanPane = $derived(
    session.sessionInfo.planId != null && session.sessionInfo.hidePlanDetails !== true
  );
  let prDiffUrl = $derived(session.sessionInfo.linkedPrUrl ?? null);
  let prDiffOpen = $derived(prDiffUrl != null && isPrDiffOpen(uiState, session.connectionId));
  // The PR diff takes the place of the plan pane while it is open.
  let planPaneCollapsed = $derived(
    prDiffOpen || isPlanPaneCollapsed(uiState, session.connectionId)
  );
  let sidePane = $derived.by((): 'plan' | 'diff' | null => {
    if (prDiffOpen) return 'diff';
    return showPlanPane && !planPaneCollapsed && !floating ? 'plan' : null;
  });

  function handleTogglePlanPane() {
    const collapsed = planPaneCollapsed;
    if (prDiffOpen) setPrDiffOpen(uiState, session.connectionId, false);
    togglePlanPane(uiState, session.connectionId, collapsed);
  }

  /** The smallest width that has space for the transcript and the diff side by side. */
  const DIFF_BESIDE_MIN_WIDTH = 1000;
  // The session can be in a floating window, so the screen width does not tell what fits. This is
  // not a container query, because containment changes `position: fixed` in the diff's dialogs.
  let panesWidth = $state(0);
  let diffFitsBeside = $derived(panesWidth >= DIFF_BESIDE_MIN_WIDTH);

  const NARROW_SCREEN_PANE_LABELS: Record<NarrowScreenPane, string> = {
    transcript: 'Transcript',
    plan: 'Plan',
    diff: 'PR diff',
  };
  let narrowScreenPane = $derived(getNarrowScreenPane(uiState, session.connectionId));
  /** The pane that shows when only one pane fits. */
  let shownPane = $derived(
    sidePane != null && narrowScreenPane === sidePane ? sidePane : 'transcript'
  );

  let diffVisible = $derived(prDiffOpen && (diffFitsBeside || shownPane === 'diff'));

  let root = $state<HTMLElement>();
  let diffPane = $state<HTMLElement>();
  let diffButton = $state<HTMLButtonElement>();

  async function togglePrDiff(open: boolean): Promise<void> {
    const focused = document.activeElement;
    setPrDiffOpen(uiState, session.connectionId, open);
    await tick();
    // Keep the focus in this session when the focused element goes away with its pane. Keyboard
    // shortcuts go to the window that has the focus.
    if (focused && (!focused.isConnected || !focused.checkVisibility())) diffButton?.focus();
  }

  // The diff has keyboard shortcuts on the window. Only the top floating window can use them.
  let diffActive = $derived(
    diffVisible &&
      (!floating ||
        (windows?.order.at(-1) === session.connectionId &&
          !windows.windows.get(session.connectionId)?.minimized))
  );

  function handleSelectNarrowScreenPane(pane: NarrowScreenPane): void {
    setNarrowScreenPane(uiState, session.connectionId, pane);
  }

  function handleToggleLifecycleOutput() {
    toggleLifecycleOutput(uiState, session.connectionId, showLifecycleOutput);
  }

  let hasProcessTreeData = $derived(session.processTree.length > 0);
  let hasLiveProcessTree = $derived(
    session.processTree.some((process) => isLiveProcess(process.state))
  );
  let showProcessSection = $derived(
    hasLiveProcessTree || (session.status === 'active' && !hasProcessTreeData)
  );
  let processTreeLoading = $derived(session.status === 'active' && !hasProcessTreeData);
  let liveProcessCount = $derived(
    session.processTree.filter((process) => isLiveProcess(process.state)).length
  );
  let processListExpanded = $derived(isProcessListExpanded(uiState, session.connectionId));

  function handleToggleProcessList(): void {
    toggleProcessList(uiState, session.connectionId, processListExpanded);
  }

  let hasMessages = $derived(session.messages.length > 0);
  let activePrompt = $derived(session.activePrompts[0] ?? null);
  let queuedPromptCount = $derived(Math.max(0, session.activePrompts.length - 1));

  function formatAbsoluteTime(isoString: string): string {
    const date = new Date(isoString);
    return Number.isNaN(date.getTime()) ? isoString : date.toLocaleString();
  }

  async function handleCopyTranscript(): Promise<void> {
    try {
      await navigator.clipboard.writeText(exportSessionAsMarkdown(session));
      toast.success('Copied to clipboard');
    } catch (err) {
      toast.error(`Failed to copy: ${(err as Error).message}`);
    }
  }

  function handleDownloadTranscript() {
    try {
      const markdown = exportSessionAsMarkdown(session);
      const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = generateExportFilename(session);
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (err) {
      toast.error(`Failed to download: ${(err as Error).message}`);
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div bind:this={root} class="flex h-full min-h-0 w-full flex-col overflow-hidden">
  {#snippet sessionInfoList()}
    <dl class="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1">
      <dt class="text-muted-foreground">Started</dt>
      <dd class="text-foreground">{formatAbsoluteTime(session.connectedAt)}</dd>
      <dt class="text-muted-foreground">Ended</dt>
      <dd class="text-foreground">
        {session.disconnectedAt ? formatAbsoluteTime(session.disconnectedAt) : 'Still running'}
      </dd>
      <dt class="text-muted-foreground">Build</dt>
      <dd class="text-foreground">
        {session.sessionInfo.buildSha ?? 'Unknown'}{session.sessionInfo.buildTime
          ? ` (${formatAbsoluteTime(session.sessionInfo.buildTime)})`
          : ''}
      </dd>
      <dt class="text-muted-foreground">Binary</dt>
      <dd class="break-all text-foreground">
        {session.sessionInfo.binaryPath ?? 'Unknown'}
      </dd>
    </dl>
  {/snippet}
  {#snippet visibilityOptions()}
    <label class="flex items-center gap-2 text-sm pointer-coarse:min-h-9">
      <input
        type="checkbox"
        class="size-4 accent-primary"
        checked={!showLifecycleOutput}
        onchange={handleToggleLifecycleOutput}
      />
      Hide lifecycle commands
    </label>
    <label class="flex items-center gap-2 text-sm pointer-coarse:min-h-9">
      <input
        type="checkbox"
        class="size-4 accent-primary"
        checked={!showToolCalls}
        onchange={() =>
          uiState.setSessionState(session.connectionId, { showToolCalls: !showToolCalls })}
      />
      Hide tool calls
    </label>
    <p class="text-xs text-muted-foreground">Tim agent tool calls stay visible.</p>
  {/snippet}

  <!-- Session header. It is a container, because a floating window can also be narrow. -->
  <div class="@container shrink-0 border-b border-border px-2 py-2 md:px-4">
    <div class="flex items-center gap-2">
      {#if backHref}
        <a
          href={backHref}
          class="-mr-1 flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground md:hidden"
          aria-label="Back to Sessions"
        >
          <ChevronLeft class="size-6" aria-hidden="true" />
        </a>
      {/if}
      <span
        class="size-2.5 shrink-0 rounded-full {statusDotClass}"
        aria-label={statusText}
        role="img"
      ></span>
      <div class="min-w-0 flex-1">
        {#if renaming}
          <input
            class="w-full min-w-0 rounded border border-input bg-background px-2 py-0.5 text-base font-semibold text-foreground focus:border-ring focus:outline-none"
            aria-label="Session name"
            placeholder={sessionDisplayName({ ...session.sessionInfo, customTitle: undefined })}
            maxlength={200}
            bind:value={renameValue}
            disabled={renameSaving}
            use:focusAndSelect
            onkeydown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void saveRename();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                renaming = false;
              }
            }}
            onblur={() => void saveRename()}
          />
        {:else}
          <div class="flex items-center gap-1">
            <h2 class="truncate text-base leading-6 font-semibold text-foreground">
              {sessionDisplayName(session.sessionInfo)}
            </h2>
            <button
              type="button"
              class="hidden shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground @xl:block"
              aria-label="Rename session"
              title="Rename session"
              onclick={startRename}
            >
              <Pencil class="h-3.5 w-3.5" />
            </button>
          </div>
        {/if}
        <div class="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span class="shrink-0">{statusText}</span>
          {#if hostLabel}
            <span class="shrink-0" title="Host: {hostLabel}" data-testid="session-detail-host"
              >on {hostLabel}</span
            >
          {/if}
          {#if displayPlan.title || displayPlan.id != null}
            {#snippet planText()}
              {#if displayPlan.id != null}
                #{displayPlan.id}
              {/if}
              {displayPlan.title ?? ''}
            {/snippet}
            {#if planLink}
              <a
                href={planLink}
                class="truncate text-xs text-muted-foreground hover:text-foreground hover:underline"
              >
                {@render planText()}
              </a>
            {:else}
              <span class="truncate text-xs text-muted-foreground">
                {@render planText()}
              </span>
            {/if}
            <OpenFollowUpsBadge count={openFollowUpCount} />
          {/if}
          {#if session.sessionInfo.linkedPrNumber != null || session.sessionInfo.linkedPrUrl}
            {#snippet prText()}
              {#if session.sessionInfo.linkedPrNumber != null}
                PR #{session.sessionInfo.linkedPrNumber}
              {:else}
                PR
              {/if}
              {session.sessionInfo.linkedPrTitle ? ` ${session.sessionInfo.linkedPrTitle}` : ''}
            {/snippet}
            {#if prLink}
              <a
                href={prLink}
                class="truncate text-xs text-muted-foreground hover:text-foreground hover:underline"
              >
                {@render prText()}
              </a>
            {:else}
              <span class="truncate text-xs text-muted-foreground">
                {@render prText()}
              </span>
            {/if}
          {/if}
          {#if session.sessionInfo.returnTo}
            <a
              href={session.sessionInfo.returnTo}
              class="truncate text-xs text-muted-foreground hover:text-foreground hover:underline"
            >
              {session.sessionInfo.command === 'scheduled-task'
                ? 'Open scheduled task run'
                : 'Return to review guide'}
            </a>
          {/if}
          {#if session.sessionInfo.workspacePath}
            <span
              class="hidden min-w-0 flex-1 truncate @2xl:inline"
              title={session.sessionInfo.workspacePath}>{session.sessionInfo.workspacePath}</span
            >
          {/if}
        </div>
        <SessionRelations {session} />
      </div>

      <div class="flex shrink-0 items-center">
        {#if showEndSession}
          <div class="hidden @xl:block">
            <button
              type="button"
              class="mr-1 rounded-md border border-red-200 px-2.5 py-1 text-xs font-medium text-red-700 transition-colors hover:bg-red-50 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/40"
              onclick={handleRequestEndSession}
              bind:this={endSessionTriggerButton}
              title="End Session (⌘E)"
            >
              End Session
            </button>
          </div>
        {/if}
        <div class="hidden items-center @xl:flex">
          <CopyButton
            text={exportSessionAsMarkdown(session)}
            mode="icon"
            iconClass="size-4"
            className="app-bar-button disabled:opacity-50"
            ariaLabel="Copy transcript to clipboard"
            title="Copy transcript to clipboard"
            disabled={!hasMessages}
            onCopyError={(message) => toast.error(`Failed to copy: ${message}`)}
            onCopied={() => toast.success('Copied to clipboard')}
          />
          <Tooltip.Root>
            <Tooltip.Trigger>
              {#snippet child({ props })}
                {@const buttonProps = mergeProps(
                  {
                    type: 'button',
                    class: 'app-bar-button disabled:opacity-50',
                    onclick: handleDownloadTranscript,
                    disabled: !hasMessages,
                    'aria-label': 'Download transcript',
                  },
                  props
                ) as HTMLButtonAttributes}
                <button {...buttonProps}>
                  <Download class="size-4" />
                </button>
              {/snippet}
            </Tooltip.Trigger>
            <Tooltip.Content sideOffset={8}>Download transcript</Tooltip.Content>
          </Tooltip.Root>

          <Popover>
            <PopoverTrigger
              openOnHover
              openDelay={150}
              closeDelay={100}
              class="app-bar-button"
              aria-label="Session info"
              title="Session info"
            >
              <Info class="size-4" />
            </PopoverTrigger>
            <PopoverContent align="end" class="w-80 text-xs">
              {@render sessionInfoList()}
            </PopoverContent>
          </Popover>

          {#if windows && !floating}
            <Tooltip.Root>
              <Tooltip.Trigger>
                {#snippet child({ props })}
                  {@const buttonProps = mergeProps(
                    {
                      type: 'button',
                      class: 'app-bar-button',
                      onclick: () => windows.open(session.connectionId),
                      'aria-label': 'Pop out into a window',
                    },
                    props
                  ) as HTMLButtonAttributes}
                  <button {...buttonProps}>
                    <AppWindow class="size-4" />
                  </button>
                {/snippet}
              </Tooltip.Trigger>
              <Tooltip.Content sideOffset={8}>Pop out into a window</Tooltip.Content>
            </Tooltip.Root>
          {/if}

          <Popover>
            <PopoverTrigger
              class="app-bar-button"
              aria-label="Message visibility"
              title="Message visibility"
            >
              <Wrench class="size-4" />
            </PopoverTrigger>
            <PopoverContent align="end" class="w-64 space-y-3 text-sm">
              {@render visibilityOptions()}
            </PopoverContent>
          </Popover>
        </div>
        {#if prDiffUrl}
          <Tooltip.Root>
            <Tooltip.Trigger>
              {#snippet child({ props })}
                {@const buttonProps = mergeProps(
                  {
                    type: 'button',
                    class: ['app-bar-button', prDiffOpen && 'bg-muted text-foreground'],
                    onclick: () => void togglePrDiff(!prDiffOpen),
                    'aria-label': 'PR diff',
                    'aria-pressed': prDiffOpen,
                  },
                  props
                ) as HTMLButtonAttributes}
                <button {...buttonProps} bind:this={diffButton}>
                  <FileDiff class="size-4" />
                </button>
              {/snippet}
            </Tooltip.Trigger>
            <Tooltip.Content sideOffset={8}>
              {prDiffOpen ? 'Hide PR diff' : 'Show PR diff'} (Alt+D)
            </Tooltip.Content>
          </Tooltip.Root>
        {/if}
        {#if showPlanPane && !floating}
          <Tooltip.Root>
            <Tooltip.Trigger>
              {#snippet child({ props })}
                {@const planPaneLabel = planPaneCollapsed ? 'Show plan pane' : 'Hide plan pane'}
                {@const buttonProps = mergeProps(
                  {
                    type: 'button',
                    class: 'app-bar-button',
                    onclick: handleTogglePlanPane,
                    'aria-label': planPaneLabel,
                  },
                  props
                ) as HTMLButtonAttributes}
                <button {...buttonProps}>
                  {#if planPaneCollapsed}
                    <PanelRightOpen class="size-4" />
                  {:else}
                    <PanelRightClose class="size-4" />
                  {/if}
                </button>
              {/snippet}
            </Tooltip.Trigger>
            <Tooltip.Content sideOffset={8}>
              {planPaneCollapsed ? 'Show plan pane' : 'Hide plan pane'}
            </Tooltip.Content>
          </Tooltip.Root>
        {/if}
        <SessionOverflowMenu
          bind:trigger={overflowTrigger}
          class="@xl:hidden"
          {hasMessages}
          canEnd={showEndSession}
          onRename={startRename}
          onCopy={() => void handleCopyTranscript()}
          onDownload={handleDownloadTranscript}
          onEnd={() => void handleRequestEndSession()}
          {visibilityOptions}
          info={sessionInfoList}
        />
      </div>
    </div>
    {#if showEndSession && confirmingEndSession}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        role="alertdialog"
        aria-label="Confirm end session"
        tabindex="-1"
        class="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-100"
        onkeydown={handleConfirmationKeydown}
      >
        <span class="mr-auto basis-full @xl:basis-auto">End this running session?</span>
        <button
          type="button"
          class="rounded-md bg-red-600 px-3 py-1.5 font-medium text-white transition-colors hover:bg-red-700"
          onclick={handleForceEndSession}
        >
          Force End
        </button>
        <button
          type="button"
          class="rounded-md bg-red-600 px-3 py-1.5 font-medium text-white transition-colors hover:bg-red-700"
          onclick={handleConfirmEndSession}
          bind:this={confirmEndSessionButton}
        >
          End Session
        </button>
        <button
          type="button"
          class="rounded-md px-3 py-1.5 text-red-900 transition-colors hover:bg-red-100 dark:text-red-100 dark:hover:bg-red-900/40"
          onclick={handleCancelEndSession}
        >
          Cancel
        </button>
      </div>
    {/if}
    {#if showRunAgent}
      <ActionHostControl {host} compact class="mt-1.5 justify-end" />
      <LaunchStatus {launch} projectId={String(session.projectId)} class="mt-1.5 text-right" />
    {/if}
    {#if showRunAgent || (planAttentionState && attentionReasons.length > 0)}
      <div class="mt-1.5 flex min-w-0 justify-end">
        <div class="flex flex-wrap items-center justify-end gap-2">
          {#if showRunAgent}
            {#if startingAgent}
              <button
                type="button"
                class="rounded-md bg-emerald-600 px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-700 dark:hover:bg-emerald-600"
                disabled
              >
                Starting...
              </button>
            {:else if startedAgentStatus === 'already_running'}
              <span class="text-xs text-muted-foreground">Already running</span>
            {:else if startedAgentStatus === 'queued'}
              <span class="text-xs text-emerald-600 dark:text-emerald-400">Queued</span>
            {:else if startedAgentStatus === 'started'}
              <span class="text-xs text-emerald-600 dark:text-emerald-400">Started</span>
            {:else}
              <button
                type="button"
                class="rounded-md bg-emerald-600 px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-700 dark:hover:bg-emerald-600"
                onclick={handleRunAgent}
                disabled={launch.blocked || host.problem !== null}
                title="With automatic execution, the plan is queued and runs on the project's policy host."
              >
                Run Agent
              </button>
            {/if}
          {/if}
          {#if planAttentionState && attentionReasons.length > 0}
            <PlanAttentionActions
              planUuid={session.sessionInfo.planUuid!}
              projectId={String(session.projectId)}
              inline={true}
              reasons={attentionReasons}
              reviewIssueCount={planAttentionState.reviewIssueCount}
              canUpdateDocs={planAttentionState.canUpdateDocs}
              hasPr={planAttentionState.hasPr}
              epic={planAttentionState.epic}
              developmentWorkflow={planAttentionState.developmentWorkflow}
              planProjectId={session.projectId!}
            />
          {/if}
        </div>
      </div>
    {/if}
  </div>

  {#snippet messagesPane()}
    {#if session.pty}
      <!-- PTY sessions render a live interactive terminal instead of the message
           list, and the input box is hidden (all input goes through the terminal). -->
      <div class="h-0 min-h-0 flex-1 overflow-hidden">
        <Terminal
          connectionId={session.connectionId}
          wsPort={ptyWebSocketPort}
          requestTicket={(connectionId) => createPtyTicket({ connectionId })}
          cols={session.sessionInfo.cols}
          rows={session.sessionInfo.rows}
        />
      </div>
    {:else}
      <div class="relative flex h-0 min-h-0 flex-1 flex-col">
        <!-- Scrollable message list -->
        <div
          class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain focus:outline-none"
          tabindex="0"
          role="region"
          aria-label="Messages"
          bind:this={scrollContainer}
          {@attach keepLatestVisible}
          onscroll={handleScroll}
          onscrollend={handleScrollEnd}
          onwheel={handleUserScroll}
          onkeydown={handleUserScroll}
          onpointerdown={handleUserScroll}
          ontouchmove={handleUserScroll}
        >
          <div class="mx-auto w-full max-w-4xl px-4 py-4">
            {#if session.messages.length === 0}
              <p class="py-8 text-center text-sm text-muted-foreground">No messages yet</p>
            {:else if visibleMessages.length === 0}
              <p class="py-8 text-center text-sm text-muted-foreground">
                No messages to show.
                {#if hasLifecycleOutput}
                  {lifecycleMessageCount} lifecycle output {lifecycleMessageCount === 1
                    ? 'message is'
                    : 'messages are'} hidden.
                {/if}
              </p>
            {:else}
              {#each visibleMessages as message, index (message.id)}
                <SessionMessage
                  {message}
                  disableContentVisibility={index >= fullRenderStartIndex}
                  showTimestamp={timestampVisibility[index]}
                  toolGroupExpanded={expandedToolGroups.has(message.id)}
                  onToggleToolGroup={toggleToolGroup}
                  connectionId={session.connectionId}
                  projectId={session.projectId}
                />
              {/each}
            {/if}
          </div>
        </div>

        {#if !autoScroll && visibleMessages.length > 0}
          <button
            type="button"
            class="absolute bottom-3 left-1/2 flex h-9 -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-popover px-3 text-xs font-medium text-popover-foreground shadow-md hover:bg-muted pointer-coarse:h-11 pointer-coarse:px-4"
            onclick={() => scrollToLatest('smooth')}
          >
            <ArrowDown class="size-4" aria-hidden="true" />
            {hasNewerMessages ? 'New messages' : 'Jump to latest'}
          </button>
        {/if}
      </div>

      <!-- The prompt is next to the message box, below the messages that explain it. -->
      {#if !session.isReplaying && activePrompt}
        <div
          class="max-h-[60%] shrink-0 overflow-y-auto border-t border-border bg-muted/40"
          role="region"
          aria-label="Agent prompt"
        >
          {#if queuedPromptCount > 0}
            <div
              class="mx-auto w-full max-w-4xl px-4 pt-2 text-xs text-muted-foreground tabular-nums"
            >
              {queuedPromptCount} more pending
            </div>
          {/if}
          {#key activePrompt.requestId}
            <PromptRenderer prompt={activePrompt} connectionId={session.connectionId} />
          {/key}
        </div>
      {/if}

      <!-- Message input bar (hidden when offline or non-interactive) -->
      {#if showInput}
        <div class="shrink-0">
          <MessageInput
            connectionId={session.connectionId}
            onSent={() => scrollToLatest('smooth')}
          />
        </div>
      {:else}
        <div class="h-[var(--safe-bottom)] shrink-0"></div>
      {/if}
    {/if}
  {/snippet}

  {#if showProcessSection || sidePane}
    <div
      class={[
        'shrink-0 border-b border-border px-3 py-1 md:px-4',
        !showProcessSection && sidePane === 'plan' && 'lg:hidden',
        !showProcessSection && sidePane === 'diff' && diffFitsBeside && 'hidden',
      ]}
    >
      <div class="flex items-center justify-between gap-3">
        {#if sidePane}
          <!-- When only one pane fits, a toggle selects which pane shows. -->
          <div
            class={[
              'flex shrink-0 gap-0.5 rounded-lg bg-muted p-0.5',
              sidePane === 'plan' && 'lg:hidden',
              sidePane === 'diff' && diffFitsBeside && 'hidden',
            ]}
            role="group"
            aria-label="Visible pane"
          >
            {#each ['transcript', sidePane] as const as pane (pane)}
              {@const selected = pane === shownPane}
              <button
                type="button"
                class={[
                  'rounded-md px-2.5 py-1 text-xs font-medium transition-colors pointer-coarse:py-1.5',
                  selected
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                ]}
                aria-pressed={selected}
                onclick={() => handleSelectNarrowScreenPane(pane)}
              >
                {NARROW_SCREEN_PANE_LABELS[pane]}
              </button>
            {/each}
          </div>
        {/if}
        {#if showProcessSection}
          <button
            type="button"
            class="-mx-1.5 flex items-center gap-1 rounded px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            onclick={handleToggleProcessList}
            aria-expanded={processListExpanded}
            aria-controls="session-process-list-{session.connectionId}"
          >
            <ChevronRight
              class={['size-3.5 transition-transform', processListExpanded && 'rotate-90']}
              aria-hidden="true"
            />
            <span class="font-medium">Processes</span>
            {#if processTreeLoading}
              {#if !processListExpanded}
                <span role="status">Loading processes…</span>
              {/if}
            {:else}
              <span class="tabular-nums">({liveProcessCount})</span>
            {/if}
          </button>
        {/if}
      </div>
      {#if showProcessSection && processListExpanded}
        <div id="session-process-list-{session.connectionId}" class="pt-1">
          <ProcessTree
            processTree={session.processTree}
            connectionId={session.connectionId}
            sessionStatus={session.status}
            loading={processTreeLoading}
          />
        </div>
      {/if}
    </div>
  {/if}

  <!-- The transcript stays in the same element when a side pane opens or closes, so that a
       terminal does not reconnect. -->
  <div
    bind:clientWidth={panesWidth}
    class={[
      'flex min-h-0 flex-1',
      sidePane === 'diff' && diffFitsBeside ? 'flex-row' : 'flex-col',
      sidePane === 'plan' && 'lg:flex-row',
    ]}
  >
    <div
      class={[
        'min-h-0 min-w-0 flex-col',
        sidePane === 'plan' && 'lg:flex lg:w-1/2',
        shownPane === 'transcript' || (sidePane === 'diff' && diffFitsBeside) ? 'flex' : 'hidden',
      ]}
      style:flex={sidePane === 'diff' ? '2 1 0%' : '1 1 0%'}
    >
      {@render messagesPane()}
    </div>
    {#if sidePane === 'plan'}
      <div
        class={[
          'min-h-0 min-w-0 lg:block lg:w-1/2 lg:border-r',
          shownPane === 'plan' ? 'block' : 'hidden',
        ]}
        style="flex: 1 1 0%;"
      >
        <PlanContentPane content={planContent} tasks={session.planTasks} />
      </div>
    {:else if sidePane === 'diff' && prDiffUrl}
      <div
        bind:this={diffPane}
        class={[
          'min-h-0 min-w-0 border-l border-border',
          shownPane === 'diff' || diffFitsBeside ? 'block' : 'hidden',
        ]}
        style="flex: 3 1 0%;"
      >
        <svelte:boundary>
          {#key prDiffUrl}
            <SessionPrDiffPane
              prUrl={prDiffUrl}
              prNumber={session.sessionInfo.linkedPrNumber}
              planUuid={session.sessionInfo.planUuid ?? session.sessionInfo.linkedPlanUuid}
              active={diffActive}
              onClose={() => void togglePrDiff(false)}
            />
          {/key}
          {#snippet failed(_error: unknown, reset: () => void)}
            <div class="p-4 text-sm">
              <p>Could not display the PR diff.</p>
              <button type="button" class="underline" onclick={reset}>Retry</button>
            </div>
          {/snippet}
        </svelte:boundary>
      </div>
    {/if}
  </div>
</div>
