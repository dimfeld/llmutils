import * as z from 'zod';

import {
  triageItemId,
  type TriageCandidateInput,
  type TriageCandidateRow,
  type TriageIgnoredItemRow,
  type TriageItemSource,
} from '../db/triage_bot.js';
import type { TriageBotSetting } from './settings.js';
import type { TriageItem, TriageSourceError } from './sources.js';

/** The bot recommends at most this many items. */
export const MAX_TRIAGE_RECOMMENDATIONS = 15;
const IGNORED_ITEMS_IN_PROMPT = 30;

export interface TriageBotPromptContext {
  repository: string;
  now: Date;
  setting: TriageBotSetting;
  items: TriageItem[];
  errors: TriageSourceError[];
  previousCandidates: TriageCandidateRow[];
  ignoredItems: TriageIgnoredItemRow[];
}

// ---------------------------------------------------------------------------
// Output

export const triageBotOutputSchema = z.object({
  summary: z.string(),
  recommendations: z.array(
    z.object({
      id: z.string().min(1),
      reason: z.string(),
    })
  ),
});

export type TriageBotOutput = z.infer<typeof triageBotOutputSchema>;

function extractJsonCandidates(text: string): string[] {
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fenced = [...trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((match) =>
    match[1].trim()
  );
  candidates.push(...fenced.reverse());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) {
    candidates.push(trimmed.slice(first, last + 1));
  }
  return candidates;
}

/** Parse the bot's final message. Throws when no valid output object is found. */
export function parseTriageBotOutput(text: string): TriageBotOutput {
  let lastError: unknown = null;
  for (const candidate of extractJsonCandidates(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch (err) {
      lastError = err;
      continue;
    }
    const result = triageBotOutputSchema.safeParse(parsed);
    if (result.success) {
      return result.data;
    }
    lastError = result.error;
  }
  throw new Error(
    `The triage bot did not return a valid output object: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`
  );
}

/** Display details that the web page shows for a candidate. */
export function triageItemDisplayDetails(item: TriageItem): Record<string, unknown> {
  return {
    label: item.label,
    labels: item.labels,
    assignees: item.assignees,
    assignedToMe: item.assignedToMe,
    author: item.author,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    priority: item.priority,
    bodyPreview: item.bodyPreview,
    ...item.extra,
  };
}

/**
 * Turn the bot's recommendations into candidate rows. Unknown IDs and duplicates are
 * dropped, and the list is cut at the maximum length.
 */
export function buildTriageCandidates(
  output: TriageBotOutput,
  items: readonly TriageItem[]
): { candidates: TriageCandidateInput[]; unknownIds: string[] } {
  const byId = new Map(items.map((item) => [triageItemId(item.source, item.key), item]));
  const seen = new Set<string>();
  const candidates: TriageCandidateInput[] = [];
  const unknownIds: string[] = [];
  for (const recommendation of output.recommendations) {
    const id = recommendation.id.trim();
    const item = byId.get(id);
    if (!item) {
      unknownIds.push(id);
      continue;
    }
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    candidates.push({
      source: item.source,
      itemKey: item.key,
      url: item.url,
      title: item.title,
      reason: recommendation.reason,
      details: triageItemDisplayDetails(item),
    });
    if (candidates.length >= MAX_TRIAGE_RECOMMENDATIONS) {
      break;
    }
  }
  return { candidates, unknownIds };
}

// ---------------------------------------------------------------------------
// Prompt

const SOURCE_NAMES: Record<TriageItemSource, string> = {
  tim: 'tim plans',
  github: 'GitHub issues',
  linear: 'Linear issues',
  boardflow: 'Boardflow issues',
};

function day(value: string | null): string {
  return value ? value.slice(0, 10) : '?';
}

function formatItem(item: TriageItem): string {
  const lines = [`- id: \`${triageItemId(item.source, item.key)}\` (${item.label}) ${item.title}`];
  const field = (text: string): void => {
    lines.push(`  - ${text}`);
  };
  field(`Created ${day(item.createdAt)}, updated ${day(item.updatedAt)}`);
  field(
    item.assignees.length > 0
      ? `Assigned to: ${item.assignees.join(', ')}${item.assignedToMe ? ' (the user)' : ''}`
      : 'Assigned to: nobody'
  );
  if (item.author) {
    field(`Author: ${item.author}`);
  }
  if (item.priority) {
    field(`Priority: ${item.priority}`);
  }
  if (item.labels.length > 0) {
    field(`Labels: ${item.labels.join(', ')}`);
  }
  const extras = Object.entries(item.extra).filter(([, value]) => value !== null && value !== '');
  if (extras.length > 0) {
    field(extras.map(([key, value]) => `${key}: ${String(value)}`).join('; '));
  }
  if (item.url) {
    field(`URL: ${item.url}`);
  }
  if (item.bodyPreview) {
    field(`Text: ${item.bodyPreview}`);
  }
  return lines.join('\n');
}

export function buildTriageBotPrompt(context: TriageBotPromptContext): string {
  const enabled = (Object.keys(SOURCE_NAMES) as TriageItemSource[]).filter(
    (source) => context.setting.sources[source]
  );
  const sections = enabled.map((source) => {
    const items = context.items.filter((item) => item.source === source);
    const error = context.errors.find((entry) => entry.source === source);
    const body = error
      ? `Could not load these items: ${error.message}`
      : items.length > 0
        ? items.map(formatItem).join('\n')
        : 'No open items.';
    return `### ${SOURCE_NAMES[source]}\n\n${body}`;
  });

  const guidance = context.setting.guidance?.trim();
  const previous = context.previousCandidates
    .map(
      (candidate) =>
        `- \`${triageItemId(candidate.source, candidate.item_key)}\` ${candidate.title}`
    )
    .join('\n');
  const ignored = context.ignoredItems
    .slice(0, IGNORED_ITEMS_IN_PROMPT)
    .map(
      (item) =>
        `- ${item.title ?? triageItemId(item.source, item.item_key)}${item.note ? ` -- user's note: ${item.note}` : ''}`
    )
    .join('\n');

  return `You are the triage bot for the repository ${context.repository}. You help the user find the next piece of work to take on. You read the open items below and recommend the best ones to start now, best first. The user then picks one, adds context, and starts the work.

This is one short run. Do not change files, run git or jj commands, or change any issue. Use the information in this prompt. You may run read-only commands such as \`gh issue view\` when an item needs more detail before you can judge it, but most of the time the information here is sufficient.

Today is ${day(context.now.toISOString())}.

## How to rank

Unless the user's guidance below says something different:

1. Prefer items that are assigned to the user.
2. Prefer newer items over older items.
3. Prefer items that are clear enough to start now. An item with no description, or one that waits on a decision or on other work, is a weaker choice.
4. Use priority and labels as hints. Urgent and high priority items, and bugs that affect users, rank higher.
5. Items assigned to a different person are usually not for the user. Recommend them only when the guidance says so.

The user's guidance has precedence over these rules.

## The user's guidance for this project

${guidance || 'None.'}

## Items the user ignored

The user told you to ignore these items. They are not in the lists below. Use them, and the notes, to learn what the user does not want.

${ignored || 'None.'}

## Your previous recommendations

${previous || 'None.'}

You do not have to keep the same order. Items from that list that are not in the lists below were started, closed, or ignored.

## Open items

Each item has an \`id\`. Use these IDs exactly in your output. For tim plans, \`hasTasks: false\` means the plan has no tasks yet and needs a planning step first; that is normal.

${sections.join('\n\n') || 'No sources are enabled.'}

## Output

Recommend at most ${MAX_TRIAGE_RECOMMENDATIONS} items, best first. Recommend fewer when only a few items are good choices, and none when no item is a good choice. For each item, write one or two short sentences that tell the user why it is a good choice now.

Return only one JSON object, with no other text, in this format:

\`\`\`json
{
  "summary": "One or two sentences about what you saw.",
  "recommendations": [
    { "id": "github:123", "reason": "Why this item, and why now." }
  ]
}
\`\`\`
`;
}
