<script lang="ts">
  import { untrack } from 'svelte';
  import { Textarea } from '$lib/components/ui/textarea/index.js';
  import { updateProjectSetting } from '$lib/remote/project_settings.remote.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import type { TriageBotSetting } from '$tim/triage_bot/settings.js';

  let {
    projectId,
    setting,
    revision,
    onsaved,
  }: {
    projectId: number;
    setting: TriageBotSetting;
    revision: number;
    onsaved: () => void;
  } = $props();

  // A local copy that the user edits. It starts from the saved setting.
  let tim = $state(untrack(() => setting.sources.tim));
  let github = $state(untrack(() => setting.sources.github));
  let linear = $state(untrack(() => setting.sources.linear));
  let boardflow = $state(untrack(() => setting.sources.boardflow ?? false));
  let guidance = $state(untrack(() => setting.guidance ?? ''));
  let interval = $state(untrack(() => setting.refreshIntervalHours?.toString() ?? ''));
  let teamKeys = $state(untrack(() => (setting.linearTeamKeys ?? []).join(', ')));
  let saving = $state(false);
  let saveError = $state<string | null>(null);
  let saved = $state(false);

  async function handleSave(): Promise<void> {
    if (saving) return;
    saveError = null;
    saved = false;
    const hours = interval.trim() ? Number(interval) : null;
    if (hours !== null && (!Number.isFinite(hours) || hours <= 0)) {
      saveError = 'The refresh interval must be a positive number of hours, or empty.';
      return;
    }
    // Leave out empty optional fields. A key with an `undefined` value is not valid JSON for sync.
    const trimmedGuidance = guidance.trim();
    const value: TriageBotSetting = {
      sources: { tim, github, linear, boardflow },
      ...(trimmedGuidance ? { guidance: trimmedGuidance } : {}),
      refreshIntervalHours: hours,
      linearTeamKeys: teamKeys
        .split(',')
        .map((key) => key.trim())
        .filter(Boolean),
    };
    saving = true;
    try {
      await updateProjectSetting({
        projectId,
        setting: 'triageBot',
        value,
        baseRevision: revision,
      });
      saved = true;
      onsaved();
    } catch (err) {
      saveError = extractRemoteErrorMessage(err);
    } finally {
      saving = false;
    }
  }
</script>

<section
  class="flex flex-col gap-3 rounded-md border border-border p-3 text-sm"
  aria-label="Triage settings"
>
  <fieldset class="flex flex-wrap gap-4">
    <legend class="mb-1 font-medium">Sources</legend>
    <label class="flex items-center gap-1"
      ><input type="checkbox" bind:checked={tim} /> tim plans</label
    >
    <label class="flex items-center gap-1"
      ><input type="checkbox" bind:checked={github} /> GitHub issues</label
    >
    <label class="flex items-center gap-1"
      ><input type="checkbox" bind:checked={linear} /> Linear issues</label
    >
    <label class="flex items-center gap-1"
      ><input type="checkbox" bind:checked={boardflow} /> Boardflow issues</label
    >
  </fieldset>

  {#if linear}
    <label class="flex flex-col gap-1">
      <span class="font-medium">Linear team keys</span>
      <span class="text-xs text-muted-foreground"
        >Comma-separated, such as "ENG, OPS". Empty: all teams.</span
      >
      <input
        class="rounded-md border border-border bg-background px-2 py-1"
        bind:value={teamKeys}
      />
    </label>
  {/if}

  <label class="flex flex-col gap-1">
    <span class="font-medium">Guidance for the bot</span>
    <span class="text-xs text-muted-foreground">
      Which items to prefer or avoid. By default the bot prefers the newest items that are assigned
      to you.
    </span>
    <Textarea class="min-h-24" bind:value={guidance} />
  </label>

  <label class="flex flex-col gap-1">
    <span class="font-medium">Refresh interval (hours)</span>
    <span class="text-xs text-muted-foreground"
      >Empty: the bot runs only when you click "Find Work".</span
    >
    <input
      class="w-32 rounded-md border border-border bg-background px-2 py-1"
      inputmode="decimal"
      bind:value={interval}
    />
  </label>

  <div class="flex items-center gap-2">
    <button
      type="button"
      onclick={handleSave}
      disabled={saving}
      class="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
    >
      {saving ? 'Saving...' : 'Save'}
    </button>
    {#if saved}<span class="text-xs text-green-700 dark:text-green-400">Saved.</span>{/if}
    {#if saveError}<span class="text-xs text-red-700 dark:text-red-400">{saveError}</span>{/if}
  </div>
</section>
