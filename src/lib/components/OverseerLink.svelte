<script lang="ts">
  import Bot from '@lucide/svelte/icons/bot';
  import { page } from '$app/state';
  import { findAgentUnread } from '#lib/stores/agent_unread.svelte.js';

  let current = $derived(page.route.id === '/overseer');
  let unread = $derived(findAgentUnread(null));
</script>

<!-- A small screen shows only the icon. The text stays the accessible name. -->
<a
  href={unread?.href ?? '/overseer'}
  class={['app-bar-button relative text-sm font-medium', current && 'bg-muted text-foreground']}
  aria-current={current ? 'page' : undefined}
  title={unread ? 'Overseer (unread report, Alt+Shift+O)' : 'Overseer (Alt+Shift+O)'}
>
  <Bot class="size-4" aria-hidden="true" />
  <span class="max-md:sr-only">Overseer</span>
  {#if unread}
    <span class="absolute top-1 right-1 size-2 rounded-full bg-blue-500" aria-hidden="true"></span>
    <span class="sr-only">(unread report)</span>
  {/if}
</a>
