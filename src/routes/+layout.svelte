<script lang="ts">
  import { setBoardflowProjects } from '#lib/utils/pr_review_context.js';
  import SessionWindows from '#lib/components/SessionWindows.svelte';
  import { setSessionWindows } from '#lib/stores/session_windows.svelte.js';
  import { onMount } from 'svelte';
  import './layout.css';
  import TabNav from '#lib/components/TabNav.svelte';
  import MobileNav from '#lib/components/MobileNav.svelte';
  import MobileProjectSwitcher from '#lib/components/MobileProjectSwitcher.svelte';
  import { page } from '$app/state';
  import { agentSubtabHref } from '#lib/utils/agent_list.js';
  import type { Snippet } from 'svelte';
  import { goto } from '$app/navigation';
  import { setSessionManager } from '#lib/stores/session_state.svelte.js';
  import { setUIState } from '#lib/stores/ui_state.svelte.js';
  import { initSessionNotifications } from '#lib/stores/session_notifications.js';
  import {
    initAgentNotifications,
    isTurnReportedByAgent,
  } from '#lib/stores/agent_notifications.js';
  import { getAgentUnread } from '#lib/remote/agent_conversations.remote.js';
  import { initBoardflowNotifications } from '#lib/stores/boardflow_notifications.js';
  import { requestNotificationPermission } from '#lib/utils/browser_notifications.js';
  import { clearAppBadge, setAppBadge } from '#lib/utils/pwa_badge.js';
  import { handleGlobalShortcuts } from '#lib/utils/keyboard_shortcuts.js';
  import { trackOnScreenKeyboard } from '#lib/utils/on_screen_keyboard.js';
  import { registerMermaidDiagramElement } from '#lib/utils/mermaid_diagram.js';
  import {
    resolveTabSlugForIndex,
    resolvePreservedTabForProjectSwitch,
  } from '#lib/utils/tab_navigation.js';
  import { getSidebarOrderedProjects, projectUrl } from '#lib/stores/project.svelte.js';
  import { registerDismissedSessionCleanup } from '#lib/stores/ui_state_cleanup.js';
  import CommandBar from '#lib/components/CommandBar.svelte';
  import InboxIndicator from '#lib/components/InboxIndicator.svelte';
  import { getBoardflowInboxDot } from '#lib/remote/boardflow_inbox.remote.js';
  import RateLimitIndicator from '#lib/components/RateLimitIndicator.svelte';
  import OverseerLink from '#lib/components/OverseerLink.svelte';
  import { findAgentUnread } from '#lib/stores/agent_unread.svelte.js';
  import NewChatButton from '#lib/components/NewChatButton.svelte';
  import { ModeWatcher, setMode, userPrefersMode } from 'mode-watcher';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Search from '@lucide/svelte/icons/search';
  import Sun from '@lucide/svelte/icons/sun';
  import Moon from '@lucide/svelte/icons/moon';
  import Monitor from '@lucide/svelte/icons/monitor';
  import * as Tooltip from '#lib/components/ui/tooltip/index.js';
  import { Toaster } from '#lib/components/ui/sonner/index.js';
  import type { LayoutData } from './$types';

  let { data, children }: { data: LayoutData; children: Snippet } = $props();
  setBoardflowProjects(() => data.boardflowProjects);
  const sessionManager = setSessionManager();
  const uiState = setUIState();
  setSessionWindows();

  // Clean up UI state when a session is dismissed
  const removeEventListener = registerDismissedSessionCleanup(sessionManager, uiState);

  // Use the route param as source of truth; fall back to cookie-based lastProjectId. The New
  // Project and Overseer pages belong to no project, so they use the all-projects view.
  let projectId = $derived(
    page.route.id === '/projects/new' || page.route.id === '/overseer'
      ? 'all'
      : (page.params.projectId ?? data.lastProjectId)
  );

  // The kind of the current project decides its tabs. The all-projects view has none.
  let projectKind = $derived(
    projectId === 'all'
      ? null
      : (data.projects.find((project) => String(project.id) === projectId)?.kind ?? null)
  );

  let agentEnabled = $derived(
    data.projects.find((project) => String(project.id) === projectId)?.agentEnabled ?? false
  );

  // A session uses the full height of a small screen. Its header has a link back to the list.
  let fullScreenOnMobile = $derived(
    page.route.id === '/projects/[projectId]/sessions/[connectionId]'
  );

  let commandBarOpen = $state(false);
  let commandBarAllProjects = $state(false);

  // Keep session store in sync with project context
  $effect(() => {
    sessionManager.setCurrentProjectId(projectId);
  });

  $effect(() => {
    sessionManager.setProjects(data.projects);
  });

  let showSessionsAttentionDot = $derived(
    sessionManager.hasVisibleSessionAttention(projectId === 'all' ? null : Number(projectId))
  );

  // A dot on the Inbox tab when the Boardflow inbox has items that the user did not see.
  let boardflowDotQuery = $derived(
    getBoardflowInboxDot({
      projectId: projectId && /^(\d+|all)$/.test(projectId) ? projectId : 'all',
    })
  );
  let showInboxDot = $derived(boardflowDotQuery.current?.hasNew ?? false);

  function refreshBoardflowDot(): void {
    boardflowDotQuery.refresh().catch(() => {
      // Keep the last value. The next refresh tries again.
    });
  }

  $effect(() => {
    if (sessionManager.needsAttention) {
      setAppBadge();
    } else {
      clearAppBadge();
    }
  });

  function handleShortcuts(event: KeyboardEvent) {
    handleGlobalShortcuts(event, {
      navigateSessions() {
        void goto(projectUrl(projectId, 'sessions'));
      },
      navigateAgents() {
        void goto(projectUrl(projectId, 'sessions/agents'));
      },
      navigateOverseer() {
        void goto(findAgentUnread(null)?.href ?? '/overseer');
      },
      ...(agentEnabled && projectId !== 'all'
        ? {
            navigateProjectAgent() {
              void goto(agentSubtabHref(projectId, projectId, findAgentUnread(Number(projectId))));
            },
          }
        : {}),
      focusSearch() {
        const input = document.querySelector<HTMLElement>('[data-search-input]');
        if (input) {
          input.focus();
        }
        return !!input;
      },
      navigateTab(tabIndex: number) {
        const slug = resolveTabSlugForIndex(projectId, tabIndex, projectKind, agentEnabled);
        if (slug) {
          void goto(projectUrl(projectId, slug));
          return true;
        }
        return false;
      },
      openCommandBar(allProjects: boolean) {
        commandBarAllProjects = allProjects || projectId === 'all';
        commandBarOpen = true;
      },
      navigateProject(projectIndex: number) {
        // Mirror ProjectSidebar: only projects shown in the sidebar, featured first then unfeatured.
        // A tab that the target project does not have falls back to sessions.
        const currentTab = page.url.pathname.split('/')[3] ?? 'sessions';
        // Ctrl+Shift+1 = all projects, Ctrl+Shift+2..9 = projects in sidebar order
        if (projectIndex === 1) {
          void goto(projectUrl('all', resolvePreservedTabForProjectSwitch(currentTab)));
          return true;
        } else {
          const project = getSidebarOrderedProjects(data.projects)[projectIndex - 2];
          if (project) {
            const tab = resolvePreservedTabForProjectSwitch(currentTab, project.kind);
            void goto(projectUrl(String(project.id), tab));
            return true;
          }
        }
        return false;
      },
    });
  }

  function cycleMode() {
    const current = userPrefersMode.current;
    if (current === 'light') {
      setMode('dark');
    } else if (current === 'dark') {
      setMode('system');
    } else {
      setMode('light');
    }
  }

  let themeLabel = $derived(
    userPrefersMode.current === 'system'
      ? 'System'
      : userPrefersMode.current === 'dark'
        ? 'Dark'
        : 'Light'
  );

  function openCommandBar(): void {
    commandBarAllProjects = projectId === 'all';
    commandBarOpen = true;
  }

  function openCurrentUrlInNewWindow() {
    window.open(page.url.href, '_blank', 'noopener,noreferrer')?.focus();
  }

  onMount(() => {
    registerMermaidDiagramElement();
    const stopTrackingKeyboard = trackOnScreenKeyboard();

    requestNotificationPermission().catch((e) =>
      console.warn('Failed to request notification permission:', e)
    );

    let removeControllerChangeListener: (() => void) | undefined;
    if ('serviceWorker' in navigator) {
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker
        .register('/service-worker.js', { type: 'module' })
        .catch((err) => console.warn('Service worker registration failed:', err));
      const onControllerChange = () => {
        if (hadController) location.reload();
      };
      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
      removeControllerChangeListener = () =>
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
    }

    sessionManager.connect();
    const unsubscribeInbox = sessionManager.onEvent((eventName) => {
      if (eventName === 'inbox:updated') {
        refreshBoardflowDot();
      }
    });
    const boardflowDotInterval = setInterval(refreshBoardflowDot, 60_000);
    const cleanupBoardflowNotifications = initBoardflowNotifications(sessionManager, (url) =>
      goto(url)
    );
    const cleanupNotifications = initSessionNotifications(
      sessionManager,
      (url) => goto(url),
      isTurnReportedByAgent
    );
    const cleanupAgentNotifications = initAgentNotifications(
      sessionManager,
      async () => {
        const unread = getAgentUnread();
        await unread.refresh();
        return await unread;
      },
      (url) => goto(url)
    );
    return () => {
      stopTrackingKeyboard();
      unsubscribeInbox();
      clearInterval(boardflowDotInterval);
      removeControllerChangeListener?.();
      removeEventListener();
      cleanupBoardflowNotifications();
      cleanupNotifications();
      cleanupAgentNotifications();
      clearAppBadge();
      sessionManager.disconnect();
    };
  });
</script>

<ModeWatcher defaultMode="system" themeColors={{ dark: '#09090b', light: '#ffffff' }} />

<svelte:window onkeydown={handleShortcuts} />
<svelte:head><link rel="icon" href="/favicon.png" /></svelte:head>

<Tooltip.Provider delayDuration={500}>
  <div
    class="flex h-[var(--app-height,100dvh)] flex-col bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]"
  >
    <a
      href="#main-content"
      class="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-background focus:p-2 focus:text-foreground"
    >
      Skip to main content
    </a>
    <header
      class={[
        'flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background px-2 md:px-3',
        fullScreenOnMobile && 'max-md:hidden',
      ]}
    >
      <a
        href="/"
        class="px-1 text-lg font-semibold tracking-tight text-foreground max-md:hidden"
        title="Home">tim</a
      >
      <MobileProjectSwitcher projects={data.projects} selectedProjectId={projectId} />
      <div class="min-w-0 flex-1 [scrollbar-width:none] overflow-x-auto max-md:hidden">
        <TabNav
          {projectId}
          {projectKind}
          {agentEnabled}
          {showSessionsAttentionDot}
          {showInboxDot}
        />
      </div>
      <div class="ml-auto flex shrink-0 items-center gap-1">
        <OverseerLink />
        <NewChatButton {projectId} />
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <button
                {...props}
                type="button"
                class="app-bar-button"
                onclick={openCommandBar}
                aria-label="Search"
              >
                <Search class="size-4" />
              </button>
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Content sideOffset={8}>Search (Cmd/Ctrl+K)</Tooltip.Content>
        </Tooltip.Root>
        <InboxIndicator />
        <RateLimitIndicator />
        <!-- On small screens these two are in the More menu of the bottom bar. -->
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <button
                {...props}
                type="button"
                class="app-bar-button max-md:hidden"
                onclick={openCurrentUrlInNewWindow}
                aria-label="Open current page in new window"
              >
                <ExternalLink class="size-4" />
              </button>
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Content sideOffset={8}>Open current page in new window</Tooltip.Content>
        </Tooltip.Root>
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <button
                {...props}
                type="button"
                class="app-bar-button max-md:hidden"
                onclick={cycleMode}
                aria-label="Toggle dark mode"
              >
                {#if userPrefersMode.current === 'dark'}
                  <Moon class="size-4" />
                {:else if userPrefersMode.current === 'light'}
                  <Sun class="size-4" />
                {:else}
                  <Monitor class="size-4" />
                {/if}
              </button>
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Content sideOffset={8}>Toggle theme (current: {themeLabel})</Tooltip.Content>
        </Tooltip.Root>
      </div>
    </header>

    <main class="flex min-h-0 flex-1 overflow-hidden">
      {@render children()}
    </main>

    <CommandBar bind:open={commandBarOpen} {projectId} allProjects={commandBarAllProjects} />
    <SessionWindows />
    {#if !fullScreenOnMobile}
      <MobileNav
        {projectId}
        {projectKind}
        {agentEnabled}
        {showSessionsAttentionDot}
        {showInboxDot}
        {themeLabel}
        onCycleTheme={cycleMode}
        onOpenInNewWindow={openCurrentUrlInNewWindow}
      />
    {/if}
    <!-- The bottom of a small screen has the message box and the navigation. -->
    <Toaster mobileOffset={{ bottom: 'calc(5rem + var(--safe-bottom))' }} />
  </div>
</Tooltip.Provider>
