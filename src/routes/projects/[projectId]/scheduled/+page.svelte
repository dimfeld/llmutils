<script lang="ts">
  import ScheduledTaskList from '$lib/components/ScheduledTaskList.svelte';
  import type { PageProps } from './$types';

  let { params }: PageProps = $props();
</script>

<!-- SvelteKit keeps the page for a different project. The open form must not stay. -->
{#key params.projectId}
  <ScheduledTaskList projectId={Number(params.projectId)} />
{/key}
