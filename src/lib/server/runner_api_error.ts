// A separate module, so that the action modules do not import `runner_api.ts` at runtime.

import type * as z from 'zod/v4';

/** A refused request. The message is for the user of the CLI. */
export class RunnerApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'RunnerApiError';
  }
}

/** Validates a value of a request. Throws a refusal with status 400 that names each invalid field. */
export function parseRequest<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((issue) =>
    issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message
  );
  throw new RunnerApiError(400, `Invalid request: ${issues.join('; ')}`);
}
