<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { toast } from 'svelte-sonner';
  import DirectoryInput from '#lib/components/DirectoryInput.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Checkbox } from '#lib/components/ui/checkbox/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { RadioGroup, RadioGroupItem } from '#lib/components/ui/radio-group/index.js';
  import { Textarea } from '#lib/components/ui/textarea/index.js';
  import { listHostsWithStatus } from '#lib/remote/hosts.remote.js';
  import {
    createProject,
    detectNewProject,
    type NewProjectDetection,
  } from '#lib/remote/projects.remote.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import {
    buildCreateRequest,
    buildDetectRequest,
    defaultHostPolicy,
    detectionRows,
    hasExistingCreatedProject,
    HOST_STATE_LABELS,
    newProjectHosts,
    type NewProjectHost,
    type NewProjectSource,
    type NewProjectSourceRequest,
  } from '#lib/utils/new_project.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import type { HostPolicy } from '$tim/projects/host_policy.js';

  const SOURCES: Array<{
    value: NewProjectSource;
    label: string;
    help: (hostText: string) => string;
  }> = [
    {
      value: 'local',
      label: 'Local repository',
      help: (hostText) => `A Git or jj checkout on ${hostText}.`,
    },
    {
      value: 'git-url',
      label: 'Git URL',
      help: (hostText) => `tim clones the repository on ${hostText}.`,
    },
    {
      value: 'directory',
      label: 'Directory',
      help: (hostText) => `A plain directory on ${hostText} for general work or a knowledge base.`,
    },
  ];

  const HOST_POLICIES: Array<{ mode: HostPolicy['mode']; label: string; help: string }> = [
    { mode: 'required', label: 'Required', help: 'Chats always use this host.' },
    {
      mode: 'default',
      label: 'Default',
      help: 'Chats use this host, but you can choose a different host.',
    },
    {
      mode: 'any',
      label: 'Any',
      help: 'You choose the host of each chat. The server is preselected.',
    },
  ];

  const sessionManager = useSessionManager();

  // No `await`: the page also works with the server while the list loads or when it fails.
  let hostsQuery = $derived(listHostsWithStatus());
  let hosts = $derived(newProjectHosts(hostsQuery.current ?? []));

  onMount(() =>
    sessionManager.onEvent((eventName) => {
      if (eventName === 'host:updated') void listHostsWithStatus().refresh();
    })
  );

  // Step 1 state
  /** Null is the server. */
  let selectedHostId: string | null = $state(null);
  let source: NewProjectSource = $state('local');
  let path = $state('');
  let url = $state('');
  let cloneTarget = $state('');
  let createDirectory = $state(false);
  let detecting = $state(false);
  let detectError: string | null = $state(null);

  // Step 2 state
  let detectedRequest = $state.raw<NewProjectSourceRequest | null>(null);
  let detection = $state.raw<NewProjectDetection | null>(null);
  let step = $derived(detection ? 2 : 1);
  let name = $state('');
  let description = $state('');
  let projectAgent = $state(true);
  /** The clone target in step 2. A change needs a new detection before the create. */
  let confirmCloneTarget = $state('');
  /** Null for a project on the server. */
  let hostPolicy = $state.raw<HostPolicy | null>(null);
  let creating = $state(false);
  let createError: string | null = $state(null);

  // Step 2 always uses the host that was checked.
  let hostId = $derived(detectedRequest ? (detectedRequest.hostId ?? null) : selectedHostId);
  let host = $derived(hosts.find((item) => item.hostId === hostId));
  let hostName = $derived(host?.name ?? hostId ?? 'Server');
  let hostText = $derived(hostId === null ? 'the server host' : hostName);
  // Why the selected host cannot be used. The page never changes to a different host.
  let hostProblem = $derived.by((): string | null => {
    if (!host) return `Host ${hostName} is not available.`;
    return host.state === 'online'
      ? null
      : `Host ${host.name} cannot be used: ${HOST_STATE_LABELS[host.state]}`;
  });

  let detectRequest = $derived(
    buildDetectRequest({ hostId: selectedHostId, source, path, url, cloneTarget, createDirectory })
  );
  let rows = $derived(detection ? detectionRows(detection, { hostId, name: hostName }) : []);
  // On a runner host, an empty target is a valid change: the host then chooses the directory.
  let cloneTargetChanged = $derived(
    detection?.source === 'git-url' &&
      (hostId !== null || confirmCloneTarget.trim() !== '') &&
      confirmCloneTarget.trim() !== detection.targetDirectory
  );
  let canCreate = $derived(
    detection !== null &&
      detection.action !== 'refuse' &&
      !cloneTargetChanged &&
      name.trim() !== '' &&
      !creating &&
      !detecting
  );

  function hostLabel({ hostId: id, name: label, state }: NewProjectHost): string {
    const suffix = state === 'online' ? '' : ` — ${HOST_STATE_LABELS[state]}`;
    return `${label}${id === null ? ' (server)' : ''}${suffix}`;
  }

  function chooseHostPolicy(mode: string): void {
    if (hostId === null) return;
    hostPolicy = mode === 'default' || mode === 'required' ? { mode, hostId } : { mode: 'any' };
  }

  async function runDetection(request: NewProjectSourceRequest): Promise<NewProjectDetection> {
    const result = await detectNewProject(request);
    detectedRequest = request;
    detection = result;
    confirmCloneTarget = result.targetDirectory;
    return result;
  }

  async function handleDetect(): Promise<void> {
    if (!detectRequest || hostProblem || detecting) return;
    detecting = true;
    detectError = null;
    try {
      const result = await runDetection(detectRequest);
      name = result.suggestedName;
      description = '';
      projectAgent = true;
      hostPolicy = defaultHostPolicy(hostId);
      createError = null;
    } catch (err) {
      detectError = extractRemoteErrorMessage(err) || 'Failed to check the source';
    } finally {
      detecting = false;
    }
  }

  async function handleCheckAgain(): Promise<void> {
    if (detectedRequest?.source !== 'git-url' || detecting) return;
    detecting = true;
    createError = null;
    try {
      const directory = confirmCloneTarget.trim();
      await runDetection({
        source: 'git-url',
        url: detectedRequest.url,
        ...(directory ? { directory } : {}),
        ...(hostId ? { hostId } : {}),
      });
    } catch (err) {
      createError = extractRemoteErrorMessage(err) || 'Failed to check the source';
    } finally {
      detecting = false;
    }
  }

  function handleBack(): void {
    detection = null;
    detectedRequest = null;
    createError = null;
  }

  async function handleCreate(): Promise<void> {
    if (!detection || !detectedRequest || !canCreate) return;
    creating = true;
    createError = null;
    try {
      const result = await createProject(
        buildCreateRequest(detectedRequest, detection, {
          name,
          description,
          projectAgent,
          hostPolicy,
        })
      );
      toast.success(`Project "${result.displayName}" is ready`);
      await goto(`/projects/${result.projectId}/sessions`, { refreshAll: true });
    } catch (err) {
      createError = extractRemoteErrorMessage(err) || 'Failed to create the project';
    } finally {
      creating = false;
    }
  }
</script>

<div class="w-full max-w-2xl space-y-6">
  <div>
    <h1 class="text-xl font-semibold text-foreground">New Project</h1>
    <p class="mt-1 text-sm text-muted-foreground">
      {step === 1
        ? 'Choose where the project comes from.'
        : 'Check the detected values, then create the project.'}
    </p>
  </div>

  {#if step === 1}
    <div class="space-y-4 rounded-lg border border-border p-4">
      <div class="space-y-2">
        <Label for="new-project-host" class="text-sm font-medium text-foreground">Host</Label>
        <select
          id="new-project-host"
          class="h-9 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground"
          disabled={detecting}
          value={selectedHostId ?? ''}
          onchange={(event) => {
            selectedHostId = event.currentTarget.value || null;
            detectError = null;
          }}
        >
          {#if !host}
            <!-- Without this option, the select shows a host that is not selected. -->
            <option value={selectedHostId ?? ''} disabled>{hostName} — Not available</option>
          {/if}
          {#each hosts as item (item.hostId)}
            <option value={item.hostId ?? ''} disabled={item.state !== 'online'}>
              {hostLabel(item)}
            </option>
          {/each}
        </select>
        {#if hostProblem}
          <p class="text-sm text-red-600 dark:text-red-400" role="alert">{hostProblem}</p>
        {/if}
      </div>
      <div class="space-y-2">
        <Label class="text-sm font-medium text-foreground">Source</Label>
        <RadioGroup bind:value={source}>
          {#each SOURCES as option (option.value)}
            <div class="flex items-start gap-2">
              <RadioGroupItem value={option.value} id="source-{option.value}" class="mt-0.5" />
              <div>
                <Label for="source-{option.value}" class="cursor-pointer text-sm">
                  {option.label}
                </Label>
                <p class="text-xs text-muted-foreground">{option.help(hostText)}</p>
              </div>
            </div>
          {/each}
        </RadioGroup>
      </div>

      {#if source === 'git-url'}
        <div class="space-y-2">
          <Label for="new-project-url" class="text-sm font-medium">Git URL</Label>
          <Input
            id="new-project-url"
            bind:value={url}
            placeholder="git@github.com:owner/repo.git"
            autocomplete="off"
          />
        </div>
        <div class="space-y-2">
          <Label for="new-project-clone-target" class="text-sm font-medium">
            Target directory (optional)
          </Label>
          <DirectoryInput
            hostId={selectedHostId}
            id="new-project-clone-target"
            bind:value={cloneTarget}
          />
          <p class="text-xs text-muted-foreground">
            Leave empty to clone into the tim data directory on {hostText}.
          </p>
        </div>
      {:else}
        <div class="space-y-2">
          <Label for="new-project-path" class="text-sm font-medium">Path</Label>
          <DirectoryInput hostId={selectedHostId} id="new-project-path" bind:value={path} />
        </div>
        {#if source === 'directory'}
          <label class="flex items-center gap-2">
            <Checkbox bind:checked={createDirectory} />
            <span class="text-sm">Create the directory if it does not exist</span>
          </label>
        {/if}
      {/if}
    </div>

    <div class="flex items-center gap-3">
      <Button disabled={!detectRequest || hostProblem !== null || detecting} onclick={handleDetect}>
        {detecting ? 'Checking...' : 'Check'}
      </Button>
      <a href="/projects/all/settings/projects" class="text-sm text-muted-foreground">Cancel</a>
      {#if detectError}
        <p class="text-sm text-red-600 dark:text-red-400" role="alert">{detectError}</p>
      {/if}
    </div>
  {:else if detection}
    <div class="space-y-4 rounded-lg border border-border p-4">
      <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm">
        {#each rows as row (row.label)}
          <dt class="text-muted-foreground">{row.label}</dt>
          <dd class="min-w-0 break-all text-foreground">
            {#if row.href}
              <a href={row.href} class="text-blue-600 hover:underline dark:text-blue-400"
                >{row.value}</a
              >
            {:else}
              {row.value}
            {/if}
          </dd>
        {/each}
      </dl>

      {#if detection.problems.length > 0}
        <div
          class="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
          role="alert"
        >
          <p class="font-medium">The project cannot be created:</p>
          <ul class="mt-1 list-disc pl-5">
            {#each detection.problems as problem (problem)}
              <li class="break-all">{problem}</li>
            {/each}
          </ul>
          {#if hasExistingCreatedProject(detection) && detection.existingProject}
            <p class="mt-2">
              <a
                href="/projects/{detection.existingProject.id}/sessions"
                class="font-medium underline"
              >
                Open {detection.existingProject.displayName}
              </a>
            </p>
          {/if}
        </div>
      {:else if detection.action === 'adopt' && detection.existingProject}
        <p
          class="rounded-md border border-blue-300 bg-blue-50 p-3 text-sm text-blue-900 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-100"
        >
          tim found this project before ({detection.existingProject.displayName}). The create adopts
          it and keeps its plans and settings.
        </p>
      {:else if detection.action === 'convert' && detection.existingProject}
        <p
          class="rounded-md border border-blue-300 bg-blue-50 p-3 text-sm text-blue-900 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-100"
        >
          The repository now has an origin remote. The create gives the project
          {detection.existingProject.displayName} the remote-based identity and keeps its plans and settings.
        </p>
      {/if}

      <div class="space-y-2">
        <Label for="new-project-name" class="text-sm font-medium">Name</Label>
        <Input id="new-project-name" bind:value={name} disabled={creating} />
      </div>
      <div class="space-y-2">
        <Label for="new-project-description" class="text-sm font-medium">
          Description (optional)
        </Label>
        <Textarea
          id="new-project-description"
          bind:value={description}
          disabled={creating}
          rows={3}
        />
      </div>
      {#if detection.action !== 'convert'}
        <div>
          <label class="flex items-center gap-2">
            <Checkbox bind:checked={projectAgent} disabled={creating} />
            <span class="text-sm">Enable the project agent</span>
          </label>
          {#if detection.action === 'adopt'}
            <p class="text-xs text-muted-foreground">
              A stored project agent setting of this project stays.
            </p>
          {/if}
        </div>
      {/if}
      {#if detection.source === 'git-url'}
        <div class="space-y-2">
          <Label for="new-project-confirm-target" class="text-sm font-medium">
            Target directory
          </Label>
          <div class="flex items-center gap-2">
            <div class="min-w-0 flex-1">
              <DirectoryInput
                {hostId}
                id="new-project-confirm-target"
                bind:value={confirmCloneTarget}
              />
            </div>
            <Button
              variant="outline"
              disabled={!cloneTargetChanged || detecting || creating}
              onclick={handleCheckAgain}
            >
              {detecting ? 'Checking...' : 'Check again'}
            </Button>
          </div>
          {#if hostId !== null}
            <p class="text-xs text-muted-foreground">
              Leave empty to clone into the tim data directory on {hostText}.
            </p>
          {/if}
          {#if cloneTargetChanged}
            <p class="text-xs text-muted-foreground">
              Check again to use the changed target directory.
            </p>
          {/if}
        </div>
      {/if}
      {#if hostPolicy}
        <div class="space-y-2">
          <Label id="new-project-host-policy" class="text-sm font-medium">
            Host policy for {hostName}
          </Label>
          <RadioGroup
            aria-labelledby="new-project-host-policy"
            disabled={creating}
            value={hostPolicy.mode}
            onValueChange={chooseHostPolicy}
          >
            {#each HOST_POLICIES as option (option.mode)}
              <div class="flex items-start gap-2">
                <RadioGroupItem value={option.mode} id="host-policy-{option.mode}" class="mt-0.5" />
                <div>
                  <Label for="host-policy-{option.mode}" class="cursor-pointer text-sm">
                    {option.label}
                  </Label>
                  <p class="text-xs text-muted-foreground">{option.help}</p>
                </div>
              </div>
            {/each}
          </RadioGroup>
          <p class="text-sm text-muted-foreground">
            {#if detection.action === 'create'}
              The project has no location on the server.
            {/if}
            Plan and PR actions run on {hostName}. Bots and Boardflow actions run only on the
            server.
          </p>
        </div>
      {/if}
    </div>

    <div class="flex flex-wrap items-center gap-3">
      <Button disabled={!canCreate} onclick={handleCreate}>
        {creating ? 'Creating...' : 'Create project'}
      </Button>
      <Button variant="outline" disabled={creating} onclick={handleBack}>Back</Button>
      {#if createError}
        <p class="text-sm whitespace-pre-line text-red-600 dark:text-red-400" role="alert">
          {createError}
        </p>
      {/if}
    </div>
  {/if}
</div>
