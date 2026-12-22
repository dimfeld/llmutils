// A separate module, so that the action modules do not import `runner_api.ts` at runtime.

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
