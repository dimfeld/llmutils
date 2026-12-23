import type { DisplayMessage } from '#lib/types/session.js';
import { formatStructuredMessage, getTimAgentToolPresentation } from './message_formatting.js';

export function filterSessionMessages(
  messages: DisplayMessage[],
  showLifecycleOutput: boolean,
  showToolCalls: boolean
): DisplayMessage[] {
  return coalesceThinkingMessages(
    filterVisibleMessages(messages, showLifecycleOutput, showToolCalls)
  );
}

function filterVisibleMessages(
  messages: DisplayMessage[],
  showLifecycleOutput: boolean,
  showToolCalls: boolean
): DisplayMessage[] {
  const latestRateLimitIndexes = new Map<string, number>();
  messages.forEach((message, index) => {
    const key = getRateLimitMessageKey(message);
    if (key !== null) latestRateLimitIndexes.set(key, index);
  });

  return messages.filter((message, index) => {
    const rateLimitKey = getRateLimitMessageKey(message);
    if (rateLimitKey !== null && latestRateLimitIndexes.get(rateLimitKey) !== index) {
      return false;
    }

    if (
      !showToolCalls &&
      (message.rawType === 'command_exec' || message.rawType === 'command_result')
    ) {
      return false;
    }

    if (message.body.type === 'structured') {
      const structured = message.body.message;
      if (structured.type === 'llm_tool_use' || structured.type === 'llm_tool_result') {
        if (getTimAgentToolPresentation(structured) !== null) return true;
        if (!showToolCalls) return false;
      } else if (
        !showToolCalls &&
        (structured.type === 'file_write' ||
          structured.type === 'file_edit' ||
          structured.type === 'file_change_summary')
      ) {
        return false;
      }
    }
    return showLifecycleOutput || message.origin !== 'lifecycle';
  });
}

/** Keep only the last message in each run of consecutive thinking messages. */
function coalesceThinkingMessages(messages: DisplayMessage[]): DisplayMessage[] {
  return messages.filter(
    (message, index) => !(isThinkingMessage(message) && isThinkingMessage(messages[index + 1]))
  );
}

export const HIDDEN_TOOL_CALLS_RAW_TYPE = 'hidden_tool_calls';

/**
 * Replace hidden tool runs with a count without counting results twice. A run whose summary id is
 * in `expandedGroupIds` keeps its messages after the summary.
 */
export function summarizeHiddenToolCalls(
  messages: DisplayMessage[],
  showLifecycleOutput: boolean,
  showToolCalls: boolean,
  expandedGroupIds: ReadonlySet<string> = new Set()
): DisplayMessage[] {
  const eligible = filterVisibleMessages(messages, showLifecycleOutput, true);
  if (showToolCalls) return coalesceThinkingMessages(eligible);

  const visibleIds = new Set(
    filterVisibleMessages(eligible, true, false).map((message) => message.id)
  );
  const summarized: DisplayMessage[] = [];
  let hidden: DisplayMessage[] = [];
  let calls = 0;
  let results = 0;

  function flush(): void {
    const firstHidden = hidden[0];
    if (!firstHidden) return;
    const count = calls || results;
    const id = `hidden-tools:${firstHidden.id}`;
    const expanded = expandedGroupIds.has(id);
    summarized.push({
      ...firstHidden,
      id,
      category: 'log',
      bodyType: 'text',
      rawType: HIDDEN_TOOL_CALLS_RAW_TYPE,
      body: {
        type: 'text',
        text: `${count} tool ${count === 1 ? 'call' : 'calls'} ${expanded ? 'shown' : 'hidden'}`,
      },
    });
    if (expanded) summarized.push(...hidden);
    hidden = [];
    calls = 0;
    results = 0;
  }

  for (const message of eligible) {
    if (visibleIds.has(message.id)) {
      flush();
      summarized.push(message);
    } else {
      hidden.push(message);
      const type = message.body.type === 'structured' ? message.body.message.type : message.rawType;
      if (type === 'llm_tool_result' || type === 'command_result') results++;
      else calls++;
    }
  }
  flush();
  return coalesceThinkingMessages(summarized);
}

function getRateLimitMessageKey(message: DisplayMessage): string | null {
  if (message.body.type !== 'structured') return null;

  const structured = message.body.message;
  if (structured.type === 'token_usage') {
    const formatted = formatStructuredMessage(structured);
    if (formatted?.type !== 'text') return null;
    const rateLimitLine = formatted.text.split('\n').find((line) => line.startsWith('rateLimits='));
    return rateLimitLine ?? null;
  }

  if (structured.type !== 'llm_status' || !structured.status.startsWith('Rate limit')) {
    return null;
  }

  const { source, status, detail, rateLimitInfo } = structured;
  return JSON.stringify(['llm_status', source, status, detail, rateLimitInfo]);
}

const THINKING_STATUS_PATTERN = /^Thinking\.\.\.(?: \(\d+ tokens\))?$/;

function isThinkingMessage(message: DisplayMessage | undefined): boolean {
  if (message?.body.type !== 'structured') return false;
  const structured = message.body.message;
  return structured.type === 'llm_status' && THINKING_STATUS_PATTERN.test(structured.status);
}
