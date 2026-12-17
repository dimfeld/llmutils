<script lang="ts">
  import {
    createArtifactImageUrlResolver,
    createArtifactUrlResolver,
    type MarkdownImageArtifact,
  } from '$lib/utils/artifact_markdown_images.js';
  import { renderMarkdown } from '$lib/utils/markdown_parser.js';
  import { PROOF_GAP_REASON_LABELS, scenarioLabel } from '$tim/proof/report.js';
  import type {
    ProofCheckState,
    StoredProofCheck,
    StoredProofResult,
    StoredProofScenario,
  } from '$tim/proof/results_schema.js';
  import type { ProofResultSummary } from '$tim/proof/summary.js';
  import ProofSummaryLine from './ProofSummaryLine.svelte';

  let {
    result,
    summary,
    artifacts,
  }: {
    result: StoredProofResult;
    summary: ProofResultSummary;
    /** The attached proof files, for the evidence links and the Markdown links. */
    artifacts: readonly MarkdownImageArtifact[];
  } = $props();

  let resolveLinkUrl = $derived(createArtifactUrlResolver(artifacts));
  let resolveImageUrl = $derived(createArtifactImageUrlResolver(artifacts));

  function markdown(text: string): string {
    return renderMarkdown(text, { resolveImageUrl, resolveLinkUrl });
  }

  interface ScenarioChecks {
    scenario: StoredProofScenario;
    checks: StoredProofCheck[];
  }

  function withState(state: ProofCheckState): ScenarioChecks[] {
    return result.scenarios.flatMap((scenario) => {
      const checks = scenario.checks.filter((check) => check.state === state);
      return checks.length > 0 ? [{ scenario, checks }] : [];
    });
  }

  let sections = $derived([
    { state: 'fail' as const, title: 'Failures', groups: withState('fail') },
    { state: 'not_verified' as const, title: 'Not verified', groups: withState('not_verified') },
    { state: 'pass' as const, title: 'Passed', groups: withState('pass') },
    { state: 'outdated' as const, title: 'Outdated expectations', groups: withState('outdated') },
  ]);

  /** Evidence that is not an attached file shows as text. */
  function evidenceLinks(check: StoredProofCheck): { name: string; url?: string }[] {
    const missing = new Set(check.missingEvidence);
    return (check.evidence ?? []).map((name) => {
      const url = missing.has(name) ? name : resolveLinkUrl(name);
      return url === name ? { name } : { name, url };
    });
  }
</script>

<section class="space-y-4" aria-label="Proof result">
  <div class="space-y-1">
    <ProofSummaryLine {summary} />
    {#if result.fixLoop}
      <p class="text-xs text-muted-foreground" data-testid="proof-fix-history">
        tim ran {result.fixLoop.sessions} fix {result.fixLoop.sessions === 1
          ? 'session'
          : 'sessions'} for this result.
      </p>
    {/if}
  </div>

  {#if result.runError}
    {@render errorBlock('The proof run ended with an error', result.runError)}
  {/if}
  {#if result.validationError}
    {@render errorBlock('tim was not able to use the results file', result.validationError)}
  {/if}

  {#each sections as section (section.state)}
    {#if section.groups.length > 0}
      <div data-testid="proof-section-{section.state}">
        <h3 class="mb-2 text-sm font-semibold text-foreground">{section.title}</h3>
        <ul class="space-y-3">
          {#each section.groups as group (group.scenario.id)}
            <li class="rounded-md border border-border p-3">
              <h4 class="text-sm font-medium text-foreground">{scenarioLabel(group.scenario)}</h4>
              {#if group.scenario.expected}
                {@render labeled('Expected', group.scenario.expected)}
              {/if}
              {#each group.checks as check, index (index)}
                {@render checkView(check)}
              {/each}
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  {/each}

  {#if result.fixedFailures?.length}
    <div data-testid="proof-section-fixed">
      <h3 class="mb-2 text-sm font-semibold text-foreground">
        Failures that a fix session corrected
      </h3>
      <ul class="list-disc space-y-1 pl-5 text-sm">
        {#each result.fixedFailures as fixed, index (index)}
          <li>
            {fixed.scenarioId}: {fixed.scenarioTitle} — {fixed.check.title}
          </li>
        {/each}
      </ul>
    </div>
  {/if}
</section>

{#snippet errorBlock(title: string, text: string)}
  <div
    class="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-300"
  >
    <p class="font-medium">{title}</p>
    <pre class="mt-1 text-xs whitespace-pre-wrap">{text}</pre>
  </div>
{/snippet}

{#snippet labeled(label: string, text: string)}
  <div class="mt-2">
    <p class="text-xs font-semibold text-muted-foreground">{label}</p>
    <div class="plan-rendered-content text-sm">
      {@html markdown(text)}
    </div>
  </div>
{/snippet}

{#snippet checkView(check: StoredProofCheck)}
  {@const evidence = evidenceLinks(check)}
  <div class="mt-3 border-l-2 border-border pl-3">
    <p class="text-sm font-medium text-foreground">
      {check.title}
      {#if check.simulated?.length}
        <span class="text-xs font-normal text-muted-foreground">
          (simulated: {check.simulated.join(', ')})
        </span>
      {/if}
    </p>
    {#if check.carriedOver}
      <p class="mt-1 text-xs font-medium text-amber-700 dark:text-amber-300">
        {check.carriedOver.explanation}
      </p>
    {/if}
    {#if check.stateChange}
      <p class="mt-1 text-xs text-amber-700 dark:text-amber-300">{check.stateChange.explanation}</p>
    {/if}
    {#if check.state === 'not_verified'}
      <p class="mt-1 text-xs text-muted-foreground">
        {check.reason ? PROOF_GAP_REASON_LABELS[check.reason] : 'Unknown reason'}{check.service
          ? `: ${check.service}`
          : ''}
      </p>
      {@render labeled('Action to verify it', check.unblock ?? 'The agent gave no action.')}
    {/if}
    {#if check.decision}
      {@render labeled('Recorded decision', check.decision)}
    {/if}
    {#if check.observed}
      {@render labeled('Observed', check.observed)}
    {/if}
    {#if check.state === 'fail'}
      {@render labeled(
        'Steps to reproduce',
        check.reproduction ?? 'The agent gave no steps to reproduce this failure.'
      )}
    {/if}
    {#if check.notDefectReason}
      {@render labeled('The fix agent says that this is not a defect', check.notDefectReason)}
    {/if}
    {#if evidence.length > 0}
      <p class="mt-2 text-xs">
        <span class="font-semibold text-muted-foreground">Evidence:</span>
        {#each evidence as file, index (index)}
          {#if index > 0},
          {/if}
          {#if file.url}
            <a href={file.url} class="text-blue-600 hover:underline dark:text-blue-400"
              >{file.name}</a
            >
          {:else}
            <span class="text-muted-foreground" title="This file is not attached to the plan"
              >{file.name} (not available)</span
            >
          {/if}
        {/each}
      </p>
    {/if}
  </div>
{/snippet}
