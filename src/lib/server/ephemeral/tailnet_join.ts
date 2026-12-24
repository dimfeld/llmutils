/** Makes a managed machine a member of the tailnet, with kernel networking. */
import * as z from 'zod/v4';

import { runGuestStep, type GuestMachine } from './guest_command.js';

/** The SHA-256 values are those of `<tarball URL>.sha256`. Change them with the version. */
const PINNED_TAILSCALE = {
  baseUrl: 'https://pkgs.tailscale.com/stable',
  version: '1.106.6',
  sha256: {
    amd64: 'c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7',
    arm64: '76acc25127c51ea02241030e996e986144d8b9e1097140bba84bd37853ed0c28',
  },
};

const INSTALL_TIMEOUT_MS = 5 * 60_000;
const UP_TIMEOUT_SECONDS = 60;
const DEFAULT_ONLINE_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

/**
 * Installs tailscale when it is missing, and starts tailscaled when it does not answer. The daemon
 * inherits the environment of this step, so this step gets no auth key.
 *
 * Arguments: binary directory, state directory, socket, TUN device, download URL, version,
 * SHA-256 for amd64, SHA-256 for arm64.
 */
const PREPARE_SCRIPT = `set -eu
bin=$1 state=$2 socket=$3 tun=$4 url=$5 version=$6 sha_amd64=$7 sha_arm64=$8
PATH="$PATH:$bin"
if ! command -v tailscale >/dev/null || ! command -v tailscaled >/dev/null; then
  case $(uname -m) in
    x86_64) arch=amd64 sha=$sha_amd64 ;;
    aarch64 | arm64) arch=arm64 sha=$sha_arm64 ;;
    *) echo "Tailscale has no pinned build for this CPU" >&2; exit 1 ;;
  esac
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL -o "$tmp/tailscale.tgz" "$url/tailscale_\${version}_$arch.tgz"
  echo "$sha  $tmp/tailscale.tgz" | sha256sum -c - >/dev/null || {
    echo "The Tailscale download has the wrong checksum" >&2
    exit 1
  }
  tar -xzf "$tmp/tailscale.tgz" -C "$tmp"
  mkdir -p "$bin"
  install -m 755 "$tmp/tailscale_\${version}_$arch/tailscale" "$tmp/tailscale_\${version}_$arch/tailscaled" "$bin/"
fi
if tailscale --socket="$socket" status --json --peers=false >/dev/null 2>&1; then exit 0; fi
if [ ! -c "$tun" ]; then
  mkdir -p "$(dirname "$tun")" && mknod "$tun" c 10 200 || true
fi
if ! { [ -c "$tun" ] && (: <>"$tun"); }; then
  echo "The machine has no usable TUN device ($tun)" >&2
  exit 1
fi
mkdir -p "$state"
setsid tailscaled --state="$state/tailscaled.state" --statedir="$state" --socket="$socket" \\
  </dev/null >>"$state/tailscaled.log" 2>&1 &
tries=0
until tailscale --socket="$socket" status --json --peers=false >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 100 ]; then
    echo "tailscaled did not answer: $(tail -n 5 "$state/tailscaled.log")" >&2
    exit 1
  fi
  sleep 0.2
done`;

/** Arguments: binary directory, socket. */
const STATUS_SCRIPT = `PATH="$PATH:$1"
exec tailscale --socket="$2" status --json --peers=false`;

/** Arguments: binary directory, socket, hostname, timeout. The key is in TIM_TS_AUTHKEY. */
const UP_SCRIPT = `set -eu
PATH="$PATH:$1"
umask 077
file=$(mktemp)
trap 'rm -f "$file"' EXIT
trap 'exit 1' HUP INT TERM
printf %s "$TIM_TS_AUTHKEY" >"$file"
unset TIM_TS_AUTHKEY
tailscale --socket="$2" up --force-reauth --auth-key="file:$file" --hostname="$3" --timeout="$4"`;

const statusSchema = z.looseObject({
  BackendState: z.string(),
  Self: z
    .looseObject({
      Online: z.boolean().optional(),
      Tags: z.array(z.string()).nullish(),
    })
    .nullish(),
});

export interface TailnetOptions {
  binDir?: string;
  stateDir?: string;
  socketPath?: string;
  tunPath?: string;
  download?: typeof PINNED_TAILSCALE;
  /** How long to wait until the machine shows as online. */
  onlineTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface TailnetMembershipInput extends TailnetOptions {
  hostname: string;
  tag: string;
  /** Called only when the machine is not a member. */
  issueKey: () => Promise<string>;
}

/**
 * Makes sure that the machine is an online member of the tailnet with the tag. A new machine joins,
 * and a machine whose ephemeral node expired during sleep joins again, each with a new key.
 */
export async function ensureTailnetMembership(
  adapter: GuestMachine,
  machineId: string,
  input: TailnetMembershipInput
): Promise<void> {
  const {
    binDir = '/usr/local/bin',
    stateDir = '/var/lib/tailscale',
    socketPath = '/var/run/tailscale/tailscaled.sock',
    tunPath = '/dev/net/tun',
    download = PINNED_TAILSCALE,
    onlineTimeoutMs = DEFAULT_ONLINE_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  } = input;

  const run = (
    problem: string,
    script: string,
    args: string[],
    options: { env?: Record<string, string>; timeoutMs?: number; secrets?: string[] } = {}
  ) =>
    runGuestStep(
      adapter,
      machineId,
      `Tailnet enrollment failed: ${problem}`,
      {
        argv: ['/bin/sh', '-c', script, 'tim-tailnet', ...args],
        user: 'root',
        env: options.env,
        timeoutMs: options.timeoutMs,
      },
      options.secrets
    );

  /** Returns when the machine is a member, or when waiting cannot make it one. */
  const isMember = async (): Promise<boolean> => {
    const deadline = Date.now() + onlineTimeoutMs;
    while (true) {
      const result = await run('tailscale did not give its status', STATUS_SCRIPT, [
        binDir,
        socketPath,
      ]);
      const status = statusSchema.parse(JSON.parse(result.stdout));
      const { Online, Tags } = status.Self ?? {};
      if (status.BackendState === 'Running' && Online && Tags?.includes(input.tag)) return true;
      if (['NeedsLogin', 'Stopped'].includes(status.BackendState) || Date.now() >= deadline) {
        return false;
      }
      await Bun.sleep(pollIntervalMs);
    }
  };

  await run(
    'tailscale could not start on the machine',
    PREPARE_SCRIPT,
    [
      binDir,
      stateDir,
      socketPath,
      tunPath,
      download.baseUrl,
      download.version,
      download.sha256.amd64,
      download.sha256.arm64,
    ],
    { timeoutMs: INSTALL_TIMEOUT_MS }
  );
  if (await isMember()) return;

  const key = await input.issueKey();
  await run(
    'the machine could not join the tailnet',
    UP_SCRIPT,
    [binDir, socketPath, input.hostname, `${UP_TIMEOUT_SECONDS}s`],
    {
      env: { TIM_TS_AUTHKEY: key },
      timeoutMs: (UP_TIMEOUT_SECONDS + 30) * 1000,
      secrets: [key],
    }
  );
  if (!(await isMember())) {
    throw new Error(
      `Tailnet enrollment failed: the machine did not become an online member of the tailnet with the tag ${input.tag}`
    );
  }
}
