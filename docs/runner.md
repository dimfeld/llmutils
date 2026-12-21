# Remote Runners and Hosts

A remote machine can connect to the tim web server as a **host**. The machine runs `tim runner`. The runner opens one outbound WebSocket to the server and keeps it open. The remote machine needs no open port.

This version adds only the connection and the host registry. The Hosts page shows the state of each host and the projects and workspaces that it reports. Session relay and session launch on a remote host are separate work.

## Overview

- The **server** is the machine that runs the web interface. It is also a host. It is always online while the web server runs. Its host ID is its `nodeId`.
- A **runner host** is a machine that runs `tim runner`. You register it on the server. The server gives it a **host token**.
- The runner connects to `<server URL>/tim-runner` with `Authorization: Bearer <host token>`.
- The database of the server stores only the SHA-256 hash of the token. The token is shown one time, when you register the host.
- The runner reports its projects and workspaces from its local database. The server shows this report on the Hosts page. The server does not add these projects or workspaces to its own lists.

## Network setup with Tailscale

By default, the WebSocket server of the web interface listens only on `127.0.0.1:8123`. A runner on another machine cannot connect to this address. Change the listen address on the server.

### Recommended: listen on the Tailscale address

1. Find the Tailscale address of the server, for example with `tailscale ip -4`.
2. Set the listen address in the global config file of the server (`~/.config/tim/config.yml`):

   ```yaml
   headless:
     listenAddress: 100.64.0.1
   ```

3. Restart the web server.
4. On the runner machine, use the server URL `ws://<tailscale-name>:8123`.

Notes:

- With one address, clients on the server that connect to `localhost:8123` (for example notification scripts) cannot connect. If you need them, use `listenAddress: 0.0.0.0`. Then use Tailscale access rules or a firewall to limit who can reach port 8123.
- The runner path does not use `headless.token`. It always needs the host token, also for a request from loopback. A host token gives no access to the other paths (`/tim-agent`, `/messages`, `/pty`).
- `TIM_WS_PORT` and the port in `headless.url` change the port. The default port is 8123.

### Alternative: `tailscale serve`

`tailscale serve` can give the WebSocket server an HTTPS address in your tailnet. Then the server URL starts with `wss://`, for example `wss://<machine>.<tailnet>.ts.net:8443`. Keep the default listen address (`127.0.0.1`) and point `tailscale serve` at `127.0.0.1:8123`. Refer to the Tailscale documentation for the command options of your Tailscale version.

## Register a host

You can register a host from the command line on the server, or from the web interface.

### Command line (on the server machine)

The `tim host` commands write the database of the machine where they run. Run them on the server.

```bash
tim host add laptop --host-id laptop
```

The command prints the host ID, the token, and the full command that configures the runner:

```text
Registered host "laptop".
Host ID: laptop
Token:   timh_...

The token is shown only once. On the runner machine, run:

  tim runner configure --server ws://server:8123 --host-id laptop --token timh_... --name laptop
```

Options of `tim host add <name>`:

| Option               | Purpose                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `--host-id <id>`     | A readable, stable host ID. Without it, the server makes a random ID.                     |
| `--ephemeral`        | Remove the host automatically after 24 hours without contact.                             |
| `--server-url <url>` | The URL that the runner uses to reach this server. Without it, the command makes a guess. |

The guessed URL uses `headless.listenAddress` when it is one specific address. Otherwise it uses the host name of the server. The port comes from `TIM_WS_PORT`, or from the port in `TIM_HEADLESS_URL` or `headless.url`, or 8123. The command tells you when the URL is a guess. If the runner reaches the server at another address, change the `--server` value in the configure command.

Other commands:

- `tim host list` shows each host with its state, platform, version, last contact, and last error. The command cannot see which runners are connected now, because only the web server knows this. It shows `registered` for a runner host that connected at least one time. The Hosts page shows `online` or `offline`.
- `tim host revoke <hostId>` revokes the token of a host.
- `tim host remove <hostId>` (or `tim host rm`) removes a host.

You cannot revoke or remove the server host.

### Web interface

1. Open **Settings**, then the **Hosts** sub-tab.
2. Under **Add host**, enter a name. Optionally, enter a host ID and select **Ephemeral**.
3. Select **Add host**.
4. Copy the token or the configure command. The page shows them one time. After you select **Done**, you cannot see the token again.

### Host IDs

- A host ID has 1 to 64 characters: lowercase letters, digits, `-`, `_`, and `.`. The first character is a letter or a digit.
- A host ID must be unique. You cannot use the host ID of the server.
- After you remove a host, you can register a new host with the same host ID.

### Ephemeral hosts

An ephemeral host is for a short-lived machine. The server removes an ephemeral host when it has had no contact for more than 24 hours. A host that never connected is removed 24 hours after its registration. A connected host is not removed. The server does this check when the web server starts, and then one time each hour. The server does not remove other hosts automatically.

## Configure the runner

On the runner machine, run the command that `tim host add` printed:

```bash
tim runner configure --server ws://server:8123 --host-id laptop --token timh_... --name laptop
```

| Option            | Required | Purpose                                                                  |
| ----------------- | -------- | ------------------------------------------------------------------------ |
| `--server <url>`  | yes      | The WebSocket URL of the server. It must start with `ws://` or `wss://`. |
| `--host-id <id>`  | yes      | The host ID from `tim host add`.                                         |
| `--token <token>` | yes      | The host token from `tim host add`.                                      |
| `--name <name>`   | no       | The display name of this host. The default is the host name.             |

The command writes the `runner` section of the global config file (`~/.config/tim/config.yml`, or `$XDG_CONFIG_HOME/tim/config.yml`). It keeps the other keys. It sets the file mode to `0600`, because the file contains the token.

```yaml
runner:
  serverUrl: ws://server:8123
  hostId: laptop
  name: laptop
  token: timh_...
```

- tim reads the `runner` section only from the global config. It ignores a `runner` section in a repository config (`.tim/config/tim.yml` or `tim.local.yml`).
- `TIM_RUNNER_SERVER_URL` overrides `runner.serverUrl`.
- `TIM_RUNNER_TOKEN` overrides `runner.token`.
- The runner adds `/tim-runner` to the server URL. If the URL already ends with `/tim-runner`, the runner uses it as it is.

## Run the runner

```bash
tim runner
```

The runner checks its settings before it connects. If a value is missing, it stops with an error that names the missing values and the configure command. The exit code is 1.

The runner writes its state changes to stderr, for example:

```text
[runner] Connecting to ws://server:8123/tim-runner
[runner] Connected (server version abc1234)
[runner] Disconnected (code 1006)
[runner] Reconnecting in 0.8 s (attempt 1)
```

Stop the runner with Ctrl+C or `SIGTERM`.

## Host states

The Hosts page shows one of these states for each host:

| State           | Meaning                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------ |
| Online          | The runner is connected and its heartbeat is current. The server host is always online.                            |
| Offline         | The host is registered and its token is valid, but no runner is connected, or the heartbeat stopped.               |
| Revoked         | The token was revoked. The runner cannot connect. To use the machine again, remove the host and register it again. |
| Never connected | The host is registered, but no runner connected yet.                                                               |

The page also shows the last error of a host, for example an incompatible protocol version or a revoked token that was used. The online state is kept in memory only. After a restart of the web server, a runner host is offline until its runner connects again.

## Connection behavior

- **Handshake**: the runner sends `hello` with its protocol version, host ID, name, platform, and tim version. The server checks the protocol version and that the host ID matches the token. Then it sends `welcome` with the heartbeat interval.
- **Heartbeat**: the runner sends `ping` every 15 seconds. The server answers with `pong`.
- **Server timeout**: the server closes a connection that sent no message for 45 seconds (close code 4004). This is how the server finds a sleeping laptop, because a sleeping machine does not close its connection.
- **Runner timeout**: when the runner gets no `pong` for 45 seconds (3 intervals), it drops the connection and connects again. This finds a dead connection after the laptop wakes.
- **Replacement**: when a host connects again before the server noticed that the old connection is dead, the new connection replaces the old one. The server closes the old one with close code 4003. The host shows as online one time.
- **Reconnect**: the runner connects again after each connection loss, without user action. The wait starts at 1 second and doubles after each failure, up to 60 seconds. Each wait has a random part (50% to 100% of the value). There is no limit on attempts. A successful `welcome` resets the wait.
- **Reports**: the runner sends its projects and workspaces after `welcome`, when the server sends `request_report`, and every 5 minutes. Projects are matched to server projects by repository ID. A project without an origin remote has a repository ID that includes its local path, so it shows as "not on server".
- **Protocol version**: the protocol has an integer version (now 1). It changes only for incompatible changes. Both sides ignore message types that they do not know.

## Fatal errors

These errors stop the runner. The runner does not try again, prints a clear message, and exits with code **78**:

| Error                | Cause                                                                       | What to do                                                                            |
| -------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Revoked token        | The token of this host was revoked.                                         | Remove the host and register it again on the server. Then run `tim runner configure`. |
| Unknown token        | The server does not know the token, for example after the host was removed. | Register the host again with `tim host add`. Then run `tim runner configure`.         |
| Incompatible version | The runner and the server use different protocol versions.                  | Update tim on this host or on the server.                                             |
| Host ID mismatch     | `runner.hostId` is not the host ID of the token.                            | Run `tim runner configure` again with the values from `tim host add`.                 |

The server records the revoked token, the incompatible version, and the host ID mismatch as the last error of the host. The Hosts page shows it.

When you revoke or remove a host in the web interface, the server closes the connection of the runner at once. The `tim host` commands run in a different process than the web server, so they cannot close the connection. The server finds the change at the next `ping` of the runner, in about 15 seconds.

## Run the runner as a service

The service must have a `PATH` that finds `tim`, `git`, and `jj`. A service does not read your shell profile.

### macOS (launchd)

1. Find the path of `tim`, for example with `which tim`.
2. Create `~/Library/LaunchAgents/com.tim.runner.plist`. Replace the paths with your paths:

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0">
   <dict>
     <key>Label</key>
     <string>com.tim.runner</string>
     <key>ProgramArguments</key>
     <array>
       <string>/Users/you/.bun/bin/tim</string>
       <string>runner</string>
     </array>
     <key>EnvironmentVariables</key>
     <dict>
       <key>PATH</key>
       <string>/Users/you/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
     </dict>
     <key>RunAtLoad</key>
     <true/>
     <key>KeepAlive</key>
     <true/>
     <key>StandardOutPath</key>
     <string>/Users/you/Library/Logs/tim-runner.log</string>
     <key>StandardErrorPath</key>
     <string>/Users/you/Library/Logs/tim-runner.log</string>
   </dict>
   </plist>
   ```

3. Load the service:

   ```bash
   launchctl load ~/Library/LaunchAgents/com.tim.runner.plist
   ```

4. Read the log in `~/Library/Logs/tim-runner.log`.

launchd also starts the runner again after a fatal error. This is accepted: the runner fails again with the same clear error, and the log shows it. launchd waits between restarts. `KeepAlive` with `SuccessfulExit` set to `false` does not prevent this, because exit code 78 is not a successful exit. To stop the restarts, unload the service, fix the cause, and load it again:

```bash
launchctl unload ~/Library/LaunchAgents/com.tim.runner.plist
```

### Linux (systemd user service)

1. Find the path of `tim`, for example with `which tim`.
2. Create `~/.config/systemd/user/tim-runner.service`. Replace the paths with your paths:

   ```ini
   [Unit]
   Description=tim runner
   After=network-online.target
   Wants=network-online.target

   [Service]
   ExecStart=%h/.bun/bin/tim runner
   Environment=PATH=%h/.bun/bin:/usr/local/bin:/usr/bin:/bin
   Restart=on-failure
   RestartSec=10
   # 78 is the exit code of a fatal runner error (revoked token, incompatible version).
   # Do not restart for it: the runner would only fail again.
   RestartPreventExitStatus=78

   [Install]
   WantedBy=default.target
   ```

3. Start the service, and start it at each login:

   ```bash
   systemctl --user daemon-reload
   systemctl --user enable --now tim-runner
   ```

4. Read the log:

   ```bash
   journalctl --user -u tim-runner -f
   ```

A user service runs only while you are logged in. To run it also when you are not logged in, enable lingering one time:

```bash
sudo loginctl enable-linger "$USER"
```

## Code

- Protocol (messages, close codes, version): `src/tim/runner/protocol.ts`
- Runner client: `src/tim/runner/client.ts` (`RUNNER_FATAL_EXIT_CODE`)
- Report: `src/tim/runner/report.ts`
- Runner config and helpers: `src/tim/runner/config.ts`
- Commands: `src/tim/commands/runner.ts`, `src/tim/commands/host.ts`
- Server hub: `src/lib/server/runner_hub.ts`; WebSocket path: `src/lib/server/ws_server.ts`
- Host table: `src/tim/db/host.ts` (see [Hosts](database.md#hosts))
- Hosts page: `src/routes/projects/[projectId]/settings/hosts/`, `src/lib/remote/hosts.remote.ts`
