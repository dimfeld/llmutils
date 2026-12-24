<script lang="ts">
  import { toast } from 'svelte-sonner';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
  import type { ShepherdOpenPr } from '#lib/remote/project_prs.remote.js';
  import { startFixPrThreads } from '#lib/remote/review_thread_actions.remote.js';
  import { createActionPage } from '#lib/stores/action_page.svelte.js';
  import type { PrFixMode } from '$tim/commands/pr_fix_items.js';
  import ActionHostControl from './ActionHostControl.svelte';
  import LaunchStatus from './LaunchStatus.svelte';

  /** The "Fix stack" menu of a stack header, with its host. */
  let {
    rootPr,
    busy,
  }: {
    rootPr: ShepherdOpenPr;
    /** A session runs in the stack. */
    busy: boolean;
  } = $props();

  const { host, launch } = createActionPage(
    () => ({
      projectId: rootPr.projectId,
      prNumber: rootPr.status.pr_number,
    }),
    { providerActions: null }
  );
  let starting = $derived(launch.busy);

  async function fixStack(mode: PrFixMode): Promise<void> {
    const result = await launch.run('Stack fix', () =>
      startFixPrThreads({
        projectId: rootPr.projectId,
        prNumber: rootPr.status.pr_number,
        stack: true,
        mode,
        ...host.request,
      })
    );
    if (!result) {
      if (launch.errorMessage) toast.error(launch.errorMessage);
      return;
    }
    if (result.status === 'started') {
      toast.success(`Started an ${mode} stack review fix`);
    } else if (result.status === 'already_running') {
      toast.info('A session is already running in this stack');
    }
  }
</script>

<ActionHostControl {host} compact />
<DropdownMenu.Root>
  <DropdownMenu.Trigger disabled={starting || busy || launch.blocked || host.problem !== null}>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-gray-100 hover:text-foreground disabled:opacity-50 dark:hover:bg-gray-800"
        title={busy ? 'A session is running in this stack' : 'Fix review feedback across the stack'}
      >
        {starting ? 'Starting…' : 'Fix stack'}
        <ChevronDown class="size-3" />
      </button>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="end" sideOffset={4}>
    <DropdownMenu.Item onclick={() => void fixStack('interactive')}>Interactive</DropdownMenu.Item>
    <DropdownMenu.Item onclick={() => void fixStack('unattended')}>Unattended</DropdownMenu.Item>
  </DropdownMenu.Content>
</DropdownMenu.Root>
<LaunchStatus {launch} projectId={rootPr.projectId} class="text-xs normal-case" />
