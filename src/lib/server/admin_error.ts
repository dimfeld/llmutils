/**
 * A project or host action that tim refuses. The message is for the user. The status is the HTTP
 * status of the web interface.
 */
export class AdminError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string
  ) {
    super(message);
    this.name = 'AdminError';
  }
}
