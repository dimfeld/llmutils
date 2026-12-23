<script lang="ts">
  import X from '@lucide/svelte/icons/x';
  import type { PlanPickerOption, PlanPickerRelation } from '#lib/server/plan_picker_queries.js';
  import { formatPlanPickerOption } from './plan_picker_utils.js';
  import PlanSearchCombobox from './PlanSearchCombobox.svelte';

  let {
    projectId,
    relation,
    currentPlanUuid = null,
    selected = $bindable<PlanPickerOption[]>([]),
    label,
    id,
  }: {
    projectId: number;
    relation: PlanPickerRelation;
    currentPlanUuid?: string | null;
    selected: PlanPickerOption[];
    label: string;
    id: string;
  } = $props();

  function addOption(option: PlanPickerOption): void {
    if (!selected.some((item) => item.uuid === option.uuid)) {
      selected = [...selected, option];
    }
  }

  function removeOption(uuid: string): void {
    selected = selected.filter((item) => item.uuid !== uuid);
  }

  function formatRemoveLabel(option: PlanPickerOption): string {
    return option.planId == null ? formatPlanPickerOption(option) : `#${option.planId}`;
  }
</script>

<div class="space-y-1.5">
  <label id="{id}-label" for={id} class="text-sm font-medium text-foreground">{label}</label>

  {#if selected.length > 0}
    <div class="flex flex-wrap gap-1.5">
      {#each selected as item (item.uuid)}
        <span
          class="inline-flex max-w-full items-center rounded-md border border-border bg-accent/50 pl-2 text-xs"
        >
          <span class="min-w-0 truncate" title={formatPlanPickerOption(item)}>
            {formatPlanPickerOption(item)}
          </span>
          <button
            type="button"
            class="flex size-7 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
            aria-label="Remove dependency {formatRemoveLabel(item)}"
            onclick={() => removeOption(item.uuid)}
          >
            <X class="size-3.5" />
          </button>
        </span>
      {/each}
    </div>
  {/if}

  <PlanSearchCombobox
    {projectId}
    {relation}
    {currentPlanUuid}
    {id}
    excludeUuids={selected.map((item) => item.uuid)}
    onselect={addOption}
  />
</div>
