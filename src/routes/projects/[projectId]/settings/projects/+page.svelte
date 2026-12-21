<script lang="ts">
  import ProjectVisibilityManager from '$lib/components/ProjectVisibilityManager.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
</script>

<ProjectVisibilityManager projects={data.projects} revisions={data.sidebarVisibilityRevisions} />
