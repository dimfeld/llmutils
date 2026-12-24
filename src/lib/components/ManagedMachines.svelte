<script lang="ts">
  import type { ManagedMachineView, ManagedOverview } from '#lib/types/managed.js';

  import ManagedLaunchDetails from './ManagedLaunchDetails.svelte';
  import ManagedMachineCard from './ManagedMachineCard.svelte';

  let {
    overview,
    busyHostId = null,
    onrevoke,
  }: {
    overview: ManagedOverview;
    busyHostId?: string | null;
    onrevoke: (machine: ManagedMachineView) => void;
  } = $props();

  let shown = $derived(
    overview.queue.length > 0 || overview.machines.length > 0 || overview.failures.length > 0
  );
</script>

{#if shown}
  <section class="mb-6 space-y-4" aria-labelledby="managed-heading">
    <div>
      <h2 id="managed-heading" class="text-base font-semibold text-foreground">Managed machines</h2>
      <p class="text-sm text-muted-foreground">
        {overview.activeMachines} of {overview.maxActiveMachines} active
      </p>
    </div>

    {#if !overview.serviceRunning && (overview.machines.length > 0 || overview.queue.length > 0)}
      <p
        role="alert"
        class="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-900/30 dark:text-amber-200"
      >
        tim does not check or clean up these machines now. The information below is the stored data.
        See the server log.
      </p>
    {/if}

    {#if overview.queue.length > 0}
      <div class="space-y-2">
        <h3 id="managed-queue-heading" class="text-sm font-medium text-foreground">
          Waiting requests
        </h3>
        <ol class="space-y-2" aria-labelledby="managed-queue-heading">
          {#each overview.queue as launch (launch.requestId)}
            <li class="rounded-lg border border-border p-3 text-sm">
              <ManagedLaunchDetails view={launch} showSubject />
            </li>
          {/each}
        </ol>
      </div>
    {/if}

    {#each overview.machines as machine (machine.machineId)}
      <ManagedMachineCard {machine} busy={busyHostId === machine.hostId} {onrevoke} />
    {/each}

    {#if overview.failures.length > 0}
      <div class="space-y-2">
        <h3 id="managed-failures-heading" class="text-sm font-medium text-foreground">
          Recent failures
        </h3>
        <ul class="space-y-2" aria-labelledby="managed-failures-heading">
          {#each overview.failures as launch (launch.requestId)}
            <li class="rounded-lg border border-border p-3 text-sm">
              <ManagedLaunchDetails view={launch} showSubject />
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  </section>
{/if}
