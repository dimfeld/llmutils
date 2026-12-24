import type { SpritesAdapter } from './sprites_adapter.js';
import type { SpriteCommand, SpriteCommandResult } from './sprites_client.js';

const STDERR_EXCERPT_LENGTH = 500;
const SECRET_PATTERNS = [/tskey-[A-Za-z0-9_-]+/g, /timh_[A-Za-z0-9_-]+/g];

export type GuestMachine = Pick<SpritesAdapter, 'runCommand'>;

/** Removes the known secrets, and anything that looks like an auth key or a host token. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let result = text;
  for (const secret of secrets) {
    if (secret) result = result.replaceAll(secret, '[redacted]');
  }
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, '[redacted]');
  }
  return result;
}

/** The end of the error output of a command, without secrets. */
export function stderrExcerpt(
  result: SpriteCommandResult,
  secrets: readonly string[] = []
): string {
  // Redact first, so that the cut cannot leave a part of a secret.
  return redactSecrets(result.stderr, secrets).trim().slice(-STDERR_EXCERPT_LENGTH);
}

/** Runs a command that must succeed. The error has no secret. */
export async function runGuestStep(
  adapter: GuestMachine,
  machineId: string,
  problem: string,
  command: SpriteCommand,
  secrets: readonly string[] = []
): Promise<SpriteCommandResult> {
  const result = await adapter.runCommand(machineId, command);
  if (result.exitCode !== 0) {
    throw new Error(`${problem} (exit code ${result.exitCode}): ${stderrExcerpt(result, secrets)}`);
  }
  return result;
}
