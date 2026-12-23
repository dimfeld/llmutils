<script lang="ts">
  import { onMount } from 'svelte';
  import { Label } from '#lib/components/ui/label/index.js';
  import { Switch } from '#lib/components/ui/switch/index.js';
  import {
    readReviewGuideVirtualizationPreference,
    writeReviewGuideVirtualizationPreference,
  } from '#lib/utils/review_guide_preferences.js';

  let virtualizeReviewGuideDiffs = $state(true);

  onMount(() => {
    virtualizeReviewGuideDiffs = readReviewGuideVirtualizationPreference(localStorage);
  });
</script>

<div class="h-full overflow-y-auto p-6">
  <div class="mb-6">
    <h1 class="text-xl font-semibold text-foreground">Global Settings</h1>
    <p class="mt-1 text-sm text-muted-foreground">
      These settings apply across projects and are saved in this browser.
    </p>
  </div>

  <div class="rounded-lg border border-border p-4">
    <div class="flex items-center justify-between">
      <div>
        <Label for="review-guide-virtualization-toggle" class="text-sm font-medium text-foreground"
          >Virtualize Review Guide Diffs</Label
        >
        <p class="text-sm text-muted-foreground">
          Mount diff blocks only when they are near the visible area.
        </p>
      </div>
      <Switch
        id="review-guide-virtualization-toggle"
        bind:checked={
          () => virtualizeReviewGuideDiffs,
          (value) => {
            virtualizeReviewGuideDiffs = value;
            writeReviewGuideVirtualizationPreference(localStorage, value);
          }
        }
      />
    </div>
  </div>
</div>
