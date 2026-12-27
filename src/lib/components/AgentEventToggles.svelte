<script lang="ts">
  import { Label } from '#lib/components/ui/label/index.js';
  import { Switch } from '#lib/components/ui/switch/index.js';
  import { AGENT_EVENTS, type AgentEventSettings } from '$tim/agent_events.js';

  /** One switch for each event category of an agent. */
  let {
    value,
    idPrefix,
    disabled = false,
    onchange,
  }: {
    value: AgentEventSettings;
    /** Makes the element IDs unique on the page. */
    idPrefix: string;
    disabled?: boolean;
    onchange: (value: AgentEventSettings) => void;
  } = $props();
</script>

{#each AGENT_EVENTS as event (event.id)}
  <div class="flex items-center justify-between gap-4">
    <Label for="{idPrefix}-{event.id}" class="text-sm text-foreground">{event.label}</Label>
    <Switch
      id="{idPrefix}-{event.id}"
      {disabled}
      bind:checked={() => value[event.id], (checked) => onchange({ ...value, [event.id]: checked })}
    />
  </div>
{/each}
