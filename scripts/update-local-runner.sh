#!/usr/bin/env bash
# Rebuild tim from this checkout and restart the local runner service (macOS launchd).
# This does not fetch or move the checkout. Update the checkout first if necessary.
set -euo pipefail

label="com.tim.runner"
plist="$HOME/Library/LaunchAgents/$label.plist"
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
tim="$repo/dist/tim"
connect_timeout_seconds=30

fail() {
  echo "Error: $*" >&2
  exit 1
}

[[ "$(uname -s)" == "Darwin" ]] || fail "This script supports only macOS."
[[ -f "$plist" ]] || fail "$plist does not exist. See 'Run the runner as a service' in docs/runner.md."

plist_value() {
  /usr/libexec/PlistBuddy -c "Print :$1" "$plist"
}

service_program="$(plist_value ProgramArguments:0)"
[[ "$service_program" == "$tim" ]] ||
  fail "The service runs $service_program, but this script builds $tim."
log_file="$(plist_value StandardOutPath)"

service="gui/$(id -u)/$label"
launchctl print "$service" >/dev/null 2>&1 ||
  fail "The service is not loaded. Run: launchctl load $plist"

cd "$repo"
echo "Installing dependencies..."
bun install --frozen-lockfile
echo "Building tim..."
bun run build
version="$("$tim" --version)"
echo "Built $version"

# Read only the log lines that the new runner writes.
log_size=0
[[ -f "$log_file" ]] && log_size="$(stat -f %z "$log_file")"

echo "Restarting $label..."
launchctl kickstart -k "$service"

for ((i = 0; i < connect_timeout_seconds; i++)); do
  sleep 1
  [[ -f "$log_file" ]] || continue
  if connected="$(tail -c "+$((log_size + 1))" "$log_file" | grep -F "[runner] Connected")"; then
    echo "$connected" | tail -n 1
    exit 0
  fi
done

fail "The runner did not connect in $connect_timeout_seconds seconds. See $log_file."
