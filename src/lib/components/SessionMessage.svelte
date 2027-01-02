<script lang="ts">
  import type { DisplayMessage, DisplayMessageBody } from '#lib/types/session.js';
  import { getToolResultImages } from '$common/tool_result_images.js';
  import { categoryColorClass } from '#lib/utils/session_colors.js';
  import {
    getDisplayCategory,
    formatStructuredMessage,
    formatMessageTimestamp,
    getSessionInputSource,
    getTimAgentToolPresentation,
    type DisplayCategory,
  } from '#lib/utils/message_formatting.js';
  import {
    getTextTruncationState,
    KV_VALUE_TRUNCATE_CHARS,
    TOOL_USE_TRUNCATE_LINE_LIMIT,
  } from './session_message_truncation.js';
  import ExecutionSummaryDisplay from './ExecutionSummaryDisplay.svelte';
  import SessionImageDisplay from './SessionImageDisplay.svelte';
  import ToolResultImage from './ToolResultImage.svelte';
  import ReviewResultDisplay from './ReviewResultDisplay.svelte';
  import MarkdownContent from './MarkdownContent.svelte';
  import CopyButton from './CopyButton.svelte';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { HIDDEN_TOOL_CALLS_RAW_TYPE } from '#lib/utils/session_message_visibility.js';

  let {
    message,
    disableContentVisibility = false,
    showTimestamp = true,
    toolGroupExpanded = false,
    onToggleToolGroup,
    connectionId,
    projectId = null,
  }: {
    message: DisplayMessage;
    /** The project of the session. Links to plan files go to the plans of this project. */
    projectId?: number | null;
    /** The session of the message. Used to fetch images of remote sessions. */
    connectionId?: string;
    disableContentVisibility?: boolean;
    showTimestamp?: boolean;
    /** For a summary of hidden tool calls: true while its calls show below it. */
    toolGroupExpanded?: boolean;
    onToggleToolGroup?: (messageId: string) => void;
  } = $props();

  let displayCategory: DisplayCategory | null = $derived(
    message.body.type === 'structured' ? getDisplayCategory(message.body.message) : null
  );

  let colorClass = $derived(
    displayCategory ? categoryColorClass(displayCategory) : categoryColorClass(message.category)
  );

  let timeStr = $derived(formatMessageTimestamp(message.timestamp));

  let timAgentToolPresentation = $derived(
    message.body.type === 'structured' &&
      (message.body.message.type === 'llm_tool_use' ||
        message.body.message.type === 'llm_tool_result')
      ? getTimAgentToolPresentation(message.body.message)
      : null
  );

  let toolResultImages = $derived(
    message.body.type === 'structured' && message.body.message.type === 'llm_tool_result'
      ? getToolResultImages(message.body.message.result)
      : []
  );

  /** The body to render — either the message body directly, or the formatted structured message. */
  let renderBody: DisplayMessageBody | null = $derived.by(() => {
    if (message.body.type !== 'structured') return message.body;
    try {
      return formatStructuredMessage(message.body.message);
    } catch {
      return { type: 'text', text: `[render error: ${message.rawType}]` };
    }
  });

  let expanded = $state(false);
  let kvExpanded = $state(false);
  let contentVisibilityValue = $derived(disableContentVisibility ? undefined : 'auto');

  function getKeyValueTruncationState(value: string, expanded: boolean, isToolUse: boolean) {
    if (isToolUse) {
      return getTextTruncationState(value, expanded, {
        lineLimit: TOOL_USE_TRUNCATE_LINE_LIMIT,
      });
    }

    return getTextTruncationState(value, expanded, {
      charLimit: KV_VALUE_TRUNCATE_CHARS,
    });
  }

  let textContent = $derived.by(() => {
    if (renderBody?.type === 'text') return renderBody.text;
    if (renderBody?.type === 'monospaced') return renderBody.text;
    return '';
  });

  let skipTruncation = $derived(
    displayCategory === 'llmOutput' || message.rawType === 'review_result'
  );

  let effectiveLineLimit = $derived(
    displayCategory === 'toolUse' || displayCategory === 'command'
      ? TOOL_USE_TRUNCATE_LINE_LIMIT
      : undefined
  );

  let textTruncation = $derived(
    skipTruncation
      ? {
          isTruncatable: false,
          displayText: textContent,
          hiddenLineCount: 0,
          hiddenCharCount: 0,
          truncationMode: 'none' as const,
        }
      : getTextTruncationState(textContent, expanded, { lineLimit: effectiveLineLimit })
  );
  let isTruncatable = $derived(
    (renderBody?.type === 'text' || renderBody?.type === 'monospaced') &&
      textTruncation.isTruncatable
  );
  let displayText = $derived(textTruncation.displayText);
  let expandLabel = $derived.by(() => {
    if (expanded) return 'Show less';
    if (textTruncation.truncationMode === 'lines') {
      return `Show more (${textTruncation.hiddenLineCount} more lines)`;
    }

    return `Show more (${textTruncation.hiddenCharCount} more chars)`;
  });

  let isToolUseValues = $derived(displayCategory === 'toolUse');

  // Agent responses are rendered as markdown rather than plain preformatted text.
  let isLlmOutput = $derived(displayCategory === 'llmOutput');

  let isUserMessage = $derived(
    displayCategory === 'userInput' ||
      (displayCategory === 'llmOutput' &&
        message.body.type === 'structured' &&
        message.body.message.type === 'llm_response' &&
        message.body.message.isUserRequest === true)
  );
  /** Set when an agent or the server sent this input for another session, not the user. */
  let sessionInputSource = $derived(
    message.body.type === 'structured' ? getSessionInputSource(message.body.message) : null
  );
  let isThinking = $derived(message.rawType === 'llm_thinking');
  /** Conversation text uses the normal font. Everything else is compact, monospaced log output. */
  let isConversation = $derived(
    isUserMessage || (isLlmOutput && message.rawType !== 'llm_thinking')
  );
  let copyText = $derived(isConversation && renderBody?.type === 'text' ? renderBody.text : '');
</script>

{#snippet source()}
  {#if showTimestamp}
    <span class="text-muted-foreground tabular-nums">{timeStr}</span>
  {/if}
  {#if message.agentName}
    <span
      class="font-medium text-cyan-800 dark:text-cyan-300"
      aria-label={`Message source: ${message.agentName}`}
      title={`Message source: ${message.agentName}`}>{message.agentName}</span
    >
  {/if}
  {#if sessionInputSource}
    <span
      class="min-w-0 truncate font-medium text-violet-800 dark:text-violet-300"
      title="Message from session: {sessionInputSource}"
      data-testid="session-input-source">From session: {sessionInputSource}</span
    >
  {/if}
{/snippet}

{#snippet content()}
  {#if message.body.type === 'structured' && message.body.message.type === 'review_result'}
    <ReviewResultDisplay message={message.body.message} />
  {:else if message.body.type === 'structured' && message.body.message.type === 'execution_summary'}
    <ExecutionSummaryDisplay message={message.body.message} />
  {:else if message.body.type === 'structured' && message.body.message.type === 'show_image'}
    <SessionImageDisplay message={message.body.message} {connectionId} {projectId} />
  {:else if timAgentToolPresentation}
    <div class="mt-1 rounded-lg border border-border bg-muted/40 px-3 py-2">
      <div class="mb-1 text-xs font-semibold text-cyan-700 dark:text-cyan-300">
        {timAgentToolPresentation.title}
      </div>
      {#each timAgentToolPresentation.entries as entry (entry.key)}
        <div class="flex gap-2 max-sm:flex-wrap max-sm:gap-y-0">
          <span class="shrink-0 text-muted-foreground">{entry.key}:</span>
          <span class="min-w-0 break-words whitespace-pre-wrap">{entry.value}</span>
        </div>
      {/each}
      {#if timAgentToolPresentation.fallback}
        <div class="whitespace-pre-wrap text-muted-foreground">
          {timAgentToolPresentation.fallback}
        </div>
      {/if}
    </div>
  {:else if renderBody?.type === 'text'}
    {#if isLlmOutput}
      <MarkdownContent
        content={displayText}
        class="chat-markdown"
        openExternalLinksInNewTab
        planLinkProjectId={projectId}
      />
    {:else}
      <span class="break-words whitespace-pre-wrap">{displayText}</span>
    {/if}
    {#if isTruncatable}
      <button
        type="button"
        class="my-1 block rounded-md border border-border px-2 py-1 font-sans text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
        onclick={() => (expanded = !expanded)}
      >
        {expandLabel}
      </button>
    {/if}
    {#each toolResultImages as image, i (i)}
      <ToolResultImage {image} alt={`Tool result image ${i + 1}`} />
    {/each}
  {:else if renderBody?.type === 'monospaced'}
    <pre
      class={[
        'break-words whitespace-pre-wrap',
        isThinking
          ? 'border-l-2 border-border pl-3 font-sans text-sm text-muted-foreground italic'
          : 'mt-1',
      ]}>{displayText}</pre>
    {#if isTruncatable}
      <button
        type="button"
        class="my-1 block rounded-md border border-border px-2 py-1 font-sans text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
        onclick={() => (expanded = !expanded)}
      >
        {expandLabel}
      </button>
    {/if}
  {:else if renderBody?.type === 'todoList'}
    {#if renderBody.explanation}
      <span class="text-muted-foreground">{renderBody.explanation}</span>
    {/if}
    {#each renderBody.items as item, i (i)}
      <div class="pl-2">
        <div>
          <span
            class={item.status === 'completed'
              ? 'text-green-700 dark:text-green-400'
              : item.status === 'in_progress'
                ? 'text-blue-700 dark:text-blue-400'
                : item.status === 'blocked'
                  ? 'text-red-700 dark:text-red-400'
                  : 'text-muted-foreground'}
          >
            {item.status === 'completed'
              ? '\u2713'
              : item.status === 'in_progress'
                ? '\u2192'
                : item.status === 'blocked'
                  ? '\u2717'
                  : item.status === 'unknown'
                    ? '?'
                    : '\u25CB'}
          </span>
          {item.label}
        </div>
        {#if item.detail?.trim()}
          <div class="pl-5 text-xs text-muted-foreground">{item.detail.trim()}</div>
        {/if}
      </div>
    {/each}
  {:else if renderBody?.type === 'fileChanges'}
    {#if renderBody.status}
      <span class="text-muted-foreground">{renderBody.status}</span>
    {/if}
    {#each renderBody.changes as change, i (change.path + ':' + i)}
      <div class="pl-2">
        <span
          class={change.kind === 'added'
            ? 'text-green-700 dark:text-green-400'
            : change.kind === 'removed'
              ? 'text-red-700 dark:text-red-400'
              : 'text-cyan-700 dark:text-cyan-400'}
        >
          {change.kind === 'added' ? '+' : change.kind === 'removed' ? '-' : '~'}
        </span>
        {change.path}
      </div>
    {/each}
  {:else if renderBody?.type === 'keyValuePairs'}
    {@const hasLongValues = renderBody.entries.some(
      (e) => getKeyValueTruncationState(e.value, kvExpanded, isToolUseValues).isTruncatable
    )}
    <div class="pl-2">
      {#each renderBody.entries as entry (entry.key)}
        {@const entryTruncation = getKeyValueTruncationState(
          entry.value,
          kvExpanded,
          isToolUseValues
        )}
        <div class="flex gap-2 max-sm:flex-wrap max-sm:gap-y-0">
          <span class="shrink-0 text-muted-foreground">{entry.key}:</span>
          <span class="min-w-0 break-words whitespace-pre-wrap">{entryTruncation.displayText}</span>
        </div>
      {/each}
      {#if hasLongValues}
        <button
          type="button"
          class="mt-1 rounded-md border border-border px-2 py-1 font-sans text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
          onclick={() => (kvExpanded = !kvExpanded)}
        >
          {kvExpanded ? 'Show less' : 'Show more'}
        </button>
      {/if}
    </div>
  {:else if renderBody === null}
    <span class="text-muted-foreground">Unsupported message type: {message.rawType}</span>
  {/if}
{/snippet}

<div
  class={[
    'group/message min-w-0',
    colorClass,
    isConversation ? 'py-2 text-[0.9375rem] leading-relaxed' : 'py-0.5 font-mono text-xs leading-5',
  ]}
  style:content-visibility={contentVisibilityValue}
  style:contain-intrinsic-block-size="auto 2rem"
>
  {#if message.rawType === HIDDEN_TOOL_CALLS_RAW_TYPE && onToggleToolGroup}
    <button
      type="button"
      class="-mx-2 inline-flex items-center gap-1 rounded-md px-2 py-1 font-sans text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground pointer-coarse:min-h-9"
      aria-expanded={toolGroupExpanded}
      onclick={() => onToggleToolGroup(message.id)}
    >
      <ChevronRight
        class={['size-3.5 transition-transform', toolGroupExpanded && 'rotate-90']}
        aria-hidden="true"
      />
      {displayText}
    </button>
  {:else if isConversation}
    <div class={['flex flex-col', isUserMessage && 'items-end']}>
      <div class="mb-0.5 flex min-h-5 items-center gap-2 text-xs">
        {@render source()}
        {#if copyText}
          <CopyButton
            text={copyText}
            mode="icon-with-text"
            ariaLabel="Copy message"
            title="Copy message"
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover/message:opacity-100 pointer-coarse:opacity-70"
          />
        {/if}
      </div>
      <div
        class={[
          'min-w-0',
          isUserMessage ? 'max-w-[min(85%,42rem)] rounded-2xl rounded-tr-md px-4 py-2.5' : 'w-full',
          isUserMessage &&
            (sessionInputSource
              ? 'bg-violet-500/10 dark:bg-violet-500/25'
              : 'bg-primary/10 dark:bg-primary/35'),
        ]}
      >
        {@render content()}
      </div>
    </div>
  {:else}
    {#if showTimestamp || message.agentName}
      <div class="inline-flex flex-wrap gap-x-2 font-sans text-[11px]">
        {@render source()}
      </div>
    {/if}
    {@render content()}
  {/if}
</div>
