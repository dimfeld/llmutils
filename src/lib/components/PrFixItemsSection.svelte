<script lang="ts">
  import { onMount } from 'svelte';
  import PrFixItemText from './PrFixItemText.svelte';
  import { getPrFixItems } from '$lib/remote/pr_decisions.remote.js';
  import type { PrFixItemSummary } from '$lib/server/pr_decisions.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { isPrFixSessionChange } from '$lib/utils/pr_fix_events.js';
  import { hasRelevantPrUpdate } from '$lib/utils/pr_update_events.js';

  let {
    prUrl,
    headBranch,
  }: {
    prUrl: string;
    headBranch: string | null;
  } = $props();

  interface ItemGroup {
    label: string;
    outcome: string;
    badgeClass: string;
    items: PrFixItemSummary[];
  }

  const FIXED = 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300';
  const OPEN = 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300';
  const CLOSED = 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300';

  const sessionManager = useSessionManager();

  let items = $derived(await getPrFixItems({ prUrl }));
  let groups = $derived<ItemGroup[]>(
    items
      ? [
          {
            label: 'Fixes that changed behavior',
            outcome: 'Fixed',
            badgeClass: FIXED,
            items: items.behaviorFixes,
          },
          {
            label: 'Open decisions',
            outcome: 'Needs decision',
            badgeClass: OPEN,
            items: items.openDecisions,
          },
          {
            label: 'Other fixes',
            outcome: 'Fixed',
            badgeClass: FIXED,
            items: items.otherFixes,
          },
          { label: 'Declined', outcome: 'Declined', badgeClass: CLOSED, items: items.declined },
          {
            label: 'Duplicates',
            outcome: 'Duplicate',
            badgeClass: CLOSED,
            items: items.duplicates,
          },
          {
            label: 'Resolved on GitHub without a decision in tim',
            outcome: 'Resolved',
            badgeClass: CLOSED,
            items: items.closedDecisions,
          },
        ].filter((group) => group.items.length > 0)
      : []
  );
  let count = $derived(groups.reduce((total, group) => total + group.items.length, 0));

  onMount(() =>
    sessionManager.onEvent((eventName, event) => {
      if (
        isPrFixSessionChange(eventName, event) ||
        (eventName === 'pr:updated' && hasRelevantPrUpdate(event, [prUrl]))
      ) {
        void getPrFixItems({ prUrl }).refresh();
      }
    })
  );
</script>

{#if count > 0}
  <details open>
    <summary
      class="cursor-pointer text-xs font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
    >
      Review items handled by tim ({count})
    </summary>
    <div class="mt-1.5 space-y-3 pl-2">
      {#each groups as group (group.label)}
        <section aria-label={group.label}>
          <h4 class="mb-1 text-xs font-medium text-muted-foreground">
            {group.label} ({group.items.length})
          </h4>
          <ul class="divide-y divide-border rounded-md border border-border">
            {#each group.items as item (item.id)}
              <li class="px-3 py-2">
                <PrFixItemText {item} showOptions={group.outcome === 'Needs decision'}>
                  {#snippet source()}
                    <span
                      class="order-first rounded-full px-2 py-0.5 text-[11px] font-medium {group.badgeClass}"
                    >
                      {group.outcome}
                    </span>
                    {#if item.fixBranch !== headBranch}
                      <span class="font-mono">on {item.fixBranch}</span>
                    {/if}
                  {/snippet}
                </PrFixItemText>
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    </div>
  </details>
{/if}
