<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { PrFixItemSummary } from '#lib/server/pr_decisions.js';
  import { renderMarkdown } from '#lib/utils/markdown_parser.js';

  let {
    item,
    number,
    showOptions = true,
    source,
  }: {
    item: PrFixItemSummary;
    /** The number that the user can use to refer to the item. */
    number?: number;
    /** Show the options and the recommendation. They are not useful after the decision. */
    showOptions?: boolean;
    /** More information for the line with the location and the author. */
    source?: Snippet;
  } = $props();

  let location = $derived(item.path && (item.line ? `${item.path}:${item.line}` : item.path));
</script>

<div class="space-y-1 text-sm">
  <div class="flex items-baseline justify-between gap-2">
    <p class="min-w-0 font-medium break-words text-foreground">
      {#if number !== undefined}{number}.{/if}
      {item.title}
    </p>
    <a
      href={item.sourceUrl}
      target="_blank"
      rel="noopener noreferrer"
      class="shrink-0 text-xs text-blue-600 hover:underline dark:text-blue-400"
      aria-label={`View "${item.title}" in GitHub`}
    >
      View in GitHub
    </a>
  </div>
  <div class="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
    {#if location}<span class="font-mono break-all">{location}</span>{/if}
    {#if item.author}<span>{item.author}</span>{/if}
    {@render source?.()}
  </div>
  {#if item.action}
    <p class="text-xs break-words whitespace-pre-wrap text-foreground">{item.action}</p>
  {/if}
  {#if showOptions}
    {#if item.options.length > 0}
      <ul class="text-xs text-foreground">
        {#each item.options as option, index (index)}
          <li class="break-words">{option}</li>
        {/each}
      </ul>
    {/if}
    {#if item.recommendation}
      <p class="text-xs break-words text-foreground">
        <span class="font-medium">Recommendation:</span>
        {item.recommendation}
      </p>
    {/if}
  {/if}
  {#if item.originalText || item.context}
    <details class="text-xs">
      <summary class="cursor-pointer text-muted-foreground hover:text-foreground">
        {item.originalText && item.context
          ? 'Original text and context'
          : item.context
            ? 'Context'
            : 'Original text'}
      </summary>
      <div class="mt-1 space-y-2 border-l-2 border-border pl-3">
        {#if item.originalText}
          <div class="plan-rendered-content">{@html renderMarkdown(item.originalText)}</div>
        {/if}
        {#if item.context}
          {#if item.originalText}<p class="font-medium text-foreground">Context</p>{/if}
          <div class="plan-rendered-content">{@html renderMarkdown(item.context)}</div>
        {/if}
      </div>
    </details>
  {/if}
</div>
