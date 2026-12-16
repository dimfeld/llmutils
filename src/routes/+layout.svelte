<script lang="ts">
  import SessionWindows from '$lib/components/SessionWindows.svelte';
  import { setSessionWindows } from '$lib/stores/session_windows.svelte.js';
  import { onMount } from 'svelte';
  import './layout.css';
  import TabNav from '$lib/components/TabNav.svelte';
  import { page } from '$app/state';
  import type { Snippet } from 'svelte';
  import { goto } from '$app/navigation';
  import { setSessionManager } from '$lib/stores/session_state.svelte.js';
  import { setUIState } from '$lib/stores/ui_state.svelte.js';
  import { initSessionNotifications } from '$lib/stores/session_notifications.js';
  import { initBoardflowNotifications } from '$lib/stores/boardflow_notifications.js';
  import { requestNotificationPermission } from '$lib/utils/browser_notifications.js';
  import { clearAppBadge, setAppBadge } from '$lib/utils/pwa_badge.js';
  import { handleGlobalShortcuts } from '$lib/utils/keyboard_shortcuts.js';
  import { registerMermaidDiagramElement } from '$lib/utils/mermaid_diagram.js';
  import {
    resolveTabSlugForIndex,
    resolvePreservedTabForProjectSwitch,
  } from '$lib/utils/tab_navigation.js';
  import { getSidebarOrderedProjects, projectUrl } from '$lib/stores/project.svelte.js';
  import { registerDismissedSessionCleanup } from '$lib/stores/ui_state_cleanup.js';
  import CommandBar from '$lib/components/CommandBar.svelte';
  import InboxIndicator from '$lib/components/InboxIndicator.svelte';
  import { getBoardflowInboxDot } from '$lib/remote/boardflow_inbox.remote.js';
  import RateLimitIndicator from '$lib/components/RateLimitIndicator.svelte';
  import TrunkChatButton from '$lib/components/TrunkChatButton.svelte';
  import SyncIndicator from '$lib/components/SyncIndicator.svelte';
  import { ModeWatcher, setMode, userPrefersMode } from 'mode-watcher';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Sun from '@lucide/svelte/icons/sun';
  import Moon from '@lucide/svelte/icons/moon';
  import Monitor from '@lucide/svelte/icons/monitor';
  import * as Tooltip from '$lib/components/ui/tooltip/index.js';
  import { Toaster } from '$lib/components/ui/sonner/index.js';
  import type { LayoutData } from './$types';

  let { data, children }: { data: LayoutData; children: Snippet } = $props();
  const sessionManager = setSessionManager();
  const uiState = setUIState();
  setSessionWindows();

  // Clean up UI state when a session is dismissed
  const removeEventListener = registerDismissedSessionCleanup(sessionManager, uiState);

  // Use the route param as source of truth; fall back to cookie-based lastProjectId
  let projectId = $derived(page.params.projectId ?? data.lastProjectId);

  let commandBarOpen = $state(false);
  let commandBarAllProjects = $state(false);

  // Keep session store in sync with project context
  $effect(() => {
    sessionManager.setCurrentProjectId(projectId);
  });

  $effect(() => {
    sessionManager.setProjects(data.projects, data.currentUsername);
  });

  let showSessionsAttentionDot = $derived.by(() => {
    const currentProjectId = projectId === 'all' ? null : Number(projectId);

    for (const session of sessionManager.sessions.values()) {
      if (currentProjectId !== null && session.projectId !== currentProjectId) {
        continue;
      }

      if (sessionManager.hasSessionAttention(session)) {
        return true;
      }
    }

    return false;
  });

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
      focusSearch() {
        const input = document.querySelector<HTMLElement>('[data-search-input]');
        if (input) {
          input.focus();
        }
        return !!input;
      },
      navigateTab(tabIndex: number) {
        const slug = resolveTabSlugForIndex(projectId, tabIndex);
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
        // Mirror ProjectSidebar: only projects shown in the sidebar, featured first then unfeatured
        // Settings tab isn't valid for other projects, fall back to sessions
        const currentTab = page.url.pathname.split('/')[3] ?? 'sessions';
        const tab = resolvePreservedTabForProjectSwitch(currentTab);
        // Ctrl+Shift+1 = all projects, Ctrl+Shift+2..9 = projects in sidebar order
        if (projectIndex === 1) {
          void goto(projectUrl('all', tab));
          return true;
        } else {
          const project = getSidebarOrderedProjects(data.projects)[projectIndex - 2];
          if (project) {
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

  function openCurrentUrlInNewWindow() {
    window.open(page.url.href, '_blank', 'noopener,noreferrer')?.focus();
  }

  onMount(() => {
    registerMermaidDiagramElement();

    requestNotificationPermission().catch((e) =>
      console.warn('Failed to request notification permission:', e)
    );

    let removeControllerChangeListener: (() => void) | undefined;
    if ('serviceWorker' in navigator) {
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker
        .register('/service-worker.js')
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
    const cleanupNotifications = initSessionNotifications(sessionManager, (url) => goto(url));
    return () => {
      unsubscribeInbox();
      clearInterval(boardflowDotInterval);
      removeControllerChangeListener?.();
      removeEventListener();
      cleanupBoardflowNotifications();
      cleanupNotifications();
      clearAppBadge();
      sessionManager.disconnect();
    };
  });
</script>

<ModeWatcher defaultMode="system" themeColors={{ dark: '#0c0a09', light: '#1f2937' }} />

<svelte:window onkeydown={handleShortcuts} />
<svelte:head><link rel="icon" href="/favicon.png" /></svelte:head>

<Tooltip.Provider delayDuration={500}>
  <div class="flex h-dvh min-h-dvh flex-col bg-background">
    <a
      href="#main-content"
      class="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-background focus:p-2 focus:text-foreground"
    >
      Skip to main content
    </a>
    <header
      class="flex flex-wrap items-center gap-x-2 gap-y-1 bg-gray-800 px-3 py-2 md:flex-nowrap md:px-4 dark:bg-gray-900"
    >
      <a href="/" class="text-lg font-semibold text-white" title="Home"> tim </a>
      <!-- On small screens the tabs wrap onto their own full-width, scrollable row. -->
      <div
        class="order-last -mx-3 w-[calc(100%+1.5rem)] [scrollbar-width:none] overflow-x-auto px-3 md:order-none md:mx-0 md:ml-auto md:w-auto md:px-0"
      >
        <TabNav {projectId} {showSessionsAttentionDot} {showInboxDot} />
      </div>
      <div class="ml-auto flex items-center gap-2 md:ml-0">
        <TrunkChatButton {projectId} />
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <button
                {...props}
                type="button"
                class="rounded-md p-1.5 text-gray-300 transition-colors hover:bg-white/10 hover:text-white"
                onclick={openCurrentUrlInNewWindow}
                aria-label="Open current page in new window"
              >
                <ExternalLink class="size-4" />
              </button>
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Content sideOffset={8}>Open current page in new window</Tooltip.Content>
        </Tooltip.Root>
        <InboxIndicator />
        <SyncIndicator />
        <RateLimitIndicator />
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <button
                {...props}
                type="button"
                class="rounded-md p-1.5 text-gray-300 transition-colors hover:bg-white/10 hover:text-white"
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
          <Tooltip.Content sideOffset={8}>
            {userPrefersMode.current === 'system'
              ? 'Toggle theme (current: System)'
              : userPrefersMode.current === 'dark'
                ? 'Toggle theme (current: Dark)'
                : 'Toggle theme (current: Light)'}
          </Tooltip.Content>
        </Tooltip.Root>
      </div>
    </header>

    <main class="flex min-h-0 flex-1 overflow-hidden">
      {@render children()}
    </main>

    <CommandBar bind:open={commandBarOpen} {projectId} allProjects={commandBarAllProjects} />
    <SessionWindows />
    <Toaster />
  </div>
</Tooltip.Provider>
