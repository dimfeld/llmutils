<script lang="ts">
  import { untrack } from 'svelte';
  import type { ChatExecutorOption, ChatPrompt } from '$tim/configSchema.js';
  import { ClaudeCodeExecutorName } from '$tim/executors/schemas.js';
  import { chatExecutorLabel, chatOptionKey } from '#lib/utils/chat_executor_options.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Textarea } from '#lib/components/ui/textarea/index.js';
  import { getOptionShortcutNumber } from '#lib/utils/keyboard_shortcuts.js';
  import { parseProviderOptionValue, providerOptionValue } from '#lib/utils/launch_target.js';
  import { describeProviderCost } from '#lib/utils/managed_display.js';
  import type { ChatLaunchHost, ChatLaunchHostOptions } from '#lib/types/chat_launch.js';
  import type { ManagedMachineProvider } from '$tim/configSchema.js';
  import DirectoryInput from './DirectoryInput.svelte';
  import OptionRowButton from './OptionRowButton.svelte';
  import ProjectHostSetupDialog from './ProjectHostSetupDialog.svelte';

  /** Where a new chat runs. Only the new-chat dialog (with `launch`) gives a placement. */
  export interface ChatPlacement {
    hostId: string | null;
    /** A managed machine provider that the user chose. The policy provider needs none. */
    provider?: ManagedMachineProvider;
    /** Set in directory mode: a chat without a project in this directory. */
    directory?: string;
  }

  export interface ChatLaunchChoices extends ChatLaunchHostOptions {
    /** True when a project chat is possible: the dialog was opened in a project. */
    hasProject: boolean;
  }

  const LAST_HOST_STORAGE_KEY = 'tim:chat-launch-host';

  let {
    open,
    options,
    prompts = [],
    onOpenChange,
    onselect,
    title = 'Start Chat Session',
    modelOnly = false,
    launch = undefined,
    note = undefined,
  }: {
    open: boolean;
    options: ChatExecutorOption[];
    /** Named prompts shown on the left. Choosing one replaces the initial prompt text. */
    prompts?: ChatPrompt[];
    onOpenChange: (open: boolean) => void;
    /**
     * Called with the chosen option, the trimmed initial prompt, and the trimmed custom session
     * title. Each text value is undefined when the user left it empty. The parent must close the
     * dialog in this callback and show the launch progress itself.
     */
    onselect: (
      option: ChatExecutorOption,
      initialPrompt: string | undefined,
      sessionTitle: string | undefined,
      placement?: ChatPlacement
    ) => void;
    title?: string;
    /** Hide the text fields, for a chat whose first message and title are fixed. */
    modelOnly?: boolean;
    /**
     * Show the host selector and the project/directory mode, for a new chat. Other chats (plan,
     * PR, inbox, correct) do not set this and always start on the server.
     */
    launch?: ChatLaunchChoices;
    /** A line about the chat, for example the host that the page selected for it. */
    note?: string;
  } = $props();

  let hasProject = $derived(launch?.hasProject ?? false);
  // Writable: the user switches the mode. It resets when the dialog moves to or from a project.
  let mode = $derived<'project' | 'directory'>(hasProject ? 'project' : 'directory');
  let directory = $state('');
  let launchError = $state<string | null>(null);

  // Writable: the user chooses a different target: a host ID, or a provider option value. The
  // separate derived value makes sure that new launch data with the same preselected host does not
  // reset the choice. Undefined means the managed machine provider of the policy.
  let preselectedHostId = $derived.by((): string | null | undefined => {
    const preselected = launch?.preselected;
    if (!preselected) return null;
    return preselected.kind === 'host' ? preselected.hostId : undefined;
  });
  let projectTarget = $derived(preselectedHostId);
  // Directory chats do not follow the project policy. They use the last host chosen for them.
  let directoryHostId = $state<string | null | undefined>(readLastHost());

  function readLastHost(): string | null | undefined {
    if (typeof localStorage === 'undefined') return undefined;
    const stored = localStorage.getItem(LAST_HOST_STORAGE_KEY);
    return stored === null ? undefined : stored === '' ? null : stored;
  }

  function hostUsable(host: ChatLaunchHost): boolean {
    return mode === 'project' ? host.projectAvailable : host.available;
  }

  /** True for a runner host where a project setup runs. It is selectable, but no chat can start. */
  function hostSettingUp(host: ChatLaunchHost): boolean {
    return mode === 'project' && host.available && host.locationState === 'setting_up';
  }

  /** The user can also select a host to set up the project there. */
  function hostSelectable(host: ChatLaunchHost): boolean {
    return hostUsable(host) || (mode === 'project' && (host.setupAvailable || hostSettingUp(host)));
  }

  function hostReason(host: ChatLaunchHost): string | undefined {
    return mode === 'project'
      ? (host.unavailableReason ?? host.projectUnavailableReason)
      : host.unavailableReason;
  }

  function hostValue(hostId: string | null): string {
    return hostId ?? '';
  }

  // The host policy applies only to project chats.
  let policy = $derived(mode === 'project' ? launch?.policy : null);

  // Managed machines are only for project chats.
  let providers = $derived(mode === 'project' ? (launch?.providers ?? []) : []);
  let policyProvider = $derived.by(() => {
    const preselected = mode === 'project' ? launch?.preselected : null;
    return preselected?.kind === 'provider'
      ? providers.find((choice) => choice.provider === preselected.provider)
      : undefined;
  });
  /** The provider that the user chose, or null. */
  let chosenProvider = $derived(
    mode === 'project' && policy?.mode !== 'required' && typeof projectTarget === 'string'
      ? parseProviderOptionValue(projectTarget)
      : null
  );
  let selectedProvider = $derived.by(() => {
    if (chosenProvider) return providers.find((choice) => choice.provider === chosenProvider);
    return policy?.mode === 'required' || projectTarget === undefined ? policyProvider : undefined;
  });

  let selectedHostId = $derived.by((): string | null => {
    if (policy?.mode === 'required' && 'hostId' in policy) return policy.hostId;
    if (mode === 'project') return selectedProvider ? null : (projectTarget ?? null);
    // A remembered host that is not registered any more means the server.
    const hosts = launch?.hosts ?? [];
    const remembered = hosts.find((host) => host.hostId === directoryHostId);
    return (remembered ?? hosts.find((host) => host.kind === 'server'))?.hostId ?? null;
  });

  let selectedHost = $derived(
    selectedProvider ? null : (launch?.hosts.find((host) => host.hostId === selectedHostId) ?? null)
  );

  let selectedHostSettingUp = $derived(selectedHost !== null && hostSettingUp(selectedHost));
  let canSetUpSelectedHost = $derived(
    mode === 'project' && (selectedHost?.setupAvailable ?? false)
  );
  let selectedHostSetupError = $derived(
    canSetUpSelectedHost ? selectedHost?.setupError : undefined
  );

  // The host of the setup dialog. It stays set after a close, so that a setup that still runs shows
  // its state when the user opens the dialog again.
  let setupHost = $state<{ hostId: string; name: string } | null>(null);
  let setupOpen = $state(false);

  function openSetup(): void {
    if (!selectedHost?.hostId) return;
    setupHost = { hostId: selectedHost.hostId, name: selectedHost.name };
    setupOpen = true;
  }

  // Why no chat can start on the selected host. The dialog never changes to a different host.
  let selectedHostProblem = $derived.by((): string | null => {
    if (!launch) return null;
    if (selectedProvider) {
      return selectedProvider.projectAvailable
        ? null
        : `${selectedProvider.label} cannot be used: ${selectedProvider.unavailableReason ?? 'Not available'}`;
    }
    if (!selectedHost) {
      return selectedHostId ? `Host ${selectedHostId} does not exist.` : 'No host is available.';
    }
    if (hostUsable(selectedHost)) return null;
    if (selectedHostSettingUp) {
      return `The project is being set up on host ${selectedHost.name}.`;
    }
    const reason = [hostReason(selectedHost) ?? 'Not available', selectedHostSetupError]
      .filter(Boolean)
      .join(': ');
    return `Host ${selectedHost.name} cannot be used: ${reason}`;
  });

  function chooseHost(value: string): void {
    const hostId = value === '' ? null : value;
    launchError = null;
    if (mode === 'project') {
      const isPolicyProvider =
        policyProvider && value === providerOptionValue(policyProvider.provider);
      projectTarget = isPolicyProvider ? undefined : hostId;
    } else {
      directoryHostId = hostId;
      localStorage.setItem(LAST_HOST_STORAGE_KEY, value);
    }
  }

  let initialPrompt = $state('');
  let sessionTitle = $state('');
  let promptRef = $state<HTMLTextAreaElement | null>(null);

  // Derived, so that an update of other props while the dialog is open does not run the effect.
  let isOpen = $derived(open);

  // Start each opening of the dialog with an empty prompt and title, and the preselected host.
  $effect(() => {
    if (isOpen) {
      untrack(() => {
        initialPrompt = '';
        sessionTitle = '';
        launchError = null;
        projectTarget = preselectedHostId;
      });
    }
  });

  function choosePrompt(prompt: ChatPrompt): void {
    initialPrompt = prompt.prompt;
  }

  function select(option: ChatExecutorOption): void {
    // The content stays mounted during the close animation. Do not start a second chat from it.
    if (!open) return;
    let placement: ChatPlacement | undefined;
    if (launch) {
      // The dialog shows the problem already.
      if ((!selectedHost && !selectedProvider) || selectedHostProblem) return;
      const dir = directory.trim();
      if (mode === 'directory' && !dir) {
        launchError = 'Enter a directory.';
        return;
      }
      placement = {
        // No host and no provider means the target of the policy.
        hostId: selectedHost?.hostId ?? null,
        ...(chosenProvider ? { provider: chosenProvider } : {}),
        ...(mode === 'directory' ? { directory: dir } : {}),
      };
    }
    onselect(
      option,
      initialPrompt.trim() || undefined,
      sessionTitle.trim() || undefined,
      placement
    );
  }

  interface OptionGroup {
    executor: ChatExecutorOption['executor'];
    entries: { option: ChatExecutorOption; shortcut: number }[];
  }

  // Group by executor in order of first appearance. Shortcuts follow the displayed order so
  // the numbers read top to bottom.
  let groups = $derived.by((): OptionGroup[] => {
    const byExecutor = new Map<ChatExecutorOption['executor'], ChatExecutorOption[]>();
    for (const option of options) {
      const list = byExecutor.get(option.executor) ?? [];
      list.push(option);
      byExecutor.set(option.executor, list);
    }
    let shortcut = 0;
    return [...byExecutor].map(([executor, list]) => ({
      executor,
      entries: list.map((option) => ({ option, shortcut: ++shortcut })),
    }));
  });
  let displayedOptions = $derived(groups.flatMap((group) => group.entries.map((e) => e.option)));

  // Alt+number starts an option, also from a text field, so that the user can type a prompt and
  // start without leaving the keyboard. Outside a text field, the number alone is sufficient.
  function handleKeydown(event: KeyboardEvent): void {
    // The setup dialog is not inside this dialog in the DOM, but keep this explicit: no chat starts
    // behind it.
    if (setupOpen) return;
    const shortcut = getOptionShortcutNumber(event);
    if (shortcut === null) return;
    const option = displayedOptions[shortcut - 1];
    if (!option) return;
    event.preventDefault();
    select(option);
  }

  function executorDotClass(executor: ChatExecutorOption['executor']): string {
    return executor === ClaudeCodeExecutorName ? 'bg-orange-500' : 'bg-sky-500';
  }
</script>

{#snippet launchControls(choices: ChatLaunchChoices)}
  <div class="flex flex-col gap-2">
    {#if choices.hasProject}
      <div role="group" aria-label="Chat location" class="flex gap-1">
        {#each [{ value: 'project', label: 'This project' }, { value: 'directory', label: 'A directory' }] as const as item (item.value)}
          <button
            type="button"
            aria-pressed={mode === item.value}
            onclick={() => {
              mode = item.value;
              launchError = null;
            }}
            class={[
              'rounded-md border px-2 py-1 text-sm transition-colors',
              mode === item.value
                ? 'border-primary bg-accent font-medium text-foreground'
                : 'border-border text-muted-foreground hover:bg-accent',
            ]}
          >
            {item.label}
          </button>
        {/each}
      </div>
    {/if}
    {#if choices.hosts.length > 1 || providers.length > 0 || (policy && policy.mode !== 'any')}
      <label class="flex items-center gap-2 text-sm text-muted-foreground">
        Host
        <select
          aria-label="Host"
          class="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm text-foreground disabled:cursor-not-allowed disabled:opacity-70"
          disabled={policy?.mode === 'required'}
          value={selectedProvider
            ? providerOptionValue(selectedProvider.provider)
            : hostValue(selectedHostId)}
          onchange={(event) => chooseHost(event.currentTarget.value)}
        >
          {#if !selectedHost && !selectedProvider}
            <!-- Without this option, the select shows a host that is not selected. -->
            <option value={hostValue(selectedHostId)} disabled>
              {selectedHostId ? `${selectedHostId} — Does not exist` : 'Choose a host'}
            </option>
          {/if}
          {#each choices.hosts as host (host.hostId)}
            {@const reason = hostUsable(host) ? undefined : hostReason(host)}
            <option value={hostValue(host.hostId)} disabled={!hostSelectable(host)}>
              {host.name}{host.kind === 'server' ? ' (server)' : ''}{reason ? ` — ${reason}` : ''}
            </option>
          {/each}
          {#if providers.length > 0}
            <optgroup label="Managed machines">
              {#each providers as choice (choice.provider)}
                <option
                  value={providerOptionValue(choice.provider)}
                  disabled={!choice.projectAvailable}
                >
                  {choice.label}{choice.unavailableReason ? ` — ${choice.unavailableReason}` : ''}
                </option>
              {/each}
            </optgroup>
          {/if}
        </select>
      </label>
    {/if}
    {#if policy?.mode === 'required'}
      <p class="text-sm text-muted-foreground">
        {#if 'hostId' in policy}
          This project requires host {selectedHost?.name ?? policy.hostId}.
        {:else}
          This project requires {selectedProvider?.label ?? 'a managed machine'}.
        {/if}
      </p>
    {/if}
    {#if selectedProvider}
      <p class="text-sm text-muted-foreground">{describeProviderCost(selectedProvider)}</p>
    {/if}
    {#if mode === 'directory'}
      <DirectoryInput hostId={selectedHostId} bind:value={directory} />
    {/if}
    {#if selectedHostSettingUp}
      <p role="status" class="text-sm text-muted-foreground">{selectedHostProblem}</p>
    {:else if selectedHostProblem ?? launchError}
      <p
        role="alert"
        class="max-h-32 overflow-y-auto text-sm break-words whitespace-pre-wrap text-red-600 dark:text-red-400"
      >
        {selectedHostProblem ?? launchError}
      </p>
    {/if}
    {#if canSetUpSelectedHost}
      <Button type="button" variant="outline" size="sm" class="self-start" onclick={openSetup}>
        Set up on this host
      </Button>
    {/if}
  </div>
{/snippet}

<Dialog.Root {open} {onOpenChange}>
  <Dialog.Content
    class={['gap-3', prompts.length > 0 ? 'sm:max-w-3xl' : 'sm:max-w-md']}
    onkeydown={handleKeydown}
    onOpenAutoFocus={(event) => {
      if (!promptRef) return;
      // Without this, the first focusable element (a saved prompt or the title) gets the focus.
      event.preventDefault();
      promptRef.focus();
    }}
  >
    <Dialog.Header>
      <Dialog.Title>{title}</Dialog.Title>
      <Dialog.Description>
        {#if modelOnly}
          Choose a model, or press its number.
        {:else}
          Choose a model. Press Alt+number to start from a text field, or the number alone
          elsewhere.
        {/if}
      </Dialog.Description>
    </Dialog.Header>
    <div class="flex min-h-0 flex-col gap-3 sm:flex-row">
      {#if prompts.length > 0}
        <nav
          aria-label="Saved prompts"
          class="flex max-h-40 shrink-0 flex-col gap-0.5 overflow-y-auto border-border sm:max-h-[60vh] sm:w-48 sm:border-r sm:pr-3"
        >
          <h3
            class="px-1 pb-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase"
          >
            Prompts
          </h3>
          {#each prompts as prompt (prompt.name)}
            {@const active = initialPrompt === prompt.prompt}
            <button
              type="button"
              onclick={() => choosePrompt(prompt)}
              title={prompt.prompt}
              aria-pressed={active}
              class={[
                'truncate rounded-md px-2 py-1.5 text-left text-sm transition-colors',
                'hover:bg-accent focus-visible:bg-accent focus-visible:outline-none',
                'disabled:cursor-not-allowed disabled:opacity-50',
                active ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground',
              ]}
            >
              {prompt.name}
            </button>
          {/each}
        </nav>
      {/if}
      <div class="flex min-w-0 flex-1 flex-col gap-3">
        {#if launch}
          {@render launchControls(launch)}
        {/if}
        {#if note}
          <p class="text-sm text-muted-foreground">{note}</p>
        {/if}
        {#if !modelOnly}
          <Input
            bind:value={sessionTitle}
            aria-label="Chat title"
            placeholder="Chat title (optional)"
            maxlength={200}
            class="text-sm"
          />
          <Textarea
            bind:ref={promptRef}
            bind:value={initialPrompt}
            aria-label="Initial prompt"
            placeholder="Initial prompt (optional)"
            class="max-h-48 text-sm"
          />
        {/if}
        <div class="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
          {#each groups as group (group.executor)}
            <section class="flex flex-col gap-1" aria-label={chatExecutorLabel(group.executor)}>
              <h3
                class="flex items-center gap-2 px-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase"
              >
                <span class={['size-1.5 rounded-full', executorDotClass(group.executor)]}></span>
                {chatExecutorLabel(group.executor)}
              </h3>
              <div class="overflow-hidden rounded-lg border border-border">
                {#each group.entries as { option, shortcut } (chatOptionKey(option))}
                  <OptionRowButton
                    {shortcut}
                    disabled={selectedHostProblem !== null}
                    ariaLabel={`${option.model ?? 'Default model'}, ${chatExecutorLabel(option.executor)}`}
                    onclick={() => select(option)}
                  >
                    <span
                      class={[
                        'min-w-0 flex-1 truncate text-sm',
                        option.model
                          ? 'font-medium text-foreground'
                          : 'text-muted-foreground italic',
                      ]}
                    >
                      {option.model ?? 'Default model'}
                    </span>
                  </OptionRowButton>
                {/each}
              </div>
            </section>
          {/each}
        </div>
      </div>
    </div>
  </Dialog.Content>
</Dialog.Root>

<!--
  A sibling of the chat dialog, so that its key events do not reach the shortcuts of the chat dialog.
  The setup command refreshes the launch data, and the host then becomes usable.
-->
{#if launch?.project && setupHost}
  {#key setupHost.hostId}
    <ProjectHostSetupDialog
      projectId={launch.project.projectId}
      projectKind={launch.project.projectKind}
      hasRemote={launch.project.hasRemote}
      host={setupHost}
      bind:open={setupOpen}
    />
  {/key}
{/if}
