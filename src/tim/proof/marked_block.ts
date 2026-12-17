/** The HTML comments around a block that tim writes in a text that other people also edit. */
export interface BlockMarkers {
  start: string;
  end: string;
}

/** The failures that remain, at the start of the plan note and of the PR body. */
export const PROOF_FAILURE_MARKERS: BlockMarkers = {
  start: '<!-- tim:proof-failures:start -->',
  end: '<!-- tim:proof-failures:end -->',
};

/** The scenario table at the end of the PR body. */
export const PROOF_RESULT_MARKERS: BlockMarkers = {
  start: '<!-- tim:proof-results:start -->',
  end: '<!-- tim:proof-results:end -->',
};

const SEPARATOR = '\n\n';

/** Finds the block. A marker without its partner is text of the user. */
function findBlock(
  text: string,
  markers: BlockMarkers
): { before: string; after: string } | undefined {
  let end = text.indexOf(markers.end);
  while (end !== -1) {
    const start = text.lastIndexOf(markers.start, end);
    if (start !== -1) {
      return { before: text.slice(0, start), after: text.slice(end + markers.end.length) };
    }
    end = text.indexOf(markers.end, end + markers.end.length);
  }
  return undefined;
}

/** Removes the block and the separator that tim added. The other text does not change. */
export function removeMarkedBlock(text: string, markers: BlockMarkers): string {
  const block = findBlock(text, markers);
  if (!block) {
    return text;
  }
  // tim adds the separator only between the block and other text. GitHub can change the line ends.
  if (block.before === '') {
    return block.after.replace(/^\r?\n\r?\n/, '');
  }
  return block.after === '' ? block.before.replace(/\r?\n\r?\n$/, '') : block.before + block.after;
}

function renderBlock(content: string, markers: BlockMarkers): string {
  return `${markers.start}\n${content}\n${markers.end}`;
}

/** Puts the block at the start of the text, and removes an earlier one. */
export function setMarkedBlockAtStart(
  text: string,
  markers: BlockMarkers,
  content: string
): string {
  const other = removeMarkedBlock(text, markers);
  const block = renderBlock(content, markers);
  return other ? `${block}${SEPARATOR}${other}` : block;
}

/** Replaces the block where it is, or adds it at the end of the text. */
export function setMarkedBlockAtEnd(text: string, markers: BlockMarkers, content: string): string {
  const block = renderBlock(content, markers);
  const existing = findBlock(text, markers);
  if (existing) {
    return existing.before + block + existing.after;
  }
  return text ? `${text}${SEPARATOR}${block}` : block;
}
