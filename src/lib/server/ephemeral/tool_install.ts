/** Installs the programs that sessions on a managed machine need. It installs only what is missing. */
import { redactSecrets, runGuestStep, type GuestMachine } from './guest_command.js';

export interface PinnedArchive {
  url: string;
  sha256: string;
}

export interface PinnedTool {
  amd64: PinnedArchive;
  arm64: PinnedArchive;
}

const GH_URL = 'https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_';
const JJ_URL = 'https://github.com/jj-vcs/jj/releases/download/v0.48.0/jj-v0.48.0-';
const BUN_URL = 'https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-';

/**
 * The SHA-256 values are those of the official releases (`gh_<version>_checksums.txt`, and the
 * asset digests of the jj and Bun releases). Change them with the version. The x64 build of Bun is
 * the baseline build, which does not need AVX2.
 */
const PINNED_TOOLS: Record<'gh' | 'jj' | 'bun', PinnedTool> = {
  gh: {
    amd64: {
      url: `${GH_URL}amd64.tar.gz`,
      sha256: '09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e',
    },
    arm64: {
      url: `${GH_URL}arm64.tar.gz`,
      sha256: '46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02',
    },
  },
  jj: {
    amd64: {
      url: `${JJ_URL}x86_64-unknown-linux-musl.tar.gz`,
      sha256: '8b9f6a597d9c06a6e12cc4462438ce0b19c8bf493344423f8d66a099601ffd2e',
    },
    arm64: {
      url: `${JJ_URL}aarch64-unknown-linux-musl.tar.gz`,
      sha256: '70e76772b37f5ef6bab8f896958b9bff9c9ace880b7219f7ca22a31887603dd9',
    },
  },
  bun: {
    amd64: {
      url: `${BUN_URL}x64-baseline.zip`,
      sha256: '95e57eecbe15d4570b0353bad0e9eee33656c8a4e533aee867781adbe2da701d',
    },
    arm64: {
      url: `${BUN_URL}aarch64.zip`,
      sha256: '24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159',
    },
  },
};

const PINNED_INSTALLERS = {
  claude: 'https://claude.ai/install.sh',
  codex: 'https://chatgpt.com/codex/install.sh',
};

export interface ToolOptions {
  /** Where the programs that root installs go. */
  binDir?: string;
  releases?: typeof PINNED_TOOLS;
  installers?: typeof PINNED_INSTALLERS;
}

const INSTALL_TIMEOUT_MS = 5 * 60_000;
const VERSION_TIMEOUT_MS = 2 * 60_000;

/** The PATH of the runner and its sessions, for a guest script. */
export const GUEST_PATH_LINE = `PATH="$HOME/.local/share/tim-runner/bin:$HOME/.local/bin:$PATH"`;

/**
 * Sets `found` to the program. The directory of the gh launcher is not searched, because the
 * launcher is not the program. Arguments: binary directory, program.
 */
const FIND_SCRIPT = `set -eu
bin=$1 tool=$2
${GUEST_PATH_LINE}:$bin
export PATH
found=
old_ifs=$IFS
IFS=:
for dir in $PATH; do
  if [ "$dir" != "$HOME/.local/share/tim-runner/bin" ] && [ -f "$dir/$tool" ] && [ -x "$dir/$tool" ]; then
    found="$dir/$tool"
    break
  fi
done
IFS=$old_ifs`;

const DETECT_SCRIPT = `${FIND_SCRIPT}
if [ -n "$found" ]; then echo present; fi`;

const VERIFY_SCRIPT = `${FIND_SCRIPT}
if [ -z "$found" ]; then echo "$tool is not on PATH" >&2; exit 1; fi
exec "$found" --version`;

/** Arguments: package names. */
const APT_SCRIPT = `set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends "$@"`;

/** Arguments: binary directory, program, URL and SHA-256 for amd64, the same for arm64. */
const ARCHIVE_SCRIPT = `set -eu
bin=$1 tool=$2
case $(uname -m) in
  x86_64) url=$3 sha=$4 ;;
  aarch64 | arm64) url=$5 sha=$6 ;;
  *) echo "There is no pinned build for this CPU" >&2; exit 1 ;;
esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/archive" "$url"
echo "$sha  $tmp/archive" | sha256sum -c - >/dev/null || {
  echo "The download has the wrong checksum" >&2
  exit 1
}
mkdir "$tmp/content"
case $url in
  *.zip) unzip -q "$tmp/archive" -d "$tmp/content" ;;
  *) tar -xzf "$tmp/archive" -C "$tmp/content" ;;
esac
file=$(find "$tmp/content" -type f -name "$tool" | head -n 1)
if [ -z "$file" ]; then echo "The download does not contain $tool" >&2; exit 1; fi
mkdir -p "$bin"
install -m 755 "$file" "$bin/$tool"`;

/**
 * Downloads an installer completely before it runs, so that a failed download is an error. The
 * installers put their program in ~/.local/bin, which is on PATH, so they do not change a shell
 * profile. Arguments: URL, shell, arguments of the installer.
 */
const INSTALLER_SCRIPT = `set -eu
${GUEST_PATH_LINE}
export PATH
url=$1 shell=$2
shift 2
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/install.sh" "$url"
"$shell" "$tmp/install.sh" "$@"`;

type Tool = 'git' | 'unzip' | 'gh' | 'jj' | 'bun' | 'claude' | 'codex';

/**
 * Installs the missing programs of a managed machine, and checks that each one starts. It can be
 * repeated. `executablePath` is the installed tim.
 */
export async function provisionTools(
  adapter: GuestMachine,
  machineId: string,
  { executablePath, jj, ...options }: ToolOptions & { executablePath: string; jj: boolean }
): Promise<void> {
  const {
    binDir = '/usr/local/bin',
    releases = PINNED_TOOLS,
    installers = PINNED_INSTALLERS,
  } = options;

  const script = (content: string, args: string[]): string[] => [
    '/bin/sh',
    '-c',
    content,
    'tim-tools',
    ...args,
  ];
  const install = async (tool: Tool): Promise<void> => {
    const problem = `tim could not install ${tool}`;
    const run = async (
      argv: string[],
      command: { user?: string; env?: Record<string, string> } = {}
    ): Promise<void> => {
      await runGuestStep(adapter, machineId, problem, {
        argv,
        timeoutMs: INSTALL_TIMEOUT_MS,
        ...command,
      });
    };
    switch (tool) {
      case 'git':
      case 'unzip':
        return run(script(APT_SCRIPT, [tool]), { user: 'root' });
      case 'gh':
      case 'jj':
      case 'bun': {
        const { amd64, arm64 } = releases[tool];
        const args = [binDir, tool, amd64.url, amd64.sha256, arm64.url, arm64.sha256];
        return run(script(ARCHIVE_SCRIPT, args), { user: 'root' });
      }
      case 'claude':
        return run(script(INSTALLER_SCRIPT, [installers.claude, 'bash', 'stable']));
      case 'codex':
        return run(script(INSTALLER_SCRIPT, [installers.codex, 'sh']), {
          env: { CODEX_NON_INTERACTIVE: '1' },
        });
    }
  };

  // Bun is a zip file, so unzip comes first. The Claude executor starts its MCP server with bun.
  const tools: Tool[] = ['git', 'unzip', 'gh', 'bun', 'claude', 'codex'];
  if (jj) tools.push('jj');
  for (const tool of tools) {
    const detected = await runGuestStep(adapter, machineId, `tim could not look for ${tool}`, {
      argv: script(DETECT_SCRIPT, [binDir, tool]),
    });
    if (!detected.stdout.trim()) await install(tool);
    // unzip has no --version option.
    if (tool === 'unzip') continue;
    const verified = await adapter.runCommand(machineId, {
      argv: script(VERIFY_SCRIPT, [binDir, tool]),
      timeoutMs: VERSION_TIMEOUT_MS,
    });
    if (verified.exitCode !== 0) {
      throw new Error(
        `${tool} does not start on the machine (exit code ${verified.exitCode}): ${redactSecrets(verified.stderr).trim().slice(-500)}`
      );
    }
  }

  // An installer can change the login profile. This puts the gh launcher first again.
  await runGuestStep(adapter, machineId, 'tim could not set up GitHub access', {
    argv: [executablePath, 'runner', 'setup-github'],
    timeoutMs: VERSION_TIMEOUT_MS,
  });
}
