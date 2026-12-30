<script lang="ts">
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import type { ProjectHostView } from '#lib/types/project_hosts.js';
  import type { TagHostRule } from '$tim/projects/tag_host_rules.js';

  let {
    rules = $bindable(),
    hosts,
    knownTags,
    ignored,
  }: {
    /** The draft rules, in the order in which they apply. The parent saves them. */
    rules: TagHostRule[];
    hosts: ProjectHostView[];
    /** Tags to offer in the input. */
    knownTags: string[];
    /** True when the draft host policy is required. */
    ignored: boolean;
  } = $props();

  const fieldClass =
    'h-9 rounded-md border border-input bg-background px-2 text-sm text-foreground';

  let newTag = $state('');
  let newHostId = $state('');

  let normalizedTag = $derived(newTag.trim().toLowerCase());
  let duplicate = $derived(rules.some((rule) => rule.tag === normalizedTag));
  let canAdd = $derived(normalizedTag !== '' && newHostId !== '' && !duplicate);

  function hostName(hostId: string): string {
    return hosts.find((host) => host.hostId === hostId)?.name ?? `${hostId} (does not exist)`;
  }

  function addRule(): void {
    if (!canAdd) return;
    rules = [...rules, { tag: normalizedTag, hostId: newHostId }];
    newTag = '';
    newHostId = '';
  }

  function removeRule(index: number): void {
    rules = rules.filter((_, i) => i !== index);
  }

  function moveRule(index: number, offset: -1 | 1): void {
    const next = [...rules];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    rules = next;
  }
</script>

<div class="space-y-2 border-t border-border pt-4">
  <h3 id="tag-host-rules-heading" class="text-sm font-medium text-foreground">Tag Rules</h3>
  <p class="text-sm text-muted-foreground">
    A plan with one of these tags runs on the host of the rule. The first rule that matches wins.
    The linked host of a plan takes precedence over these rules. A required host policy ignores
    them.
  </p>

  {#if rules.length > 0}
    <ol class="space-y-2 text-sm" aria-labelledby="tag-host-rules-heading">
      {#each rules as rule, index (index)}
        <li class="flex flex-wrap items-center justify-between gap-2">
          <span class="min-w-0 break-all text-foreground">
            <span class="font-mono">{rule.tag}</span> → {hostName(rule.hostId)}
          </span>
          <span class="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={index === 0}
              aria-label={`Move rule ${rule.tag} up`}
              onclick={() => moveRule(index, -1)}
            >
              Up
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={index === rules.length - 1}
              aria-label={`Move rule ${rule.tag} down`}
              onclick={() => moveRule(index, 1)}
            >
              Down
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Remove rule ${rule.tag}`}
              onclick={() => removeRule(index)}
            >
              Remove
            </Button>
          </span>
        </li>
      {/each}
    </ol>
    {#if ignored}
      <p class="text-sm text-amber-700 dark:text-amber-400" role="status">
        The host policy is required, so these rules are ignored.
      </p>
    {/if}
  {/if}

  <div class="flex flex-wrap items-center gap-2">
    <Input
      class="w-48"
      aria-label="Tag of the new rule"
      placeholder="Tag"
      list="tag-host-rule-tags"
      bind:value={newTag}
      onkeydown={(event: KeyboardEvent) => {
        if (event.key === 'Enter') addRule();
      }}
    />
    <datalist id="tag-host-rule-tags">
      {#each knownTags as tag (tag)}
        <option value={tag}></option>
      {/each}
    </datalist>
    <select class={fieldClass} aria-label="Host of the new rule" bind:value={newHostId}>
      <option value="" disabled>Choose a host</option>
      {#each hosts as host (host.hostId)}
        <option value={host.hostId}>
          {host.name}{host.kind === 'server' ? ' (server)' : ''}{host.state === 'revoked'
            ? ' (revoked)'
            : ''}
        </option>
      {/each}
    </select>
    <Button type="button" variant="outline" size="sm" disabled={!canAdd} onclick={addRule}>
      Add rule
    </Button>
  </div>
  {#if duplicate}
    <p class="text-sm text-muted-foreground" role="status">A rule for this tag exists already.</p>
  {/if}
</div>
