<script lang="ts">
  import { Button } from '$lib/components/ui/button/index.js';
  import type { getBoardflowLists } from '$lib/remote/scheduled_tasks.remote.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';

  /** Tells the user why the lists of projects and people are not available. */
  let { lists }: { lists: ReturnType<typeof getBoardflowLists> } = $props();
</script>

{#if lists.error}
  <div
    role="alert"
    class="flex flex-wrap items-center gap-2 text-xs text-red-700 dark:text-red-400"
  >
    Could not load the projects and people: {extractRemoteErrorMessage(lists.error)}
    <!-- The query keeps the error. -->
    <Button variant="outline" size="xs" onclick={() => void lists.refresh().catch(() => {})}>
      Load again
    </Button>
  </div>
{:else if !lists.current}
  <p class="text-xs text-muted-foreground">Loading the projects and people...</p>
{:else if lists.current.status === 'no_credentials'}
  <p class="text-xs text-amber-700 dark:text-amber-400">
    Boardflow has no credentials, so you cannot apply this proposal now.
  </p>
{/if}
