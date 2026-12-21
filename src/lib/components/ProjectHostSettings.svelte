<script module lang="ts">
  export interface ProjectSettingsHost {
    hostId: string;
    name: string;
    kind: 'server' | 'runner';
    revoked: boolean;
  }

  /** The location of the project on a runner host. */
  export interface ProjectSettingsLocation {
    hostId: string;
    path: string;
    state: ProjectHostLocationState;
    error: string | null;
  }
</script>

<script lang="ts">
  import { Label } from '$lib/components/ui/label/index.js';
  import type { ProjectHostLocationState } from '$tim/db/project_host_location.js';
  import type { HostPolicy } from '$tim/projects/host_policy.js';

  let {
    mode = $bindable(),
    hostId = $bindable(),
    hosts,
    locations,
    primaryWorkspacePath,
  }: {
    /** The draft policy. The parent saves it. */
    mode: HostPolicy['mode'];
    /** The host of the draft policy. Empty when no host is chosen. */
    hostId: string;
    hosts: ProjectSettingsHost[];
    locations: ProjectSettingsLocation[];
    /** The server location, or null when the project is not on the server. */
    primaryWorkspacePath: string | null;
  } = $props();

  const STATE_LABELS: Record<ProjectHostLocationState, string> = {
    ready: 'Ready',
    setting_up: 'Setting up',
    failed: 'Failed',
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
        : locations.some((location) => location.hostId === hostId && location.state === 'ready');
    return hasLocation
      ? null
      : `Host ${policyHost.name} has no ready location of this project. Chats on this host will fail until the project is set up there.`;
  });

  function hostName(id: string): string {
    return hosts.find((host) => host.hostId === id)?.name ?? id;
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
            {host.name}{host.kind === 'server' ? ' (server)' : ''}{host.revoked ? ' (revoked)' : ''}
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
      {#each locations as location (location.hostId)}
        <li>
          <span class="font-medium text-foreground">{hostName(location.hostId)}:</span>
          <span class="font-mono break-all text-muted-foreground">{location.path}</span>
          <span class="text-muted-foreground">({STATE_LABELS[location.state]})</span>
          {#if location.error}
            <p class="break-words text-red-600 dark:text-red-400">{location.error}</p>
          {/if}
        </li>
      {/each}
    </ul>
  </div>
</section>
