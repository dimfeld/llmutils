<script lang="ts">
  import { untrack } from 'svelte';
  import { beforeNavigate } from '$app/navigation';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { Switch } from '#lib/components/ui/switch/index.js';
  import { Textarea } from '#lib/components/ui/textarea/index.js';
  import type { PlanPickerOption } from '#lib/server/plan_picker_queries.js';
  import {
    normalizePlanMetadataFormPayload,
    parsePlanMetadataTags,
  } from './plan_metadata_form_utils.js';
  import PlanTagPicker from './PlanTagPicker.svelte';
  import PlanPicker from './PlanPicker.svelte';
  import PlanPickerMulti from './PlanPickerMulti.svelte';
  import type { PlanHostChoice } from '#lib/server/plan_host_options.js';

  export interface PlanMetadataFormValue {
    title: string;
    goal: string;
    note: string;
    details: string;
    priority: string;
    status: string;
    simple: boolean;
    tags: string[];
    parentUuid: string | null;
    basePlanUuid: string | null;
    dependencyUuids: string[];
    hostId: string | null;
  }

  export interface PlanMetadataFormInitialValue {
    title?: string;
    goal?: string;
    note?: string;
    details?: string;
    priority?: string;
    status?: string;
    hostId?: string | null;
    simple?: boolean;
    tags?: string[];
    parent?: PlanPickerOption | null;
    basePlan?: PlanPickerOption | null;
    dependencies?: PlanPickerOption[];
  }

  const STATUSES = [
    { value: 'pending', label: 'Pending' },
    { value: 'queued', label: 'Queued' },
    { value: 'in_progress', label: 'In Progress' },
    { value: 'needs_attention', label: 'Needs Attention' },
    { value: 'needs_review', label: 'Needs Review' },
    { value: 'review_deferred', label: 'Review deferred' },
    { value: 'reviewed', label: 'Reviewed' },
    { value: 'done', label: 'Done' },
    { value: 'cancelled', label: 'Cancelled' },
    { value: 'deferred', label: 'Deferred' },
  ];

  const PRIORITIES = [
    { value: 'urgent', label: 'Urgent' },
    { value: 'high', label: 'High' },
    { value: 'medium', label: 'Medium' },
    { value: 'low', label: 'Low' },
    { value: 'maybe', label: 'Maybe' },
  ];

  function sortedValues(values: string[]): string[] {
    return [...values].toSorted();
  }

  function formComparable(value: PlanMetadataFormValue): string {
    return JSON.stringify({
      ...value,
      tags: sortedValues(value.tags),
      dependencyUuids: sortedValues(value.dependencyUuids),
    });
  }

  let {
    projectId,
    mode,
    initialValue = {},
    hostChoices = [],
    allowedTags,
    submitLabel = 'Create',
    submitting = false,
    error = null,
    currentPlanUuid = null,
    cancelHref = undefined,
    onsubmit,
  }: {
    projectId: number;
    mode: 'create' | 'edit';
    initialValue?: PlanMetadataFormInitialValue;
    hostChoices?: PlanHostChoice[];
    allowedTags?: string[];
    submitLabel?: string;
    submitting?: boolean;
    error?: string | null;
    currentPlanUuid?: string | null;
    cancelHref?: string;
    onsubmit: (value: PlanMetadataFormValue) => void;
  } = $props();

  let title = $state(untrack(() => initialValue.title ?? ''));
  let goal = $state(untrack(() => initialValue.goal ?? ''));
  let note = $state(untrack(() => initialValue.note ?? ''));
  let details = $state(untrack(() => initialValue.details ?? ''));
  let priority = $state(untrack(() => initialValue.priority ?? 'medium'));
  let status = $state(untrack(() => initialValue.status ?? 'pending'));
  let hostId = $state(untrack(() => initialValue.hostId ?? ''));
  let simple = $state(untrack(() => initialValue.simple ?? false));
  let tagsInput = $state(untrack(() => (initialValue.tags ?? []).join(', ')));
  let selectedTags = $state(untrack(() => [...new Set(initialValue.tags ?? [])]));
  let tags = $derived(allowedTags === undefined ? parsePlanMetadataTags(tagsInput) : selectedTags);
  let parentPlan = $state<PlanPickerOption | null>(untrack(() => initialValue.parent ?? null));
  let basePlan = $state<PlanPickerOption | null>(untrack(() => initialValue.basePlan ?? null));
  let dependencies = $state<PlanPickerOption[]>(untrack(() => initialValue.dependencies ?? []));
  let titleTouched = $state(false);
  let formElement: HTMLFormElement;

  let initialComparable = untrack(() =>
    formComparable(
      normalizePlanMetadataFormPayload({
        title: initialValue.title ?? '',
        goal: initialValue.goal ?? '',
        note: initialValue.note ?? '',
        details: initialValue.details ?? '',
        priority: initialValue.priority ?? 'medium',
        status: initialValue.status ?? 'pending',
        hostId: initialValue.hostId ?? '',
        simple: initialValue.simple ?? false,
        tags,
        parentPlan: initialValue.parent ?? null,
        basePlan: initialValue.basePlan ?? null,
        dependencies: initialValue.dependencies ?? [],
      })
    )
  );
  let currentComparable = $derived(
    formComparable(
      normalizePlanMetadataFormPayload({
        title,
        goal,
        note,
        details,
        priority,
        status,
        hostId,
        simple,
        tags,
        parentPlan,
        basePlan,
        dependencies,
      })
    )
  );
  let hasChanges = $derived(currentComparable !== initialComparable);
  let titleMissing = $derived(title.trim().length === 0);
  // The server makes a title for a new plan from its goal and details.
  let canGenerateTitle = $derived(
    mode === 'create' && (goal.trim().length > 0 || details.trim().length > 0)
  );
  let titleInvalid = $derived(titleMissing && !canGenerateTitle);
  let canSubmit = $derived(!titleInvalid && !submitting && (mode === 'create' || hasChanges));
  let submitHint = $derived.by(() => {
    if (submitting) return null;
    if (titleInvalid)
      return mode === 'create' ? 'Enter a title, a goal, or details' : 'Enter a title';
    if (titleMissing) return 'A title will be generated';
    if (mode === 'edit') return hasChanges ? 'Unsaved changes' : 'No changes';
    return null;
  });
  let effectiveCancelHref = $derived(
    cancelHref ??
      (mode === 'edit' && currentPlanUuid
        ? `/projects/${projectId}/plans/${currentPlanUuid}`
        : `/projects/${projectId}/plans`)
  );

  // The page navigates after a successful save while `submitting` is still true.
  beforeNavigate((navigation) => {
    if (submitting || !hasChanges) return;
    // For 'leave' navigations, cancel() makes the browser show its own dialog.
    if (navigation.type === 'leave' || !confirm('Discard your unsaved changes?')) {
      navigation.cancel();
    }
  });

  function focusTitleOnCreate(node: HTMLElement): void {
    if (untrack(() => mode) === 'create') node.querySelector('input')?.focus();
  }

  function handleSubmit() {
    if (!canSubmit) return;

    const value: PlanMetadataFormValue = normalizePlanMetadataFormPayload({
      title,
      goal,
      note,
      details,
      priority,
      status,
      hostId,
      simple,
      tags,
      parentPlan,
      basePlan,
      dependencies,
    });

    onsubmit(value);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (!formElement?.contains(event.target as Node)) return;
    if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return;

    event.preventDefault();
    handleSubmit();
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#snippet selectField(
  id: string,
  label: string,
  options: { value: string; label: string }[],
  getValue: () => string,
  setValue: (value: string) => void
)}
  <div class="space-y-2">
    <Label for={id} class="text-sm font-medium text-foreground">{label}</Label>
    <select
      {id}
      class="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-blue-500 focus:ring-1 focus:ring-blue-500 focus:outline-none"
      bind:value={getValue, setValue}
    >
      {#each options as option (option.value)}
        <option value={option.value}>{option.label}</option>
      {/each}
    </select>
  </div>
{/snippet}

<form
  class="space-y-4"
  bind:this={formElement}
  onsubmit={(e) => {
    e.preventDefault();
    handleSubmit();
  }}
>
  <!-- The actions stay visible while a long form scrolls. It must stay below the sidebar button (z-20) and above the picker lists (z-10). -->
  <div
    class="sticky top-0 z-[15] -mx-6 flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-background px-6 py-3"
  >
    <Button type="submit" disabled={!canSubmit} title="{submitLabel} (Cmd/Ctrl+Enter)">
      {submitting ? `${submitLabel}...` : submitLabel}
    </Button>
    <Button variant="ghost" href={effectiveCancelHref}>Cancel</Button>
    {#if submitHint}
      <span class="text-sm text-muted-foreground">{submitHint}</span>
    {/if}
    {#if error}
      <p role="alert" class="w-full text-sm text-red-600 dark:text-red-400">{error}</p>
    {/if}
  </div>

  <!-- Title & Goal -->
  <div class="space-y-4 rounded-lg border border-border p-4">
    <div class="space-y-2" {@attach focusTitleOnCreate}>
      <Label for="plan-title" class="text-sm font-medium text-foreground">Title</Label>
      <Input
        id="plan-title"
        placeholder="Plan title"
        required={mode === 'edit'}
        bind:value={title}
        onblur={() => (titleTouched = true)}
        aria-invalid={titleInvalid && (titleTouched || mode === 'edit') ? 'true' : undefined}
      />
    </div>
    <div class="space-y-2">
      <Label for="plan-goal" class="text-sm font-medium text-foreground">Goal</Label>
      <!-- A textarea, because goals can have more than one line. -->
      <Textarea
        id="plan-goal"
        class="min-h-9"
        rows={1}
        placeholder="What should this plan accomplish?"
        bind:value={goal}
      />
    </div>
  </div>

  <!-- Priority, Status, Simple & Tags -->
  <div class="grid grid-cols-1 gap-4 rounded-lg border border-border p-4 sm:grid-cols-3">
    {@render selectField(
      'plan-priority',
      'Priority',
      PRIORITIES,
      () => priority,
      (value) => (priority = value)
    )}
    {@render selectField(
      'plan-status',
      'Status',
      mode === 'create' ? STATUSES.filter((s) => s.value !== 'queued') : STATUSES,
      () => status,
      (value) => (status = value)
    )}
    <!-- The full box is the label, so a click anywhere in it toggles the switch. -->
    <label
      for="plan-simple"
      class={[
        'flex cursor-pointer items-center gap-3 self-end rounded-md border px-3 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent',
        simple ? 'border-primary bg-accent/50' : 'border-border',
      ]}
    >
      <Switch id="plan-simple" bind:checked={simple} />
      Simple Plan
    </label>
    <div class="space-y-2 sm:col-span-3">
      <Label for="plan-tags" class="text-sm font-medium text-foreground">Tags</Label>
      {#if allowedTags !== undefined}
        <PlanTagPicker id="plan-tags" {allowedTags} bind:selected={selectedTags} />
      {:else}
        <Input id="plan-tags" placeholder="e.g. frontend, bugfix, urgent" bind:value={tagsInput} />
      {/if}
    </div>
  </div>

  <div class="space-y-2 rounded-lg border border-border p-4">
    <Label for="plan-host" class="text-sm font-medium text-foreground">Development host</Label>
    <select
      id="plan-host"
      class="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-blue-500 focus:ring-1 focus:ring-blue-500 focus:outline-none"
      bind:value={hostId}
    >
      <option value="">Use project default</option>
      {#each hostChoices as choice (choice.hostId)}
        <option value={choice.hostId} disabled={!choice.selectable && hostId !== choice.hostId}>
          {choice.name} ({choice.hostId}){choice.reason ? ` — ${choice.reason}` : ''}
        </option>
      {/each}
    </select>
    <p class="text-xs text-muted-foreground">
      Automatic work uses this host. If it cannot run, the plan stays queued. Clear the selection to
      use the project default.
    </p>
  </div>

  <!-- Relationships -->
  <div class="space-y-4 rounded-lg border border-border p-4">
    <PlanPicker
      {projectId}
      relation="basePlan"
      {currentPlanUuid}
      bind:selected={basePlan}
      suggestions={dependencies}
      label="Base Plan"
      id="plan-base"
    />

    <PlanPicker
      {projectId}
      relation="parent"
      {currentPlanUuid}
      bind:selected={parentPlan}
      label="Parent Plan"
      id="plan-parent"
    />

    <PlanPickerMulti
      {projectId}
      relation="dependency"
      {currentPlanUuid}
      bind:selected={dependencies}
      label="Dependencies"
      id="plan-dependencies"
    />
  </div>

  <!-- Details & Note -->
  <div class="space-y-4 rounded-lg border border-border p-4">
    <div class="space-y-2">
      <Label for="plan-details" class="text-sm font-medium text-foreground">Details</Label>
      <Textarea
        id="plan-details"
        class="max-h-[70dvh] min-h-48 md:max-h-none"
        placeholder="Additional context, requirements, or notes (Markdown supported)"
        bind:value={details}
      />
    </div>
    <div class="space-y-2">
      <Label for="plan-note" class="text-sm font-medium text-foreground">Note</Label>
      <Textarea id="plan-note" placeholder="Internal note (Markdown supported)" bind:value={note} />
    </div>
  </div>
</form>
