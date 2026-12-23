<script lang="ts">
  import { untrack } from 'svelte';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { Textarea } from '$lib/components/ui/textarea/index.js';
  import {
    createScheduledTask,
    previewSchedule,
    updateScheduledTask,
    type ScheduledTaskErrorBody,
    type ScheduledTaskFormSettings,
    type ScheduledTaskSummary,
  } from '$lib/remote/scheduled_tasks.remote.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { formatTimeInZone } from '$lib/utils/scheduled_task_display.js';
  import type { ResultCommandMode } from '$tim/db/scheduled_task.js';
  import {
    DEFAULT_SCHEDULED_TASK_EXECUTOR,
    getDefaultModel,
    SCHEDULED_TASK_EXECUTORS,
  } from '$tim/scheduled_tasks/executors.js';
  import {
    getProposalTypeDefinition,
    PROPOSAL_TYPES,
    type ProposalType,
  } from '$tim/scheduled_tasks/proposals.js';

  type Field = keyof ScheduledTaskFormSettings;

  let {
    projectId,
    scheduledTask,
    hasBoardflow,
    onsaved,
    oncancel,
  }: {
    projectId: number;
    /** Null makes a new scheduled task. The form reads the values only when it opens. */
    scheduledTask: ScheduledTaskSummary | null;
    /** Boardflow has credentials. */
    hasBoardflow: boolean;
    onsaved: () => void;
    oncancel: () => void;
  } = $props();

  const QUICK_SCHEDULES = [
    { label: 'Each day at 9:00', cron: '0 9 * * *' },
    { label: 'Each weekday at 9:00', cron: '0 9 * * 1-5' },
    { label: 'Each week, Monday at 9:00', cron: '0 9 * * 1' },
  ];
  const RESULT_COMMAND_MODE_LABELS: Record<ResultCommandMode, string> = {
    automatic: 'Automatically after a valid result',
    manual: 'Only when I select a button',
  };
  // The list of the browser does not have UTC.
  const TIME_ZONES = [
    'UTC',
    ...Intl.supportedValuesOf('timeZone').filter((zone) => zone !== 'UTC'),
  ];
  const SELECT_CLASS =
    'w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground';

  const uid = $props.id();
  // The page polls. The form keeps its own values, so that a poll does not replace them.
  const initial = untrack(() => scheduledTask);
  let name = $state(initial?.name ?? '');
  let prompt = $state(initial?.prompt ?? '');
  let cron = $state(initial?.cron ?? QUICK_SCHEDULES[0].cron);
  let timezone = $state(initial?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  let proposalTypes = $state<string[]>(initial?.proposalTypes ?? []);
  /** A type that the scheduled task already has stays, so that the user can save other changes. */
  let offeredTypes = $derived(
    PROPOSAL_TYPES.filter(
      (type) => hasBoardflow || !needsBoardflow(type) || initial?.proposalTypes.includes(type)
    )
  );
  let schemaText = $state(
    initial?.outputSchema ? JSON.stringify(initial.outputSchema, null, 2) : ''
  );
  let notifyWhenEmpty = $state(initial?.notifyWhenEmpty ?? false);
  let resultCommand = $state(initial?.resultCommand ?? '');
  let resultCommandMode = $state<string>(initial?.resultCommandMode ?? 'automatic');
  let executor = $state<string>(initial?.executor ?? DEFAULT_SCHEDULED_TASK_EXECUTOR);
  let model = $state(
    (initial ? initial.model : getDefaultModel(DEFAULT_SCHEDULED_TASK_EXECUTOR)) ?? ''
  );

  let saving = $state(false);
  let saveError = $state.raw<{ field?: string; message: string } | null>(null);

  let preview = $derived(previewSchedule({ cron, timezone }));
  let schema = $derived(parseSchema(schemaText));
  let errors = $derived(getFieldErrors());

  function needsBoardflow(type: ProposalType): boolean {
    return getProposalTypeDefinition(type).needsBoardflow ?? false;
  }

  function parseSchema(text: string): { value: unknown; error?: string } {
    if (!text.trim()) return { value: null };
    try {
      return { value: JSON.parse(text) };
    } catch (err) {
      return { value: null, error: `This is not valid JSON: ${(err as Error).message}` };
    }
  }

  /** What the user must correct now is more important than the answer to the last save. */
  function getFieldErrors(): Partial<Record<Field, string>> {
    const result: Partial<Record<Field, string>> = {};
    if (saveError?.field) result[saveError.field as Field] = saveError.message;
    if (preview.current) {
      delete result.cron;
      delete result.timezone;
      if (preview.current.status === 'invalid') {
        result[preview.current.field] = preview.current.message;
      }
    }
    if (schema.error) result.outputSchema = schema.error;
    return result;
  }

  /** The model of one executor does not exist in the other one. */
  function changeExecutor(value: string): void {
    executor = value;
    model = getDefaultModel(value) ?? '';
  }

  async function handleSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || schema.error) return;
    saving = true;
    saveError = null;
    const settings: ScheduledTaskFormSettings = {
      name,
      prompt,
      cron,
      timezone,
      outputSchema: schema.value,
      proposalTypes,
      notifyWhenEmpty,
      resultCommand,
      resultCommandMode,
      executor,
      model,
    };
    try {
      if (initial) {
        await updateScheduledTask({ projectId, scheduledTaskId: initial.id, settings });
      } else {
        await createScheduledTask({ projectId, settings });
      }
      onsaved();
    } catch (err) {
      const field = (err as { body?: Partial<ScheduledTaskErrorBody> }).body?.field;
      saveError = { field, message: extractRemoteErrorMessage(err) };
    } finally {
      saving = false;
    }
  }
</script>

{#snippet fieldError(field: Field)}
  {#if errors[field]}
    <p id="{uid}-{field}-error" role="alert" class="text-xs text-red-700 dark:text-red-400">
      {errors[field]}
    </p>
  {/if}
{/snippet}

<form
  class="flex flex-col gap-4 rounded-md border border-border p-3"
  aria-label={initial ? `Edit ${initial.name}` : 'New scheduled task'}
  onsubmit={handleSubmit}
>
  <h3 class="text-sm font-semibold text-foreground">
    {initial ? `Edit ${initial.name}` : 'New scheduled task'}
  </h3>

  <div class="flex flex-col gap-1">
    <Label for="{uid}-name">Name</Label>
    <Input
      id="{uid}-name"
      bind:value={name}
      aria-invalid={Boolean(errors.name)}
      aria-describedby="{uid}-name-error"
      {@attach (node: HTMLElement) => node.focus()}
    />
    {#if !initial}<p class="text-xs text-muted-foreground">
        Leave blank to generate a name from the prompt.
      </p>{/if}
    {@render fieldError('name')}
  </div>

  <div class="flex flex-col gap-1">
    <Label for="{uid}-prompt">Prompt</Label>
    <Textarea
      id="{uid}-prompt"
      class="min-h-40"
      bind:value={prompt}
      aria-invalid={Boolean(errors.prompt)}
      aria-describedby="{uid}-prompt-error"
    />
    {@render fieldError('prompt')}
  </div>

  <div class="grid gap-4 sm:grid-cols-2">
    <div class="flex flex-col gap-1">
      <Label for="{uid}-cron">Schedule (cron)</Label>
      <Input
        id="{uid}-cron"
        class="font-mono"
        bind:value={cron}
        aria-invalid={Boolean(errors.cron)}
        aria-describedby="{uid}-cron-error"
      />
      <div class="flex flex-wrap gap-1">
        {#each QUICK_SCHEDULES as quick (quick.cron)}
          <Button
            variant="outline"
            size="xs"
            aria-pressed={cron === quick.cron}
            onclick={() => (cron = quick.cron)}
          >
            {quick.label}
          </Button>
        {/each}
      </div>
      {@render fieldError('cron')}
    </div>
    <div class="flex flex-col gap-1">
      <Label for="{uid}-timezone">Time zone</Label>
      <Input
        id="{uid}-timezone"
        list="{uid}-timezones"
        bind:value={timezone}
        aria-invalid={Boolean(errors.timezone)}
        aria-describedby="{uid}-timezone-error"
      />
      <datalist id="{uid}-timezones">
        {#each TIME_ZONES as zone (zone)}
          <option value={zone}></option>
        {/each}
      </datalist>
      {@render fieldError('timezone')}
    </div>
  </div>

  <section class="min-h-18 text-xs text-muted-foreground" aria-label="Next times">
    {#if preview.current?.status === 'ok'}
      <p>Next times:</p>
      <ul class="ml-3">
        {#each preview.current.times as time (time)}
          <li>{formatTimeInZone(time, timezone.trim())}</li>
        {/each}
      </ul>
    {:else if preview.current}
      <p>This schedule has no next time.</p>
    {:else if preview.error}
      <p role="alert" class="text-red-700 dark:text-red-400">
        Could not calculate the next times: {extractRemoteErrorMessage(preview.error)}
      </p>
    {:else}
      <p>Calculating the next times...</p>
    {/if}
  </section>

  <fieldset class="flex flex-col gap-1">
    <legend class="mb-1 text-sm font-medium">Permitted proposals</legend>
    <div class="flex flex-wrap gap-4">
      {#each offeredTypes as type (type)}
        <label class="flex items-center gap-2 text-sm">
          <input type="checkbox" value={type} bind:group={proposalTypes} />
          {getProposalTypeDefinition(type).label}
        </label>
      {/each}
    </div>
    <p class="text-xs text-muted-foreground">
      The agent can propose these actions. No action starts before you approve it.
    </p>
    {#if !hasBoardflow && offeredTypes.some(needsBoardflow)}
      <p class="text-xs text-amber-700 dark:text-amber-400">
        Boardflow has no credentials now. The agent can still make these proposals, but you can
        apply them only with credentials.
      </p>
    {/if}
    {@render fieldError('proposalTypes')}
  </fieldset>

  <div class="flex flex-col gap-1">
    <Label for="{uid}-schema">JSON Schema for custom data (optional)</Label>
    <Textarea
      id="{uid}-schema"
      class="min-h-24 font-mono"
      spellcheck={false}
      bind:value={schemaText}
      aria-invalid={Boolean(errors.outputSchema)}
      aria-describedby="{uid}-outputSchema-error"
    />
    {@render fieldError('outputSchema')}
  </div>

  <div class="grid gap-4 sm:grid-cols-2">
    <div class="flex flex-col gap-1">
      <Label for="{uid}-executor">Executor</Label>
      <select id="{uid}-executor" class={SELECT_CLASS} bind:value={() => executor, changeExecutor}>
        {#each SCHEDULED_TASK_EXECUTORS as option (option)}
          <option value={option}>{option}</option>
        {/each}
      </select>
      {@render fieldError('executor')}
    </div>
    <div class="flex flex-col gap-1">
      <Label for="{uid}-model">Model</Label>
      <Input id="{uid}-model" placeholder="Default of the executor" bind:value={model} />
      {@render fieldError('model')}
    </div>
    <div class="flex flex-col gap-1">
      <Label for="{uid}-command">Result command (optional)</Label>
      <Input id="{uid}-command" class="font-mono" bind:value={resultCommand} />
      <p class="text-xs text-muted-foreground">
        A shell command for the primary workspace. It gets the result as JSON on stdin.
      </p>
      {@render fieldError('resultCommand')}
    </div>
    <div class="flex flex-col gap-1">
      <Label for="{uid}-command-mode">Start the result command</Label>
      <select id="{uid}-command-mode" class={SELECT_CLASS} bind:value={resultCommandMode}>
        {#each Object.entries(RESULT_COMMAND_MODE_LABELS) as [mode, label] (mode)}
          <option value={mode}>{label}</option>
        {/each}
      </select>
      {@render fieldError('resultCommandMode')}
    </div>
  </div>

  <label class="flex items-center gap-2 text-sm">
    <input type="checkbox" bind:checked={notifyWhenEmpty} />
    Also tell me about a run that has nothing to report
  </label>

  {#if saveError && !saveError.field}
    <p role="alert" class="text-xs whitespace-pre-wrap text-red-700 dark:text-red-400">
      {saveError.message}
    </p>
  {/if}
  <div class="flex gap-2">
    <Button type="submit" size="sm" disabled={saving || Boolean(schema.error)}>
      {saving ? 'Saving...' : 'Save'}
    </Button>
    <Button variant="outline" size="sm" disabled={saving} onclick={oncancel}>Cancel</Button>
  </div>
</form>
