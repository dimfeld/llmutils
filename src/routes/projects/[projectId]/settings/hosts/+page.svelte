<script lang="ts">
  import { onMount } from 'svelte';
  import CopyButton from '#lib/components/CopyButton.svelte';
  import HostCard from '#lib/components/HostCard.svelte';
  import ManagedMachines from '#lib/components/ManagedMachines.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Checkbox } from '#lib/components/ui/checkbox/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import {
    addHost,
    createHostToken,
    listHostsWithStatus,
    removeHost,
    revokeHost,
    type AddHostResult,
  } from '#lib/remote/hosts.remote.js';
  import { getManagedMachines } from '#lib/remote/managed_launches.remote.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import type { HostView } from '#lib/types/host.js';
  import type { ManagedMachineView } from '#lib/types/managed.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';

  /** A fallback for missed events, and it keeps the relative times current. */
  const POLL_MS = 30_000;

  const sessionManager = useSessionManager();

  let hosts = $derived(await listHostsWithStatus());
  // A managed machine shows its host in its own area.
  let ordinaryHosts = $derived(hosts.filter((host) => !host.managed));
  let managed = $derived(await getManagedMachines());

  let newName = $state('');
  let newHostId = $state('');
  let newEphemeral = $state(false);
  let adding = $state(false);
  let added = $state<AddHostResult | null>(null);
  let addError = $state<string | null>(null);
  let busyHostId = $state<string | null>(null);
  let actionError = $state<string | null>(null);

  function refresh(): void {
    void listHostsWithStatus().refresh();
    void getManagedMachines().refresh();
  }

  onMount(() => {
    const unsubscribe = sessionManager.onEvent((eventName) => {
      if (eventName === 'host:updated') refresh();
      else if (eventName === 'managed:updated') void getManagedMachines().refresh();
    });
    const timer = setInterval(refresh, POLL_MS);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  });

  async function handleAdd(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (adding) return;
    adding = true;
    addError = null;
    try {
      added = await addHost({
        name: newName,
        hostId: newHostId.trim() || undefined,
        ephemeral: newEphemeral,
      });
      newName = '';
      newHostId = '';
      newEphemeral = false;
    } catch (err) {
      addError = extractRemoteErrorMessage(err);
    } finally {
      adding = false;
    }
  }

  async function runHostAction(
    host: { hostId: string },
    question: string,
    action: (arg: { hostId: string }) => Promise<void>
  ): Promise<void> {
    if (!confirm(question)) return;
    busyHostId = host.hostId;
    actionError = null;
    try {
      await action({ hostId: host.hostId });
    } catch (err) {
      actionError = extractRemoteErrorMessage(err);
    } finally {
      busyHostId = null;
    }
  }

  function confirmRevoke(hostId: string, name: string, nextStep: string): void {
    void runHostAction(
      { hostId },
      `Revoke the token of "${name}"? Its runner is disconnected and cannot connect again. ${nextStep}`,
      async (arg) => {
        await revokeHost(arg);
        await getManagedMachines().refresh();
      }
    );
  }

  function handleRevoke(host: HostView): void {
    confirmRevoke(
      host.hostId,
      host.name,
      'To use the machine again, remove the host and register it again.'
    );
  }

  function handleRevokeMachine(machine: ManagedMachineView): void {
    const warning = machine.hasUndeliveredWork
      ? 'This machine has work that is not delivered. After this, tim cannot get that work. '
      : '';
    confirmRevoke(
      machine.hostId!,
      machine.hostName!,
      `${warning}The host belongs to a managed machine, so you cannot remove it until the machine is destroyed.`
    );
  }

  function handleNewToken(host: HostView): void {
    void runHostAction(
      host,
      `Create a new token for "${host.name}"? An earlier token of this host stops working.`,
      async (arg) => {
        added = await createHostToken(arg);
      }
    );
  }

  function handleRemove(host: HostView): void {
    void runHostAction(
      host,
      `Remove "${host.name}"? Its runner is disconnected and its token stops working.`,
      removeHost
    );
  }
</script>

<div class="h-full overflow-y-auto p-6">
  <div class="mb-6">
    <h1 class="text-xl font-semibold text-foreground">Hosts</h1>
    <p class="mt-1 text-sm text-muted-foreground">
      This server and the machines that connect to it with <code>tim runner</code>.
    </p>
  </div>

  <section class="mb-6 rounded-lg border border-border p-4" aria-labelledby="add-host-heading">
    <h2 id="add-host-heading" class="text-base font-semibold text-foreground">Add host</h2>
    {#if added}
      <div class="mt-3 space-y-3" data-testid="added-host">
        <p class="text-sm">
          Token of <strong>{added.name}</strong> with host ID
          <code class="font-mono">{added.hostId}</code>. Copy the token now. It is shown only once.
        </p>
        <div class="space-y-1">
          <p class="text-sm font-medium">Token</p>
          <div class="flex items-center gap-2">
            <code class="rounded bg-muted px-2 py-1 font-mono text-xs break-all">{added.token}</code
            >
            <CopyButton text={added.token} ariaLabel="Copy token" />
          </div>
        </div>
        <div class="space-y-1">
          <p class="text-sm font-medium">Run this command on the runner machine</p>
          <div class="flex items-start gap-2">
            <code class="rounded bg-muted px-2 py-1 font-mono text-xs break-all"
              >{added.configureCommand}</code
            >
            <CopyButton text={added.configureCommand} ariaLabel="Copy configure command" />
          </div>
          <p class="text-xs text-muted-foreground">
            The server URL {added.serverUrl} is a guess. Change it if the runner reaches this server at
            another address. Then start the runner with <code>tim runner</code>.
          </p>
        </div>
        <Button variant="outline" size="sm" onclick={() => (added = null)}>Done</Button>
      </div>
    {:else}
      <form class="mt-3 flex flex-wrap items-end gap-3" onsubmit={handleAdd}>
        <div class="space-y-1">
          <Label for="host-name">Name</Label>
          <Input id="host-name" bind:value={newName} placeholder="laptop" required class="w-48" />
        </div>
        <div class="space-y-1">
          <Label for="host-id">Host ID (optional)</Label>
          <Input id="host-id" bind:value={newHostId} placeholder="generated" class="w-48" />
        </div>
        <div class="flex items-center gap-2 pb-2">
          <Checkbox id="host-ephemeral" bind:checked={newEphemeral} />
          <Label for="host-ephemeral">Ephemeral (remove after 24 hours offline)</Label>
        </div>
        <Button type="submit" disabled={adding || !newName.trim()}>
          {adding ? 'Adding...' : 'Add host'}
        </Button>
      </form>
      {#if addError}
        <p class="mt-2 text-sm text-red-600 dark:text-red-400">{addError}</p>
      {/if}
    {/if}
  </section>

  {#if actionError}
    <p class="mb-4 text-sm text-red-600 dark:text-red-400">{actionError}</p>
  {/if}

  <ManagedMachines overview={managed} {busyHostId} onrevoke={handleRevokeMachine} />

  <div class="space-y-4">
    {#each ordinaryHosts as host (host.hostId)}
      <HostCard
        {host}
        busy={busyHostId === host.hostId}
        onrevoke={handleRevoke}
        onremove={handleRemove}
        onnewtoken={handleNewToken}
      />
    {/each}
  </div>
</div>
