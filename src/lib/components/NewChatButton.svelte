<script lang="ts">
  import { getChatLaunchOptions } from '$lib/remote/chat_launch.remote.js';
  import { shouldOpenTrunkChat } from '$lib/utils/keyboard_shortcuts.js';
  import SessionChatButton from './SessionChatButton.svelte';

  let { projectId }: { projectId: string } = $props();

  let numericProjectId = $derived(/^\d+$/.test(projectId) ? Number(projectId) : undefined);
  // Use .current (skip await) so that a failed query does not remove the whole header.
  let options = $derived(getChatLaunchOptions({ projectId: numericProjectId }).current);
  let chatButton = $state<SessionChatButton>();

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
      launch={{ hosts: options.hosts, hasProject: numericProjectId !== undefined }}
      chatExecutorOptions={options.chatExecutorOptions}
      chatPrompts={options.chatPrompts}
      label="New Chat"
      buttonTitle="Start a chat on a host (Alt/Option+T)"
      buttonClass="text-muted-foreground hover:text-foreground"
    />
  {/if}
{/key}
