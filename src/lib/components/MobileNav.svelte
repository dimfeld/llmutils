<script lang="ts">
  import Activity from '@lucide/svelte/icons/activity';
  import Bot from '@lucide/svelte/icons/bot';
  import CalendarClock from '@lucide/svelte/icons/calendar-clock';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import GitPullRequest from '@lucide/svelte/icons/git-pull-request';
  import Inbox from '@lucide/svelte/icons/inbox';
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import MessagesSquare from '@lucide/svelte/icons/messages-square';
  import Repeat from '@lucide/svelte/icons/repeat';
  import Settings from '@lucide/svelte/icons/settings';
  import Shield from '@lucide/svelte/icons/shield';
  import SunMoon from '@lucide/svelte/icons/sun-moon';
  import Tags from '@lucide/svelte/icons/tags';
  import Zap from '@lucide/svelte/icons/zap';
  import { page } from '$app/state';
  import * as Sheet from '#lib/components/ui/sheet/index.js';
  import { findAgentUnread } from '#lib/stores/agent_unread.svelte.js';
  import { projectUrl } from '#lib/stores/project.svelte.js';
  import { splitMobileTabs } from '#lib/utils/tab_navigation.js';
  import type { ProjectKind } from '$tim/db/project.js';

  let {
    projectId,
    projectKind = null,
    agentEnabled = false,
    showSessionsAttentionDot = false,
    showInboxDot = false,
    themeLabel,
    onCycleTheme,
    onOpenInNewWindow,
  }: {
    projectId: string;
    projectKind?: ProjectKind | null;
    agentEnabled?: boolean;
    showSessionsAttentionDot?: boolean;
    showInboxDot?: boolean;
    themeLabel: string;
    onCycleTheme: () => void;
    onOpenInNewWindow: () => void;
  } = $props();

  const ICONS: Record<string, typeof Inbox> = {
    sessions: MessagesSquare,
    active: Zap,
    shepherd: Shield,
    triage: Tags,
    inbox: Inbox,
    plans: ListTodo,
    prs: GitPullRequest,
    activity: Activity,
    settings: Settings,
    corrections: Repeat,
    scheduled: CalendarClock,
    agent: Bot,
  };

  let moreOpen = $state(false);
  let tabs = $derived(splitMobileTabs(projectId, projectKind, agentEnabled));
  let currentSlug = $derived(page.url.pathname.split('/')[3]);
  let moreIsCurrent = $derived(tabs.more.some((tab) => tab.slug === currentSlug));

  // The all-projects view has no agent.
  let agentUnreadReport = $derived(
    projectId === 'all' ? undefined : findAgentUnread(Number(projectId))
  );
  let moreHasDot = $derived(tabs.more.some((tab) => hasDot(tab.slug)));

  function hasDot(slug: string): boolean {
    return (
      (slug === 'sessions' && showSessionsAttentionDot) ||
      (slug === 'inbox' && showInboxDot) ||
      (slug === 'agent' && !!agentUnreadReport)
    );
  }

  function tabUrl(slug: string): string {
    return slug === 'agent' && agentUnreadReport
      ? agentUnreadReport.href
      : projectUrl(projectId, slug);
  }
</script>

<nav
  aria-label="Main navigation"
  class="flex shrink-0 border-t border-border bg-background pb-[var(--safe-bottom)] md:hidden"
>
  {#each tabs.primary as tab (tab.slug)}
    {@const Icon = ICONS[tab.slug]}
    {@const current = tab.slug === currentSlug}
    <a
      href={tabUrl(tab.slug)}
      class={[
        'flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 text-[11px] font-medium',
        current ? 'text-foreground' : 'text-muted-foreground',
      ]}
      aria-current={current ? 'page' : undefined}
    >
      <span class={['relative rounded-full px-3.5 py-0.5', current && 'bg-muted']}>
        <Icon class="size-5" aria-hidden="true" />
        {#if hasDot(tab.slug)}
          <span class="absolute top-0 right-2 size-2 rounded-full bg-blue-500"></span>
        {/if}
      </span>
      <span class="max-w-full truncate">{tab.label}</span>
      {#if hasDot(tab.slug)}<span class="sr-only">(needs attention)</span>{/if}
    </a>
  {/each}

  <Sheet.Root bind:open={moreOpen}>
    <Sheet.Trigger
      class={[
        'flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 text-[11px] font-medium',
        moreIsCurrent ? 'text-foreground' : 'text-muted-foreground',
      ]}
    >
      <span class={['relative rounded-full px-3.5 py-0.5', moreIsCurrent && 'bg-muted']}>
        <Ellipsis class="size-5" aria-hidden="true" />
        {#if moreHasDot}
          <span class="absolute top-0 right-2 size-2 rounded-full bg-blue-500"></span>
        {/if}
      </span>
      <span>More</span>
      {#if moreHasDot}<span class="sr-only">(needs attention)</span>{/if}
    </Sheet.Trigger>
    <Sheet.Content
      side="bottom"
      class="gap-2 rounded-t-2xl p-3 pb-[calc(0.75rem+var(--safe-bottom))]"
    >
      <Sheet.Title class="px-2 pt-1 text-sm font-semibold">More</Sheet.Title>
      <div class="flex flex-col">
        {#each tabs.more as tab (tab.slug)}
          {@const Icon = ICONS[tab.slug]}
          <a
            href={tabUrl(tab.slug)}
            class={[
              'flex h-12 items-center gap-3 rounded-lg px-3 text-base',
              tab.slug === currentSlug && 'bg-muted font-medium',
            ]}
            aria-current={tab.slug === currentSlug ? 'page' : undefined}
            onclick={() => (moreOpen = false)}
          >
            <Icon class="size-5 text-muted-foreground" aria-hidden="true" />
            {tab.label}
            {#if hasDot(tab.slug)}
              <span class="size-2 rounded-full bg-blue-500" aria-hidden="true"></span>
              <span class="sr-only">(needs attention)</span>
            {/if}
          </a>
        {/each}
        <div class="my-2 border-t border-border"></div>
        <button
          type="button"
          class="flex h-12 items-center gap-3 rounded-lg px-3 text-base"
          onclick={onCycleTheme}
        >
          <SunMoon class="size-5 text-muted-foreground" aria-hidden="true" />
          Theme
          <span class="ml-auto text-sm text-muted-foreground">{themeLabel}</span>
        </button>
        <button
          type="button"
          class="flex h-12 items-center gap-3 rounded-lg px-3 text-base"
          onclick={() => {
            moreOpen = false;
            onOpenInNewWindow();
          }}
        >
          <ExternalLink class="size-5 text-muted-foreground" aria-hidden="true" />
          Open in a new window
        </button>
      </div>
    </Sheet.Content>
  </Sheet.Root>
</nav>
