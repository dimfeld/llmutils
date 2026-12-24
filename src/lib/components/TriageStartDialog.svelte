<script lang="ts">
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Textarea } from '#lib/components/ui/textarea/index.js';
  import Loader2Icon from '@lucide/svelte/icons/loader-2';
  import { createActionPage } from '#lib/stores/action_page.svelte.js';
  import ActionHostControl from './ActionHostControl.svelte';
  import { getTriageItemDetail, prepareTriageItemWork } from '#lib/remote/triage_bot.remote.js';
  import { startAgent, startGenerate } from '#lib/remote/plan_actions.remote.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import type { TriageCandidateSummary, TriageItemDetail } from '#lib/remote/triage_bot.remote.js';

  let {
    projectId,
    item,
    onclose,
    onstarted,
  }: {
    projectId: number;
    /** The item to start. The dialog is open while this is set. */
    item: Pick<TriageCandidateSummary, 'source' | 'itemKey' | 'title' | 'url'> | null;
    onclose: () => void;
    onstarted: (planUuid: string) => void;
  } = $props();

  // The plan does not exist until the start, so the host state is that of the project.
  const { host, launch } = createActionPage(() => (item ? { projectId } : null), {
    providerActions: 'Generate and Run Agent',
  });

  let detail = $state.raw<TriageItemDetail | null>(null);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let title = $state('');
  let content = $state('');
  let additionalContext = $state('');
  let mode = $state<'simple' | 'regular'>('regular');
  let starting = $state(false);
  let startError = $state<string | null>(null);
  let loadedFor: string | null = null;

  // Load the item each time the dialog opens for a different item.
  $effect(() => {
    const current = item;
    const key = current ? `${current.source}:${current.itemKey}` : null;
    if (key === loadedFor) return;
    loadedFor = key;
    if (!current) return;
    void load(current);
  });

  async function load(current: NonNullable<typeof item>): Promise<void> {
    detail = null;
    loadError = null;
    startError = null;
    title = current.title;
    content = '';
    additionalContext = '';
    mode = 'regular';
    loading = true;
    try {
      const result = await getTriageItemDetail({
        projectId,
        source: current.source,
        itemKey: current.itemKey,
      });
      if (loadedFor !== `${current.source}:${current.itemKey}`) return;
      detail = result;
      title = result.title;
      content = result.content;
      mode = result.simple ? 'simple' : 'regular';
    } catch (err) {
      loadError = extractRemoteErrorMessage(err);
    } finally {
      loading = false;
    }
  }

  let regularSkipsGenerate = $derived(detail?.planned === true);

  async function handleStart(): Promise<void> {
    if (!item || !detail || starting) return;
    starting = true;
    startError = null;
    try {
      const prepared = await prepareTriageItemWork({
        projectId,
        source: item.source,
        itemKey: item.itemKey,
        title,
        content,
        additionalContext: additionalContext.trim() || undefined,
        simple: mode === 'simple',
      });
      const args = { planUuid: prepared.planUuid, ...host.providerRequest };
      const result =
        prepared.nextStep === 'generate'
          ? await launch.run('Generate', () => startGenerate(args))
          : await launch.run('Agent', () => startAgent(args));
      if (!result || result.status === 'unknown') {
        startError = launch.errorMessage;
        return;
      }
      onstarted(prepared.planUuid);
    } catch (err) {
      startError = extractRemoteErrorMessage(err);
    } finally {
      starting = false;
    }
  }

  const sourceLabels = {
    tim: 'tim plan',
    github: 'GitHub issue',
    linear: 'Linear issue',
    boardflow: 'Boardflow issue',
  };
</script>

<Dialog.Root
  open={item !== null}
  onOpenChange={(next) => {
    if (!next && !starting) onclose();
  }}
>
  <Dialog.Content class="max-h-[90vh] gap-3 overflow-y-auto sm:max-w-3xl">
    <Dialog.Header>
      <Dialog.Title>Start work</Dialog.Title>
      <Dialog.Description>
        {#if item}
          {sourceLabels[item.source]}
          {#if item.url}
            · <a
              class="text-sky-700 hover:underline dark:text-sky-400"
              href={item.url}
              target="_blank"
              rel="noreferrer">{item.url}</a
            >
          {/if}
        {/if}
      </Dialog.Description>
    </Dialog.Header>

    {#if loading}
      <div class="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2Icon class="size-4 animate-spin" /> Loading...
      </div>
    {:else if loadError}
      <p class="text-sm text-red-700 dark:text-red-400">{loadError}</p>
    {:else if detail}
      <label class="flex flex-col gap-1 text-sm">
        <span class="font-medium">Title</span>
        <input
          class="rounded-md border border-border bg-background px-2 py-1 text-sm"
          bind:value={title}
        />
      </label>

      <label class="flex flex-col gap-1 text-sm">
        <span class="font-medium">Content</span>
        <span class="text-xs text-muted-foreground">
          This text becomes the plan details. Change it as necessary.
        </span>
        <Textarea class="min-h-48 font-mono text-xs" bind:value={content} />
      </label>

      <label class="flex flex-col gap-1 text-sm">
        <span class="font-medium">Additional context</span>
        <span class="text-xs text-muted-foreground">
          Optional. Added to the plan under "Additional context".
        </span>
        <Textarea class="min-h-20 text-sm" bind:value={additionalContext} />
      </label>

      <fieldset class="flex flex-col gap-1 text-sm">
        <legend class="mb-1 font-medium">Mode</legend>
        <label class="flex items-start gap-2">
          <input type="radio" name="triage-mode" value="regular" bind:group={mode} class="mt-1" />
          <span>
            <span class="font-medium">Regular</span>
            <span class="block text-xs text-muted-foreground">
              {regularSkipsGenerate
                ? 'The plan is already planned, so the agent starts directly.'
                : 'Run generate first to plan the work.'}
            </span>
          </span>
        </label>
        <label class="flex items-start gap-2">
          <input type="radio" name="triage-mode" value="simple" bind:group={mode} class="mt-1" />
          <span>
            <span class="font-medium">Simple</span>
            <span class="block text-xs text-muted-foreground">
              Skip generate. The agent starts directly.
            </span>
          </span>
        </label>
      </fieldset>

      <ActionHostControl {host} />

      {#if startError}
        <p class="text-sm text-red-700 dark:text-red-400">{startError}</p>
      {/if}

      <div class="flex justify-end gap-2">
        <button
          type="button"
          class="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-gray-100 dark:hover:bg-gray-800"
          disabled={starting}
          onclick={onclose}
        >
          Cancel
        </button>
        <button
          type="button"
          class="flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          disabled={starting || !title.trim() || host.problem !== null}
          onclick={handleStart}
        >
          {#if starting}<Loader2Icon class="size-4 animate-spin" />{/if}
          {item?.source === 'tim' ? 'Start' : 'Import and start'}
          {mode === 'simple' || regularSkipsGenerate ? 'agent' : 'generate'}
        </button>
      </div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
