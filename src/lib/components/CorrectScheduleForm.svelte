<script lang="ts">
  import { updateProjectSetting } from '#lib/remote/project_settings.remote.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import {
    CORRECT_SETTING_KEY,
    MAX_REFRESH_INTERVAL_DAYS,
    type CorrectSetting,
  } from '$tim/correct/settings.js';

  let {
    projectId,
    refreshIntervalDays,
    revision,
    onsaved,
  }: {
    projectId: number;
    refreshIntervalDays: number | null;
    revision: number;
    onsaved: () => void;
  } = $props();

  // The page polls. This value changes only when the stored interval changes, so that a poll does
  // not remove what the user typed.
  let stored = $derived(refreshIntervalDays?.toString() ?? '');
  let interval = $derived(stored);
  let saving = $state(false);
  let error = $state<string | null>(null);
  let dirty = $derived(interval.trim() !== stored);

  async function handleSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving) return;
    error = null;
    const text = interval.trim();
    const days = text ? Number(text) : null;
    if (
      days !== null &&
      (!Number.isInteger(days) || days <= 0 || days > MAX_REFRESH_INTERVAL_DAYS)
    ) {
      error = `Use a whole number from 1 to ${MAX_REFRESH_INTERVAL_DAYS}, or leave it empty.`;
      return;
    }
    saving = true;
    try {
      const value: CorrectSetting = { refreshIntervalDays: days };
      await updateProjectSetting({
        projectId,
        setting: CORRECT_SETTING_KEY,
        value,
        baseRevision: revision,
      });
      onsaved();
    } catch (err) {
      error = extractRemoteErrorMessage(err);
    } finally {
      saving = false;
    }
  }
</script>

<form class="flex flex-wrap items-center gap-2 text-xs" onsubmit={handleSubmit}>
  <label class="flex items-center gap-2">
    <span>Run automatically every</span>
    <input
      class="w-16 rounded-md border border-border bg-background px-2 py-1"
      inputmode="numeric"
      placeholder="off"
      aria-label="Days between automatic runs"
      bind:value={interval}
    />
    <span>days</span>
  </label>
  <button
    type="submit"
    disabled={saving || !dirty}
    class="rounded-md border border-border px-2 py-1 font-medium text-muted-foreground hover:bg-gray-100 hover:text-foreground disabled:opacity-50 dark:hover:bg-gray-800"
  >
    {saving ? 'Saving...' : 'Save'}
  </button>
  <span class="text-muted-foreground">Empty: only when you select "Run now".</span>
  {#if error}<span role="alert" class="text-red-700 dark:text-red-400">{error}</span>{/if}
</form>
