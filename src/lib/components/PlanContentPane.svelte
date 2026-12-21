<script lang="ts">
  import { renderMarkdown } from '$lib/utils/markdown_parser.js';
  import type { SessionPlanTask } from '$lib/types/session.js';

  let { content, tasks = [] }: { content: string | null; tasks?: SessionPlanTask[] } = $props();

  let renderedContent = $derived(content === null ? null : renderMarkdown(content));
  let openFollowUpCount = $derived(tasks.filter((task) => !task.done).length);
</script>

<div
  class="flex h-full min-h-0 flex-col gap-4 overflow-y-auto bg-background p-4 text-sm text-foreground"
>
  {#if tasks.length > 0}
    <section class="plan-tasks" aria-label="Follow-up items">
      <div class="mb-2 flex items-center justify-between gap-3">
        <h3 class="text-xs font-semibold tracking-normal text-foreground uppercase">
          Follow-up items
        </h3>
        <span class="shrink-0 text-xs text-muted-foreground tabular-nums">
          {openFollowUpCount} open
        </span>
      </div>
      <ol class="space-y-2">
        {#each tasks as task, index (`${index}-${task.title}`)}
          {#if task.done}
            <li class="task-item task-item--done rounded-lg border border-border bg-muted/40 p-2">
              <details class="group">
                <summary class="flex cursor-pointer list-none items-start gap-2">
                  <span
                    class="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm border border-emerald-500 bg-emerald-500 text-[10px] leading-none text-white dark:text-gray-950"
                    aria-label="Done"
                  >
                    ✓
                  </span>
                  <div class="min-w-0 flex-1">
                    <div class="font-medium break-words text-foreground">{task.title}</div>
                  </div>
                </summary>
                {#if task.description}
                  <div
                    class="mt-2 pl-6 text-xs break-words whitespace-pre-wrap text-muted-foreground"
                  >
                    {task.description}
                  </div>
                {/if}
              </details>
            </li>
          {:else}
            <li class="flex gap-2 rounded-lg border border-border bg-muted/40 p-2">
              <span
                class="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm border border-input text-[10px] leading-none text-transparent"
                aria-label="Not done"
              >
                ✓
              </span>
              <div class="min-w-0">
                <div class="font-medium break-words text-foreground">{task.title}</div>
                {#if task.description}
                  <div class="mt-1 text-xs break-words whitespace-pre-wrap text-muted-foreground">
                    {task.description}
                  </div>
                {/if}
              </div>
            </li>
          {/if}
        {/each}
      </ol>
    </section>
  {/if}

  {#if renderedContent}
    <div
      class="plan-content plan-rendered-content"
      tabindex="0"
      role="region"
      aria-label="Plan content"
    >
      {@html renderedContent}
    </div>
  {:else}
    <p class="text-muted-foreground">Waiting for plan content...</p>
  {/if}
</div>

<style>
  .plan-content {
    outline: none;
  }

  .plan-content:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: 2px;
    border-radius: 0.25rem;
  }

  .task-item :global(summary::-webkit-details-marker) {
    display: none;
  }

  .task-item :global(summary::marker) {
    content: '';
  }

  .task-item :global(summary) {
    list-style: none;
  }
</style>
