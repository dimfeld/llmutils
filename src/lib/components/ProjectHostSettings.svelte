<script lang="ts">
  import { Button } from '#lib/components/ui/button/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { removeProjectHostLocation } from '#lib/remote/project_hosts.remote.js';
  import type { HostState } from '#lib/types/host.js';
  import type { ProjectHosts, ProjectHostView } from '#lib/types/project_hosts.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import type { ProjectHostLocationState } from '$tim/db/project_host_location.js';
  import type { HostPolicyState } from '$tim/projects/host_policy.js';
  import { MANAGED_PROVIDER_LABELS } from '$tim/projects/provider_labels.js';
  import { describeProviderCost } from '#lib/utils/managed_display.js';
  import { parseProviderOptionValue, providerOptionValue } from '#lib/utils/launch_target.js';
  import type { ManagedMachineProvider } from '$tim/configSchema.js';
  import ProjectHostSetupDialog from './ProjectHostSetupDialog.svelte';
  import TagHostRulesEditor from './TagHostRulesEditor.svelte';
  import type { TagHostRule } from '$tim/projects/tag_host_rules.js';

  let {
    mode = $bindable(),
    target = $bindable(),
    tagHostRules = $bindable(),
    knownTags,
    projectHosts,
  }: {
    /** The draft policy. The parent saves it. `invalid` is a stored policy that cannot be read. */
    mode: HostPolicyState['mode'];
    /**
     * The host ID or the provider option value of the draft policy. Empty when nothing is chosen.
     */
    target: string;
    /** The draft tag rules. The parent saves them. */
    tagHostRules: TagHostRule[];
    knownTags: string[];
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

  const providers = Object.entries(MANAGED_PROVIDER_LABELS) as [ManagedMachineProvider, string][];

  let policyHost = $derived(hosts.find((host) => host.hostId === target));
  let policyProvider = $derived(parseProviderOptionValue(target));
  /** The data of the draft provider. It is missing for a provider that is not enabled. */
  let providerInfo = $derived(
    mode === 'any' || mode === 'invalid'
      ? undefined
      : projectHosts.providers.find((choice) => choice.provider === policyProvider)
  );

  let warning = $derived.by((): string | null => {
    if (mode === 'invalid') {
      return 'The stored host policy is not valid. Launches fail until you choose a policy again.';
    }
    if (mode === 'any' || !target) return null;
    if (policyProvider) {
      const label = MANAGED_PROVIDER_LABELS[policyProvider];
      if (!providerInfo) {
        return `${label} is not enabled on this server. Launches will fail until it is set up.`;
      }
      return providerInfo.projectAvailable
        ? null
        : `${label} cannot be used now: ${providerInfo.unavailableReason ?? 'Not available'}`;
    }
    if (!policyHost) return `The policy names host ${target}, which does not exist.`;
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
      {#if mode === 'invalid'}
        <option value="invalid" disabled>Not valid. Choose a policy.</option>
      {/if}
      <option value="any">Any host (the server is preselected)</option>
      <option value="default">Default host (you can choose a different host)</option>
      <option value="required">Required host (chats always use this host)</option>
    </select>
  </div>

  {#if mode === 'default' || mode === 'required'}
    <div class="space-y-2">
      <Label for="host-policy-host" class="text-sm font-medium text-foreground">Policy Host</Label>
      <select id="host-policy-host" class={selectClass} bind:value={target}>
        {#if !policyHost && !policyProvider}
          <option value={target} disabled>
            {target ? `${target} — Does not exist` : 'Choose a host'}
          </option>
        {/if}
        {#each hosts as host (host.hostId)}
          <option value={host.hostId}>
            {host.name}{host.kind === 'server' ? ' (server)' : ''}{host.state === 'revoked'
              ? ' (revoked)'
              : ''}
          </option>
        {/each}
        <optgroup label="Managed machines">
          {#each providers as [provider, label] (provider)}
            <option value={providerOptionValue(provider)}>{label}</option>
          {/each}
        </optgroup>
      </select>
    </div>
  {/if}

  {#if providerInfo}
    <p class="text-sm text-muted-foreground">{describeProviderCost(providerInfo)}</p>
  {/if}

  {#if warning}
    <p class="text-sm text-amber-700 dark:text-amber-400" role="status">{warning}</p>
  {/if}

  <TagHostRulesEditor bind:rules={tagHostRules} {hosts} {knownTags} ignored={mode === 'required'} />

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
