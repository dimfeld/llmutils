<script lang="ts">
  import AgentModelSelect from '#lib/components/AgentModelSelect.svelte';
  import { Label } from '#lib/components/ui/label/index.js';
  import { Switch } from '#lib/components/ui/switch/index.js';
  import type { AgentModelChoice } from '$tim/db/agent_conversation.js';
  import { PROJECT_AGENT_EVENTS, type ProjectAgentSettings } from '$tim/project_agent/settings.js';

  /** The fields of the project agent in the project settings. The page saves them. */
  let {
    value,
    modelOptions,
    onchange,
  }: {
    value: ProjectAgentSettings;
    modelOptions: AgentModelChoice[];
    onchange: (value: ProjectAgentSettings) => void;
  } = $props();
</script>

<div class="rounded-lg border border-border p-4">
  <div class="space-y-4">
    <div class="flex items-center justify-between gap-4">
      <div>
        <Label for="project-agent-toggle" class="text-sm font-medium text-foreground"
          >Project Agent</Label
        >
        <p class="text-sm text-muted-foreground">
          A long-lived agent for this project, on the Agent tab. It runs on the web server. When you
          disable it, its processes stop, and its notes and history stay.
        </p>
      </div>
      <Switch
        id="project-agent-toggle"
        bind:checked={() => value.enabled, (enabled) => onchange({ ...value, enabled })}
      />
    </div>

    <div class="space-y-1">
      <p class="text-sm font-medium text-foreground">Default agent and model</p>
      <p class="text-sm text-muted-foreground">
        New conversations use this. A conversation that started keeps its own.
      </p>
      <AgentModelSelect
        label="Default agent and model of the project agent"
        options={modelOptions}
        value={{ provider: value.provider, model: value.model }}
        onchange={(choice) => onchange({ ...value, ...choice })}
      />
    </div>

    <fieldset class="space-y-2">
      <legend class="text-sm font-medium text-foreground">Events</legend>
      <p class="text-sm text-muted-foreground">
        tim stores this selection. It does not send events to the agent yet.
      </p>
      {#each PROJECT_AGENT_EVENTS as event (event.id)}
        <div class="flex items-center justify-between gap-4">
          <Label for="project-agent-event-{event.id}" class="text-sm text-foreground"
            >{event.label}</Label
          >
          <Switch
            id="project-agent-event-{event.id}"
            bind:checked={
              () => value.events[event.id],
              (checked) => onchange({ ...value, events: { ...value.events, [event.id]: checked } })
            }
          />
        </div>
      {/each}
    </fieldset>
  </div>
</div>
