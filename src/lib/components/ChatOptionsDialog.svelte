<script lang="ts">
  import { untrack } from 'svelte';
  import type { ChatExecutorOption, ChatPrompt } from '$tim/configSchema.js';
  import { ClaudeCodeExecutorName } from '$tim/executors/schemas.js';
  import { chatExecutorLabel, chatOptionKey } from '$lib/utils/chat_executor_options.js';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Textarea } from '$lib/components/ui/textarea/index.js';
  import { getOptionShortcutNumber } from '$lib/utils/keyboard_shortcuts.js';
  import OptionRowButton from './OptionRowButton.svelte';

  let {
    open,
    options,
    prompts = [],
    onOpenChange,
    onselect,
    title = 'Start Chat Session',
    modelOnly = false,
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
      sessionTitle: string | undefined
    ) => void;
    title?: string;
    /** Hide the text fields, for a chat whose first message and title are fixed. */
    modelOnly?: boolean;
  } = $props();

  let initialPrompt = $state('');
  let sessionTitle = $state('');
  let promptRef = $state<HTMLTextAreaElement | null>(null);

  // Start each opening of the dialog with an empty prompt and title.
  $effect(() => {
    if (open) {
      untrack(() => {
        initialPrompt = '';
        sessionTitle = '';
      });
    }
  });

  function choosePrompt(prompt: ChatPrompt): void {
    initialPrompt = prompt.prompt;
  }

  function select(option: ChatExecutorOption): void {
    // The content stays mounted during the close animation. Do not start a second chat from it.
    if (!open) return;
    onselect(option, initialPrompt.trim() || undefined, sessionTitle.trim() || undefined);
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
