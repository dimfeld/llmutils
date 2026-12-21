<script lang="ts">
  let { count }: { count: number } = $props();
</script>

{#if count > 0}
  <span
    class="inline-flex shrink-0 items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-xs leading-none font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
  >
    {count}
    {count === 1 ? 'open follow-up' : 'open follow-ups'}
  </span>
{/if}
