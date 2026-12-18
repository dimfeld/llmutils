<script lang="ts">
  import { tick } from 'svelte';
  import Pencil from '@lucide/svelte/icons/pencil';
  import X from '@lucide/svelte/icons/x';
  import type { PlanPickerOption, PlanPickerRelation } from '$lib/server/plan_picker_queries.js';
  import { formatPlanPickerOption } from './plan_picker_utils.js';
  import PlanSearchCombobox from './PlanSearchCombobox.svelte';

  let {
    projectId,
    relation,
    currentPlanUuid = null,
    selected = $bindable<PlanPickerOption | null>(null),
    label,
    suggestions = [],
    id,
  }: {
    projectId: number;
    relation: PlanPickerRelation;
    currentPlanUuid?: string | null;
    selected: PlanPickerOption | null;
    label: string;
    /** Plans that the user can select with one click. */
    suggestions?: PlanPickerOption[];
    id: string;
  } = $props();

  /** True while the user searches for a replacement. The current selection stays until then. */
  let changing = $state(false);
  let changeButton = $state<HTMLButtonElement | null>(null);

  let visibleSuggestions = $derived(
    suggestions.filter((suggestion) => suggestion.uuid !== selected?.uuid)
  );

  async function focusChangeButton(): Promise<void> {
    await tick();
    changeButton?.focus();
  }

  function selectOption(option: PlanPickerOption): void {
    selected = option;
    changing = false;
    void focusChangeButton();
  }

  function handleClose(reason: 'escape' | 'blur'): void {
    if (!changing) return;
    changing = false;
    if (reason === 'escape') void focusChangeButton();
  }
</script>

<div class="space-y-1.5">
  <span id="{id}-label" class="text-sm font-medium text-foreground">{label}</span>

  {#if selected && !changing}
    <div
      role="group"
      aria-labelledby="{id}-label"
      class="flex items-stretch rounded-md border border-border bg-background text-sm"
    >
      <button
        bind:this={changeButton}
        type="button"
        class="flex min-w-0 flex-1 items-center gap-2 rounded-l-md px-3 py-2 text-left hover:bg-accent"
        aria-label="Change {label}, {formatPlanPickerOption(selected)}"
        title={formatPlanPickerOption(selected)}
        onclick={() => (changing = true)}
      >
        <span class="min-w-0 flex-1 truncate">{formatPlanPickerOption(selected)}</span>
        <span class="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
          <Pencil class="size-3" />
          Change
        </span>
      </button>
      <button
        type="button"
        class="flex w-9 shrink-0 items-center justify-center rounded-r-md border-l border-border text-muted-foreground hover:bg-accent hover:text-foreground"
        aria-label="Clear {label}"
        title="Clear {label}"
        onclick={() => (selected = null)}
      >
        <X class="size-4" />
      </button>
    </div>
  {:else}
    <PlanSearchCombobox
      {projectId}
      {relation}
      {currentPlanUuid}
      {id}
      excludeUuids={selected ? [selected.uuid] : []}
      autofocus={changing}
      onselect={selectOption}
      onclose={handleClose}
    />
  {/if}

  {#if visibleSuggestions.length > 0}
    <div class="flex flex-wrap items-center gap-1.5">
      {#each visibleSuggestions as suggestion (suggestion.uuid)}
        <button
          type="button"
          class="max-w-full truncate rounded-md border border-dashed border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          title={formatPlanPickerOption(suggestion)}
          onclick={() => selectOption(suggestion)}
        >
          Use {formatPlanPickerOption(suggestion)}
        </button>
      {/each}
    </div>
  {/if}
</div>
