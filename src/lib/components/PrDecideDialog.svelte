<script lang="ts">
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Textarea } from '#lib/components/ui/textarea/index.js';
  import type { StackDecisionsSummary } from '#lib/server/pr_decisions.js';
  import {
    getDecideDescription,
    PR_DECIDE_MESSAGE_MAX_LENGTH,
  } from '#lib/utils/pr_decide_target.js';
  import ActionHostControl from './ActionHostControl.svelte';
  import LaunchStatus from './LaunchStatus.svelte';
  import ActiveSessionLink from './ActiveSessionLink.svelte';
  import PrFixItemText from './PrFixItemText.svelte';
  import type { PrDecideLauncher } from './pr_decide_launcher.svelte.js';

  let {
    stack,
    launcher,
  }: {
    stack: StackDecisionsSummary;
    launcher: PrDecideLauncher;
  } = $props();

  let textRef = $state<HTMLTextAreaElement | null>(null);
  let starting = $derived(launcher.launch !== null);
  let sessionId = $derived(launcher.activeSession?.connectionId ?? launcher.blockingConnectionId);

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.isComposing) return;
    event.preventDefault();
    void launcher.start();
  }
</script>

<Dialog.Root bind:open={launcher.dialogOpen}>
  <Dialog.Content
    class="flex max-h-[90vh] flex-col gap-3 sm:max-w-2xl"
    onkeydown={handleKeydown}
    onOpenAutoFocus={(event) => {
      if (!textRef) return;
      // Without this, the first link in the list of items gets the focus.
      event.preventDefault();
      textRef.focus();
    }}
  >
    <Dialog.Header>
      <Dialog.Title>Decide review items</Dialog.Title>
      <Dialog.Description>
        {#if launcher.target}{getDecideDescription(launcher.target)}.{/if}
      </Dialog.Description>
    </Dialog.Header>

    <div class="min-h-0 space-y-3 overflow-y-auto">
      {#each launcher.scope as pr (pr.prUrl)}
        <section aria-label={`PR #${pr.prNumber}`} class="space-y-2">
          <h3 class="truncate text-xs text-muted-foreground">
            #{pr.prNumber}
            {pr.title ?? 'Untitled'}
          </h3>
          <ul class="space-y-2">
            {#each pr.decisions as decision (decision.id)}
              <li class="rounded-md bg-gray-50 px-3 py-2 dark:bg-gray-900/40">
                <PrFixItemText item={decision} number={launcher.itemNumbers.get(decision.id)}>
                  {#snippet source()}
                    {#if decision.feedbackPrNumber !== null && decision.feedbackPrNumber !== pr.prNumber}
                      <span>Feedback on #{decision.feedbackPrNumber}</span>
                    {/if}
                    {#if decision.duplicateCount > 0}
                      <span>
                        {decision.duplicateCount} duplicate{decision.duplicateCount === 1
                          ? ''
                          : 's'}
                      </span>
                    {/if}
                  {/snippet}
                </PrFixItemText>
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    </div>

    <label class="flex flex-col gap-1 text-sm">
      <span class="font-medium">Your decision (optional)</span>
      <span class="text-xs text-muted-foreground">
        The session applies what you decide here, and asks you about the other items. Without text,
        it examines the items and asks you about all of them. Use the item numbers, for example "1.
        update the dependency 2. do option A".
      </span>
      <Textarea
        bind:ref={textRef}
        bind:value={launcher.text}
        maxlength={PR_DECIDE_MESSAGE_MAX_LENGTH}
        disabled={starting}
        aria-label="Your decision"
        class="max-h-48 min-h-20 text-sm"
      />
    </label>

    <ActionHostControl host={launcher.page.host} />
    {#if launcher.page.owned}
      <!-- The message below shows the errors. This shows a launch with an unknown result. -->
      {#if launcher.page.launch.unknown}
        <LaunchStatus launch={launcher.page.launch} projectId={stack.projectId} />
      {/if}
    {/if}

    {#if launcher.page.host.unsupportedReason && !launcher.page.host.problem}
      <p class="text-xs text-muted-foreground">{launcher.page.host.unsupportedReason}</p>
    {/if}

    {#if launcher.message}
      <p class="text-xs text-red-600 dark:text-red-400" role="alert">{launcher.message}</p>
    {/if}
    {#if sessionId}
      <ActiveSessionLink
        projectId={String(stack.projectId)}
        connectionId={sessionId}
        class="text-xs font-medium text-sky-700 hover:underline dark:text-sky-400"
      />
    {/if}

    <Dialog.Footer>
      <button
        type="button"
        class="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-gray-100 dark:hover:bg-gray-800"
        onclick={() => (launcher.dialogOpen = false)}
      >
        Cancel
      </button>
      <button
        type="button"
        class="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        disabled={launcher.disabled ||
          launcher.page.launch.blocked ||
          launcher.page.host.problem !== null ||
          launcher.page.host.unsupportedReason !== null}
        title="Ctrl+Enter or Cmd+Enter"
        onclick={() => launcher.start()}
      >
        {starting ? 'Starting session...' : 'Start session'}
      </button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
