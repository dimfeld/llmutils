export const GENERATED_START_DELIMITER = '<!-- tim-generated-start -->';
export const GENERATED_END_DELIMITER = '<!-- tim-generated-end -->';

/**
 * Extracts the research section (## Research) position from markdown details if present.
 * Returns the index where the research section starts, or undefined if not found.
 */
export function findResearchSectionStart(details?: string): number | undefined {
  if (!details) {
    return undefined;
  }

  const match = /^## Research$/m.exec(details);
  return match?.index;
}

/**
 * Updates plan details within the delimiter-bounded generated section.
 * If append is true, appends to existing generated content.
 * If append is false, replaces existing generated content.
 */
export function updateDetailsWithinDelimiters(
  newDetails: string,
  originalDetails: string | undefined,
  append: boolean
): string {
  if (!originalDetails) {
    // No original details, wrap new details in delimiters.
    return `${GENERATED_START_DELIMITER}\n${newDetails.trim()}\n${GENERATED_END_DELIMITER}`;
  }

  // Check if delimiters already exist in the original.
  const startIndex = originalDetails.indexOf(GENERATED_START_DELIMITER);
  const endIndex = originalDetails.indexOf(GENERATED_END_DELIMITER);

  if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
    // Delimiters exist - update content between them.
    const before = originalDetails.slice(0, startIndex);
    const after = originalDetails.slice(endIndex + GENERATED_END_DELIMITER.length);
    const existingGenerated = originalDetails
      .slice(startIndex + GENERATED_START_DELIMITER.length, endIndex)
      .trim();

    const updatedGenerated =
      append && existingGenerated
        ? `${existingGenerated}\n\n${newDetails.trim()}`
        : newDetails.trim();

    return `${before}${GENERATED_START_DELIMITER}\n${updatedGenerated}\n${GENERATED_END_DELIMITER}${after}`;
  }

  // Delimiters don't exist - insert them before the Research section or at the end.
  const researchStart = findResearchSectionStart(originalDetails);

  if (researchStart !== undefined) {
    // Insert before the Research section.
    const before = originalDetails.slice(0, researchStart).trim();
    const after = originalDetails.slice(researchStart).trim();
    return `${before}\n\n${GENERATED_START_DELIMITER}\n${newDetails.trim()}\n${GENERATED_END_DELIMITER}\n\n${after}`;
  }

  // No research section - append at the end.
  return `${originalDetails.trim()}\n\n${GENERATED_START_DELIMITER}\n${newDetails.trim()}\n${GENERATED_END_DELIMITER}`;
}
