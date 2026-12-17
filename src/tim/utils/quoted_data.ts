/** Pick a fence of backticks longer than any backtick run inside `body`. */
export function fenceFor(body: string): string {
  let longest = 0;
  for (const match of body.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * A fenced block for untrusted text in a prompt or in a created plan. The fence is longer than any
 * run of backticks in the text, so the text cannot close the block.
 */
export function formatQuotedBlock(body: string, info: string = ''): string {
  const fence = fenceFor(body);
  return `${fence}${info}\n${body}\n${fence}`;
}

/** One JSON value on each line, in a fenced block. JSON escapes the line breaks of the text. */
export function formatDataBlock(items: readonly unknown[]): string {
  return formatQuotedBlock(items.map((item) => JSON.stringify(item)).join('\n'), 'jsonl');
}
