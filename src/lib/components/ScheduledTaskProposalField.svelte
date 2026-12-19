<script lang="ts">
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { Textarea } from '$lib/components/ui/textarea/index.js';

  /** A text field of a proposal editor, with its error. */
  let {
    name,
    label,
    value,
    multiline = false,
    disabled,
    fieldError = null,
    onedit,
  }: {
    /** The name of the field in the payload. */
    name: string;
    label: string;
    value: string;
    multiline?: boolean;
    disabled: boolean;
    fieldError?: { field?: string; message: string } | null;
    onedit: (value: string) => void;
  } = $props();

  const uid = $props.id();
  let error = $derived(fieldError?.field === name ? fieldError.message : null);
</script>

<div class="flex flex-col gap-1">
  <Label for={uid}>{label}</Label>
  {#if multiline}
    <Textarea
      id={uid}
      class="max-h-96"
      {disabled}
      aria-invalid={error !== null}
      aria-describedby="{uid}-error"
      bind:value={() => value, onedit}
    />
  {:else}
    <Input
      id={uid}
      {disabled}
      aria-invalid={error !== null}
      aria-describedby="{uid}-error"
      bind:value={() => value, onedit}
    />
  {/if}
  {#if error}
    <p id="{uid}-error" role="alert" class="text-xs text-red-700 dark:text-red-400">{error}</p>
  {/if}
</div>
