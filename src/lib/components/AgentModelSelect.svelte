<script lang="ts">
  import type { AgentModelChoice } from '$tim/db/agent_conversation.js';
  import {
    agentModelKey,
    agentModelLabel,
    uniqueAgentModelChoices,
  } from '#lib/utils/agent_model_choice.js';

  /** Selects the agent and model of a conversation. */
  let {
    options,
    value,
    label = 'Agent and model',
    disabled = false,
    onchange,
  }: {
    options: AgentModelChoice[];
    value: AgentModelChoice;
    label?: string;
    disabled?: boolean;
    onchange: (choice: AgentModelChoice) => void;
  } = $props();

  // The selected choice shows also when it is not a configured one.
  let choices = $derived(uniqueAgentModelChoices([...options, value]));
</script>

<select
  class="max-w-full min-w-0 rounded-md border border-input bg-background px-2 py-1 text-sm"
  aria-label={label}
  {disabled}
  bind:value={
    () => agentModelKey(value),
    (key) => onchange(choices.find((choice) => agentModelKey(choice) === key)!)
  }
>
  {#each choices as choice (agentModelKey(choice))}
    <option value={agentModelKey(choice)}>{agentModelLabel(choice)}</option>
  {/each}
</select>
