<script lang="ts">
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Checkbox } from '$lib/components/ui/checkbox/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { setUpProjectOnHost } from '$lib/remote/project_hosts.remote.js';
  import type {
    ProjectHostLocationView,
    ProjectHostSetupResult,
  } from '$lib/types/project_hosts.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import type { ProjectKind } from '$tim/db/project.js';
  import DirectoryInput from './DirectoryInput.svelte';

  type Method = 'clone' | 'existing';

  let {
    projectId,
    projectKind,
    hasRemote,
    host,
    open = $bindable(false),
    onDone = undefined,
  }: {
    projectId: number;
    projectKind: ProjectKind;
    /** True when the project has a remote URL to clone. */
    hasRemote: boolean;
    /** The runner host. The parent must use a new component for a different host. */
    host: { hostId: string; name: string };
    open?: boolean;
    /** Called only when the location is ready. */
    onDone?: (location: ProjectHostLocationView) => void;
  } = $props();

  const id = $props.id();

  let canClone = $derived(projectKind === 'repository' && hasRemote);
  // Writable: the user chooses the method.
  let method = $derived<Method>(canClone ? 'clone' : 'existing');
  let clonePath = $state('');
  let existingPath = $state('');
  let create = $state(false);

  let working = $state(false);
  let errorMessage = $state<string | null>(null);
  let result = $state.raw<ProjectHostSetupResult | null>(null);

  function clearOutcome(): void {
    errorMessage = null;
    result = null;
  }

  function close(): void {
    open = false;
    clearOutcome();
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (working) return;
    clearOutcome();
    if (method === 'existing' && !existingPath.trim()) {
      errorMessage = 'Enter a directory.';
      return;
    }
    working = true;
    try {
      const target = { projectId, hostId: host.hostId };
      const outcome = await setUpProjectOnHost(
        method === 'clone'
          ? { ...target, method, path: clonePath.trim() || undefined }
          : {
              ...target,
              method,
              path: existingPath.trim(),
              ...(projectKind === 'directory' ? { create } : {}),
            }
      );
      if (outcome.location.state === 'ready') {
        // When the user closed the dialog, the next opening must not show this result.
        if (open) result = outcome;
        onDone?.(outcome.location);
      } else {
        errorMessage = outcome.location.error ?? 'The setup failed.';
      }
    } catch (err) {
      errorMessage = extractRemoteErrorMessage(err);
    } finally {
      working = false;
    }
  }
</script>

<Dialog.Root
  bind:open
  onOpenChange={(next) => {
    if (!next) clearOutcome();
  }}
>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>Set up on {host.name}</Dialog.Title>
      <Dialog.Description>Choose where the project is on this host.</Dialog.Description>
    </Dialog.Header>

    {#if result}
      <div role="status" class="space-y-1 text-sm">
        <p>The project is ready on {host.name}.</p>
        <p class="font-mono break-all text-muted-foreground">{result.location.path}</p>
        {#if result.note}
          <p class="text-muted-foreground">{result.note}</p>
        {/if}
      </div>
      <Dialog.Footer>
        <Button type="button" onclick={close}>Close</Button>
      </Dialog.Footer>
    {:else}
      <form class="flex min-w-0 flex-col gap-3" onsubmit={submit}>
        <!-- `contents` keeps the layout. The fieldset disables all fields while a setup runs. -->
        <fieldset disabled={working} class="contents">
          {#if canClone}
            <div role="group" aria-label="Setup method" class="flex flex-col gap-1">
              {#each [{ value: 'clone', label: 'Clone the repository' }, { value: 'existing', label: 'Use an existing directory' }] as const as item (item.value)}
                <label class="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name={`${id}-method`}
                    value={item.value}
                    checked={method === item.value}
                    onchange={() => {
                      method = item.value;
                      clearOutcome();
                    }}
                  />
                  {item.label}
                </label>
              {/each}
            </div>
          {/if}

          {#if method === 'clone'}
            <div class="space-y-1">
              <DirectoryInput hostId={host.hostId} bind:value={clonePath} />
              <p class="text-sm text-muted-foreground">
                The target directory of the clone. Leave it empty to use the default directory on
                the host.
              </p>
            </div>
          {:else}
            <div class="space-y-1">
              <DirectoryInput hostId={host.hostId} bind:value={existingPath} />
              <p class="text-sm text-muted-foreground">
                {projectKind === 'directory'
                  ? 'The directory of the project on the host.'
                  : 'A checkout of the project repository on the host.'}
              </p>
            </div>
            {#if projectKind === 'directory'}
              <div class="flex items-center gap-2">
                <Checkbox id={`${id}-create`} bind:checked={create} disabled={working} />
                <Label for={`${id}-create`}>Create the directory if it does not exist</Label>
              </div>
            {/if}
          {/if}
        </fieldset>

        {#if working}
          <p role="status" class="text-sm text-muted-foreground">
            {method === 'clone'
              ? `Cloning on ${host.name}...`
              : `Checking the directory on ${host.name}...`}
          </p>
        {/if}
        {#if errorMessage}
          <p
            role="alert"
            class="max-h-40 overflow-y-auto text-sm break-words whitespace-pre-wrap text-red-600 dark:text-red-400"
          >
            {errorMessage}
          </p>
        {/if}

        <Dialog.Footer>
          <Button type="button" variant="outline" disabled={working} onclick={close}>Cancel</Button>
          <Button type="submit" disabled={working}>Set up</Button>
        </Dialog.Footer>
      </form>
    {/if}
  </Dialog.Content>
</Dialog.Root>
