<script lang="ts">
  import { onMount } from 'svelte';

  import type { AgentInstructionsDraft } from './agent_instructions_draft.svelte.js';

  /** The editor of the instructions of the user for an agent. It loads them when it shows. */
  let {
    draft,
    onLoad,
    onSave,
  }: {
    draft: AgentInstructionsDraft;
    /** Must reject when it fails. */
    onLoad: () => Promise<string>;
    /** Must reject when it fails. */
    onSave: (content: string) => Promise<void>;
  } = $props();

  const id = $props.id();

  onMount(() => void draft.load(onLoad));
</script>

<div class="flex min-w-0 flex-col gap-2 border-t border-border pt-2.5">
  <label for="{id}-text" class="font-medium">Instructions for the agent</label>
  {#if draft.loadError}
    <p role="alert" class="[overflow-wrap:anywhere] text-red-700 dark:text-red-400">
      The instructions did not load: {draft.loadError}
    </p>
    <button
      type="button"
      class="self-start rounded-md border border-border px-2 py-1 hover:bg-muted"
      onclick={() => void draft.load(onLoad)}
    >
      Retry
    </button>
  {:else if draft.savedText === null}
    <p class="text-muted-foreground">Loading the instructions…</p>
  {:else}
    <textarea
      id="{id}-text"
      class="min-h-40 w-full resize-y rounded-md border border-input bg-background px-2 py-1 text-sm"
      aria-describedby="{id}-hint"
      value={draft.text}
      oninput={(e) => draft.edit(e.currentTarget.value)}
    ></textarea>
    <p id="{id}-hint" class="text-xs text-muted-foreground">
      A change applies when the next agent process starts. A process that runs keeps its earlier
      instructions. A new conversation gets the change.
    </p>
    {#if draft.saveError}
      <p role="alert" class="[overflow-wrap:anywhere] text-red-700 dark:text-red-400">
        The instructions were not saved: {draft.saveError}
      </p>
    {/if}
    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        class="rounded-md border border-border px-2 py-1 hover:bg-muted disabled:opacity-50"
        disabled={draft.saving || !draft.unsaved}
        onclick={() => void draft.save(onSave)}
      >
        {draft.saving ? 'Saving…' : 'Save instructions'}
      </button>
      <span class="text-muted-foreground" aria-live="polite">
        {#if draft.unsaved}Unsaved changes{:else if draft.saved}Saved{/if}
      </span>
    </div>
  {/if}
</div>
