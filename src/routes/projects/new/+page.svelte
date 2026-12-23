<script lang="ts">
  import NewProjectForm from '#lib/components/NewProjectForm.svelte';
  import ProjectSidebar from '#lib/components/ProjectSidebar.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<!-- This route is outside `[projectId]`, so it renders the sidebar itself. No project is selected. -->
<ProjectSidebar projects={data.projects} selectedProjectId="new" />
<div
  id="main-content"
  tabindex="-1"
  class="flex min-h-0 flex-1 justify-center overflow-y-auto p-6 focus:outline-none"
>
  <NewProjectForm />
</div>
