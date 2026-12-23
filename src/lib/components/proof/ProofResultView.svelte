<script lang="ts">
  import {
    createArtifactImageUrlResolver,
    createArtifactUrlResolver,
    type MarkdownImageArtifact,
  } from '#lib/utils/artifact_markdown_images.js';
  import { renderMarkdown } from '#lib/utils/markdown_parser.js';
  import { PROOF_GAP_REASON_LABELS, scenarioLabel } from '$tim/proof/report.js';
  import type {
    ProofCheckState,
    StoredProofCheck,
    StoredProofResult,
    StoredProofScenario,
  } from '$tim/proof/results_schema.js';
  import type { ProofResultSummary } from '$tim/proof/summary.js';
  import { MANUAL_CHECK_LABELS, type ManualCheckInfo } from '$tim/proof/manual_checks.js';
  import type { ProofManualCheckKind } from '$tim/db/proof_manual_check.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import { formatRelativeTime } from '#lib/utils/time.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import ProofSummaryLine from './ProofSummaryLine.svelte';

  export interface ManualCheckActions {
    add(input: {
      scenarioId: string;
      checkTitle: string;
      kind: ProofManualCheckKind;
      note: string;
    }): Promise<void>;
    remove(input: { scenarioId: string; checkTitle: string }): Promise<void>;
  }

  let {
    result,
    summary,
    artifacts,
    manualChecks = [],
    actions,
  }: {
    /** The stored result with the valid manual checks (`manualCheck` on a check). */
    result: StoredProofResult;
    summary: ProofResultSummary;
    /** The attached proof files, for the evidence links and the Markdown links. */
    artifacts: readonly MarkdownImageArtifact[];
    /** All manual checks of the plan, also the ones that no longer apply. */
    manualChecks?: readonly ManualCheckInfo[];
    /** Without actions, the view shows the manual checks but cannot change them. */
    actions?: ManualCheckActions;
  } = $props();

  let inactiveChecks = $derived(manualChecks.filter((check) => check.status !== 'active'));

  /** The check whose form is open, as `scenarioId\0title`. */
  let openForm = $state<string | null>(null);
  let noteText = $state('');
  let busy = $state(false);
  let actionError = $state<{ key: string; message: string } | null>(null);

  function formKey(scenarioId: string, title: string): string {
    return `${scenarioId}\0${title}`;
  }

  function openNoteForm(key: string): void {
    openForm = key;
    noteText = '';
    actionError = null;
  }

  async function saveManualCheck(
    scenario: StoredProofScenario,
    check: StoredProofCheck,
    kind: ProofManualCheckKind
  ): Promise<void> {
    if (!actions) return;
    const key = formKey(scenario.id, check.title);
    if (!noteText.trim()) {
      actionError = { key, message: 'A note is necessary.' };
      return;
    }
    busy = true;
    actionError = null;
    try {
      await actions.add({ scenarioId: scenario.id, checkTitle: check.title, kind, note: noteText });
      openForm = null;
    } catch (err) {
      actionError = { key, message: extractRemoteErrorMessage(err) };
    } finally {
      busy = false;
    }
  }

  async function removeManualCheck(scenarioId: string, checkTitle: string): Promise<void> {
    if (!actions) return;
    busy = true;
    actionError = null;
    try {
      await actions.remove({ scenarioId, checkTitle });
    } catch (err) {
      actionError = {
        key: formKey(scenarioId, checkTitle),
        message: extractRemoteErrorMessage(err),
      };
    } finally {
      busy = false;
    }
  }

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

  {#if result.scope}
    {@const { plans, tips } = result.scope}
    <div class="text-xs text-muted-foreground" data-testid="proof-scope">
      <p>
        Epic with {plans.length}
        {plans.length === 1 ? 'plan' : 'plans'}:
        {#each plans as plan, index (plan.id)}{index > 0 ? ', ' : ''}<span title={plan.title}
            >#{plan.id}</span
          >{/each}
      </p>
      <p>Proof checked the finished product of:</p>
      <ul class="list-disc pl-5">
        {#each tips as tip (tip.id)}
          <li>
            #{tip.id}
            {tip.title} (<code>{tip.branch}</code>,
            <code>{tip.commit.slice(0, 12)}</code>{tip.merged ? ', merged' : ''})
          </li>
        {/each}
      </ul>
    </div>
  {/if}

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
                {@render checkView(group.scenario, check)}
              {/each}
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  {/each}

  {#if inactiveChecks.length > 0}
    <div data-testid="proof-manual-checks-inactive">
      <h3 class="mb-2 text-sm font-semibold text-foreground">Manual checks that no longer apply</h3>
      <ul class="space-y-2 text-sm">
        {#each inactiveChecks as item (formKey(item.scenarioId, item.checkTitle))}
          <li class="rounded-md border border-dashed border-border p-2">
            <p>
              {MANUAL_CHECK_LABELS[item.kind]}: {item.scenarioId} — {item.checkTitle}
            </p>
            <p class="text-xs text-muted-foreground">{item.reason}</p>
            <p class="mt-1 text-xs whitespace-pre-wrap text-muted-foreground">Note: {item.note}</p>
            {#if actions}
              <Button
                class="mt-1"
                variant="ghost"
                size="xs"
                disabled={busy}
                onclick={() => void removeManualCheck(item.scenarioId, item.checkTitle)}
              >
                Remove
              </Button>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  {/if}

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

{#snippet manualCheckView(scenario: StoredProofScenario, check: StoredProofCheck)}
  {@const key = formKey(scenario.id, check.title)}
  {@const kind = check.state === 'fail' ? 'accepted' : 'checked'}
  {#if check.manualCheck}
    <div
      class="mt-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-900 dark:border-blue-900 dark:bg-blue-900/20 dark:text-blue-200"
      data-testid="proof-manual-check"
    >
      <p class="font-medium">
        {MANUAL_CHECK_LABELS[check.manualCheck.kind]}
        <span
          class="text-xs font-normal opacity-80"
          title={new Date(check.manualCheck.createdAt).toLocaleString()}
          >{formatRelativeTime(check.manualCheck.createdAt)}</span
        >
      </p>
      <p class="mt-1 whitespace-pre-wrap">{check.manualCheck.note}</p>
      {#if actions}
        <Button
          class="mt-1"
          variant="ghost"
          size="xs"
          disabled={busy}
          onclick={() => void removeManualCheck(scenario.id, check.title)}
        >
          Remove
        </Button>
      {/if}
    </div>
  {:else if actions && openForm === key}
    <form
      class="mt-2 space-y-2"
      onsubmit={(event) => {
        event.preventDefault();
        void saveManualCheck(scenario, check, kind);
      }}
    >
      <label class="block text-xs font-semibold text-muted-foreground">
        {kind === 'accepted'
          ? 'Why is this failure acceptable?'
          : 'How did you check this by hand?'}
        <textarea
          class="mt-1 block w-full rounded-md border border-border bg-background p-2 text-sm text-foreground"
          rows="3"
          required
          bind:value={noteText}
        ></textarea>
      </label>
      <div class="flex gap-2">
        <Button type="submit" size="xs" disabled={busy}>
          {kind === 'accepted' ? 'Accept failure' : 'Save manual check'}
        </Button>
        <Button variant="outline" size="xs" disabled={busy} onclick={() => (openForm = null)}>
          Cancel
        </Button>
      </div>
    </form>
  {:else if actions}
    <Button class="mt-2" variant="outline" size="xs" onclick={() => openNoteForm(key)}>
      {kind === 'accepted' ? 'Accept failure…' : 'Checked by hand…'}
    </Button>
  {/if}
  {#if actionError?.key === key}
    <p class="mt-1 text-xs text-red-700 dark:text-red-300" role="alert">{actionError.message}</p>
  {/if}
{/snippet}

{#snippet checkView(scenario: StoredProofScenario, check: StoredProofCheck)}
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
    {#if check.state === 'fail' || check.state === 'not_verified'}
      {@render manualCheckView(scenario, check)}
    {/if}
  </div>
{/snippet}
