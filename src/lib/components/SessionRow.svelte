<script lang="ts">
  import type { SessionData } from '#lib/types/session.js';
  import { getPlanOpenFollowUpCount } from '#lib/remote/plan_task_counts.remote.js';
  import OpenFollowUpsBadge from './OpenFollowUpsBadge.svelte';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { formatCompactRelativeTime, formatRelativeTime } from '#lib/utils/time.js';
  import { projectChatLabel } from '#lib/utils/session_window_title.js';
  import { isSessionDismissable } from '#lib/utils/session_status.js';

  let {
    session,
    selected = false,
    href,
    nestingLevel = 0,
  }: {
    session: SessionData;
    selected?: boolean;
    href: string;
    /** More than 0 for a child session that shows below its parent. */
    nestingLevel?: number;
  } = $props();
  const sessionManager = useSessionManager();

  let lastUpdatedAt = $derived.by(() => {
    const candidates = [
      session.messages.at(-1)?.timestamp,
      session.lastMessageAt,
      session.disconnectedAt,
      session.connectedAt,
    ].filter((timestamp): timestamp is string => Boolean(timestamp));

    return candidates.reduce(
      (latest, timestamp) => (timestamp.localeCompare(latest) > 0 ? timestamp : latest),
      session.connectedAt
    );
  });
  let elapsedTime = $derived(formatCompactRelativeTime(session.connectedAt));
  let relativeTime = $derived(formatRelativeTime(lastUpdatedAt));
  let canDismiss = $derived(isSessionDismissable(session.status));
  // A child can run on a different host than its parent, so its row always names the host.
  let hostLabel = $derived(
    session.hostId ? session.hostName || session.hostId : nestingLevel > 0 ? 'Server' : null
  );
  // A deep chain must not use the full width of the list.
  let indentLevel = $derived(Math.min(nestingLevel, 3));
  let needsAttention = $derived(sessionManager.hasSessionAttention(session));
  let planUuid = $derived(session.sessionInfo.planUuid);
  // The live follow-up items from the session stream take precedence over the query.
  let liveOpenFollowUpCount = $derived(
    session.planTasks.length > 0 ? session.planTasks.filter((task) => !task.done).length : null
  );
  // Read the query resource instead of awaiting it, so that a row never suspends the
  // session list while the count loads.
  let queriedOpenFollowUpCount = $derived(
    planUuid && liveOpenFollowUpCount === null
      ? (getPlanOpenFollowUpCount({ planUuid }).current?.open ?? 0)
      : 0
  );
  let openFollowUpCount = $derived(liveOpenFollowUpCount ?? queriedOpenFollowUpCount);
  let workspaceLabel = $derived.by(() => {
    const workspacePath = session.sessionInfo.workspacePath;
    if (!workspacePath) {
      return null;
    }

    const segments = workspacePath.split('/').filter(Boolean);
    return segments.slice(-2).join('/');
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

  let displayCommand = $derived.by(() => {
    if (session.sessionInfo.customTitle) return session.sessionInfo.customTitle;
    const chatLabel = projectChatLabel(session.sessionInfo);
    if (chatLabel) return chatLabel;
    const cmd = session.sessionInfo.command;
    if (cmd === 'unknown') {
      return 'connecting...';
    }

    if (cmd === 'pr-split' || cmd === 'pr-stack') {
      return 'Split PR';
    }
    return cmd === 'ci-fix' ? 'Fix CI' : cmd;
  });

  function handleDismiss(e: MouseEvent) {
    e.stopPropagation();
    e.preventDefault();
    void sessionManager.dismissSession(session.connectionId);
  }
</script>

<a
  {href}
  data-list-item-id={session.connectionId}
  class="group block rounded-lg px-3 py-2.5 transition-colors
    {selected ? 'bg-muted' : 'hover:bg-muted/50'}
    {indentLevel > 0 ? 'rounded-l-none border-l-2 border-border' : ''}"
  style:margin-left={indentLevel > 0 ? `${indentLevel}rem` : undefined}
>
  <div class="flex items-center gap-2">
    <span class="h-2 w-2 shrink-0 rounded-full {statusDotClass}"></span>
    <span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
      {displayCommand}
    </span>
    {#if hostLabel}
      <span
        class="max-w-24 shrink-0 truncate rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
        title="Host: {hostLabel}"
        data-testid="session-host-badge">{hostLabel}</span
      >
    {/if}
    {#if needsAttention}
      <span
        class="h-2 w-2 shrink-0 rounded-full bg-blue-500"
        aria-label="Needs attention"
        title="Needs attention"
      ></span>
    {/if}
    <span class="shrink-0 text-xs text-muted-foreground">{elapsedTime} | {relativeTime}</span>
  </div>
  {#if session.sessionInfo.planTitle || session.sessionInfo.planId != null}
    <div class="mt-0.5 flex min-w-0 items-center gap-1 pl-4 text-xs text-muted-foreground">
      {#if session.sessionInfo.planId != null}
        <span class="shrink-0 font-medium text-muted-foreground">#{session.sessionInfo.planId}</span
        >
      {/if}
      <span class="min-w-0 flex-1 truncate">{session.sessionInfo.planTitle ?? ''}</span>
      <OpenFollowUpsBadge count={openFollowUpCount} />
    </div>
  {:else if session.sessionInfo.linkedPrNumber != null || session.sessionInfo.linkedPrTitle}
    <div class="mt-0.5 flex min-w-0 items-center gap-1 pl-4 text-xs text-muted-foreground">
      {#if session.sessionInfo.linkedPrNumber != null}
        <span class="shrink-0 font-medium text-muted-foreground"
          >PR #{session.sessionInfo.linkedPrNumber}</span
        >
      {/if}
      <span class="min-w-0 flex-1 truncate">{session.sessionInfo.linkedPrTitle ?? ''}</span>
    </div>
  {/if}
  {#if workspaceLabel}
    <div class="mt-0.5 truncate pl-4 text-xs text-muted-foreground">{workspaceLabel}</div>
  {/if}
  {#if session.status === 'host_offline'}
    <div class="mt-0.5 pl-4 text-xs text-amber-600 dark:text-amber-400">Host offline</div>
  {/if}
  {#if canDismiss}
    <div class="mt-1 flex justify-end">
      <button
        type="button"
        class="rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 pointer-coarse:border pointer-coarse:border-border pointer-coarse:px-3 pointer-coarse:py-1.5 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100"
        onclick={handleDismiss}
      >
        Dismiss
      </button>
    </div>
  {/if}
</a>
