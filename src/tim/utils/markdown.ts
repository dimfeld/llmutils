import { formatQuotedBlock } from './quoted_data.js';

// Text that comes from comments or models, and that is put in a Markdown document. It must show as
// text: it cannot add headings, links, HTML, or fences.

/** Remove control characters, which can also change a terminal. Line breaks and tabs stay. */
export function removeControlCharacters(text: string): string {
  // oxlint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

/** One line of plain text, for a terminal or for `escapeMarkdown()`. */
export function toPlainLine(text: string): string {
  return removeControlCharacters(text).replace(/\s+/g, ' ').trim();
}

/** `code` has no backticks. */
function formatCodeSpan(code: string): string {
  return `\`${code}\``;
}

const TOKEN_PATTERN = /`([^`]+)`|[^\s`]+|[\s`]/g;
/** GFM makes links of URLs and email addresses, also when their characters are escaped. */
const AUTOLINK_PATTERN = /https?:\/\/|www\.|.@./i;

/**
 * Show untrusted text as one line of plain Markdown text. Code spans stay. A URL or an email
 * address becomes a code span, so that it is readable but is not a link.
 */
export function escapeMarkdown(text: string): string {
  const result = [...toPlainLine(text).matchAll(TOKEN_PATTERN)]
    .map(([token, code]) =>
      code !== undefined || AUTOLINK_PATTERN.test(token)
        ? formatCodeSpan(code ?? token)
        : escapeCharacters(token)
    )
    .join('');
  // Markers that start a block at the start of a line or of a list item.
  return result.replace(/^([#+=-]|\d+(?=[.)]))/, (marker) =>
    /\d/.test(marker) ? `${marker}\\` : `\\${marker}`
  );
}

function escapeCharacters(text: string): string {
  return text.replace(/[\\`*_[\]<>&~|]/g, '\\$&');
}

/** A link with untrusted parts. A URL that is not HTTPS gives only the label. */
export function formatMarkdownLink(label: string, url: string | null): string {
  const text = escapeMarkdown(label);
  if (!url?.startsWith('https://') || !URL.canParse(url)) {
    return text;
  }
  const target = new URL(url).href.replace(
    /[()<>\\]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `[${text}](${target})`;
}

/** A named text. A text with more than one line is put in a fenced block. */
export function formatMarkdownField(name: string, text: string): string {
  const clean = removeControlCharacters(text).trim();
  return clean.includes('\n')
    ? `**${name}:**\n\n${formatQuotedBlock(clean, 'text')}`
    : `**${name}:** ${escapeMarkdown(clean)}`;
}
