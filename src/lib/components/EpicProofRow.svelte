<script lang="ts">
  import { startProof } from '$lib/remote/plan_actions.remote.js';
  import {
    EPIC_PROOF_REASON_LABELS,
    getEpicProofHints,
    type EpicReadyForProof,
  } from '$lib/utils/epic_proof.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';

  let {
    epic,
    projectId,
    projectName,
    selected = false,
    activeSessionId = null,
  }: {
    epic: EpicReadyForProof;
    projectId: string;
    projectName?: string;
    selected?: boolean;
    /** The active session of the epic. tim cannot start a proof run at the same time. */
    activeSessionId?: string | null;
  } = $props();

  let starting = $state(false);
  let started = $state(false);
  let errorMessage = $state<string | null>(null);

  let planHref = $derived(`/projects/${projectId}/active/plan/${epic.planUuid}`);
  let hints = $derived(getEpicProofHints(epic));

  // The session list shows the state after the session connects. Without a session, let the user
  // try again.
  $effect(() => {
    if (!started) return;
    const timer = setTimeout(() => (started = false), 30_000);
    return () => clearTimeout(timer);
  });

  async function generateProof(): Promise<void> {
    starting = true;
    errorMessage = null;
    try {
      await startProof({ planUuid: epic.planUuid });
      started = true;
    } catch (err) {
      errorMessage = extractRemoteErrorMessage(err);
    } finally {
      starting = false;
    }
  }
</script>

<div
  class={[
    'flex w-full flex-col rounded-md px-3 py-2 transition-colors hover:bg-gray-50 dark:hover:bg-gray-800',
    selected && 'bg-gray-100 dark:bg-gray-800',
  ]}
>
  <div class="flex w-full items-center gap-2">
    <a href={planHref} class="flex min-w-0 flex-1 items-center gap-2" data-sveltekit-preload-data>
      <span class="shrink-0 text-xs font-medium text-muted-foreground">#{epic.planId}</span>
      <span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
        {epic.title ?? 'Untitled'}
      </span>
    </a>
    {#if activeSessionId}
      <a
        class="shrink-0 text-xs text-blue-600 hover:underline dark:text-blue-400"
        href="/projects/{projectId}/sessions/{activeSessionId}">View session</a
      >
    {:else if started}
      <span class="shrink-0 text-xs text-green-600 dark:text-green-400" role="status">Started</span>
    {:else}
      <button
        type="button"
        class="shrink-0 rounded bg-blue-600 px-2 py-0.5 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-700 dark:hover:bg-blue-600"
        disabled={starting}
        onclick={() => void generateProof()}
      >
        {starting ? 'Starting...' : 'Generate Proof'}
      </button>
    {/if}
  </div>
  <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
    <span class={epic.reason === 'failed' ? 'text-red-700 dark:text-red-300' : ''}>
      {EPIC_PROOF_REASON_LABELS[epic.reason]}
    </span>
    <span>{epic.planCount} {epic.planCount === 1 ? 'plan' : 'plans'} reviewed</span>
    {#each hints as hint (hint)}
      <span class="text-amber-700 dark:text-amber-400">{hint}</span>
    {/each}
    {#if projectName}
      <span class="truncate">{projectName}</span>
    {/if}
  </div>
  {#if errorMessage}
    <p class="mt-0.5 text-xs text-red-700 dark:text-red-300" role="alert">{errorMessage}</p>
  {/if}
</div>
