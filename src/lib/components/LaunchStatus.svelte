<script lang="ts">
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { clearUncertainLaunch } from '#lib/remote/launch_state.remote.js';
  import ManagedLaunchStatus from '#lib/components/ManagedLaunchStatus.svelte';
  import type { ActionLaunch } from '#lib/stores/action_launch.svelte.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';

  let {
    launch,
    projectId,
    class: className = '',
  }: {
    launch: ActionLaunch;
    projectId: string | number;
    class?: string;
  } = $props();

  let phase = $derived(launch.phase);
  let unknown = $derived(launch.unknown);
  // The server knows more about the work that blocked a launch than the launch result.
  let conflict = $derived(phase.kind === 'already_running' ? launch.conflict : null);

  let confirmOpen = $state(false);
  let clearing = $state(false);
  let clearError = $state<string | null>(null);

  function sessionHref(connectionId: string): string {
    return `/projects/${projectId}/sessions/${encodeURIComponent(connectionId)}`;
  }

  function on(hostName: string | null): string {
    return hostName ? ` on host ${hostName}` : '';
  }

  async function clear(): Promise<void> {
    const requestId = unknown?.requestId;
    if (!requestId || clearing) return;
    clearing = true;
    clearError = null;
    try {
      await clearUncertainLaunch({ requestId });
      confirmOpen = false;
      await launch.cleared();
    } catch (err) {
      confirmOpen = false;
      clearError = extractRemoteErrorMessage(err);
      await launch.reload();
    } finally {
      clearing = false;
    }
  }
</script>

{#if unknown}
  <div
    role="alert"
    class={[
      'space-y-1 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-900/30 dark:text-amber-200',
      className,
    ]}
  >
    <p>
      The outcome of {unknown.command ? `a "${unknown.command}" launch` : 'a launch'}{on(
        unknown.hostName
      )} is unknown. No new run can start for this work.
    </p>
    <p class="text-xs break-words">{unknown.message}</p>
    <Button variant="outline" size="xs" onclick={() => (confirmOpen = true)}>Clear launch</Button>
    {#if clearError}
      <p class="text-red-700 dark:text-red-300">{clearError}</p>
    {/if}
  </div>
{:else if phase.kind === 'pending'}
  <p role="status" class={['text-sm text-muted-foreground', className]}>
    Starting {phase.label}{on(phase.hostName)}…
  </p>
{:else if phase.kind === 'started'}
  <p role="status" class={['text-sm text-green-700 dark:text-green-300', className]}>
    {phase.label} started{on(phase.hostName)} —
    <a href={sessionHref(phase.connectionId)} class="underline hover:no-underline">View session</a>
  </p>
{:else if phase.kind === 'finished'}
  <p role="status" class={['text-sm text-green-700 dark:text-green-300', className]}>
    {phase.label} finished{on(phase.hostName)}.
  </p>
{:else if phase.kind === 'managed'}
  <ManagedLaunchStatus requestId={phase.requestId} class={['text-sm', className].join(' ')} />
{:else if phase.kind === 'already_running'}
  {@const connectionId = conflict?.connectionId ?? phase.connectionId}
  <div role="status" class={['space-y-0.5 text-sm text-amber-700 dark:text-amber-300', className]}>
    <p>
      Not started: {conflict?.message ??
        phase.message ??
        'A session is already running for this work.'}
    </p>
    {#if conflict?.hostName || conflict?.command || conflict?.workspacePath}
      <p class="text-xs break-all">
        {[
          conflict.hostName ? `Host: ${conflict.hostName}` : null,
          conflict.command ? `Command: ${conflict.command}` : null,
          conflict.workspacePath ? `Workspace: ${conflict.workspacePath}` : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
    {/if}
    {#if connectionId}
      <a href={sessionHref(connectionId)} class="underline hover:no-underline">View session</a>
    {/if}
  </div>
{:else if phase.kind === 'error'}
  <p role="alert" class={['text-sm break-words text-red-700 dark:text-red-300', className]}>
    {phase.message}
  </p>
{/if}

<Dialog.Root bind:open={confirmOpen}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>Clear launch?</Dialog.Title>
      <Dialog.Description>
        The original process might still run{on(unknown?.hostName ?? null)}. A second run can cause
        duplicate or conflicting work. Clearing does not stop a process. Check the host first. A
        draft preparation that waits for this launch then starts the step again.
      </Dialog.Description>
    </Dialog.Header>
    <div class="flex justify-end gap-2">
      <Button variant="outline" size="sm" onclick={() => (confirmOpen = false)}>Cancel</Button>
      <Button variant="destructive" size="sm" disabled={clearing} onclick={() => void clear()}>
        {clearing ? 'Clearing…' : 'Clear launch'}
      </Button>
    </div>
  </Dialog.Content>
</Dialog.Root>
