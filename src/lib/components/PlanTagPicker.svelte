<script lang="ts">
  import { Combobox } from 'bits-ui';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import X from '@lucide/svelte/icons/x';
  import { Badge } from '#lib/components/ui/badge/index.js';

  let {
    id,
    allowedTags,
    selected = $bindable(),
  }: {
    id: string;
    allowedTags: string[];
    selected: string[];
  } = $props();

  let inputContainer = $state<HTMLDivElement | null>(null);
  let open = $state(false);
  let query = $state('');
  let options = $derived(
    allowedTags.filter((tag) => !selected.includes(tag) && tag.includes(query.trim().toLowerCase()))
  );

  function handleInput(event: Event & { currentTarget: HTMLInputElement }): void {
    query = event.currentTarget.value;
    open = true;
  }
</script>

{#if selected.length > 0}
  <div class="flex flex-wrap gap-2">
    {#each selected as tag (tag)}
      <Badge variant="secondary">
        {tag}
        <button
          type="button"
          class="rounded-full hover:text-destructive"
          aria-label="Remove tag {tag}"
          onclick={() => (selected = selected.filter((value) => value !== tag))}
        >
          <X class="size-3" />
        </button>
      </Badge>
    {/each}
  </div>
{/if}

<Combobox.Root
  type="multiple"
  bind:value={selected}
  bind:open
  inputValue={query}
  onValueChange={() => {
    query = '';
    open = false;
  }}
  onOpenChange={(open) => {
    if (!open) query = '';
  }}
  disabled={allowedTags.length === 0}
  loop
>
  <div class="relative" bind:this={inputContainer}>
    <Combobox.Input
      {id}
      autocomplete="off"
      aria-controls={open ? `${id}-options` : undefined}
      placeholder={allowedTags.length === 0 ? 'No tags allowed' : 'Search allowed tags'}
      class="h-9 w-full rounded-md border border-input bg-transparent px-3 pr-9 text-sm focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
      oninput={handleInput}
      onclick={() => (open = true)}
      onkeydown={(event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) event.preventDefault();
      }}
    >
      {#snippet child({ props })}
        <input {...props} value={query} />
      {/snippet}
    </Combobox.Input>
    <Combobox.Trigger
      type="button"
      aria-label="Show allowed tags"
      class="absolute inset-y-0 right-0 px-3 text-muted-foreground disabled:opacity-50"
    >
      <ChevronDown class="size-4" />
    </Combobox.Trigger>
  </div>
  <Combobox.Content
    id="{id}-options"
    customAnchor={inputContainer}
    sideOffset={4}
    class="z-10 max-h-60 w-[var(--bits-floating-anchor-width)] overflow-y-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-lg"
  >
    {#each options as tag (tag)}
      <Combobox.Item
        value={tag}
        label={tag}
        class="cursor-default rounded-sm px-2 py-1.5 text-sm data-highlighted:bg-accent data-highlighted:text-accent-foreground"
      >
        {tag}
      </Combobox.Item>
    {:else}
      <p role="status" class="px-2 py-1.5 text-sm text-muted-foreground">No matching tags</p>
    {/each}
  </Combobox.Content>
</Combobox.Root>
