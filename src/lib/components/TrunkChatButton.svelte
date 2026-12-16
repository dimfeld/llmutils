<script lang="ts">
  import { getTrunkChatOptions } from '$lib/remote/trunk_chat_actions.remote.js';
  import SessionChatButton from './SessionChatButton.svelte';

  let { projectId }: { projectId: string } = $props();

  // Use .current (skip await) so that a failed query does not remove the whole header.
  let options = $derived(
    /^\d+$/.test(projectId) ? getTrunkChatOptions({ projectId: Number(projectId) }).current : null
  );
</script>

<!--
  The app bar stays when the project changes. The key drops a chat that is still starting, so that
  its session does not open in the new project.
-->
{#key projectId}
  {#if options?.available}
    <!-- The app bar is dark in both themes. -->
    <div class="dark">
      <SessionChatButton
        target={{ projectId, trunkChat: true }}
        chatExecutorOptions={options.chatExecutorOptions}
        chatPrompts={options.chatPrompts}
        label="Trunk Chat"
        buttonClass="text-gray-300 hover:text-white"
      />
    </div>
  {/if}
{/key}
