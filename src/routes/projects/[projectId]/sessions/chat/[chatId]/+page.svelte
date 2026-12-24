<script lang="ts">
  import { goto } from '$app/navigation';
  import ManagedLaunchStatus from '#lib/components/ManagedLaunchStatus.svelte';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import type { PageProps } from './$types';

  /**
   * A stable link to a trunk chat. The connection ID of a chat is not known when the chat starts, but
   * its chat ID is. This page waits for the session, and then opens it.
   */
  let { params }: PageProps = $props();

  const sessionManager = useSessionManager();
  let connectionId = $derived(
    [...sessionManager.sessions.values()].find(
      (session) => session.sessionInfo.projectChatId === params.chatId
    )?.connectionId
  );

  // An effect, because the session can appear after the navigation.
  $effect(() => {
    if (connectionId) {
      void goto(`/projects/${params.projectId}/sessions/${encodeURIComponent(connectionId)}`, {
        replace: true,
      });
    }
  });
</script>

<div class="flex h-full flex-1 flex-col items-center justify-center gap-3 p-4">
  <p role="status" class="text-sm text-muted-foreground">
    This chat is not in the session list. A new chat opens here when it is ready. An old chat
    possibly ended, and is then no longer available.
  </p>
  <ManagedLaunchStatus requestId={params.chatId} optional class="text-sm" />
</div>
