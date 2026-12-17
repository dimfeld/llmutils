<script lang="ts">
  import type { ActivePrompt } from '$lib/types/session.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { extractCommandAfterCd } from '$common/prefix_prompt_utils.js';

  let {
    prompt,
    connectionId,
  }: {
    prompt: ActivePrompt;
    connectionId: string;
  } = $props();
  const sessionManager = useSessionManager();

  let defaultInputValue = $derived(String(prompt.promptConfig.default ?? ''));
  let defaultSelectedValue = $derived<string | number | boolean>(
    prompt.promptConfig.default ?? prompt.promptConfig.choices?.[0]?.value ?? ''
  );
  let defaultCheckedValues = $derived(
    new Set(prompt.promptConfig.choices?.filter((c) => c.checked).map((c) => c.value) ?? [])
  );

  let inputValue = $derived(defaultInputValue);
  let selectedValue = $derived<string | number | boolean>(defaultSelectedValue);
  let checkedValues = $derived<Set<string | number | boolean>>(new Set(defaultCheckedValues));
  let sending = $state(false);

  let displayCommand = $derived(extractCommandAfterCd(prompt.promptConfig.command ?? ''));
  let commandWords = $derived(displayCommand.split(/\s+/).filter((w) => w.length > 0));
  let prefixWordIndex = $derived(commandWords.length - 1);

  async function respond(value: unknown) {
    if (sending) return;
    sending = true;
    try {
      await sessionManager.sendPromptResponse(connectionId, prompt.requestId, value);
    } finally {
      sending = false;
    }
  }

  function handleConfirm(value: boolean) {
    void respond(value);
  }

  function handleInputSubmit() {
    void respond(inputValue);
  }

  function handleInputKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleInputSubmit();
    }
  }

  function handleSelectSubmit() {
    void respond(selectedValue);
  }

  function handleCheckboxSubmit() {
    void respond([...checkedValues]);
  }

  function handlePrefixSubmit() {
    const selectedPrefix = commandWords.slice(0, prefixWordIndex + 1).join(' ');
    void respond({ exact: false, command: selectedPrefix });
  }

  function handleExactCommand() {
    void respond({ exact: true, command: displayCommand });
  }

  function toggleChecked(value: string | number | boolean) {
    if (checkedValues.has(value)) {
      checkedValues.delete(value);
    } else {
      checkedValues.add(value);
    }
    // Trigger reactivity
    checkedValues = new Set(checkedValues);
  }
</script>

<div class="mx-auto w-full max-w-4xl px-4 py-3">
  {#if prompt.promptConfig.header}
    <div class="mb-1 text-xs font-semibold text-muted-foreground uppercase">
      {prompt.promptConfig.header}
    </div>
  {/if}
  <div class="mb-2 text-sm font-medium break-words whitespace-pre-wrap text-foreground">
    {prompt.promptConfig.message}
  </div>
  {#if prompt.promptConfig.question}
    <div class="mb-2 text-sm break-words whitespace-pre-wrap text-muted-foreground">
      {prompt.promptConfig.question}
    </div>
  {/if}

  {#if prompt.promptType === 'confirm'}
    <div class="flex gap-2">
      <button
        type="button"
        class="prompt-button max-sm:flex-1
          {prompt.promptConfig.default === true || prompt.promptConfig.default == null
          ? 'bg-primary text-primary-foreground hover:opacity-90'
          : 'border border-border bg-background text-foreground hover:bg-muted'}"
        disabled={sending}
        onclick={() => handleConfirm(true)}
      >
        Yes
      </button>
      <button
        type="button"
        class="prompt-button max-sm:flex-1
          {prompt.promptConfig.default === false
          ? 'bg-primary text-primary-foreground hover:opacity-90'
          : 'border border-border bg-background text-foreground hover:bg-muted'}"
        disabled={sending}
        onclick={() => handleConfirm(false)}
      >
        No
      </button>
    </div>
  {:else if prompt.promptType === 'input'}
    <div class="flex gap-2">
      <input
        type="text"
        class="min-w-0 flex-1 rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/30 focus:outline-none"
        bind:value={inputValue}
        placeholder={prompt.promptConfig.validationHint ?? ''}
        disabled={sending}
        onkeydown={handleInputKeydown}
      />
      <button
        type="button"
        class="prompt-button bg-primary text-primary-foreground hover:opacity-90"
        disabled={sending}
        onclick={handleInputSubmit}
      >
        Submit
      </button>
    </div>
    {#if prompt.promptConfig.validationHint}
      <div class="mt-1 text-xs text-muted-foreground">{prompt.promptConfig.validationHint}</div>
    {/if}
  {:else if prompt.promptType === 'select'}
    <div class="flex flex-col gap-2">
      {#each prompt.promptConfig.choices ?? [] as choice}
        <label
          class="flex cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2.5 transition-colors hover:bg-muted/60 has-checked:border-primary has-checked:bg-primary/10 dark:has-checked:bg-primary/25"
        >
          <input
            type="radio"
            name="prompt-select-{prompt.requestId}"
            value={choice.value}
            checked={selectedValue === choice.value}
            onchange={() => (selectedValue = choice.value)}
            class="mt-0.5 size-4 shrink-0 accent-primary"
          />
          <span class="flex min-w-0 flex-col gap-0.5">
            <span class="text-sm font-medium text-foreground">{choice.name}</span>
            {#if choice.description}
              <span class="text-sm leading-snug text-muted-foreground">{choice.description}</span>
            {/if}
          </span>
        </label>
      {/each}
      <button
        type="button"
        class="prompt-button mt-1 bg-primary text-primary-foreground hover:opacity-90 sm:self-start"
        disabled={sending}
        onclick={handleSelectSubmit}
      >
        Submit
      </button>
    </div>
  {:else if prompt.promptType === 'checkbox'}
    <div class="flex flex-col gap-2">
      {#each prompt.promptConfig.choices ?? [] as choice}
        <label
          class="flex cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2.5 transition-colors hover:bg-muted/60 has-checked:border-primary has-checked:bg-primary/10 dark:has-checked:bg-primary/25"
        >
          <input
            type="checkbox"
            checked={checkedValues.has(choice.value)}
            onchange={() => toggleChecked(choice.value)}
            class="mt-0.5 size-4 shrink-0 accent-primary"
          />
          <span class="flex min-w-0 flex-col gap-0.5">
            <span class="text-sm font-medium text-foreground">{choice.name}</span>
            {#if choice.description}
              <span class="text-sm leading-snug text-muted-foreground">{choice.description}</span>
            {/if}
          </span>
        </label>
      {/each}
      <button
        type="button"
        class="prompt-button mt-1 bg-primary text-primary-foreground hover:opacity-90 sm:self-start"
        disabled={sending}
        onclick={handleCheckboxSubmit}
      >
        Submit
      </button>
    </div>
  {:else if prompt.promptType === 'prefix_select' && prompt.promptConfig.command?.trim()}
    <div class="flex flex-col gap-3">
      <div
        class="flex flex-wrap gap-0.5 rounded-lg border border-border bg-muted/50 px-2 py-1.5 font-mono text-sm"
      >
        {#each commandWords as word, i}
          <button
            type="button"
            class="rounded px-1 py-0.5 break-all transition-colors pointer-coarse:px-2 pointer-coarse:py-2 {i <=
            prefixWordIndex
              ? 'bg-emerald-500/15 text-emerald-800 hover:bg-emerald-500/25 dark:text-emerald-300'
              : 'text-muted-foreground hover:bg-muted'}"
            disabled={sending}
            onclick={() => (prefixWordIndex = i)}
          >
            {word}
          </button>
        {/each}
      </div>
      <p class="text-xs text-muted-foreground">
        Click a word to set the prefix boundary. Selected words will be allowed as a command prefix.
      </p>
      <div class="flex gap-2 max-sm:flex-col">
        <button
          type="button"
          class="prompt-button bg-primary text-primary-foreground hover:opacity-90"
          disabled={sending}
          onclick={handlePrefixSubmit}
        >
          Submit Prefix
        </button>
        <button
          type="button"
          class="prompt-button border border-border bg-background text-foreground hover:bg-muted"
          disabled={sending}
          onclick={handleExactCommand}
        >
          Allow Exact Command
        </button>
      </div>
    </div>
  {:else}
    <p class="text-sm text-muted-foreground">
      This prompt type ({prompt.promptType}) is not yet supported in the web UI. Please respond from
      the terminal.
    </p>
  {/if}
</div>
