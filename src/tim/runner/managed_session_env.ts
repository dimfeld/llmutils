// The variables of the sessions on a managed machine. The server writes the file, and `tim runner`
// reads it at each launch. See `docs/runner.md`. It must use relative imports only.

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as z from 'zod/v4';

import { spawnDetachedTimProcess, type SpawnDetachedTimProcess } from '../launch/spawn_process.js';

/** Relative to the home directory. */
export const MANAGED_SESSION_ENV_FILE = '.config/tim/managed_session_env.json';

/** A shorter value is not a secret, and its redaction would damage messages. */
const MIN_SECRET_LENGTH = 6;

const managedSessionEnvSchema = z.object({
  /** Credentials of the agents. The project setup script does not get them. */
  agent: z.record(z.string(), z.string()),
  /** The `managedMachines.environment` variables of the server. */
  environment: z.record(z.string(), z.string()),
});
export type ManagedSessionEnv = z.infer<typeof managedSessionEnvSchema>;

/** A missing file gives no variables. An error never contains the content of the file. */
export async function readManagedSessionEnv(
  // Bun does not see a later change of HOME in `os.homedir()`.
  home: string = process.env.HOME || os.homedir()
): Promise<ManagedSessionEnv> {
  const file = path.join(home, MANAGED_SESSION_ENV_FILE);
  let content: string;
  try {
    content = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { agent: {}, environment: {} };
    throw err;
  }
  try {
    return managedSessionEnvSchema.parse(JSON.parse(content));
  } catch {
    throw new Error(`The file ${file} is damaged. Prepare the machine again.`);
  }
}

/** The values to remove from messages. */
export function managedSecretValues({ agent, environment }: ManagedSessionEnv): string[] {
  return [...Object.values(agent), ...Object.values(environment)].filter(
    (value) => value.length >= MIN_SECRET_LENGTH
  );
}

/**
 * Starts the sessions of a managed machine with its variables, and with all tools permitted. The
 * variables of the launch have priority. An explicit executor restriction stays in effect.
 */
export function withManagedSessionEnv(
  spawn: SpawnDetachedTimProcess = spawnDetachedTimProcess
): SpawnDetachedTimProcess {
  return async (options) => {
    const { agent, environment } = await readManagedSessionEnv();
    return spawn({
      ...options,
      envOverrides: {
        ...environment,
        ...agent,
        ALLOW_ALL_TOOLS: 'true',
        ...options.envOverrides,
      },
    });
  };
}
