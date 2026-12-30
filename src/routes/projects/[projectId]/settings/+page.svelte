<script lang="ts">
  import { parseProviderOptionValue, providerOptionValue } from '#lib/utils/launch_target.js';
  import { onMount } from 'svelte';
  import { refreshAll, afterNavigate } from '$app/navigation';
  import { getProjectHosts } from '#lib/remote/project_hosts.remote.js';
  import { updateProjectSettings } from '#lib/remote/project_settings.remote.js';
  import {
    getContrastTextColor,
    getProjectAbbreviation,
    getProjectColor,
    PROJECT_COLOR_PALETTE,
  } from '#lib/stores/project.svelte.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { Switch } from '#lib/components/ui/switch/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import type { PageData } from './$types';
  import type { ProjectSidebarVisibility } from '#lib/server/db_queries.js';
  import { isDraftPreparationEnabled } from '$tim/draft_preparation/settings.js';
  import SidebarVisibilityControl from '#lib/components/SidebarVisibilityControl.svelte';
  import { settingsTabUrl } from '#lib/utils/settings_tabs.js';
  import ProjectHostSettings from '#lib/components/ProjectHostSettings.svelte';
  import ProjectIdentitySettings from '#lib/components/ProjectIdentitySettings.svelte';
  import ProjectAgentSettings from '#lib/components/ProjectAgentSettings.svelte';
  import { parseProjectAgentSetting } from '$tim/project_agent/settings.js';

  let { data }: { data: PageData } = $props();

  const sessionManager = useSessionManager();

  let numericProjectId = $derived(Number(data.projectId));

  // Not in the page data: a refresh of the hosts must not reset the unsaved settings.
  let projectHosts = $derived(await getProjectHosts({ projectId: numericProjectId }));

  onMount(() =>
    sessionManager.onEvent((eventName) => {
      if (eventName === 'host:updated') {
        void getProjectHosts({ projectId: numericProjectId }).refresh();
      }
    })
  );

  let displayName = $derived(data.currentProject?.displayName ?? 'Unknown');
  let autoAbbreviation = $derived(getProjectAbbreviation(displayName));
  let autoColor = $derived(getProjectColor(displayName));

  let serverFeatured = $derived((data.settings.featured as boolean) ?? true);
  let serverSidebarVisibility: ProjectSidebarVisibility = $derived(
    data.settings.sidebarVisibility === 'show' || data.settings.sidebarVisibility === 'hide'
      ? data.settings.sidebarVisibility
      : 'auto'
  );
  let serverAbbreviation = $derived((data.settings.abbreviation as string | undefined) ?? '');
  let serverColor = $derived((data.settings.color as string | undefined) ?? '');
  let serverBranchPrefix = $derived((data.settings.branchPrefix as string | undefined) ?? '');
  let serverAutoRun = $derived(
    (data.settings.autoRun as { enabled: boolean; maxConcurrent: number | null } | undefined) ?? {
      enabled: false,
      maxConcurrent: null,
    }
  );
  let serverDraftPreparation = $derived(isDraftPreparationEnabled(data.settings.draftPreparation));
  let serverProjectAgent = $derived(parseProjectAgentSetting(data.settings.projectAgent));
  let serverHostPolicyMode = $derived(data.hostPolicy.mode);
  // A host ID, or the option value of a provider.
  let serverHostPolicyTarget = $derived.by((): string => {
    const policy = data.hostPolicy;
    if ('hostId' in policy) return policy.hostId;
    return 'provider' in policy ? providerOptionValue(policy.provider) : '';
  });
  let serverTagHostRules = $derived(data.tagHostRules);
  let baseRevisions = $derived({
    featured: data.settingMetadata.featured?.revision ?? 0,
    sidebarVisibility: data.settingMetadata.sidebarVisibility?.revision ?? 0,
    abbreviation: data.settingMetadata.abbreviation?.revision ?? 0,
    color: data.settingMetadata.color?.revision ?? 0,
    branchPrefix: data.settingMetadata.branchPrefix?.revision ?? 0,
    autoRun: data.settingMetadata.autoRun?.revision ?? 0,
    draftPreparation: data.settingMetadata.draftPreparation?.revision ?? 0,
    hostPolicy: data.settingMetadata.hostPolicy?.revision ?? 0,
    tagHostRules: data.settingMetadata.tagHostRules?.revision ?? 0,
    projectAgent: data.settingMetadata.projectAgent?.revision ?? 0,
  });

  let featured = $derived(serverFeatured);
  let sidebarVisibility = $derived(serverSidebarVisibility);
  let abbreviation = $derived(serverAbbreviation);
  let color = $derived(serverColor);
  let branchPrefix = $derived(serverBranchPrefix);
  let autoRunEnabled = $derived(serverAutoRun.enabled);
  let draftPreparation = $derived(serverDraftPreparation);
  let autoRunMaxConcurrent = $derived(
    serverAutoRun.maxConcurrent === null ? '' : String(serverAutoRun.maxConcurrent)
  );
  let projectAgent = $derived(serverProjectAgent);
  let projectAgentChanged = $derived(
    JSON.stringify(projectAgent) !== JSON.stringify(serverProjectAgent)
  );
  let hostPolicyMode = $derived(serverHostPolicyMode);
  let hostPolicyTarget = $derived(serverHostPolicyTarget);
  let hostPolicyChanged = $derived(
    hostPolicyMode !== serverHostPolicyMode ||
      (hostPolicyMode !== 'any' && hostPolicyTarget !== serverHostPolicyTarget)
  );
  let tagHostRules = $derived(serverTagHostRules);
  let tagHostRulesChanged = $derived(
    JSON.stringify(tagHostRules) !== JSON.stringify(serverTagHostRules)
  );
  let hasChanges = $derived(
    featured !== serverFeatured ||
      sidebarVisibility !== serverSidebarVisibility ||
      abbreviation !== serverAbbreviation ||
      color !== serverColor ||
      branchPrefix !== serverBranchPrefix ||
      draftPreparation !== serverDraftPreparation ||
      hostPolicyChanged ||
      tagHostRulesChanged ||
      projectAgentChanged ||
      autoRunEnabled !== serverAutoRun.enabled ||
      autoRunMaxConcurrent !==
        (serverAutoRun.maxConcurrent === null ? '' : String(serverAutoRun.maxConcurrent))
  );

  let submitting = $state(false);
  let errorMessage: string | null = $state(null);

  afterNavigate(({ from, to }) => {
    if (from && to && from.url.pathname !== to.url.pathname) {
      submitting = false;
      errorMessage = null;
    }
  });

  async function handleSave() {
    if (Number.isNaN(numericProjectId)) return;

    submitting = true;
    errorMessage = null;
    try {
      const updates: Array<{ setting: string; value: unknown; baseRevision: number }> = [];

      if (featured !== serverFeatured) {
        updates.push({
          setting: 'featured',
          value: featured,
          baseRevision: baseRevisions.featured,
        });
      }
      if (sidebarVisibility !== serverSidebarVisibility) {
        updates.push({
          setting: 'sidebarVisibility',
          // An empty string clears the setting, which means automatic.
          value: sidebarVisibility === 'auto' ? '' : sidebarVisibility,
          baseRevision: baseRevisions.sidebarVisibility,
        });
      }
      if (abbreviation !== serverAbbreviation) {
        updates.push({
          setting: 'abbreviation',
          value: abbreviation,
          baseRevision: baseRevisions.abbreviation,
        });
      }
      if (color !== serverColor) {
        updates.push({ setting: 'color', value: color, baseRevision: baseRevisions.color });
      }
      if (branchPrefix !== serverBranchPrefix) {
        updates.push({
          setting: 'branchPrefix',
          value: branchPrefix,
          baseRevision: baseRevisions.branchPrefix,
        });
      }
      if (
        autoRunEnabled !== serverAutoRun.enabled ||
        autoRunMaxConcurrent !==
          (serverAutoRun.maxConcurrent === null ? '' : String(serverAutoRun.maxConcurrent))
      ) {
        const maxConcurrent =
          autoRunMaxConcurrent.trim() === '' ? null : Number(autoRunMaxConcurrent);
        if (
          (autoRunEnabled && maxConcurrent === null) ||
          (maxConcurrent !== null && (!Number.isInteger(maxConcurrent) || maxConcurrent < 1))
        ) {
          throw new Error('Enter a positive concurrency limit for automatic execution.');
        }
        updates.push({
          setting: 'autoRun',
          value: { enabled: autoRunEnabled, maxConcurrent },
          baseRevision: baseRevisions.autoRun,
        });
      }

      if (draftPreparation !== serverDraftPreparation) {
        updates.push({
          setting: 'draftPreparation',
          value: { enabled: draftPreparation },
          baseRevision: baseRevisions.draftPreparation,
        });
      }

      if (projectAgentChanged) {
        updates.push({
          setting: 'projectAgent',
          value: projectAgent,
          baseRevision: baseRevisions.projectAgent,
        });
      }

      // Send the policy only when it changed: the server refuses a policy for a removed host, and
      // that must not block the other settings.
      // An invalid policy is not writable, so it is sent only after the user chose a mode.
      if (hostPolicyChanged && hostPolicyMode !== 'invalid') {
        if (hostPolicyMode !== 'any' && !hostPolicyTarget) {
          throw new Error('Choose a host for the host policy.');
        }
        const provider = parseProviderOptionValue(hostPolicyTarget);
        updates.push({
          setting: 'hostPolicy',
          // An empty string clears the setting, which means any host.
          value:
            hostPolicyMode === 'any'
              ? ''
              : {
                  mode: hostPolicyMode,
                  ...(provider ? { provider } : { hostId: hostPolicyTarget }),
                },
          baseRevision: baseRevisions.hostPolicy,
        });
      }

      // Like the policy, send the rules only when they changed: the server refuses a removed host.
      if (tagHostRulesChanged) {
        updates.push({
          setting: 'tagHostRules',
          value: tagHostRules,
          baseRevision: baseRevisions.tagHostRules,
        });
      }

      if (updates.length === 0) return;

      await updateProjectSettings({ projectId: numericProjectId, settings: updates });
      await refreshAll();
    } catch (err) {
      errorMessage = extractRemoteErrorMessage(err);
    } finally {
      submitting = false;
    }
  }
</script>

<div class="h-full overflow-y-auto p-6">
  <div class="mb-6">
    <h1 class="text-xl font-semibold text-foreground">Project Settings</h1>
    <p class="mt-1 text-sm text-muted-foreground">Configure settings for this project.</p>
  </div>

  <div class="space-y-6">
    {#if data.currentProject}
      <ProjectIdentitySettings
        project={{
          id: data.currentProject.id,
          name: data.currentProject.name,
          description: data.currentProject.description,
          displayName: data.currentProject.displayName,
          origin: data.currentProject.origin,
          archivedAt: data.currentProject.archivedAt,
        }}
        primaryWorkspacePath={projectHosts.primaryWorkspacePath}
      />
    {/if}

    <ProjectHostSettings
      bind:mode={hostPolicyMode}
      bind:target={hostPolicyTarget}
      bind:tagHostRules
      knownTags={data.knownTags}
      {projectHosts}
    />

    <div class="rounded-lg border border-border p-4">
      <div class="flex items-center justify-between">
        <div>
          <Label for="featured-toggle" class="text-sm font-medium text-foreground">Featured</Label>
          <p class="text-sm text-muted-foreground">
            Featured projects appear in the main sidebar list. Non-featured projects are grouped in
            a collapsed section.
          </p>
        </div>
        <Switch id="featured-toggle" bind:checked={featured} />
      </div>
    </div>

    <div class="rounded-lg border border-border p-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p class="text-sm font-medium text-foreground">Show in Sidebar</p>
          <p class="text-sm text-muted-foreground">
            Automatic shows the project unless tim only discovered it. To change this for all
            projects, use the <a href={settingsTabUrl(data.projectId, 'projects')} class="underline"
              >Projects</a
            > settings.
          </p>
        </div>
        <SidebarVisibilityControl
          label="Show in sidebar"
          value={sidebarVisibility}
          onchange={(value) => (sidebarVisibility = value)}
        />
      </div>
    </div>

    <div class="rounded-lg border border-border p-4">
      <div class="space-y-3">
        <div>
          <Label for="abbreviation-input" class="text-sm font-medium text-foreground"
            >Sidebar Abbreviation</Label
          >
          <p class="text-sm text-muted-foreground">
            Short label (up to 4 characters) shown in the collapsed sidebar. Defaults to "{autoAbbreviation}".
          </p>
        </div>
        <Input
          id="abbreviation-input"
          maxlength={4}
          placeholder={autoAbbreviation}
          bind:value={abbreviation}
          class="w-32"
        />
      </div>
    </div>

    <div class="rounded-lg border border-border p-4">
      <div class="space-y-3">
        <div>
          <Label class="text-sm font-medium text-foreground">Sidebar Color</Label>
          <p class="text-sm text-muted-foreground">
            Avatar color in the collapsed sidebar. Defaults to the automatically assigned color.
          </p>
        </div>
        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            class="flex h-8 w-8 items-center justify-center rounded-md border-2 text-xs font-medium {color ===
            ''
              ? 'border-blue-500'
              : 'border-transparent hover:border-gray-400'}"
            style="background-color: {autoColor}; color: {getContrastTextColor(autoColor)};"
            title="Default (auto-assigned)"
            aria-label="Default (auto-assigned)"
            aria-pressed={color === ''}
            onclick={() => (color = '')}
          >
            A
          </button>
          {#each PROJECT_COLOR_PALETTE as paletteColor}
            <button
              type="button"
              class="h-8 w-8 rounded-md border-2 {color === paletteColor
                ? 'border-blue-500'
                : 'border-transparent hover:border-gray-400'}"
              style="background-color: {paletteColor};"
              title={paletteColor}
              aria-label="Color {paletteColor}"
              aria-pressed={color === paletteColor}
              onclick={() => (color = paletteColor)}
            ></button>
          {/each}
        </div>
      </div>
    </div>

    <div class="rounded-lg border border-border p-4">
      <div class="space-y-3">
        <div>
          <Label for="branch-prefix-input" class="text-sm font-medium text-foreground"
            >Branch Prefix</Label
          >
          <p class="text-sm text-muted-foreground">
            Prefix to prepend to auto-generated branch names (e.g. "di/" produces
            "di/123-feature-name"). A separator (/, -, or _) is appended automatically if missing.
          </p>
        </div>
        <Input
          id="branch-prefix-input"
          maxlength={20}
          placeholder="e.g. di/"
          bind:value={branchPrefix}
          class="w-40"
        />
      </div>
    </div>

    <div class="rounded-lg border border-border p-4">
      <div class="space-y-4">
        <div class="flex items-center justify-between gap-4">
          <div>
            <Label for="auto-run-toggle" class="text-sm font-medium text-foreground"
              >Automatic Plan Execution</Label
            >
            <p class="text-sm text-muted-foreground">
              Run queued plans when their dependencies are complete.
            </p>
          </div>
          <Switch id="auto-run-toggle" bind:checked={autoRunEnabled} />
        </div>
        <div class="space-y-2">
          <Label for="auto-run-limit" class="text-sm font-medium text-foreground"
            >Concurrent Plans</Label
          >
          <Input
            id="auto-run-limit"
            type="text"
            inputmode="numeric"
            pattern="[1-9][0-9]*"
            placeholder="Enter a limit"
            bind:value={autoRunMaxConcurrent}
            class="w-40"
          />
        </div>
      </div>
    </div>

    <div class="rounded-lg border border-border p-4">
      <div class="flex items-center justify-between gap-4">
        <div>
          <Label for="draft-preparation-toggle" class="text-sm font-medium text-foreground"
            >Draft Preparation</Label
          >
          <p class="text-sm text-muted-foreground">
            When an agent run ends with a draft PR, tim posts one review and runs one unattended fix
            session for it. Review items that need your decision stay open. This runs on the machine
            that ran the agent, while its web server runs.
          </p>
        </div>
        <Switch id="draft-preparation-toggle" bind:checked={draftPreparation} />
      </div>
    </div>

    <ProjectAgentSettings
      value={projectAgent}
      modelOptions={data.agentModelOptions}
      onchange={(value) => (projectAgent = value)}
    />

    <div class="flex items-center gap-3">
      <Button disabled={submitting || !hasChanges} onclick={handleSave}>
        {submitting ? 'Saving...' : 'Save Settings'}
      </Button>
      {#if errorMessage}
        <p class="text-sm text-red-600 dark:text-red-400">{errorMessage}</p>
      {/if}
    </div>
  </div>
</div>
