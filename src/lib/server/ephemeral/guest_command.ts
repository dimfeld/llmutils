import { redactSecrets } from '../../../common/redact_secrets.js';
import type { SpritesAdapter } from './sprites_adapter.js';
import type { SpriteCommand, SpriteCommandResult } from './sprites_client.js';

const STDERR_EXCERPT_LENGTH = 500;

export { redactSecrets };

export type GuestMachine = Pick<SpritesAdapter, 'runCommand'>;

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
