<script lang="ts">
  import { Button } from '$lib/components/ui/button/index.js';
  import { getTrunkChatOptions } from '$lib/remote/trunk_chat_actions.remote.js';
  import {
    chatExecutorLabel,
    chatOptionKey,
    DEFAULT_CHAT_EXECUTOR_OPTIONS,
  } from '$lib/utils/chat_executor_options.js';
  import type { ProposalEditorProps } from './scheduled_task_proposal_editor.js';
  import ScheduledTaskProposalField from './ScheduledTaskProposalField.svelte';

  let {
    payload,
    projectId,
    disabled,
    fieldError,
    onedit,
    onapply,
    children,
  }: ProposalEditorProps<'chat'> = $props();

  // The same choices as the Trunk Chat button.
  let chat = $derived(getTrunkChatOptions({ projectId }));
  let options = $derived(
    chat.current?.chatExecutorOptions.length
      ? chat.current.chatExecutorOptions
      : DEFAULT_CHAT_EXECUTOR_OPTIONS
  );
  let selectedKey = $state<string>();
  let selected = $derived(
    options.find((option) => chatOptionKey(option) === selectedKey) ?? options[0]
  );
</script>

<ScheduledTaskProposalField
  name="title"
  label="Title"
  value={payload.title}
  {disabled}
  {fieldError}
  onedit={(title) => onedit({ ...payload, title })}
/>
<ScheduledTaskProposalField
  name="prompt"
  label="Prompt"
  multiline
  value={payload.prompt}
  {disabled}
  {fieldError}
  onedit={(prompt) => onedit({ ...payload, prompt })}
/>
{#if chat.current && !chat.current.available}
  <p class="text-xs text-amber-700 dark:text-amber-400">
    A chat cannot start now, because the host of this project is offline or does not have the
    project.
  </p>
{/if}
<div class="flex flex-wrap items-center gap-2">
  <select
    class="min-w-0 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
    aria-label="Executor and model"
    {disabled}
    bind:value={() => chatOptionKey(selected), (key) => (selectedKey = key)}
  >
    {#each options as option (chatOptionKey(option))}
      <option value={chatOptionKey(option)}>
        {chatExecutorLabel(option.executor)}: {option.model ?? 'default model'}
      </option>
    {/each}
  </select>
  <Button
    size="sm"
    disabled={disabled || !chat.current?.available}
    onclick={() => onapply({ executor: selected.executor, model: selected.model })}
  >
    Start chat
  </Button>
  {@render children()}
</div>
