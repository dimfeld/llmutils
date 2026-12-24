<script lang="ts">
  import Bot from '@lucide/svelte/icons/bot';
  import { page } from '$app/state';

  let current = $derived(page.route.id === '/overseer');
</script>

<!-- A small screen shows only the icon. The text stays the accessible name. -->
<a
  href="/overseer"
  class={['app-bar-button text-sm font-medium', current && 'bg-muted text-foreground']}
  aria-current={current ? 'page' : undefined}
  title="Overseer"
>
  <Bot class="size-4" aria-hidden="true" />
  <span class="max-md:sr-only">Overseer</span>
</a>
