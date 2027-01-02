<script lang="ts">
  import type { AgentApprovalView } from '#lib/remote/agent_conversations.remote.js';

  /**
   * A protected action that an agent proposed. The buttons are the only way to decide. The text of
   * the targets comes from the agent, so it shows as plain text.
   */
  let {
    approval,
    deciding,
    error,
    onDecide,
  }: {
    approval: AgentApprovalView;
    /** A decision is on its way to the server. */
    deciding: boolean;
    error: string | null;
    onDecide: (decision: 'approve' | 'reject') => void;
  } = $props();

  const OPERATIONS: Record<
    AgentApprovalView['operation'],
    { title: string; one: string; many: string; note?: string }
  > = {
    delete_plan: { title: 'Delete plans', one: 'plan', many: 'plans' },
    delete_project: { title: 'Delete projects', one: 'project', many: 'projects' },
    remove_host: { title: 'Remove hosts', one: 'host', many: 'hosts' },
    revoke_host: { title: 'Revoke hosts', one: 'host', many: 'hosts' },
    merge_pr: { title: 'Merge pull requests', one: 'pull request', many: 'pull requests' },
    merge_plan: { title: 'Merge plans to main', one: 'plan', many: 'plans' },
    enable_auto_merge: {
      title: 'Enable auto-merge',
      one: 'pull request',
      many: 'pull requests',
    },
    start_sessions: {
      title: 'Start sessions',
      one: 'session',
      many: 'sessions',
      note: 'An agent needs your approval to start more than three sessions in one turn.',
    },
    start_plan_actions: {
      title: 'Start plan work',
      one: 'plan',
      many: 'plans',
      note: 'An agent needs your approval to start more than three sessions in one turn.',
    },
    start_pr_actions: {
      title: 'Start PR fixes',
      one: 'pull request',
      many: 'pull requests',
      note: 'An agent needs your approval to start more than three sessions in one turn.',
    },
  };

  let operation = $derived(OPERATIONS[approval.operation]);
  let count = $derived(approval.targets.length);
</script>

<article
  class="min-w-0 rounded-lg border border-amber-500/50 bg-background p-3 text-sm [overflow-wrap:anywhere]"
  aria-label="Approval: {operation.title}"
>
  <h2 class="font-semibold text-foreground">
    {operation.title}: {count}
    {count === 1 ? operation.one : operation.many}
  </h2>
  {#if operation.note}
    <p class="text-muted-foreground">{operation.note}</p>
  {/if}
  <ol class="mt-2 flex flex-col gap-2">
    {#each approval.targets as target, index (index)}
      <li class="border-l-2 border-border pl-3">
        <div class="font-medium text-foreground">{index + 1}. {target.title}</div>
        <dl class="text-muted-foreground">
          {#each target.details as detail (detail.label)}
            <div class="flex flex-wrap gap-x-1.5">
              <dt>{detail.label}:</dt>
              <dd class="min-w-0 text-foreground">{detail.value}</dd>
            </div>
          {/each}
        </dl>
        {#if target.text}
          <details>
            <summary class="cursor-pointer text-muted-foreground">{target.text.label}</summary>
            <div class="mt-1 max-h-60 overflow-y-auto rounded bg-muted p-2 whitespace-pre-wrap">
              {target.text.value}
            </div>
          </details>
        {/if}
      </li>
    {/each}
  </ol>
  {#if error}
    <p role="alert" class="mt-2 text-red-700 dark:text-red-400">
      The decision was not stored: {error}
    </p>
  {/if}
  {#if approval.state === 'running'}
    <p class="mt-3 text-muted-foreground" role="status">Approved. The action runs…</p>
  {:else}
    <div class="mt-3 flex gap-2">
      <button
        type="button"
        class="prompt-button bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        disabled={deciding}
        onclick={() => onDecide('approve')}
      >
        Approve
      </button>
      <button
        type="button"
        class="prompt-button border border-border bg-background hover:bg-muted disabled:opacity-50"
        disabled={deciding}
        onclick={() => onDecide('reject')}
      >
        Reject
      </button>
    </div>
  {/if}
</article>
