<script lang="ts">
  import { Button } from '#lib/components/ui/button/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { removeProjectHostLocation } from '#lib/remote/project_hosts.remote.js';
  import type { HostState } from '#lib/types/host.js';
  import type { ProjectHosts, ProjectHostView } from '#lib/types/project_hosts.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import type { ProjectHostLocationState } from '$tim/db/project_host_location.js';
  import type { HostPolicy } from '$tim/projects/host_policy.js';
  import ProjectHostSetupDialog from './ProjectHostSetupDialog.svelte';

  let {
    mode = $bindable(),
    hostId = $bindable(),
    projectHosts,
  }: {
    /** The draft policy. The parent saves it. */
    mode: HostPolicy['mode'];
    /** The host of the draft policy. Empty when no host is chosen. */
    hostId: string;
    projectHosts: ProjectHosts;
  } = $props();

  let hosts = $derived(projectHosts.hosts);
  let primaryWorkspacePath = $derived(projectHosts.primaryWorkspacePath);
  let runnerHosts = $derived(hosts.filter((host) => host.kind === 'runner'));

  const STATE_LABELS: Record<ProjectHostLocationState, string> = {
    ready: 'Ready',
    setting_up: 'Setting up',
    failed: 'Failed',
  };

  /** Why the project cannot be set up on a host now. */
  const SETUP_BLOCKED_REASONS: Record<Exclude<HostState, 'online'>, string> = {
    offline: 'The host is offline.',
    never_connected: 'The host never connected.',
    revoked: 'The token of the host was revoked.',
  };

  const selectClass =
    'h-9 w-full max-w-md rounded-md border border-input bg-background px-2 text-sm text-foreground';

  let policyHost = $derived(hosts.find((host) => host.hostId === hostId));

  let warning = $derived.by((): string | null => {
    if (mode === 'any' || !hostId) return null;
    if (!policyHost) return `The policy names host ${hostId}, which does not exist.`;
    const hasLocation =
      policyHost.kind === 'server'
        ? primaryWorkspacePath !== null
        : policyHost.location?.state === 'ready';
    return hasLocation
      ? null
      : `Host ${policyHost.name} has no ready location of this project. Chats on this host will fail until the project is set up there.`;
  });

  // The host of the setup dialog. It stays set after a close, so that a setup that still runs shows
  // its state when the user opens the dialog again.
  let setupHost = $state<{ hostId: string; name: string } | null>(null);
  let setupOpen = $state(false);
  let removingHostId = $state<string | null>(null);
  let removeError = $state<string | null>(null);

  function openSetup(host: ProjectHostView): void {
    removeError = null;
    setupHost = { hostId: host.hostId, name: host.name };
    setupOpen = true;
  }

  async function handleRemove(host: ProjectHostView): Promise<void> {
    const question = `Remove the location of this project on "${host.name}"? The files on the host are not deleted.`;
    if (!confirm(question)) return;
    removingHostId = host.hostId;
    removeError = null;
    try {
      await removeProjectHostLocation({ projectId: projectHosts.projectId, hostId: host.hostId });
    } catch (err) {
      removeError = extractRemoteErrorMessage(err);
    } finally {
      removingHostId = null;
    }
  }
</script>

<section class="space-y-4 rounded-lg border border-border p-4" aria-labelledby="hosts-heading">
  <div>
    <h2 id="hosts-heading" class="text-base font-semibold text-foreground">Hosts</h2>
    <p class="text-sm text-muted-foreground">Choose where the chats of this project run.</p>
  </div>

  <div class="space-y-2">
    <Label for="host-policy-mode" class="text-sm font-medium text-foreground">Host Policy</Label>
    <select id="host-policy-mode" class={selectClass} bind:value={mode}>
      <option value="any">Any host (the server is preselected)</option>
      <option value="default">Default host (you can choose a different host)</option>
      <option value="required">Required host (chats always use this host)</option>
    </select>
  </div>

  {#if mode !== 'any'}
    <div class="space-y-2">
      <Label for="host-policy-host" class="text-sm font-medium text-foreground">Policy Host</Label>
      <select id="host-policy-host" class={selectClass} bind:value={hostId}>
        {#if !policyHost}
          <option value={hostId} disabled>
            {hostId ? `${hostId} — Does not exist` : 'Choose a host'}
          </option>
        {/if}
        {#each hosts as host (host.hostId)}
          <option value={host.hostId}>
            {host.name}{host.kind === 'server' ? ' (server)' : ''}{host.state === 'revoked'
              ? ' (revoked)'
              : ''}
          </option>
        {/each}
      </select>
    </div>
  {/if}

  {#if warning}
    <p class="text-sm text-amber-700 dark:text-amber-400" role="status">{warning}</p>
  {/if}

  <div class="space-y-2 border-t border-border pt-4">
    <h3 id="host-locations-heading" class="text-sm font-medium text-foreground">Locations</h3>
    <ul class="space-y-2 text-sm" aria-labelledby="host-locations-heading">
      <li>
        <span class="font-medium text-foreground">Server:</span>
        {#if primaryWorkspacePath}
          <span class="font-mono break-all text-muted-foreground">{primaryWorkspacePath}</span>
        {:else}
          <span class="text-muted-foreground">No location on the server</span>
        {/if}
      </li>
      {#each runnerHosts as host (host.hostId)}
        {@const location = host.location}
        <li class="flex flex-wrap items-start justify-between gap-2">
          <div class="min-w-0 flex-1">
            <span class="font-medium text-foreground">{host.name}:</span>
            {#if location}
              {#if location.path}
                <span class="font-mono break-all text-muted-foreground">{location.path}</span>
                <span class="text-muted-foreground">({STATE_LABELS[location.state]})</span>
              {:else}
                <span class="text-muted-foreground">{STATE_LABELS[location.state]}</span>
              {/if}
              {#if location.error}
                <p class="break-words whitespace-pre-wrap text-red-600 dark:text-red-400">
                  {location.error}
                </p>
              {/if}
            {:else}
              <span class="text-muted-foreground">Not on this host</span>
            {/if}
          </div>
          <div class="flex items-center gap-2">
            {#if !location || location.state === 'failed'}
              {#if host.state !== 'online'}
                <span class="text-muted-foreground">{SETUP_BLOCKED_REASONS[host.state]}</span>
              {/if}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={host.state !== 'online'}
                aria-label={`Set up on ${host.name}`}
                onclick={() => openSetup(host)}
              >
                Set up
              </Button>
            {/if}
            {#if location}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={removingHostId === host.hostId}
                aria-label={`Remove from ${host.name}`}
                onclick={() => handleRemove(host)}
              >
                Remove
              </Button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
    {#if removeError}
      <p role="alert" class="text-sm text-red-600 dark:text-red-400">{removeError}</p>
    {/if}
  </div>
</section>

{#if setupHost}
  {#key setupHost.hostId}
    <ProjectHostSetupDialog
      projectId={projectHosts.projectId}
      projectKind={projectHosts.projectKind}
      hasRemote={projectHosts.hasRemote}
      host={setupHost}
      bind:open={setupOpen}
    />
  {/key}
{/if}
