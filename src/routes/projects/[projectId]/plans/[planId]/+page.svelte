<script lang="ts">
  import { page } from '$app/state';
  import PlanDetail from '$lib/components/PlanDetail.svelte';
  import { projectDisplayName } from '$lib/stores/project.svelte.js';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  let showProject = $derived(data.projectId === 'all');
  let projectName = $derived.by(() => {
    if (!showProject) return undefined;
    const project = data.projects.find((p) => p.id === data.planDetail.projectId);
    return project ? projectDisplayName(project.repository_id, data.currentUsername) : undefined;
  });

  let projectId = $derived(data.projectId);
</script>

<PlanDetail
  plan={data.planDetail}
  reviews={data.reviews}
  {projectId}
  {projectName}
  proofConfigured={data.proofConfigured}
  mediaHostConfigured={data.mediaHostConfigured}
  developmentWorkflow={data.developmentWorkflow}
  chatExecutorOptions={data.chatExecutorOptions}
  chatPrompts={data.chatPrompts}
  prFixExecutorOptions={data.prFixExecutorOptions}
  autoRunEnabled={data.autoRunEnabled}
/>
