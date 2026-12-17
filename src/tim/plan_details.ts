/**
 * Plan files always end with a newline, and the parsers remove trailing
 * whitespace from the body. Store new details without it, so that the database
 * text and the text read back from a materialized file are the same.
 */
export function normalizePlanDetails(details: string): string {
  return details.trimEnd();
}
