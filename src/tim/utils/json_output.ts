import type * as z from 'zod';

/** The parts of a model answer that can be the JSON output, most likely first. */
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

/**
 * Find the JSON object in the final message of an agent, and validate it. Throws when no part of
 * the text matches the schema. `agentName` starts the error message, such as `The triage bot`.
 */
export function parseJsonOutput<T>(text: string, schema: z.ZodType<T>, agentName: string): T {
  let lastError: unknown = null;
  for (const candidate of extractJsonCandidates(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch (err) {
      lastError = err;
      continue;
    }
    const result = schema.safeParse(parsed);
    if (result.success) {
      return result.data;
    }
    lastError = result.error;
  }
  throw new Error(
    `${agentName} did not return a valid output object: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`
  );
}
