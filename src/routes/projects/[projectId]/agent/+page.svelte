<script lang="ts">
  import AgentPage from '#lib/components/AgentPage.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
</script>

{#key data.projectId}
  <AgentPage projectId={Number(data.projectId)} />
{/key}
