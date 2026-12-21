import * as z from 'zod/v4';

import {
  getOutputSchemaError,
  validateJsonOutputAgainstSchema,
} from '../executors/codex_cli/schema_output.js';
import {
  formatZodErrors,
  isProposalType,
  parseProposalPayload,
  type Proposal,
  type ProposalType,
} from './proposals.js';

export { getOutputSchemaError };

/** The settings of a scheduled task that decide which results are valid. */
export interface ScheduledTaskOutputContract {
  /** The types that the scheduled task permits. */
  proposalTypes: readonly ProposalType[];
  /** The JSON Schema for `data`, or null when the scheduled task has none. */
  outputSchema: unknown;
}

export interface ScheduledTaskOutput {
  /** Markdown text for the user. */
  summary: string;
  nothingToReport: boolean;
  proposals: Proposal[];
  /** Undefined when the result has no custom data. */
  data?: unknown;
}

export type ScheduledTaskOutputResult =
  | { ok: true; output: ScheduledTaskOutput }
  | { ok: false; errors: string[] };

const envelopeSchema = z.strictObject({
  summary: z.string().trim().min(1, 'This field must not be empty'),
  nothingToReport: z.boolean().default(false),
  proposals: z.array(z.record(z.string(), z.unknown())).default([]),
  data: z.unknown().optional(),
});

/**
 * Check the text of a result file. The errors are for the correction prompt and for the user. The
 * agent can correct the file only once, so the result has all the errors and not only the first.
 */
export function parseScheduledTaskOutput(
  text: string,
  contract: ScheduledTaskOutputContract
): ScheduledTaskOutputResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, errors: [`The file is not valid JSON: ${(err as Error).message}`] };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: ['The file must contain one JSON object'] };
  }

  const envelope = envelopeSchema.safeParse(raw);
  const { proposals: rawProposals, data } = raw as { proposals?: unknown; data?: unknown };
  const proposals = parseProposals(rawProposals, contract.proposalTypes);
  const errors = [
    ...(envelope.success ? [] : formatZodErrors(envelope.error)),
    ...proposals.errors,
    ...getDataErrors(data, contract.outputSchema),
  ];
  if (!envelope.success || errors.length > 0) {
    return { ok: false, errors };
  }
  const { summary, nothingToReport } = envelope.data;
  return {
    ok: true,
    output: { summary, nothingToReport, proposals: proposals.proposals, data },
  };
}

/** Convert a checked result back to the form of the result file. */
export function toResultFileContent(output: ScheduledTaskOutput): Record<string, unknown> {
  const { summary, nothingToReport, proposals, data } = output;
  return {
    summary,
    nothingToReport,
    proposals: proposals.map(({ type, payload }) => ({ type, ...payload })),
    ...(data !== undefined && { data }),
  };
}

/** The envelope schema reports a list, or an item, that has an incorrect JSON type. */
function parseProposals(
  items: unknown,
  permittedTypes: readonly ProposalType[]
): { proposals: Proposal[]; errors: string[] } {
  const errors: string[] = [];
  const proposals: Proposal[] = [];
  for (const [index, item] of (Array.isArray(items) ? items : []).entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const { type, ...payload } = item as Record<string, unknown>;
    if (!isProposalType(type) || !permittedTypes.includes(type)) {
      const permitted = permittedTypes.join(', ') || 'none';
      errors.push(
        `proposals.${index}.type: ${JSON.stringify(type)} is not permitted. Permitted types: ${permitted}`
      );
      continue;
    }
    const result = parseProposalPayload(type, payload);
    if (result.ok) {
      proposals.push(result.proposal);
    } else {
      errors.push(...result.errors.map((error) => `proposals.${index}: ${error}`));
    }
  }
  return { proposals, errors };
}

function getDataErrors(data: unknown, outputSchema: unknown): string[] {
  if (outputSchema === null) {
    return [];
  }
  if (data === undefined) {
    return ['data: This field is required, and it must agree with the JSON Schema'];
  }
  const result = validateJsonOutputAgainstSchema(JSON.stringify(data), outputSchema);
  return result.valid ? [] : [`data: Does not agree with the JSON Schema: ${result.error}`];
}
