<script lang="ts">
  import { Label } from '$lib/components/ui/label/index.js';

  /** A list in a proposal editor, with its error. An empty choice means that there is no value. */
  let {
    name,
    label,
    value,
    options,
    emptyLabel,
    unknownLabel = (id) => id,
    disabled,
    fieldError = null,
    onedit,
  }: {
    /** The name of the field in the payload. */
    name: string;
    label: string;
    value: string | undefined;
    options: ReadonlyArray<{ id: string; label: string }>;
    emptyLabel: string;
    /** The text for a value that is not in the options. It stays until the user changes it. */
    unknownLabel?: (id: string) => string;
    disabled: boolean;
    fieldError?: { field?: string; message: string } | null;
    onedit: (value: string | undefined) => void;
  } = $props();

  const uid = $props.id();
  let error = $derived(fieldError?.field === name ? fieldError.message : null);
</script>

<div class="flex min-w-0 flex-col gap-1">
  <Label for={uid}>{label}</Label>
  <select
    id={uid}
    class="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground"
    {disabled}
    aria-invalid={error !== null}
    aria-describedby="{uid}-error"
    bind:value={() => value ?? '', (id) => onedit(id || undefined)}
  >
    <option value="">{emptyLabel}</option>
    {#if value && !options.some(({ id }) => id === value)}
      <option {value}>{unknownLabel(value)}</option>
    {/if}
    {#each options as option (option.id)}
      <option value={option.id}>{option.label}</option>
    {/each}
  </select>
  {#if error}
    <p id="{uid}-error" role="alert" class="text-xs text-red-700 dark:text-red-400">{error}</p>
  {/if}
</div>
