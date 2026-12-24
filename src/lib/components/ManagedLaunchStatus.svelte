<script lang="ts">
  import { onMount } from 'svelte';

  import { getManagedLaunchStatus } from '#lib/remote/managed_launches.remote.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';

  import ManagedLaunchDetails from './ManagedLaunchDetails.svelte';

  let {
    requestId,
    class: className = '',
    onsession,
    optional = false,
  }: {
    requestId: string;
    class?: string;
    /** Called one time when the session of the launch is open. */
    onsession?: (connectionId: string) => void;
    /** The request ID is possibly not of a managed launch. Then show nothing. */
    optional?: boolean;
  } = $props();

  const sessionManager = useSessionManager();
  let statusQuery = $derived(getManagedLaunchStatus({ requestId }));
  let view = $derived(statusQuery.current);
  let connectionId = $derived(
    [...sessionManager.sessions.values()].find(
      (session) =>
        session.status === 'active' &&
        (session.sessionInfo.launchRequestId === requestId ||
          session.sessionInfo.projectChatId === requestId)
    )?.connectionId
  );
  let reported: string | null = null;

  $effect(() => {
    if (!connectionId || reported === requestId) return;
    reported = requestId;
    onsession?.(connectionId);
  });

  onMount(() =>
    sessionManager.onEvent?.((eventName) => {
      if (eventName === 'managed:updated') void statusQuery.refresh();
    })
  );
</script>

{#if view}
  <ManagedLaunchDetails {view} class={className} />
{:else if optional}
  <!-- Not a managed launch, or its status is not known yet. -->
{:else if statusQuery.error}
  <p role="alert" class={['text-red-700 dark:text-red-300', className]}>
    Could not read the launch status.
  </p>
{:else}
  <p role="status" class={['text-muted-foreground', className]}>The launch is in the queue…</p>
{/if}
