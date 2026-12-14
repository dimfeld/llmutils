<script lang="ts">
  import Zap from '@lucide/svelte/icons/zap';
  import { formatRelativeTime } from '$lib/utils/time.js';

  let {
    enabledAt,
    mergeMethod = null,
    compact = false,
  }: { enabledAt: string; mergeMethod?: string | null; compact?: boolean } = $props();

  const METHOD_LABELS: Record<string, string> = {
    MERGE: 'merge commit',
    SQUASH: 'squash',
    REBASE: 'rebase',
  };

  let title = $derived(
    `Auto-merge turned on ${formatRelativeTime(enabledAt)}${
      mergeMethod && METHOD_LABELS[mergeMethod] ? ` (${METHOD_LABELS[mergeMethod]})` : ''
    }. GitHub merges the PR when it meets the merge requirements.`
  );
</script>

<span
  class="inline-flex shrink-0 items-center gap-1 rounded-full bg-blue-100 font-medium text-blue-800 dark:bg-blue-900/30 dark:text-blue-300 {compact
    ? 'px-1.5 py-0.5 text-[10px]'
    : 'px-1.5 py-0.5 text-xs leading-none'}"
  {title}
>
  {#if !compact}
    <Zap class="size-3" aria-hidden="true" />
  {/if}
  Auto-merge
</span>
