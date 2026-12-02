<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import ClipboardPaste from '@lucide/svelte/icons/clipboard-paste';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Checkbox } from '$lib/components/ui/checkbox/index.js';
  import {
    InputGroup,
    InputGroupButton,
    InputGroupInput,
  } from '$lib/components/ui/input-group/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { RadioGroup, RadioGroupItem } from '$lib/components/ui/radio-group/index.js';
  import { fetchIssueForImport, importIssue } from '$lib/remote/issue_import.remote.js';
  import { renderPlanContentHtml } from '$lib/utils/plan_content.js';
  import { tick } from 'svelte';
  import { toast } from 'svelte-sonner';
  import type { PageProps } from './$types';

  let { data, params }: PageProps = $props();

  const PLACEHOLDER_BY_TRACKER: Record<string, string> = {
    linear: 'TEAM-123',
    boardflow: 'BF-12',
    github: '#123 or owner/repo#123',
  };
  // A project can use more than one tracker, so show an example for each one.
  let importPlaceholder = $derived(
    data.trackerTypes
      .map((tracker) => PLACEHOLDER_BY_TRACKER[tracker])
      .filter(Boolean)
      .join(', ') || PLACEHOLDER_BY_TRACKER.github
  );

  type ImportMode = 'single' | 'separate' | 'merged';

  function normalizeInitialIdentifier(value: string | null | undefined): string {
    const trimmed = value?.trim() ?? '';
    if (!trimmed || /\s/.test(trimmed)) {
      return '';
    }

    return trimmed;
  }

  function getInitialIdentifier(): string {
    return normalizeInitialIdentifier(data.initialIdentifier);
  }

  interface FetchedIssue {
    issueData: {
      issue: { title: string; htmlUrl: string; number: number | string; body: string | null };
      comments: Array<{ body: string | null }>;
      children?: FetchedIssue['issueData'][];
    };
    tracker: {
      available: boolean;
      trackerType: string;
      trackerTypes: string[];
      displayName: string;
      supportsHierarchical: boolean;
    };
  }

  // Step 1 state
  let identifier = $state(getInitialIdentifier());
  let identifierInput = $state<HTMLInputElement | null>(null);
  let pasting = $state(false);
  let mode: ImportMode = $state('single');
  let fetching = $state(false);
  let fetchError: string | null = $state(null);

  // Step 2 state
  let fetchedResult: FetchedIssue | null = $state.raw(null);
  let step = $derived(fetchedResult ? 2 : 1);
  let simpleMode = $state(false);
  let selectedBasePlanId = $state('');
  let importing = $state(false);
  let importError: string | null = $state(null);

  // Content selection state for parent
  let parentContentChecked: boolean[] = $state([]);

  // Content selection state for children (separate/merged modes)
  let childSelected: boolean[] = $state([]);
  let childContentChecked: boolean[][] = $state([]);

  function initSelectionState(result: FetchedIssue) {
    const issueData = result.issueData;
    const contentCount = 1 + issueData.comments.length;
    // Body checked by default only if it has content, comments unchecked
    parentContentChecked = Array.from(
      { length: contentCount },
      (_, i) => i === 0 && hasContent(issueData.issue.body)
    );

    const children = issueData.children ?? [];
    childSelected = children.map(() => true);
    childContentChecked = children.map((child) => {
      const childCount = 1 + child.comments.length;
      return Array.from({ length: childCount }, (_, i) => i === 0 && hasContent(child.issue.body));
    });
  }

  async function handleFetch() {
    if (!identifier.trim()) return;

    fetching = true;
    fetchError = null;
    try {
      const result = await fetchIssueForImport({
        identifier: identifier.trim(),
        mode,
        projectId: data.numericProjectId,
      });
      fetchedResult = result as FetchedIssue;
      initSelectionState(fetchedResult);
    } catch (err) {
      fetchError = (err as Error).message || 'Failed to fetch issue';
    } finally {
      fetching = false;
    }
  }

  async function handlePasteFromClipboard() {
    if (pasting) return;

    if (!navigator.clipboard?.readText) {
      toast.error('Clipboard paste is not available in this browser');
      return;
    }

    pasting = true;
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        toast.error('Clipboard is empty');
        return;
      }

      identifier = text;
      fetchError = null;
      await tick();
      identifierInput?.focus();
      identifierInput?.select();
    } catch (err) {
      toast.error(`Failed to paste: ${(err as Error).message}`);
    } finally {
      pasting = false;
    }
  }

  function handleBack() {
    fetchedResult = null;
    importError = null;
  }

  async function handleImport() {
    if (!fetchedResult) return;

    const selectedParentContent: number[] = [];
    for (let i = 0; i < parentContentChecked.length; i++) {
      if (parentContentChecked[i]) selectedParentContent.push(i);
    }

    const selectedChildIndices: number[] = [];
    const selectedChildContent: Record<string, number[]> = {};

    if (mode !== 'single') {
      for (let i = 0; i < childSelected.length; i++) {
        if (!childSelected[i]) continue;
        selectedChildIndices.push(i);
        const contentIndexes: number[] = [];
        for (let j = 0; j < (childContentChecked[i]?.length ?? 0); j++) {
          if (childContentChecked[i][j]) contentIndexes.push(j);
        }
        selectedChildContent[String(i)] = contentIndexes;
      }
    }

    importing = true;
    importError = null;
    try {
      const result = await importIssue({
        projectId: data.numericProjectId,
        mode,
        issueData: fetchedResult.issueData,
        selectedParentContent,
        selectedChildIndices,
        selectedChildContent,
        simple: simpleMode,
        basePlan: selectedBasePlanId ? Number(selectedBasePlanId) : undefined,
      });
      await goto(`/projects/${params.projectId}/plans/${result.planUuid}`);
    } catch (err) {
      importError = (err as Error).message || 'Failed to import issue';
    } finally {
      importing = false;
    }
  }

  function getContentLabel(index: number, isBody: boolean): string {
    return isBody ? 'Issue body' : `Comment ${index}`;
  }

  function hasContent(body: string | null | undefined): boolean {
    return Boolean(body?.trim());
  }
</script>

<div class="min-w-full overflow-y-auto p-6 md:min-w-lg">
  <div class="mb-6">
    <h1 class="text-xl font-semibold text-foreground">
      Import Issue from {data.displayName}
    </h1>
    <p class="mt-1 text-sm text-muted-foreground">Import an issue into a new plan.</p>
  </div>

  {#if step === 1}
    <!-- Step 1: Issue Input -->
    <div class="space-y-6">
      <div class="rounded-lg border border-border p-4">
        <div class="space-y-4">
          <div class="space-y-2">
            <Label for="issue-identifier" class="text-sm font-medium text-foreground">
              Issue Identifier
            </Label>
            <p class="text-sm text-muted-foreground">Enter an issue ID, URL, or branch name.</p>
            <InputGroup>
              <InputGroupInput
                bind:ref={identifierInput}
                id="issue-identifier"
                autofocus
                placeholder={importPlaceholder}
                bind:value={identifier}
                onkeydown={(e: KeyboardEvent) => {
                  if (e.key === 'Enter' && identifier.trim()) handleFetch();
                }}
              />
              <InputGroupButton
                aria-label="Paste from clipboard"
                title="Paste from clipboard"
                disabled={pasting}
                onclick={handlePasteFromClipboard}
              >
                <ClipboardPaste />
              </InputGroupButton>
            </InputGroup>
          </div>

          <div class="space-y-2">
            <Label class="text-sm font-medium text-foreground">Import Mode</Label>
            <RadioGroup bind:value={mode}>
              <div class="flex items-center gap-2">
                <RadioGroupItem value="single" id="mode-single" />
                <Label for="mode-single" class="cursor-pointer text-sm">Single issue</Label>
              </div>
              {#if data.supportsHierarchical}
                <div class="flex items-center gap-2">
                  <RadioGroupItem value="separate" id="mode-separate" />
                  <Label for="mode-separate" class="cursor-pointer text-sm">
                    With subissues (separate plans)
                  </Label>
                </div>
                <div class="flex items-center gap-2">
                  <RadioGroupItem value="merged" id="mode-merged" />
                  <Label for="mode-merged" class="cursor-pointer text-sm">
                    With subissues (merged into one plan)
                  </Label>
                </div>
              {/if}
            </RadioGroup>
          </div>
        </div>
      </div>

      <div class="flex items-center gap-3">
        <Button disabled={fetching || !identifier.trim()} onclick={handleFetch}>
          {fetching ? 'Fetching...' : 'Fetch Issue'}
        </Button>
        <a
          href="/projects/{page.params.projectId}/plans"
          class="text-sm text-muted-foreground hover:text-foreground"
        >
          Cancel
        </a>
        {#if fetchError}
          <p class="text-sm text-red-600 dark:text-red-400">{fetchError}</p>
        {/if}
      </div>
    </div>
  {:else if fetchedResult}
    <!-- Step 2: Content Selection -->
    <div class="space-y-6">
      <div class="rounded-lg border border-border p-4">
        <div class="mb-4 flex items-start justify-between">
          <div>
            <h2 class="text-lg font-medium text-foreground">
              {fetchedResult.issueData.issue.title}
            </h2>
            <p class="mt-1 text-sm text-muted-foreground">
              #{fetchedResult.issueData.issue.number} &middot; Select which content to include in the
              plan.
            </p>
          </div>
        </div>

        <!-- Parent issue content -->
        <div class="space-y-2">
          <h3 class="text-sm font-medium text-foreground">
            {#if mode !== 'single' && (fetchedResult.issueData.children?.length ?? 0) > 0}
              Parent Issue Content
            {:else}
              Issue Content
            {/if}
          </h3>
          <div class="ml-1 space-y-1">
            {#each parentContentChecked as checked, index}
              {@const isBody = index === 0}
              {@const content = isBody
                ? fetchedResult.issueData.issue.body
                : fetchedResult.issueData.comments[index - 1]?.body}
              {#if hasContent(content)}
                <div class="py-1">
                  <label class="flex items-center gap-2">
                    <Checkbox bind:checked={parentContentChecked[index]} />
                    <span class="text-sm">{getContentLabel(index, isBody)}</span>
                  </label>
                  <pre
                    class="plan-rendered-content mt-1 ml-6 max-h-96 overflow-y-auto text-xs whitespace-pre-wrap text-muted-foreground">{@html renderPlanContentHtml(
                      content?.trim() ?? ''
                    )}</pre>
                </div>
              {/if}
            {/each}
          </div>
        </div>

        <!-- Child issues (separate/merged modes) -->
        {#if mode !== 'single' && (fetchedResult.issueData.children?.length ?? 0) > 0}
          <div class="mt-4 space-y-3">
            <h3 class="text-sm font-medium text-foreground">Subissues</h3>
            {#each fetchedResult.issueData.children ?? [] as child, childIndex (child.issue.number)}
              <div class="ml-1 rounded border border-border/50 p-3">
                <label class="flex items-center gap-2">
                  <Checkbox bind:checked={childSelected[childIndex]} />
                  <span class="text-sm font-medium">
                    #{child.issue.number}: {child.issue.title}
                  </span>
                </label>

                {#if childSelected[childIndex]}
                  <div class="mt-2 ml-6 space-y-1">
                    {#each childContentChecked[childIndex] ?? [] as checked, contentIndex}
                      {@const isBody = contentIndex === 0}
                      {@const content = isBody
                        ? child.issue.body
                        : child.comments[contentIndex - 1]?.body}
                      {#if hasContent(content)}
                        <div class="py-1">
                          <label class="flex items-center gap-2">
                            <Checkbox
                              bind:checked={childContentChecked[childIndex][contentIndex]}
                            />
                            <span class="text-sm">{getContentLabel(contentIndex, isBody)}</span>
                          </label>
                          <pre
                            class="plan-rendered-content mt-1 ml-6 max-h-96 overflow-y-auto text-xs whitespace-pre-wrap text-muted-foreground">{@html renderPlanContentHtml(
                              content?.trim() ?? ''
                            )}</pre>
                        </div>
                      {/if}
                    {/each}
                  </div>
                {/if}
              </div>
            {/each}
          </div>
        {/if}

        <div class="mt-5 space-y-4 border-t border-border pt-4">
          <div class="space-y-2">
            <label class="flex items-center gap-2">
              <Checkbox bind:checked={simpleMode} id="simple-mode" />
              <span class="text-sm font-medium text-foreground">
                Simple plan (skip generation)
              </span>
            </label>
            <p class="ml-6 text-sm text-muted-foreground">
              Run the agent directly without going through plan generation.
            </p>
          </div>

          {#if data.basePlanCandidates.length > 0}
            <div class="space-y-2">
              <Label for="base-plan" class="text-sm font-medium text-foreground">Base Plan</Label>
              <select
                id="base-plan"
                class="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-blue-500 focus:ring-1 focus:ring-blue-500 focus:outline-none md:max-w-xl"
                bind:value={selectedBasePlanId}
              >
                <option value="">Default project base</option>
                {#each data.basePlanCandidates as candidate (candidate.uuid ?? candidate.planId)}
                  <option value={String(candidate.planId)}
                    >#{candidate.planId}: {candidate.title}</option
                  >
                {/each}
              </select>
            </div>
          {/if}
        </div>
      </div>

      <div class="flex items-center gap-3">
        <Button disabled={importing} onclick={handleImport}>
          {importing ? 'Importing...' : 'Import'}
        </Button>
        <Button variant="outline" disabled={importing} onclick={handleBack}>Back</Button>
        {#if importError}
          <p class="text-sm text-red-600 dark:text-red-400">{importError}</p>
        {/if}
      </div>
    </div>
  {/if}
</div>
