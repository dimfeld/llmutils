<script lang="ts">
  import { Button } from '#lib/components/ui/button/index.js';
  import { retryManagedCleanup } from '#lib/remote/managed_launches.remote.js';
  import type { ManagedMachineView } from '#lib/types/managed.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import { formatRelativeTime } from '#lib/utils/time.js';

  import ManagedLaunchDetails from './ManagedLaunchDetails.svelte';

  let {
    machine,
    busy = false,
    onrevoke,
  }: {
    machine: ManagedMachineView;
    busy?: boolean;
    onrevoke: (machine: ManagedMachineView) => void;
  } = $props();

  const SEVERITY_CLASSES: Record<ManagedMachineView['severity'], string> = {
    normal: 'bg-muted text-foreground',
    warning: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
    error: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300',
  };

  let name = $derived(machine.hostName ?? 'New machine');
  let retrying = $state(false);
  let retryError = $state<string | null>(null);

  async function retryCleanup(): Promise<void> {
    if (retrying) return;
    retrying = true;
    retryError = null;
    try {
      await retryManagedCleanup({ machineId: machine.machineId });
    } catch (err) {
      retryError = extractRemoteErrorMessage(err);
    } finally {
      retrying = false;
    }
  }
</script>

<article class="space-y-2 rounded-lg border border-border p-4" aria-label="Machine {name}">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <h3 class="text-base font-semibold text-foreground">{name}</h3>
      <span
        class={['rounded-full px-2 py-0.5 text-xs font-medium', SEVERITY_CLASSES[machine.severity]]}
        data-severity={machine.severity}
      >
        {machine.stateText}
      </span>
    </div>
    <div class="flex gap-2">
      {#if machine.canRetryCleanup}
        <Button variant="outline" size="sm" disabled={retrying} onclick={() => void retryCleanup()}>
          Retry cleanup
        </Button>
      {/if}
      {#if machine.canRevoke}
        <Button variant="outline" size="sm" disabled={busy} onclick={() => onrevoke(machine)}>
          Revoke
        </Button>
      {/if}
    </div>
  </div>

  <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
    <dt class="text-muted-foreground">Project</dt>
    <dd>{machine.projectName ?? 'Removed'}</dd>
    <dt class="text-muted-foreground">Connection</dt>
    <dd>{machine.connectionText}</dd>
    {#if machine.deadline}
      <dt class="text-muted-foreground">
        {machine.deadline.kind === 'idle' ? 'Sleeps' : 'Deleted'}
      </dt>
      <dd title={machine.deadline.at}>{new Date(machine.deadline.at).toLocaleString()}</dd>
    {/if}
    {#if machine.error}
      <dt class="text-muted-foreground">Machine error</dt>
      <dd class="break-words text-red-700 dark:text-red-300">{machine.error}</dd>
    {/if}
  </dl>

  {#if machine.latestLaunch}
    <div class="border-t border-border pt-2 text-sm">
      <p class="text-xs text-muted-foreground">
        Latest work, {formatRelativeTime(machine.latestLaunch.createdAt)}
      </p>
      <ManagedLaunchDetails view={machine.latestLaunch} showSubject />
    </div>
  {/if}

  {#if machine.advice}
    <p class="text-sm text-muted-foreground">{machine.advice}</p>
  {/if}
  {#if retryError}
    <p role="alert" class="text-sm text-red-700 dark:text-red-300">{retryError}</p>
  {/if}
</article>
