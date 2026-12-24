<script lang="ts">
  import { onMount } from 'svelte';
  import { getChatLaunchOptions } from '#lib/remote/chat_launch.remote.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { shouldOpenTrunkChat } from '#lib/utils/keyboard_shortcuts.js';
  import SessionChatButton from './SessionChatButton.svelte';

  let { projectId }: { projectId: string } = $props();

  let numericProjectId = $derived(/^\d+$/.test(projectId) ? Number(projectId) : undefined);
  // The dialog blocks a start on an offline host, so each opening reads the host states again.
  // Use .current (skip await) so that a failed query does not remove the whole header.
  let optionsQuery = $derived(getChatLaunchOptions({ projectId: numericProjectId }));
  let options = $derived(optionsQuery.current);
  let chatButton = $state<SessionChatButton>();

  const sessionManager = useSessionManager();

  // A host or a project location changed. New launch data keeps what the user typed and selected.
  onMount(() =>
    sessionManager.onEvent((eventName) => {
      if (eventName === 'host:updated') void optionsQuery.refresh();
    })
  );

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (!chatButton || !shouldOpenTrunkChat(event)) return;
    event.preventDefault();
    chatButton.openDialog();
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<!--
  The app bar stays when the project changes. The key drops a chat that is still starting, so that
  its session does not open in the new project.
-->
{#key projectId}
  {#if options}
    <SessionChatButton
      bind:this={chatButton}
      target={{ projectId, newChat: true }}
      launch={{
        hosts: options.hosts,
        policy: options.policy,
        providers: options.providers,
        preselected: options.preselected,
        project: options.project,
        hasProject: numericProjectId !== undefined,
      }}
      onopen={() => void optionsQuery.refresh()}
      chatExecutorOptions={options.chatExecutorOptions}
      chatPrompts={options.chatPrompts}
      label="New Chat"
      buttonTitle="Start a chat on a host (Alt/Option+T)"
      buttonClass="text-muted-foreground hover:text-foreground"
    />
  {/if}
{/key}
