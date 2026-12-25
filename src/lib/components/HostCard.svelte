<script lang="ts">
  import { Button } from '#lib/components/ui/button/index.js';
  import { projectUrl } from '#lib/stores/project.svelte.js';
  import type { HostView } from '#lib/types/host.js';
  import {
    HOST_STATE_CLASSES,
    HOST_STATE_LABELS,
    workspaceTypeLabel,
  } from '#lib/utils/host_display.js';
  import { formatRelativeTime } from '#lib/utils/time.js';

  let {
    host,
    busy = false,
    onrevoke,
    onremove,
    onnewtoken,
  }: {
    host: HostView;
    busy?: boolean;
    onrevoke?: (host: HostView) => void;
    onremove?: (host: HostView) => void;
    onnewtoken?: (host: HostView) => void;
  } = $props();

  let isRunner = $derived(host.kind === 'runner');
  let lastContact = $derived(
    host.kind === 'server' ? 'now' : host.lastSeenAt ? formatRelativeTime(host.lastSeenAt) : 'never'
  );
</script>

<article class="rounded-lg border border-border p-4" aria-label="Host {host.name}">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div class="min-w-0">
      <div class="flex flex-wrap items-center gap-2">
        <h2 class="text-base font-semibold text-foreground">{host.name}</h2>
        <span
          class={['rounded-full px-2 py-0.5 text-xs font-medium', HOST_STATE_CLASSES[host.state]]}
          data-state={host.state}
        >
          {HOST_STATE_LABELS[host.state]}
        </span>
        {#if host.kind === 'server'}
          <span class="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground"
            >This server</span
          >
        {/if}
        {#if host.managed}
          <span class="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground"
            >Managed</span
          >
        {/if}
        {#if host.ephemeral}
          <span class="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground"
            >Ephemeral</span
          >
        {/if}
      </div>
      <p class="mt-1 font-mono text-xs break-all text-muted-foreground">{host.hostId}</p>
    </div>
    {#if isRunner}
      <div class="flex gap-2">
        {#if host.state === 'never_connected' && !host.managed}
          <Button variant="outline" size="sm" disabled={busy} onclick={() => onnewtoken?.(host)}
            >New token</Button
          >
        {/if}
        {#if host.state !== 'revoked'}
          <Button variant="outline" size="sm" disabled={busy} onclick={() => onrevoke?.(host)}
            >Revoke</Button
          >
        {/if}
        {#if !host.managed}
          <Button variant="destructive" size="sm" disabled={busy} onclick={() => onremove?.(host)}
            >Remove</Button
          >
        {/if}
      </div>
    {/if}
  </div>

  <dl class="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
    <dt class="text-muted-foreground">Platform</dt>
    <dd>{host.platform ?? '—'}</dd>
    <dt class="text-muted-foreground">tim version</dt>
    <dd class="break-all">{host.version ?? '—'}</dd>
    <dt class="text-muted-foreground">Last contact</dt>
    <dd title={host.lastSeenAt ?? undefined}>{lastContact}</dd>
    {#if host.lastError}
      <dt class="text-muted-foreground">Last error</dt>
      <dd class="text-red-600 dark:text-red-400">
        {host.lastError}
        {#if host.lastErrorAt}
          <span class="text-muted-foreground">({formatRelativeTime(host.lastErrorAt)})</span>
        {/if}
      </dd>
    {/if}
  </dl>

  {#if host.report}
    <div class="mt-4 space-y-3">
      <div>
        <h3 class="text-sm font-medium text-foreground">Projects</h3>
        {#if host.report.projects.length === 0}
          <p class="text-sm text-muted-foreground">No projects.</p>
        {:else}
          <ul class="mt-1 space-y-1 text-sm">
            {#each host.report.projects as project (project.repositoryId)}
              <li class="flex flex-wrap items-baseline gap-2">
                {#if project.serverProject}
                  <a
                    class="font-medium text-foreground underline"
                    href={projectUrl(project.serverProject.id, 'plans')}>{project.repositoryId}</a
                  >
                {:else}
                  <span class="font-medium text-foreground">{project.repositoryId}</span>
                  <span class="text-xs text-muted-foreground">not on server</span>
                {/if}
                {#if project.gitRoot}
                  <span class="font-mono text-xs break-all text-muted-foreground"
                    >{project.gitRoot}</span
                  >
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>

      <div>
        <h3 class="text-sm font-medium text-foreground">Workspaces</h3>
        {#if host.report.workspaces.length === 0}
          <p class="text-sm text-muted-foreground">No workspaces.</p>
        {:else}
          <ul class="mt-1 space-y-1 text-sm">
            {#each host.report.workspaces as workspace (workspace.path)}
              <li class="flex flex-wrap items-baseline gap-2">
                <span class="font-mono text-xs break-all">{workspace.path}</span>
                {#if workspace.branch}
                  <span class="text-xs text-muted-foreground">{workspace.branch}</span>
                {/if}
                <span class="text-xs text-muted-foreground"
                  >{workspaceTypeLabel(workspace.workspaceType)}</span
                >
                {#if workspace.locked}
                  <span class="text-xs font-medium text-amber-700 dark:text-amber-400">locked</span>
                {/if}
                {#if workspace.disabled}
                  <span class="text-xs text-muted-foreground">disabled</span>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>
      {#if host.reportAt}
        <p class="text-xs text-muted-foreground">Reported {formatRelativeTime(host.reportAt)}</p>
      {/if}
    </div>
  {:else if isRunner}
    <p class="mt-3 text-sm text-muted-foreground">No report yet.</p>
  {/if}
</article>
