import rehypeStringify from 'rehype-stringify';
import remarkParse from 'remark-parse';
import remarkRehype, { defaultHandlers, type Options as RemarkRehypeOptions } from 'remark-rehype';
import remarkGfm from 'remark-gfm';
import { unified } from 'unified';
import type { Code, Definition, Heading, InlineCode, Link, Root, RootContent } from 'mdast';
import { unquoteGitPath } from '../../common/review_guide_patch.js';
import { planFileLinkNumber } from './plan_file_links.js';

const parser = unified().use(remarkParse).use(remarkGfm);

/** Custom element defined in mermaid_diagram.ts that renders the diagram on the client. */
export const MERMAID_DIAGRAM_TAG = 'mermaid-diagram';

const codeHandler: NonNullable<RemarkRehypeOptions['handlers']>['code'] = (state, node: Code) => {
  const codeBlock = defaultHandlers.code(state, node);
  if (node.lang !== 'mermaid') return codeBlock;
  // Keep the normal code block inside the element, so the source shows until
  // the client renders the diagram (and also if rendering fails).
  return {
    type: 'element',
    tagName: MERMAID_DIAGRAM_TAG,
    properties: {},
    children: [codeBlock],
  };
};

const htmlProcessor = unified()
  .use(remarkRehype, { handlers: { code: codeHandler } })
  .use(rehypeStringify);

export type SectionPriority = 'careful' | 'skim' | 'mechanical';

export interface TocEntry {
  depth: number;
  text: string;
  slug: string;
  /** Reading priority from a `<!-- priority: ... -->` comment under the heading. */
  priority?: SectionPriority;
}

const PRIORITY_COMMENT_REGEX = /^<!--\s*priority:\s*(careful|skim|mechanical)\s*-->$/i;

function parsePriorityComment(node: RootContent): SectionPriority | null {
  if (node.type !== 'html') return null;
  const match = PRIORITY_COMMENT_REGEX.exec(node.value.trim());
  return match ? (match[1].toLowerCase() as SectionPriority) : null;
}

export interface RenderMarkdownOptions {
  resolveImageUrl?: (url: string) => string;
  /** Changes link targets. A link that this function changes opens in a new tab. */
  resolveLinkUrl?: (url: string) => string;
}

export function slugify(text: string): string {
  const base = text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
  return base || 'section';
}

function mdastNodeText(node: RootContent | Root): string {
  if ('value' in node && typeof node.value === 'string') return node.value;
  if ('children' in node && Array.isArray(node.children)) {
    return node.children.map((child) => mdastNodeText(child as RootContent)).join('');
  }
  return '';
}

function collectHeadings(tree: Root): TocEntry[] {
  const entries: TocEntry[] = [];
  const counts = new Map<string, number>();
  let lastEntry: TocEntry | null = null;
  for (const node of tree.children) {
    const priority = parsePriorityComment(node);
    if (priority) {
      if (lastEntry && lastEntry.priority == null) lastEntry.priority = priority;
      continue;
    }
    if (node.type !== 'heading') continue;
    const text = mdastNodeText(node).trim();
    if (!text) continue;
    const base = slugify(text);
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    const slug = count === 0 ? base : `${base}-${count}`;
    lastEntry = { depth: node.depth, text, slug };
    entries.push(lastEntry);
  }
  return entries;
}

/**
 * Extract a flat heading outline from markdown content. Slugs are deterministic
 * and match the ids injected into rendered HTML by renderMarkdown/parseMarkdownWithDiffs.
 */
export function extractHeadings(content: string): TocEntry[] {
  if (!content.trim()) return [];
  const tree = parser.parse(content);
  return collectHeadings(tree);
}

function applyHeadingIds(html: string, toc: TocEntry[], cursor: { i: number }): string {
  if (toc.length === 0) return html;
  return html.replace(/<h([1-6])>/g, (match, level) => {
    const entry = toc[cursor.i];
    if (!entry || String(entry.depth) !== level) return match;
    cursor.i++;
    return `<h${level} id="${entry.slug}">`;
  });
}

type HastRoot = Parameters<typeof htmlProcessor.stringify>[0];

/** The parser percent-encodes control characters and spaces, so they cannot hide the scheme. */
function isScriptUrl(url: string): boolean {
  return /^(?:javascript|vbscript|data):/i.test(url);
}

/** Markdown can come from other people, so a link must not be able to run a script. */
function removeScriptUrls(node: HastRoot | HastRoot['children'][number]): void {
  if (
    node.type === 'element' &&
    node.tagName === 'a' &&
    isScriptUrl(String(node.properties.href))
  ) {
    delete node.properties.href;
  }
  if ('children' in node) {
    for (const child of node.children) {
      removeScriptUrls(child);
    }
  }
}

function renderMarkdownTree(tree: Root, toc: TocEntry[], cursor: { i: number }): string {
  if (tree.children.length === 0) return '';
  const hast = htmlProcessor.runSync(tree);
  removeScriptUrls(hast);
  return applyHeadingIds(String(htmlProcessor.stringify(hast)), toc, cursor);
}

function applyImageUrlResolver(tree: Root, resolveImageUrl: (url: string) => string): void {
  function visit(node: Root | RootContent): void {
    if (node.type === 'image') {
      node.url = resolveImageUrl(node.url);
    }

    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child as RootContent);
      }
    }
  }

  visit(tree);
}

function applyLinkUrlResolver(
  node: Root | RootContent,
  resolveLinkUrl: (url: string) => string
): void {
  if (node.type === 'link') {
    const url = resolveLinkUrl(node.url);
    if (url !== node.url) {
      node.url = url;
      node.data = {
        ...node.data,
        hProperties: { target: '_blank', rel: ['noopener', 'noreferrer'] },
      };
    }
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      applyLinkUrlResolver(child as RootContent, resolveLinkUrl);
    }
  }
}

/**
 * Render markdown content as HTML using the unified/remark/rehype pipeline.
 * Output is suitable for use with {@html ...} inside a .plan-rendered-content container.
 * Heading tags receive slug ids matching extractHeadings().
 */
export function renderMarkdown(content: string, options: RenderMarkdownOptions = {}): string {
  if (!content.trim()) return '';
  const tree = parser.parse(content);
  if (options.resolveImageUrl) {
    applyImageUrlResolver(tree, options.resolveImageUrl);
  }
  if (options.resolveLinkUrl) {
    applyLinkUrlResolver(tree, options.resolveLinkUrl);
  }
  const toc = collectHeadings(tree);
  return renderMarkdownTree(tree, toc, { i: 0 });
}

export interface CodeExcerptSegment {
  type: 'code-excerpt';
  filename: string;
  start: number;
  end: number;
  rev: 'head' | 'base';
  code: string;
}

export interface HeadingSegment {
  type: 'heading';
  content: string;
  entry: TocEntry;
}

export type MarkdownSegment = (
  | { type: 'html'; content: string }
  | { type: 'unified-diff'; patch: string; filename: string | null }
  | CodeExcerptSegment
  | HeadingSegment
) & {
  /**
   * Slugs of the headings that enclose this segment, outermost first. Only set
   * when parsing with `splitSections`. A heading segment lists its ancestors,
   * not itself.
   */
  sectionSlugs?: string[];
};

export interface ParsedMarkdownWithDiffs {
  segments: MarkdownSegment[];
  toc: TocEntry[];
}

export interface ParseMarkdownWithDiffsOptions {
  /**
   * Emit each heading as its own `heading` segment and record the enclosing
   * headings on every segment, so callers can collapse sections.
   */
  splitSections?: boolean;
  /**
   * Repository paths that inline code may link to. Inline code that names one
   * of these paths (optionally with `:line` or `:start-end`, or as a unique
   * path suffix such as a bare filename) gets `data-file-path` and
   * `data-line` attributes and the `guide-file-link` class.
   */
  fileLinkPaths?: ReadonlySet<string>;
  /** In-app links by plan number. Links to the files of these plans change to them. */
  planLinks?: Record<number, string>;
  /**
   * Add `target="_blank"` and `rel="noopener noreferrer"` to links with an
   * absolute URL, so they open outside the app (for example in the regular
   * browser from the PWA). Relative links stay in the app.
   */
  openExternalLinksInNewTab?: boolean;
}

const FENCE_ATTRIBUTE_REGEX = /([a-zA-Z-]+)=("(?:[^"\\]|\\.)*"|'[^']*')/g;

/** Parse `key="value"` pairs from a fenced code block info string. */
export function parseFenceAttributes(meta: string | null | undefined): Map<string, string> {
  const attributes = new Map<string, string>();
  if (!meta) return attributes;
  for (const match of meta.matchAll(FENCE_ATTRIBUTE_REGEX)) {
    const raw = match[2];
    let value = raw.slice(1, -1);
    if (raw.startsWith('"')) {
      try {
        value = JSON.parse(raw) as string;
      } catch {
        // Keep the unescaped text when the value is not valid JSON.
      }
    }
    attributes.set(match[1].toLowerCase(), value);
  }
  return attributes;
}

function toCodeExcerptSegment(node: Code): CodeExcerptSegment | null {
  const attributes = parseFenceAttributes(node.meta);
  const filename = attributes.get('file');
  const start = Number(attributes.get('start'));
  if (!filename || !Number.isInteger(start) || start < 1) return null;
  const lineCount = node.value === '' ? 0 : node.value.split('\n').length;
  const parsedEnd = Number(attributes.get('end'));
  const end = Number.isInteger(parsedEnd) && parsedEnd >= start ? parsedEnd : start + lineCount - 1;
  return {
    type: 'code-excerpt',
    filename,
    start,
    end,
    rev: attributes.get('rev') === 'base' ? 'base' : 'head',
    code: node.value,
  };
}

const FILE_REFERENCE_REGEX = /^(?:\.\/)?([^\s:`]+?)(?::(\d+)(?:-(\d+))?)?$/;

/** Resolve inline-code text such as `src/foo.ts:42` to a known path and line. */
export function resolveFileReference(
  text: string,
  paths: ReadonlySet<string>
): { path: string; line: number | null; endLine: number | null } | null {
  const match = FILE_REFERENCE_REGEX.exec(text.trim());
  if (!match) return null;
  const candidate = match[1];
  if (!candidate.includes('/') && !candidate.includes('.')) return null;
  let path: string | null = paths.has(candidate) ? candidate : null;
  if (!path) {
    const suffixMatches = [...paths].filter((known) => known.endsWith(`/${candidate}`));
    path = suffixMatches.length === 1 ? suffixMatches[0] : null;
  }
  if (!path) return null;
  return {
    path,
    line: match[2] ? Number(match[2]) : null,
    endLine: match[3] ? Number(match[3]) : null,
  };
}

function applyFileLinks(tree: Root, paths: ReadonlySet<string>): void {
  function visit(node: Root | RootContent): void {
    if (node.type === 'inlineCode') {
      const reference = resolveFileReference(node.value, paths);
      if (reference) {
        const inline = node as InlineCode;
        inline.data = {
          ...inline.data,
          hProperties: {
            className: ['guide-file-link'],
            dataFilePath: reference.path,
            ...(reference.line != null ? { dataLine: String(reference.line) } : {}),
            role: 'link',
            tabIndex: 0,
            title: `Open ${reference.path}`,
          },
        };
      }
      return;
    }
    // Do not link inside links or headings' code; headings are fine to link.
    if (node.type === 'code' || node.type === 'link') return;
    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children) visit(child as RootContent);
    }
  }
  visit(tree);
}

/** True for URLs with a scheme (`https:`, `mailto:`, ...) or protocol-relative `//host` URLs. */
function isAbsoluteUrl(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//');
}

/** Calls `visit` for each node that has a link target: inline links and reference definitions. */
function visitLinkTargets(
  node: Root | RootContent,
  visit: (node: Link | Definition) => void
): void {
  if (node.type === 'link' || node.type === 'definition') visit(node);
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children) visitLinkTargets(child as RootContent, visit);
  }
}

/** The plan numbers of the links to plan files in the content. */
export function findPlanFileLinkNumbers(content: string): number[] {
  if (!content.includes('.plan.md')) return [];
  const numbers = new Set<number>();
  visitLinkTargets(parser.parse(content), (node) => {
    const planNumber = planFileLinkNumber(node.url);
    if (planNumber !== null) numbers.add(planNumber);
  });
  return [...numbers].sort((a, b) => a - b);
}

/** Changes the links to plan files that have an in-app link. Other links stay as written. */
function applyPlanFileLinks(tree: Root, planLinks: Record<number, string>): void {
  visitLinkTargets(tree, (node) => {
    const planNumber = planFileLinkNumber(node.url);
    if (planNumber !== null) node.url = planLinks[planNumber] ?? node.url;
  });
}

function applyExternalLinkTargets(tree: Root): void {
  const definitions = new Map<string, string>();
  function collectDefinitions(node: Root | RootContent): void {
    if (node.type === 'definition') {
      // The first definition wins, which matches how references resolve.
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
      return;
    }
    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children) collectDefinitions(child as RootContent);
    }
  }

  function visit(node: Root | RootContent): void {
    const url =
      node.type === 'link'
        ? node.url
        : node.type === 'linkReference'
          ? definitions.get(node.identifier)
          : undefined;
    if (
      url != null &&
      isAbsoluteUrl(url) &&
      (node.type === 'link' || node.type === 'linkReference')
    ) {
      node.data = {
        ...node.data,
        hProperties: {
          ...node.data?.hProperties,
          target: '_blank',
          rel: ['noopener', 'noreferrer'],
        },
      };
    }
    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children) visit(child as RootContent);
    }
  }

  collectDefinitions(tree);
  visit(tree);
}

export interface ReviewGuideDiffviewFile {
  path: string;
}

export interface ReviewGuideDiffviewGroup {
  name: string;
  description: string;
  files: ReviewGuideDiffviewFile[];
}

export interface ReviewGuideDiffviewJson {
  title: string;
  groups: ReviewGuideDiffviewGroup[];
}

const PATCH_TARGET_FILENAME_RE = /^\+\+\+\s+(.+?)\s*$/;
const PATCH_SOURCE_FILENAME_RE = /^---\s+(.+?)\s*$/;
const PATCH_GIT_HEADER_RE = /^diff --git a\/(.+?) b\/(.+?)\s*$/;
const PATCH_GIT_HEADER_QUOTED_RE = /^diff --git ("(?:\\.|[^"\\])*") ("(?:\\.|[^"\\])*")\s*$/;
const HUNK_HEADER_RE = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

function extractFilename(header: string | undefined): string | null {
  if (!header) return null;
  const unquoted = unquoteGitPath(header);
  if (unquoted === '/dev/null') return null;
  // Strip the standard `a/` or `b/` prefix when present.
  if (unquoted.startsWith('a/') || unquoted.startsWith('b/')) {
    return unquoted.slice(2) || null;
  }
  return unquoted || null;
}

/**
 * Recover the new-side filename from a `diff --git a/<old> b/<new>` line,
 * handling both unquoted and Git-quoted paths. Used for renames/binary diffs
 * that have no `--- `/`+++ ` header pair.
 */
function gitHeaderNewPath(line: string): string | null {
  const unquoted = line.match(PATCH_GIT_HEADER_RE);
  if (unquoted) {
    return unquoted[2]?.trim() || unquoted[1]?.trim() || null;
  }
  const quoted = line.match(PATCH_GIT_HEADER_QUOTED_RE);
  if (quoted) {
    return extractFilename(quoted[2]) ?? extractFilename(quoted[1]);
  }
  return null;
}

/**
 * Parse every file path from a unified-diff patch body, in first-seen order. A
 * single fenced block may contain many files (the shape the review-guide prompt
 * asks for when it embeds the full `git diff` output for a whole section), so
 * this walks the patch once, tracking each hunk's declared old/new line budget
 * so header-looking content lines (`--- old`, `+++ new`, e.g. in diffs of
 * markdown) inside a hunk are never mistaken for file headers. A file's path is
 * taken from its `--- `/`+++ ` header pair when present, or from the leading
 * `diff --git a/<old> b/<new>` line for renames/binary diffs that have no such
 * pair. Unparseable sections are skipped and paths are de-duplicated.
 */
export function parsePatchFilenames(patch: string): string[] {
  const lines = patch.split('\n');
  const seen = new Set<string>();
  const paths: string[] = [];
  const pushPath = (path: string | null): void => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    paths.push(path);
  };

  let oldRemaining = 0;
  let newRemaining = 0;
  // Path recovered from a `diff --git` line, held until we know whether a real
  // `--- `/`+++ ` header pair (which is preferred) follows before the next hunk.
  let pendingGitPath: string | null = null;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const inHunk = oldRemaining > 0 || newRemaining > 0;

    if (!inHunk) {
      if (line.startsWith('diff --git ')) {
        // A new file section starts; flush any prior git-only (rename/binary) path.
        pushPath(pendingGitPath);
        pendingGitPath = gitHeaderNewPath(line);
        continue;
      }

      if (line.startsWith('--- ') && lines[index + 1]?.startsWith('+++ ')) {
        const target = extractFilename(
          lines[index + 1].match(PATCH_TARGET_FILENAME_RE)?.[1]?.trim()
        );
        const source = extractFilename(line.match(PATCH_SOURCE_FILENAME_RE)?.[1]?.trim());
        pushPath(target ?? source ?? pendingGitPath);
        pendingGitPath = null;
        continue;
      }
    }

    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      // The current file's header region is over; settle any git-only path.
      pushPath(pendingGitPath);
      pendingGitPath = null;
      oldRemaining = hunkMatch[1] === undefined ? 1 : Number(hunkMatch[1]);
      newRemaining = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      continue;
    }

    if (inHunk) {
      if (line.startsWith('-')) {
        oldRemaining = Math.max(0, oldRemaining - 1);
      } else if (line.startsWith('+')) {
        newRemaining = Math.max(0, newRemaining - 1);
      } else {
        // Context line (leading space, or a blank line rendered without one).
        oldRemaining = Math.max(0, oldRemaining - 1);
        newRemaining = Math.max(0, newRemaining - 1);
      }
    }
  }

  // Flush a trailing git-only section (rename/binary diff with no hunks).
  pushPath(pendingGitPath);
  return paths;
}

/**
 * Parse the (first) target filename from a unified diff patch body. Prefers the
 * post-change side (`+++ b/<file>`); falls back to the source side
 * (`--- a/<file>`) for deleted-file diffs where `+++` is `/dev/null`. Returns
 * null when no header yields a usable filename (e.g. raw hunks). Thin wrapper
 * over parsePatchFilenames so both the web segment renderer and the diffview
 * builder share one canonical filename parser.
 */
export function parsePatchFilename(patch: string): string | null {
  return parsePatchFilenames(patch)[0] ?? null;
}

interface ReviewGuideDiffviewGroupDraft {
  name: string;
  descriptionNodes: RootContent[];
  diffPatches: string[];
  hasSeenDiff: boolean;
}

function isUnifiedDiffCodeNode(node: RootContent): node is Code {
  return node.type === 'code' && node.lang === 'unified-diff';
}

function sliceRawMarkdown(markdown: string, nodes: RootContent[]): string {
  const positionedNodes = nodes
    .map((node) => ({
      start: node.position?.start.offset,
      end: node.position?.end.offset,
    }))
    .filter(
      (position): position is { start: number; end: number } =>
        typeof position.start === 'number' && typeof position.end === 'number'
    );

  if (positionedNodes.length === 0) return '';

  const start = positionedNodes[0].start;
  const end = positionedNodes[positionedNodes.length - 1].end;
  return markdown.slice(start, end).trim();
}

function findTitleHeading(tree: Root): Heading | null {
  for (const node of tree.children) {
    if (node.type === 'heading' && node.depth === 1) {
      return node;
    }
  }
  return null;
}

function mergeAdjacentFilelessDiffviewGroups(
  groups: ReviewGuideDiffviewGroup[]
): ReviewGuideDiffviewGroup[] {
  const merged: ReviewGuideDiffviewGroup[] = [];

  for (const group of groups) {
    const previous = merged[merged.length - 1];
    if (previous && previous.files.length === 0 && group.files.length === 0) {
      previous.description = [previous.description, `## ${group.name}`, group.description]
        .filter((part) => part.trim())
        .join('\n\n');
      continue;
    }

    merged.push({ ...group });
  }

  return merged;
}

/**
 * Build diffview-compatible JSON from a stored review guide markdown document.
 * Groups match the flat heading outline: every heading except the first H1 is
 * emitted as a top-level group, and files are assigned to the first group that
 * contains their diff block.
 */
export function buildReviewGuideDiffview(input: {
  markdown: string;
  fallbackTitle: string;
}): ReviewGuideDiffviewJson {
  const { markdown, fallbackTitle } = input;
  if (!markdown.trim()) {
    return { title: fallbackTitle, groups: [] };
  }

  const tree = parser.parse(markdown);
  const titleHeading = findTitleHeading(tree);
  const title = titleHeading ? mdastNodeText(titleHeading).trim() || fallbackTitle : fallbackTitle;
  const groupDrafts: ReviewGuideDiffviewGroupDraft[] = [];
  let currentGroup: ReviewGuideDiffviewGroupDraft | null = null;

  for (const node of tree.children) {
    if (node.type === 'heading') {
      if (node === titleHeading) {
        currentGroup = null;
        continue;
      }

      // Skip empty-text headings so grouping matches collectHeadings (the web TOC),
      // which drops headings with no text.
      const name = mdastNodeText(node).trim();
      if (!name) {
        currentGroup = null;
        continue;
      }

      currentGroup = {
        name,
        descriptionNodes: [],
        diffPatches: [],
        hasSeenDiff: false,
      };
      groupDrafts.push(currentGroup);
      continue;
    }

    if (!currentGroup) continue;

    if (isUnifiedDiffCodeNode(node)) {
      currentGroup.hasSeenDiff = true;
      currentGroup.diffPatches.push(node.value);
    } else if (!currentGroup.hasSeenDiff) {
      currentGroup.descriptionNodes.push(node);
    }
  }

  const claimedPaths = new Set<string>();
  const groups = groupDrafts.map((group): ReviewGuideDiffviewGroup => {
    const files: ReviewGuideDiffviewFile[] = [];

    for (const patch of group.diffPatches) {
      for (const path of parsePatchFilenames(patch)) {
        if (claimedPaths.has(path)) continue;
        claimedPaths.add(path);
        files.push({ path });
      }
    }

    return {
      name: group.name,
      description: sliceRawMarkdown(markdown, group.descriptionNodes),
      files,
    };
  });

  // Drop sections that ended up with neither prose nor any files (e.g. a bare
  // heading with no body). Merge first so a fileless prose section absorbed into
  // a neighbor isn't mistaken for empty.
  const nonEmptyGroups = mergeAdjacentFilelessDiffviewGroups(groups).filter(
    (group) => group.description.trim().length > 0 || group.files.length > 0
  );

  return { title, groups: nonEmptyGroups };
}

/**
 * Parse markdown into segments, extracting ```unified-diff and ```code-excerpt
 * code blocks as structured data so callers can render them as Diff
 * components. All other content is converted to HTML via the normal pipeline.
 */
export function parseMarkdownWithDiffsAndToc(
  content: string,
  options: ParseMarkdownWithDiffsOptions = {}
): ParsedMarkdownWithDiffs {
  if (!content.trim()) return { segments: [], toc: [] };

  const tree = parser.parse(content);
  // Before the external link targets, which would include `file:` links.
  if (options.planLinks) {
    applyPlanFileLinks(tree, options.planLinks);
  }
  if (options.fileLinkPaths && options.fileLinkPaths.size > 0) {
    applyFileLinks(tree, options.fileLinkPaths);
  }
  if (options.openExternalLinksInNewTab) {
    applyExternalLinkTargets(tree);
  }
  const toc = collectHeadings(tree);
  const cursor = { i: 0 };

  // Fast path: nothing needs its own segment.
  if (
    !options.splitSections &&
    !content.includes('```unified-diff') &&
    !content.includes('```code-excerpt')
  ) {
    return { segments: [{ type: 'html', content: renderMarkdownTree(tree, toc, cursor) }], toc };
  }

  const segments: MarkdownSegment[] = [];
  let htmlChildren: RootContent[] = [];
  // Stack of enclosing headings, used only when splitSections is set.
  const sectionStack: TocEntry[] = [];
  const currentSlugs = (): string[] | undefined =>
    options.splitSections ? sectionStack.map((entry) => entry.slug) : undefined;

  const pushHtml = () => {
    if (htmlChildren.length === 0) return;
    const html = renderMarkdownTree({ type: 'root', children: htmlChildren }, toc, cursor);
    if (html) {
      segments.push({ type: 'html', content: html, sectionSlugs: currentSlugs() });
    }
    htmlChildren = [];
  };

  for (const node of tree.children) {
    if (node.type === 'code' && node.lang === 'unified-diff') {
      pushHtml();
      segments.push({
        type: 'unified-diff',
        patch: node.value,
        filename: parsePatchFilename(node.value),
        sectionSlugs: currentSlugs(),
      });
      continue;
    }

    if (node.type === 'code' && node.lang === 'code-excerpt') {
      const excerpt = toCodeExcerptSegment(node);
      if (excerpt) {
        pushHtml();
        segments.push({ ...excerpt, sectionSlugs: currentSlugs() });
        continue;
      }
    }

    if (options.splitSections && node.type === 'heading') {
      // Render pending html first so the heading cursor points at this heading.
      pushHtml();
      const text = mdastNodeText(node).trim();
      const entry = text ? toc[cursor.i] : undefined;
      if (entry && entry.depth === node.depth) {
        while (
          sectionStack.length > 0 &&
          sectionStack[sectionStack.length - 1].depth >= node.depth
        ) {
          sectionStack.pop();
        }
        const html = renderMarkdownTree({ type: 'root', children: [node] }, toc, cursor);
        segments.push({ type: 'heading', content: html, entry, sectionSlugs: currentSlugs() });
        sectionStack.push(entry);
        continue;
      }
    }

    htmlChildren.push(node);
  }

  pushHtml();

  return { segments, toc };
}

export function parseMarkdownWithDiffs(
  content: string,
  options: ParseMarkdownWithDiffsOptions = {}
): MarkdownSegment[] {
  return parseMarkdownWithDiffsAndToc(content, options).segments;
}
