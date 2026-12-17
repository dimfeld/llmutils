<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { onDestroy } from 'svelte';
  import SessionDetail from '$lib/components/SessionDetail.svelte';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';

  const sessionManager = useSessionManager();
  let connectionId = $derived(page.params.connectionId);
  let session = $derived(connectionId ? (sessionManager.sessions.get(connectionId) ?? null) : null);

  let listHref = $derived(`/projects/${page.params.projectId}/sessions`);

  // Sync selectedSessionId for any external consumers
  $effect(() => {
    sessionManager.selectSession(connectionId ?? null, page.params.projectId);
  });

  $effect(() => {
    if (session) {
      sessionManager.acknowledgeSessionAttention(session.connectionId);
    }
  });

  onDestroy(() => {
    sessionManager.selectSession(null);
  });

  // Navigate back to sessions list if this session is dismissed
  $effect(() => {
    if (connectionId && sessionManager.initialized && !sessionManager.sessions.has(connectionId)) {
      goto(listHref, { replaceState: true });
    }
  });
</script>

{#snippet message(text: string)}
  <div class="flex h-full flex-col items-center justify-center gap-3">
    <p class="text-muted-foreground">{text}</p>
    <!-- The navigation does not show on this page on a small screen. -->
    <a href={listHref} class="p-2 text-sm underline md:hidden">Back to Sessions</a>
  </div>
{/snippet}

{#if session}
  {#key session.connectionId}
    <SessionDetail {session} backHref={listHref} />
  {/key}
{:else if !sessionManager.initialized}
  {@render message('Loading...')}
{:else}
  {@render message('Session not found')}
{/if}
