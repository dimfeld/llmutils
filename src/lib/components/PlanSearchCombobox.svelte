<script lang="ts">
  import { untrack } from 'svelte';
  import { searchPlanPicker } from '#lib/remote/plan_picker.remote.js';
  import type { PlanPickerOption, PlanPickerRelation } from '#lib/server/plan_picker_queries.js';
  import { formatStatus } from './command_bar_utils.js';
  import { formatPlanPickerOption } from './plan_picker_utils.js';

  let {
    projectId,
    relation,
    currentPlanUuid = null,
    excludeUuids = [],
    id,
    autofocus = false,
    onselect,
    onclose,
  }: {
    projectId: number;
    relation: PlanPickerRelation;
    currentPlanUuid?: string | null;
    /** Plans that must not appear in the results, because they are already selected. */
    excludeUuids?: string[];
    /** ID of the input. The label must have the ID `{id}-label`. */
    id: string;
    autofocus?: boolean;
    onselect: (option: PlanPickerOption) => void;
    /** Called when the user leaves the search with Escape or by moving the focus. */
    onclose?: (reason: 'escape' | 'blur') => void;
  } = $props();

  let searchQuery = $state('');
  let debouncedQuery = $state('');
  let open = $state(false);
  let activeIndex = $state(-1);

  let trimmedQuery = $derived(searchQuery.trim());

  $effect(() => {
    const q = trimmedQuery;
    if (!q) {
      debouncedQuery = '';
      return;
    }
    const timer = setTimeout(() => {
      debouncedQuery = q;
    }, 200);
    return () => clearTimeout(timer);
  });

  let isDebouncing = $derived(debouncedQuery !== trimmedQuery);

  // An empty query returns the newest open plans as suggestions.
  let resource = $derived(
    open
      ? searchPlanPicker({
          projectId,
          query: debouncedQuery,
          relation,
          currentPlanUuid,
          limit: 10,
        })
      : null
  );
  let searching = $derived(isDebouncing || (resource?.loading ?? false));
  let options = $derived(
    searching || resource?.error
      ? []
      : (resource?.current ?? []).filter((option) => !excludeUuids.includes(option.uuid))
  );

  function focusOnMount(node: HTMLInputElement): void {
    if (untrack(() => autofocus)) node.focus();
  }

  function scrollWhenActive(active: boolean): (node: HTMLElement) => void {
    return (node) => {
      if (active) node.scrollIntoView({ block: 'nearest' });
    };
  }

  function handleInput(): void {
    open = true;
    // With a query, Enter selects the best match. Suggestions need an explicit choice.
    activeIndex = trimmedQuery ? 0 : -1;
  }

  function choose(option: PlanPickerOption): void {
    searchQuery = '';
    activeIndex = -1;
    open = false;
    onselect(option);
  }

  function handleBlur(): void {
    open = false;
    searchQuery = '';
    activeIndex = -1;
    onclose?.('blur');
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;

    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        if (!open) {
          open = true;
          return;
        }
        if (options.length === 0) return;
        if (event.key === 'ArrowDown') {
          activeIndex = (activeIndex + 1) % options.length;
        } else {
          activeIndex = activeIndex <= 0 ? options.length - 1 : activeIndex - 1;
        }
        return;
      }
      case 'Enter': {
        // Cmd/Ctrl+Enter submits the form.
        if (event.metaKey || event.ctrlKey) return;
        event.preventDefault();
        const option = open ? options[activeIndex] : undefined;
        if (option) choose(option);
        return;
      }
      case 'Escape': {
        if (!open && !onclose) return;
        event.preventDefault();
        open = false;
        searchQuery = '';
        activeIndex = -1;
        onclose?.('escape');
        return;
      }
    }
  }
</script>

<div class="relative">
  <input
    {@attach focusOnMount}
    {id}
    type="text"
    role="combobox"
    autocomplete="off"
    aria-autocomplete="list"
    aria-expanded={open}
    aria-controls="{id}-listbox"
    aria-labelledby="{id}-label"
    aria-activedescendant={open && options[activeIndex] ? `${id}-option-${activeIndex}` : undefined}
    placeholder="Search by plan number or title..."
    class="w-full rounded-md border border-border bg-background px-3 py-2 text-base text-foreground focus:border-blue-500 focus:ring-1 focus:ring-blue-500 focus:outline-none md:text-sm"
    bind:value={searchQuery}
    oninput={handleInput}
    onfocus={() => (open = true)}
    onclick={() => (open = true)}
    onblur={handleBlur}
    onkeydown={handleKeydown}
  />

  {#if open}
    <!-- Prevent the default mousedown so that the input keeps the focus. -->
    <div
      role="presentation"
      class="absolute z-10 mt-1 max-h-72 w-full overflow-y-auto rounded-md border border-border bg-background shadow-lg"
      onmousedown={(e) => e.preventDefault()}
    >
      {#if searching}
        <div role="status" class="px-3 py-2 text-sm text-muted-foreground">Searching...</div>
      {:else if resource?.error}
        <div role="alert" class="px-3 py-2 text-sm text-red-600 dark:text-red-400">
          Failed to search plans
        </div>
      {:else if options.length === 0}
        <div role="status" class="px-3 py-2 text-sm text-muted-foreground">No matching plans</div>
      {:else if !trimmedQuery}
        <div class="px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground">
          Recent open plans
        </div>
      {/if}
      <div id="{id}-listbox" role="listbox" aria-labelledby="{id}-label">
        {#each options as option, index (option.uuid)}
          <button
            type="button"
            role="option"
            id="{id}-option-{index}"
            tabindex="-1"
            aria-selected={index === activeIndex}
            class={[
              'flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent',
              index === activeIndex && 'bg-accent',
            ]}
            {@attach scrollWhenActive(index === activeIndex)}
            onclick={() => choose(option)}
          >
            <span class="min-w-0 flex-1 truncate" title={formatPlanPickerOption(option)}>
              {formatPlanPickerOption(option)}
            </span>
            {#if option.status}
              <span class="shrink-0 text-xs text-muted-foreground">
                {formatStatus(option.status)}
              </span>
            {/if}
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>
