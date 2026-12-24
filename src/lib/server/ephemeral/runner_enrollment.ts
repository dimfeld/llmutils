/**
 * Makes an installed managed machine a connected runner host: tailnet membership, one host
 * registration, one runner process, and proof that both transports work.
 */
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import * as z from 'zod/v4';

import type { RunnerHub } from '#lib/server/runner_hub.js';
import type { TimConfig } from '$tim/configSchema.js';
import { createRunnerHost, getHost, revokeHost, rotateHostToken } from '$tim/db/host.js';
import {
  getManagedMachine,
  hasBlockingLaunch,
  linkManagedMachineHost,
  setManagedMachineError,
  setManagedMachinePhase,
  type ManagedMachine,
} from '$tim/db/managed_machine.js';
import { RUNNER_CHECK_STATUSES } from '$tim/runner/check_status.js';
import { redactSecrets, runGuestStep, stderrExcerpt, type GuestMachine } from './guest_command.js';
import type { RunnerInstallation } from './runner_install.js';
import { ensureTailnetMembership, type TailnetOptions } from './tailnet_join.js';
import {
  issueEnrollmentKey,
  requireTailscaleSettings,
  type TailscaleApiOptions,
  type TailscaleSettings,
} from './tailscale.js';

/** More than the longest reconnect wait of a runner, and its detection of a dead connection. */
const DEFAULT_CONNECT_TIMEOUT_MS = 90_000;
/** The first start of a large executable can be slow. */
const TIM_TIMEOUT_MS = 2 * 60_000;
const RUNNER_LOG = '~/.local/state/tim-runner/runner.log';

/**
 * Arguments: executable, key of the wanted runner. Starts one detached runner, or keeps the one of
 * the pid file when it has the same key. Launched agents inherit the key variable, so only the
 * process of the pid file gets a signal.
 */
const START_SCRIPT = `set -eu
exe=$1 key=$2
state="\${XDG_STATE_HOME:-$HOME/.local/state}/tim-runner"
mkdir -p "$state"
# A pid can be reused after a cold start, so also examine the environment of the process.
marker() {
  tr '\\0' '\\n' 2>/dev/null <"/proc/$1/environ" | sed -n 's/^TIM_MANAGED_RUNNER_KEY=//p'
}
pid=$(cat "$state/runner.pid" 2>/dev/null || true)
current=
if [ -n "$pid" ]; then current=$(marker "$pid" || true); fi
if [ "$current" = "$key" ]; then exit 0; fi
if [ -n "$current" ]; then
  kill "$pid" 2>/dev/null || true
  tries=0
  while [ -n "$(marker "$pid" || true)" ]; do
    tries=$((tries + 1))
    if [ "$tries" -ge 100 ]; then echo "The previous runner did not stop" >&2; exit 1; fi
    sleep 0.2
  done
fi
# Launched agents get the gh launcher, and git must never wait for a password.
export PATH="$HOME/.local/share/tim-runner/bin:$HOME/.local/bin:$PATH" GIT_TERMINAL_PROMPT=0
TIM_MANAGED_RUNNER_KEY="$key" setsid "$exe" runner </dev/null >>"$state/runner.log" 2>&1 &
echo $! >"$state/runner.pid"`;

const checkSchema = z.object({
  status: z.enum(RUNNER_CHECK_STATUSES),
  hostId: z.string().nullable(),
  serverUrl: z.string().nullable(),
  tokenHash: z.string().nullable(),
  managed: z.boolean(),
  message: z.string(),
});
type GuestCheck = z.infer<typeof checkSchema>;

export interface EnrollRunnerInput {
  db: Database;
  config: TimConfig;
  adapter: GuestMachine;
  hub: Pick<RunnerHub, 'waitForLiveHost'>;
  machineId: string;
  /** The result of `installRunner()`. */
  installation: Pick<RunnerInstallation, 'executablePath' | 'revision'>;
  /** Only for tests. */
  tailscaleApi?: TailscaleApiOptions;
  /** Only for tests. */
  tailnet?: TailnetOptions;
  /** How long to wait for the runner connection. */
  connectTimeoutMs?: number;
  /** How long to wait for one answer of a connection. */
  probeTimeoutMs?: number;
}

export interface RunnerReadiness {
  machineId: string;
  hostId: string;
  revision: string;
}

interface EnrollmentSettings {
  machine: ManagedMachine;
  runnerUrl: string;
  tailscale: TailscaleSettings;
}

const activeEnrollments = new Map<string, Promise<RunnerReadiness>>();

/**
 * Enrolls the runner of an awake machine that has an installed tim. It can be repeated, for example
 * after a wake: it starts only what is missing. Calls for the same machine share one run.
 *
 * This moves the phase `creating` to `setup`, and does not change other phases. The caller sets
 * `online` after the later setup steps.
 */
export function enrollRunner(input: EnrollRunnerInput): Promise<RunnerReadiness> {
  let active = activeEnrollments.get(input.machineId);
  if (!active) {
    active = runEnrollment(input).finally(() => activeEnrollments.delete(input.machineId));
    activeEnrollments.set(input.machineId, active);
  }
  return active;
}

/**
 * Ends the access of the runner of a machine. It does not contact the machine: its ephemeral
 * tailnet node expires by itself. It can be repeated.
 */
export function retireRunner({
  db,
  hub,
  machineId,
}: {
  db: Database;
  hub: Pick<RunnerHub, 'disconnectHost'>;
  machineId: string;
}): void {
  const machine = getManagedMachine(db, machineId);
  if (!machine) throw new Error(`Managed machine not found: ${machineId}`);
  if (!machine.host_id || !getHost(db, machine.host_id)) return;
  // Only the runner can deliver its work.
  if (machine.phase !== 'destroyed' && hasBlockingLaunch(db, machineId)) {
    throw new Error(
      `Managed machine ${machineId} has an active launch or undelivered work, so its runner cannot be retired`
    );
  }
  revokeHost(db, machine.host_id);
  hub.disconnectHost(machine.host_id, 'revoked');
}

function validate({ db, config, machineId }: EnrollRunnerInput): EnrollmentSettings {
  const runnerUrl = config.managedMachines?.runnerUrl;
  if (!runnerUrl) throw new Error('managedMachines.runnerUrl is not set');
  const tailscale = requireTailscaleSettings(config);
  const machine = getManagedMachine(db, machineId);
  if (!machine) throw new Error(`Managed machine not found: ${machineId}`);
  if (machine.phase === 'destroying' || machine.phase === 'destroyed') {
    throw new Error(`Managed machine ${machineId} is ${machine.phase}, so it cannot be enrolled`);
  }
  if (machine.host_id && getHost(db, machine.host_id)?.revoked_at) {
    throw new Error(
      `The host of managed machine ${machineId} is revoked, so it cannot be enrolled again`
    );
  }
  return { machine, runnerUrl, tailscale };
}

async function runEnrollment(input: EnrollRunnerInput): Promise<RunnerReadiness> {
  const settings = validate(input);
  const { db, machineId } = input;
  /** The secrets of this run, for the redaction of errors. */
  const secrets: string[] = [];
  try {
    if (settings.machine.phase === 'creating') setManagedMachinePhase(db, machineId, 'setup');
    const readiness = await enroll(input, settings, secrets);
    setManagedMachineError(db, machineId, null);
    return readiness;
  } catch (error) {
    const original = error instanceof Error ? error : new Error(String(error));
    const message = redactSecrets(original.message, secrets);
    setManagedMachineError(db, machineId, message);
    // A cause or the original message can contain a secret.
    throw message === original.message && !original.cause ? original : new Error(message);
  }
}

async function enroll(
  input: EnrollRunnerInput,
  { machine, runnerUrl, tailscale }: EnrollmentSettings,
  secrets: string[]
): Promise<RunnerReadiness> {
  const { db, adapter, hub, machineId, installation } = input;
  const { executablePath, revision } = installation;

  await ensureTailnetMembership(adapter, machineId, {
    ...input.tailnet,
    hostname: machine.resource_name,
    tag: tailscale.tag,
    issueKey: async () => {
      const key = await issueEnrollmentKey(
        tailscale,
        `tim ${machine.resource_name}`,
        input.tailscaleApi
      );
      secrets.push(key);
      return key;
    },
  });

  let token: string | null = null;
  let hostId = machine.host_id;
  if (!hostId) {
    hostId = machine.resource_name;
    token = db
      .transaction((): string => {
        const created = createRunnerHost(db, {
          hostId: machine.resource_name,
          name: machine.resource_name,
        });
        linkManagedMachineHost(db, machineId, created.host.host_id);
        return created.token;
      })
      .immediate();
    secrets.push(token);
  }

  const check = async (): Promise<GuestCheck> => {
    const result = await adapter.runCommand(machineId, {
      argv: [executablePath, 'runner', 'check', '--json'],
      timeoutMs: TIM_TIMEOUT_MS,
    });
    // A check that is not `ok` also exits with an error, and still prints its result.
    try {
      return checkSchema.parse(JSON.parse(result.stdout));
    } catch {
      throw new Error(
        `tim runner check gave no result on the machine (exit code ${result.exitCode}): ${stderrExcerpt(result, secrets)}`
      );
    }
  };
  const isAssigned = (result: GuestCheck): boolean =>
    result.hostId === hostId &&
    result.serverUrl === runnerUrl &&
    result.managed &&
    result.tokenHash === getHost(db, hostId)?.token_hash;

  if (!isAssigned(await check())) {
    // The server has only the hash of an earlier token, so a lost config needs a new token.
    if (!token) {
      token = rotateHostToken(db, hostId);
      secrets.push(token);
    }
    await runGuestStep(
      adapter,
      machineId,
      'tim could not configure the runner',
      {
        argv: [
          executablePath,
          'runner',
          'configure',
          '--server',
          runnerUrl,
          '--host-id',
          hostId,
          '--name',
          machine.resource_name,
          '--managed',
        ],
        env: { TIM_RUNNER_TOKEN: token },
        timeoutMs: TIM_TIMEOUT_MS,
      },
      secrets
    );
    if (!isAssigned(await check())) {
      throw new Error(
        `The runner settings of the machine do not match the assigned host ${hostId}. Examine the TIM_RUNNER_* variables of the machine.`
      );
    }
  }

  await runGuestStep(
    adapter,
    machineId,
    'tim could not set up GitHub access',
    { argv: [executablePath, 'runner', 'setup-github'], timeoutMs: TIM_TIMEOUT_MS },
    secrets
  );

  const host = getHost(db, hostId)!;
  const key = createHash('sha256')
    .update([revision, hostId, runnerUrl, host.token_hash].join('\0'))
    .digest('hex');
  await runGuestStep(
    adapter,
    machineId,
    'tim could not start the runner',
    { argv: ['/bin/sh', '-c', START_SCRIPT, 'tim-start', executablePath, key] },
    secrets
  );

  let connection: { revision?: string };
  try {
    connection = await hub.waitForLiveHost(hostId, {
      timeoutMs: input.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      probeTimeoutMs: input.probeTimeoutMs,
      // The runner can fail before the wait starts.
      lastErrorAt: host.last_error_at,
    });
  } catch (error) {
    throw new Error(
      `The runner WebSocket is not ready: ${(error as Error).message}. The log of the runner is ${RUNNER_LOG} on the machine.`
    );
  }
  if (connection.revision !== revision) {
    throw new Error(
      `The runner has an incompatible build: it has revision ${connection.revision ?? 'unknown'}, and the server installed revision ${revision}`
    );
  }

  const result = await check();
  if (result.status !== 'ok' || !isAssigned(result)) {
    throw new Error(`The plan API (HTTP) check of the runner failed: ${result.message}`);
  }
  if (getHost(db, hostId)?.revoked_at !== null) {
    throw new Error(`The host ${hostId} was revoked during the enrollment`);
  }
  return { machineId, hostId, revision };
}
