<script lang="ts">
  import PlusIcon from '@lucide/svelte/icons/plus';
  import ProjectsManager from '$lib/components/ProjectsManager.svelte';
  import { Button } from '$lib/components/ui/button/index.js';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
</script>

<div class="flex h-full min-h-0 flex-col">
  <div class="shrink-0 px-6 pt-6">
    <Button href="/projects/new" size="sm">
      <PlusIcon class="size-4" aria-hidden="true" />
      New project
    </Button>
  </div>
  <div class="min-h-0 flex-1">
    <ProjectsManager projects={data.projects} revisions={data.sidebarVisibilityRevisions} />
  </div>
</div>
