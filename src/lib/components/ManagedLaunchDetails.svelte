<script lang="ts">
  import { Button } from '#lib/components/ui/button/index.js';
  import {
    cancelManagedLaunch,
    retryManagedDelivery,
  } from '#lib/remote/managed_launches.remote.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import type { ManagedLaunchView } from '#lib/types/managed.js';
  import {
    describeLaunchState,
    describeLaunchSubject,
    MANAGED_PHASE_LABELS,
  } from '#lib/utils/managed_display.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import { formatRelativeTime } from '#lib/utils/time.js';
  import { MANAGED_LAUNCH_STEP_LABELS } from '$tim/launch/managed_steps.js';

  let {
    view,
    showSubject = false,
    class: className = '',
  }: {
    view: ManagedLaunchView;
    /** Also show the project and the work, for a list of different launches. */
    showSubject?: boolean;
    class?: string;
  } = $props();

  const sessionManager = useSessionManager();

  // The server knows the session only after a short time.
  let connectionId = $derived(
    [...sessionManager.sessions.values()].find(
      (session) =>
        session.sessionInfo.launchRequestId === view.requestId ||
        session.sessionInfo.projectChatId === view.requestId ||
        session.connectionId === view.sessionId
    )?.connectionId ?? null
  );
  let finished = $derived(view.state === 'completed' || view.state === 'failed');
  let deliveryShown = $derived(
    finished && view.delivery.status !== 'not_required' && view.state !== 'cancelled'
  );
  let busy = $state(false);
  let commandError = $state<string | null>(null);

  async function run(action: (arg: { requestId: string }) => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    commandError = null;
    try {
      await action({ requestId: view.requestId });
    } catch (err) {
      commandError = extractRemoteErrorMessage(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class={['space-y-0.5', className]} data-testid="managed-launch">
  {#if showSubject}
    <p class="font-medium text-foreground">
      {describeLaunchSubject(view)}
      {#if view.planTitle}<span class="font-normal">— {view.planTitle}</span>{/if}
    </p>
    {#if view.projectName}<p class="text-muted-foreground">Project: {view.projectName}</p>{/if}
  {/if}
  <p role="status">{describeLaunchState(view)}</p>
  {#if view.lastStep}
    <p class="text-muted-foreground">Last step: {MANAGED_LAUNCH_STEP_LABELS[view.lastStep]}</p>
  {/if}
  {#if view.machinePhase}
    <p class="text-muted-foreground">Machine: {MANAGED_PHASE_LABELS[view.machinePhase]}</p>
  {/if}
  {#if view.jobStatus}
    <p class="text-muted-foreground">Job: {view.jobStatus}</p>
  {/if}
  {#if view.error}
    <p role="alert" class="break-words text-red-700 dark:text-red-300">{view.error}</p>
  {/if}
  {#if deliveryShown}
    <p class="text-muted-foreground">
      Delivery: {view.delivery.status}{view.delivery.reportedAt
        ? ` (last report ${formatRelativeTime(view.delivery.reportedAt)})`
        : ''}
    </p>
    {#if view.delivery.publication.error}
      <p class="break-words text-red-700 dark:text-red-300">
        Publication: {view.delivery.publication.error}
      </p>
    {/if}
    {#if view.delivery.results.error}
      <p class="break-words text-red-700 dark:text-red-300">
        Results: {view.delivery.results.error}
      </p>
    {/if}
  {/if}
  {#if view.advice}
    <p>{view.advice}</p>
  {/if}
  {#if view.checkingDelivery}
    <p role="status" class="text-muted-foreground">Delivery check in progress…</p>
  {/if}
  <div class="flex flex-wrap items-center gap-2">
    {#if connectionId && view.projectId !== null}
      <a
        class="underline hover:no-underline"
        href="/projects/{view.projectId}/sessions/{encodeURIComponent(connectionId)}"
        >View session</a
      >
    {/if}
    {#if view.canCancel}
      <Button variant="outline" size="xs" disabled={busy} onclick={() => run(cancelManagedLaunch)}>
        Cancel launch
      </Button>
    {/if}
    {#if view.canRetryDelivery}
      <Button
        variant="outline"
        size="xs"
        disabled={busy || view.checkingDelivery}
        onclick={() => run(retryManagedDelivery)}
      >
        Retry delivery
      </Button>
    {/if}
  </div>
  {#if commandError}
    <p role="alert" class="break-words text-red-700 dark:text-red-300">{commandError}</p>
  {/if}
</div>
