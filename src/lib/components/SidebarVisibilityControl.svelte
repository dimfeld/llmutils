<script lang="ts">
  import type { ProjectSidebarVisibility } from '$lib/server/db_queries.js';

  let {
    value,
    onchange,
    disabled = false,
    label,
  }: {
    value: ProjectSidebarVisibility;
    onchange: (value: ProjectSidebarVisibility) => void;
    disabled?: boolean;
    /** Accessible name of the control group. */
    label: string;
  } = $props();

  const options: Array<{ value: ProjectSidebarVisibility; label: string; title: string }> = [
    {
      value: 'auto',
      label: 'Automatic',
      title: 'Show the project when it has at least one plan',
    },
    { value: 'show', label: 'Always show', title: 'Always show the project in the sidebar' },
    { value: 'hide', label: 'Always hide', title: 'Never show the project in the sidebar' },
  ];
</script>

<div
  role="radiogroup"
  aria-label={label}
  class="inline-flex shrink-0 overflow-hidden rounded-md border border-border"
>
  {#each options as option (option.value)}
    <button
      type="button"
      role="radio"
      aria-checked={value === option.value}
      title={option.title}
      {disabled}
      class="border-r border-border px-2.5 py-1 text-xs font-medium last:border-r-0 disabled:opacity-50 {value ===
      option.value
        ? 'bg-primary text-primary-foreground'
        : 'bg-background text-muted-foreground hover:bg-muted hover:text-foreground'}"
      onclick={() => {
        if (value !== option.value) onchange(option.value);
      }}
    >
      {option.label}
    </button>
  {/each}
</div>
