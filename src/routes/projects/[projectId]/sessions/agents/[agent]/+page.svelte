<script lang="ts">
  import { page } from '$app/state';
  import AgentPage from '#lib/components/AgentPage.svelte';
  import { agentSubtabHref, agentKey } from '#lib/utils/agent_list.js';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  let basePath = $derived(
    agentSubtabHref(page.params.projectId!, agentKey(data.agentProjectId ?? null))
  );
</script>

{#key data.agentProjectId}
  <AgentPage projectId={data.agentProjectId} {basePath} />
{/key}
