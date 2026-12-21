<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { page } from '$app/state';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { getActionablePrs, getEpicsReadyForProof } from '$lib/remote/dashboard.remote.js';
  import type { SessionDisconnectEvent } from '$lib/types/session.js';
  import { shouldRefreshProjectPrs } from '$lib/utils/pr_update_events.js';
  import {
    deriveActiveEpics,
    deriveAttentionItems,
    deriveRunningNowSessions,
    deriveReadyToStartPlans,
  } from '$lib/utils/dashboard_attention.js';
  import ActiveEpicRow from '$lib/components/ActiveEpicRow.svelte';
  import EpicProofRow from '$lib/components/EpicProofRow.svelte';
  import DashboardSection from '$lib/components/DashboardSection.svelte';
  import NeedsAttentionCard from '$lib/components/NeedsAttentionCard.svelte';
  import PrAttentionCard from '$lib/components/PrAttentionCard.svelte';
  import RunningNowRow from '$lib/components/RunningNowRow.svelte';
  import ReadyToStartRow from '$lib/components/ReadyToStartRow.svelte';
  import CollapsibleItemSidebar from '$lib/components/CollapsibleItemSidebar.svelte';
  import type { LayoutProps } from './$types';

  let { data, children, params }: LayoutProps = $props();

  const sessionManager = useSessionManager();

  let projectId = $derived(params.projectId);
  let showProject = $derived(projectId === 'all');

  let selectedPlanUuid = $derived(page.params.planUuid ?? null);
  let selectedPrNumber = $derived(page.params.prNumber ? Number(page.params.prNumber) : null);
  let detailActive = $derived(page.route.id !== '/projects/[projectId]/active');

  let projectNamesById = $derived.by(() => {
    if (!showProject) return {};
    const map: Record<number, string> = {};
    for (const project of data.projects) {
      map[project.id] = project.displayName;
    }
    return map;
  });

  let actionablePrs = $derived(data.showPrs ? await getActionablePrs({ projectId }) : []);

  // The comparison of the stored results can need Git work, so the page does not wait for this query.
  let epicsQuery = $derived(getEpicsReadyForProof({ projectId }));
  let epicsReadyForProof = $derived(epicsQuery.current ?? []);

  // A status change of a child plan loads the layout data again.
  let checkedPlans = untrack(() => data.plans);
  $effect(() => {
    if (data.plans === checkedPlans) return;
    checkedPlans = data.plans;
    untrack(() => void epicsQuery.refresh());
  });

  function getActiveSessionId(planUuid: string): string | null {
    const sessions = sessionManager.sessionsByPlanUuid.get(planUuid) ?? [];
    return sessions.find((session) => session.status === 'active')?.connectionId ?? null;
  }

  let numericProjectId = $derived(projectId === 'all' ? null : Number(projectId));

  let notificationSessions = $derived(
    sessionManager.sessionsWithNotification
      .filter((s) => numericProjectId === null || s.projectId === numericProjectId)
      .map((s) => ({
        connectionId: s.connectionId,
        planUuid: s.sessionInfo.planUuid ?? null,
        planId: s.sessionInfo.planId ?? null,
        planTitle: s.sessionInfo.planTitle ?? null,
        prUrl: s.sessionInfo.linkedPrUrl ?? null,
        prNumber: s.sessionInfo.linkedPrNumber ?? null,
        prTitle: s.sessionInfo.linkedPrTitle ?? null,
        workspacePath: s.sessionInfo.workspacePath ?? null,
        command: s.sessionInfo.command,
        connectedAt: s.connectedAt,
        projectId: s.projectId,
      }))
  );

  let attentionItems = $derived(
    deriveAttentionItems(
      data.plans,
      sessionManager.sessionsByPlanUuid,
      actionablePrs,
      notificationSessions
    )
  );
  let attentionCount = $derived(
    attentionItems.planItems.length + attentionItems.sessionItems.length
  );
  let prReviewCount = $derived(attentionItems.prReviewItems.length);
  let ownedPrCount = $derived(attentionItems.ownedPrItems.length);
  let stackedCount = $derived(attentionItems.stackedPlanItems.length);
  let reviewedCount = $derived(attentionItems.reviewedPlanItems.length);

  let activeEpics = $derived(deriveActiveEpics(data.plans, attentionItems.planItems));

  let runningSessions = $derived(
    deriveRunningNowSessions(sessionManager.sessions.values(), projectId)
  );

  let readyPlans = $derived(deriveReadyToStartPlans(data.plans, sessionManager.sessions.values()));

  let allEmpty = $derived(
    attentionCount === 0 &&
      activeEpics.length === 0 &&
      prReviewCount === 0 &&
      ownedPrCount === 0 &&
      stackedCount === 0 &&
      reviewedCount === 0 &&
      runningSessions.length === 0 &&
      epicsReadyForProof.length === 0 &&
      readyPlans.length === 0
  );

  // Subscribe to PR update events to refresh actionable PR data when available
  onMount(() => {
    return sessionManager.onEvent((eventName, event) => {
      if (eventName === 'session:disconnect') {
        const { session } = event as SessionDisconnectEvent;
        if (session.sessionInfo.command === 'proof') epicsQuery.refresh();
        return;
      }
      if (eventName !== 'pr:updated') return;
      if (!shouldRefreshProjectPrs(event, projectId)) return;
      if (data.showPrs) getActionablePrs({ projectId }).refresh();
      epicsQuery.refresh();
    });
  });
</script>

<CollapsibleItemSidebar
  label="Active work"
  class="overflow-y-auto"
  {detailActive}
  detailClass="overflow-y-auto"
>
  <div class="space-y-4 p-4">
    {#if allEmpty && sessionManager.initialized}
      <div class="flex flex-col items-center justify-center py-16">
        <p class="text-lg font-medium text-muted-foreground">All clear</p>
        <p class="mt-1 text-sm text-muted-foreground">No items need attention right now.</p>
      </div>
    {:else}
      {#if attentionCount > 0}
        <DashboardSection title="Needs Attention" count={attentionCount}>
          {#each attentionItems.planItems as item (item.planUuid)}
            <NeedsAttentionCard
              {item}
              {projectId}
              projectName={showProject ? projectNamesById[item.projectId] : undefined}
              selected={selectedPlanUuid === item.planUuid}
              developmentWorkflow={data.developmentWorkflowByProjectId[item.projectId] ??
                'pr-based'}
            />
          {/each}
          {#if attentionItems.sessionItems.length > 0}
            {#if attentionItems.planItems.length > 0}
              <div class="my-1 border-t border-border/50"></div>
            {/if}
            <p class="px-1 text-xs text-muted-foreground">Notifications</p>
            {#each attentionItems.sessionItems as session (session.connectionId)}
              <RunningNowRow
                {session}
                {projectId}
                hasNotification={true}
                projectName={showProject && session.projectId
                  ? projectNamesById[session.projectId]
                  : undefined}
              />
            {/each}
          {/if}
        </DashboardSection>
      {/if}

      {#if activeEpics.length > 0}
        <DashboardSection title="Active Epics" count={activeEpics.length}>
          {#each activeEpics as plan (plan.uuid)}
            <ActiveEpicRow
              {plan}
              {projectId}
              projectName={showProject ? projectNamesById[plan.projectId] : undefined}
              selected={selectedPlanUuid === plan.uuid}
            />
          {/each}
        </DashboardSection>
      {/if}

      {#if prReviewCount > 0}
        <DashboardSection title="PRs to Review" count={prReviewCount}>
          {#each attentionItems.prReviewItems as item (item.actionablePr.prUrl)}
            <PrAttentionCard
              {item}
              projectName={showProject ? projectNamesById[item.actionablePr.projectId] : undefined}
              selected={selectedPrNumber === item.actionablePr.prNumber}
            />
          {/each}
        </DashboardSection>
      {/if}

      {#if ownedPrCount > 0}
        <DashboardSection title="My PRs" count={ownedPrCount}>
          {#each attentionItems.ownedPrItems as item (item.actionablePr.prUrl)}
            <PrAttentionCard
              {item}
              projectName={showProject ? projectNamesById[item.actionablePr.projectId] : undefined}
              selected={selectedPrNumber === item.actionablePr.prNumber}
            />
          {/each}
        </DashboardSection>
      {/if}

      {#if runningSessions.length > 0}
        <DashboardSection title="Running Now" count={runningSessions.length}>
          {#each runningSessions as session (session.connectionId)}
            <RunningNowRow
              {session}
              {projectId}
              projectName={showProject && session.projectId
                ? projectNamesById[session.projectId]
                : undefined}
            />
          {/each}
        </DashboardSection>
      {/if}

      {#if epicsReadyForProof.length > 0}
        <DashboardSection title="Ready for Epic Proof" count={epicsReadyForProof.length}>
          {#each epicsReadyForProof as epic (epic.planUuid)}
            <EpicProofRow
              {epic}
              {projectId}
              projectName={showProject ? projectNamesById[epic.projectId] : undefined}
              selected={selectedPlanUuid === epic.planUuid}
              activeSessionId={getActiveSessionId(epic.planUuid)}
            />
          {/each}
        </DashboardSection>
      {/if}

      {#if readyPlans.length > 0}
        <DashboardSection title="Ready to Start" count={readyPlans.length}>
          {#each readyPlans as plan (plan.uuid)}
            <ReadyToStartRow
              {plan}
              {projectId}
              projectName={showProject ? projectNamesById[plan.projectId] : undefined}
              selected={selectedPlanUuid === plan.uuid}
            />
          {/each}
        </DashboardSection>
      {/if}

      {#if stackedCount > 0}
        <DashboardSection title="Stacked" count={stackedCount}>
          {#each attentionItems.stackedPlanItems as item (item.planUuid)}
            <NeedsAttentionCard
              {item}
              {projectId}
              projectName={showProject ? projectNamesById[item.projectId] : undefined}
              selected={selectedPlanUuid === item.planUuid}
              developmentWorkflow={data.developmentWorkflowByProjectId[item.projectId] ??
                'pr-based'}
            />
          {/each}
        </DashboardSection>
      {/if}

      {#if reviewedCount > 0}
        <DashboardSection title="Reviewed" count={reviewedCount}>
          {#each attentionItems.reviewedPlanItems as item (item.planUuid)}
            <NeedsAttentionCard
              {item}
              {projectId}
              projectName={showProject ? projectNamesById[item.projectId] : undefined}
              selected={selectedPlanUuid === item.planUuid}
              developmentWorkflow={data.developmentWorkflowByProjectId[item.projectId] ??
                'pr-based'}
            />
          {/each}
        </DashboardSection>
      {/if}

      {#if !sessionManager.initialized}
        <p class="py-2 text-center text-xs text-muted-foreground">Connecting to sessions...</p>
      {/if}
    {/if}
  </div>
  {#snippet detail()}
    {@render children()}
  {/snippet}
</CollapsibleItemSidebar>
