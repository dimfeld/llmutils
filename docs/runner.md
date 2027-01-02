# Remote Runners and Hosts

A remote machine can connect to the tim web server as a **host**. The machine runs `tim runner`. The runner opens one outbound WebSocket to the server and keeps it open. The remote machine needs no open port.

The Hosts page shows the state of each host and the projects and workspaces that it reports. The runner also relays the tim sessions of its machine to the server, so that they show in the web interface and accept the same controls as local sessions (see [Session relay](#session-relay)). The server can also start chats and plan and PR actions on a connected host (see [Launch](#launch) and [Plan and PR actions](#plan-and-pr-actions)) and set up projects there (see [Project setup](#project-setup)). From the runner machine, the `tim` CLI can add project locations and create projects on the server (see [Runner HTTP API and CLI](#runner-http-api-and-cli)). The `tim` commands on that machine also use the plan data of the server (see [Plan data on a remote host](#plan-data-on-a-remote-host)).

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

The `tim host` commands write the database of the machine where they run. Run them on the server. On a [remote host](#plan-data-on-a-remote-host), they stop with an error.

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
- `tim host remove <hostId>` (or `tim host rm`) removes a host. Its running jobs become `failed`.

You cannot revoke or remove the server host.

### Web interface

1. Open **Settings**, then the **Hosts** sub-tab.
2. Under **Add host**, enter a name. Optionally, enter a host ID and select **Ephemeral**.
3. Select **Add host**.
4. Copy the token or the configure command. The page shows them one time. After you select **Done**, you cannot see the token again.

A host that never connected has a **New token** button, for example a host that the [overseer registered](session-tools.md#project-and-host-tools). It replaces the token, and the page shows the new token and command one time.

### Host IDs

- A host ID has 1 to 64 characters: lowercase letters, digits, `-`, `_`, and `.`. The first character is a letter or a digit.
- A host ID must be unique. You cannot use the host ID of the server.
- After you remove a host, you can register a new host with the same host ID.

### Ephemeral hosts

An ephemeral host is for a short-lived machine. The server removes an ephemeral host when it has had no contact for more than 24 hours. A host that never connected is removed 24 hours after its registration. A connected host is not removed. The server does this check when the web server starts, and then one time each hour. The server does not remove other hosts automatically. It also keeps the host of a [managed machine](#managed-machines) that is not destroyed.

## Managed machines

A **managed machine** is a provider resource that the server creates. A **host** is the tim registration of a machine. The user or the project policy [chooses a provider](#choose-a-managed-machine), and the server chooses the machine. Only [project chats](#managed-project-chats) and four [plan actions](#managed-plan-actions) can use one.

The life of a launch:

1. The [launch queue](#launch-queue) reserves an idle machine of the project, or a new one at the provider ([Sprites 2](#sprites-2-provider)).
2. The server [installs](#runner-build-and-installation) and [enrolls](#tailnet-and-runner-enrollment) the runner, gives the machine [GitHub access](#github-access), and [prepares](#project-preparation) the [tools](#tools), the [credentials](#agent-credentials), and the project checkout.
3. The work runs. Then tim confirms the [delivery](#delivery) of its code and results.
4. tim [reuses the machine, puts it to sleep, and later deletes it](#reuse-sleep-and-recovery).

To follow or correct a launch, see [Status, cancel, and retry](#status-cancel-and-retry). The tables and their rules are in [database.md](database.md#managed-machines).

### Difference from ephemeral hosts

An [ephemeral host](#ephemeral-hosts) is a host that you register manually. The server removes it after 24 hours without contact. This removal does not stop a provider resource.

A managed machine can be asleep and disconnected for a long time. Thus, while the machine is not destroyed, its host has these rules:

- The automatic removal of ephemeral hosts does not remove it.
- `tim host remove` fails. The Hosts page shows the host only in its [**Managed machines** area](#status-cancel-and-retry), without a **Remove** button. A removal request to the web server returns the status 409, and the runner stays connected.
- You can revoke its token with `tim host revoke` or on the Hosts page. This is permanent for the machine: you cannot [enroll](#tailnet-and-runner-enrollment) it again, and you cannot remove and register its host until the machine is destroyed. tim does not check for [undelivered work](#delivery) before this revocation. After it, the runner cannot connect, so the delivery cannot complete. Make sure that the delivery is confirmed first. A revocation also does not remove the machine from [reuse](#release-and-reuse): the next launch that gets it fails.

After the machine is destroyed, you can remove the host. The history of the machine stays.

### Machine phases

A launch that waits in the [queue](#launch-queue) is `queued`. It has no machine. Each machine has one of these phases:

| Phase             | Meaning                                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------------------------- |
| `creating`        | The server recorded the machine. It does this before it calls the provider.                              |
| `setup`           | Installation, authentication, connection, and project preparation.                                       |
| `online`          | The runner is connected and ready for its assigned work.                                                 |
| `finishing`       | The command ended, and tim checks the code and the results.                                              |
| `idle`            | Delivery is complete. Another session can use the machine until the idle period ends.                    |
| `hibernated`      | The provider confirmed that the machine is asleep and that its files are intact. It is disconnected.     |
| `needs_attention` | Setup, delivery, or recovery failed, or the state of the work is not certain. The machine can have work. |
| `destroying`      | Deletion is due or in progress. The record stays, so that a failed deletion can be tried again.          |
| `destroyed`       | The provider confirmed that the machine is deleted or absent. This phase is permanent.                   |

The phase is not the connection state. A missed heartbeat does not show that a machine is asleep or that its work is complete, so code must keep the phase during a temporary disconnect.

The result of a session and the delivery of its work are also separate. A failed job can have all its results delivered, and a successful job can have a branch that is not published.

### Settings

Set these values in the `managedMachines` section of the global config (`~/.config/tim/config.yml`). tim ignores this section in a repository config and in `tim.local.yml`, so a checkout cannot change the account or the capacity limit.

```yaml
managedMachines:
  provider: sprites # Sprites 2. Omit it to disable managed machines.
  runnerUrl: ws://server.example.ts.net:8123 # The URL that machines use to reach the server
  timSourcePath: /home/me/src/llmutils # Not used yet. See "Runner build and installation"
  tailscale:
    clientId: my-oauth-client-id
    clientSecret:
      file: /home/me/.config/tim/tailscale-secret
    tag: tag:tim-runner
    tailnet: example.com # Optional
  providers:
    sprites:
      organization: my-org
      token:
        env: SPRITES_TOKEN
      idleMinutes: 5
      sleepRetentionHours: 24
      maxActiveMachines: 3
  agents:
    claudeCode:
      oauthToken: # Or `apiKey`. Exactly one of them.
        file: /home/me/.config/tim/claude-token
    codex:
      authFile: /home/me/.config/tim/codex-managed/auth.json # Or `apiKey`
  environment: # More variables for sessions and the setup script
    NPM_TOKEN:
      env: NPM_TOKEN
  files: # More files to copy to each machine
    - source: /home/me/.config/tim/managed-npmrc
      target: ~/.npmrc
```

A credential reference (for example `token`, `clientSecret`, `oauthToken`, `apiKey`, and each value of `environment`) gives the location of a secret, and never the secret. Use exactly one of `env` (the name of an environment variable) or `file` (an absolute path).

| Setting               | Default | Meaning                                                                       |
| --------------------- | ------- | ----------------------------------------------------------------------------- |
| `idleMinutes`         | 5       | The time that a released machine stays awake for the next launch, in minutes. |
| `sleepRetentionHours` | 24      | The time to keep a sleeping machine before tim deletes it.                    |
| `maxActiveMachines`   | 3       | The limit of active machines. See [Launch queue](#launch-queue).              |

The settings `agents`, `environment`, and `files` have these rules:

- A name in `environment` must be a valid variable name. These names are not permitted: `PATH`, `HOME`, `ALLOW_ALL_TOOLS`, each name that starts with `TIM_`, and `GITHUB_TOKEN`, `GH_TOKEN`, `GH_ENTERPRISE_TOKEN`, and `GITHUB_ENTERPRISE_TOKEN` (a managed machine never uses a personal token).
- A `source` in `files` is an absolute path on the server. A `target` starts with `~/` and does not contain `..`. A target cannot be `~/.gitconfig`, `~/.local/bin/tim`, `~/.codex/auth.json`, or a file in `~/.config/tim` or `~/.local/share/tim-runner`, because tim controls these files.

### Setup script of a project

A repository config or `tim.local.yml` can give the setup script of the project. The path is relative to the repository root, and it must stay inside the repository.

```yaml
managedMachineSetupScript: scripts/machine-setup.sh
```

[Project preparation](#project-preparation) runs this script.

### Sprites 2 provider

`src/lib/server/ephemeral/sprites_adapter.ts` operates the Sprites (Fly.io) resources of the machine registry. `createSpritesAdapter()` makes it from the config. The provider details stay in that directory.

**Requirements**

- tim supports only Sprites 2, with the API version `2026-12-01`. The organization must create Sprites 2 machines. If it creates a Sprites 1 machine, tim records its ID and fails with a clear error. You can then only inspect or delete that machine.
- `providers.sprites.organization` is the slug of the organization. The token must belong to it.
- The token must have full access, because the keep-awake lease needs it.

**Names and ownership**

The adapter stores the machine in the registry before it calls the provider. The name is `tim-<owner hash>-<random>`, and the resource has two labels: `tim-owner:<hash of the server node ID>` and `tim-machine:<registry ID>`. Its disk is persistent, and its URL needs a token.

Before each operation, the adapter gets the resource again. It compares the name, the organization, the two labels, and the recorded provider ID. A difference causes a `SpritesOwnershipError`, and the adapter does not change the resource. The adapter also refuses a registry row of a different server.

A 404 answer alone does not show that a machine is absent, because a token of a different organization gets the same answer. The adapter also lists the resources, and it accepts the absence only if the list is from the configured organization.

**States**

| Provider status         | State      | What stays                  |
| ----------------------- | ---------- | --------------------------- |
| `running`               | `running`  | All                         |
| `suspended`             | `asleep`   | The files and the processes |
| `warm`, `cold`          | `asleep`   | The files only              |
| `deleting`              | `deleting` | Nothing                     |
| `error`, or a new value | `error`    | Not known                   |
| Confirmed not to exist  | `absent`   | Nothing                     |

**Sleep and wake**

- `sleepMachine` releases the lease, suspends the machine, and waits until the status shows the sleep. The provider cannot always save the memory. Then the files stay, but the processes stop.
- `wakeMachine` starts the machine and tells what happened to the processes: `resumed`, `stopped`, `already_running`, or `unknown`. After `unknown`, inspect the runner before you start another one.
- A command, an upload, or a lease request starts a sleeping machine implicitly at the provider. That hides whether the processes survived, so the adapter refuses these operations until you wake the machine.

**Lease**

The provider suspends an idle machine after a short time (30 seconds by default). Do not rely on the outbound connection of the runner to keep the machine awake. `holdAwake` keeps the machine awake for 15 minutes by default and 1 hour at most. Call it immediately after a wake, and call it again before the lease ends. `releaseLease` does not stop the machine. The machine sleeps after the idle time of the provider. The adapter does not use `idleMinutes`; the caller must apply it.

**Commands and files**

`runCommand` and `uploadFile` use the provider API, so the machine needs no public endpoint. Use them only to manage the machine. All tim work uses the runner protocol.

- A non-zero exit code is a result, and not an error. Also examine `truncated`, because the provider removes output above its limit.
- The provider stops a command after 30 seconds by default. Set `timeoutMs` for a longer command (10 minutes at most).
- An upload needs an absolute path. It replaces the target only after all bytes arrive, so a lost connection does not leave a partial file at the target.

**Uncertain creation**

If the answer to a creation is lost, the adapter looks for the resource by its name and uses it if it is ours. If the call still fails, call `createMachine` again. It finds the first resource, or it creates one with the same name, so there is never a second machine. If a recorded resource no longer exists, `createMachine` fails and does not make an empty replacement.

**Deletion**

`deleteMachine` deletes the resource and its files, and then confirms the result: `absent` or `deleting`. A resource that is already absent is a success. An authentication failure or a wrong organization is an error, and never an absence. The function refuses a machine with an active launch or [undelivered work](#delivery). It does not change the phase of the machine. The caller must do that.

**Errors and secrets**

The message of a `SpritesApiError` has only our own text, the HTTP status, and the provider code, so you can store it in `last_error`. Its `kind` is `authentication`, `uncertain` (the provider possibly did the operation), or `other`. Give secrets to a command in `env`, and never in `argv`. The client never repeats a request.

### Runner build and installation

The server makes the tim CLI for a managed machine from its own sources, so that the machine and the server have the same code. `installRunner()` in `src/lib/server/ephemeral/runner_install.ts` does this. It does not [enroll](#tailnet-and-runner-enrollment) a runner, and it does not change the phase of the machine. The machine must be awake.

**Server prerequisites**

- Bun.
- The git checkout that the web app was built from, at the same path, with no uncommitted changes.
- Installed dependencies (`bun install`).
- Network access to compile for a CPU that is different from the CPU of the server. Bun then downloads the runtime of the target.

The setting `managedMachines.timSourcePath` has no effect yet: tim always uses the checkout that the web app was built from.

A copy of the `build/` directory alone is not sufficient. A cached build is an exception: it does not need the sources.

**Source revision**

The revision is the full commit SHA of `HEAD`, with `-dirty` when a file that affects the build has a change that is not committed. These files are `src`, `package.json`, `bun.lock`, `bunfig.toml`, `tsconfig*.json`, `build.ts`, `vite.config.ts`, and `patches`. Ignored files do not count.

`bun run build` and `bun run build-web` embed the revision, and `bun run build-web` also embeds the source directory. `tim --version` prints the full revision. The versions in the runner protocol and on the web pages have only the first 9 characters, so do not use them to compare builds. When the server runs from source (`bun run dev`), it uses the revision of its checkout.

tim refuses to make a runner build for a dirty or unknown revision. Commit the changes, run `bun run build-web`, and restart the web app.

**Cache**

A build is in `runner-builds/<revision>/linux-<cpu>/` in the tim data directory (`~/.local/share/tim` by default). The CPU is `x64` or `arm64`. The directory has `tim`, `claude_code/tim_mcp.js`, and `manifest.json` with the size and SHA-256 of each file. tim uses a build only when the manifest and the files match. If not, it compiles again. tim does not remove old revision directories. You can delete them.

**Installation on the machine**

1. tim reads the system, the CPU, and `HOME` of the machine. It supports Linux on `x86_64` and `aarch64`.
2. tim gets the build from the cache, or compiles it.
3. tim uploads the files to a temporary directory, and runs the new `tim --version`. The full revision must be equal to the revision of the server.
4. tim moves the files to `~/.local/share/tim-runner/<revision>/`, and points the link `~/.local/bin/tim` at the executable.

If a step fails, tim removes the temporary directory if it can. A previous installation and its link do not change.

The machine needs `/bin/bash`. The Claude executor also needs Bun on `PATH`, because it starts `claude_code/tim_mcp.js` with `bun`.

### Tailnet and runner enrollment

`enrollRunner()` in `src/lib/server/ephemeral/runner_enrollment.ts` makes an installed machine a connected runner host. The caller must wake the machine and call `installRunner()` first.

#### Tailscale setup

1. In the tailnet policy file, define the tag of the runners, and let only your administrators (or nobody else) own it:

   ```json
   {
     "tagOwners": { "tag:tim-runner": ["autogroup:admin"] },
     "grants": [{ "src": ["tag:tim-runner"], "dst": ["100.64.0.1"], "ip": ["tcp:8123"] }]
   }
   ```

   `100.64.0.1` is the tailnet address of the tim server. Grants and ACLs are additive, so this grant does not remove access. Remove or narrow the default rule that allows all connections. If you do not, a managed machine can reach all devices of your tailnet.

2. Create an OAuth client with only the `auth_keys` scope, and select the tag `tag:tim-runner` for it.
3. Set `managedMachines.tailscale.clientId`, `clientSecret`, and `tag` (see [Settings](#settings)). Without `tailnet`, tim uses the tailnet of the OAuth client.
4. Make the server listen on its tailnet address (`headless.listenAddress`, see [Network setup with Tailscale](#network-setup-with-tailscale)). This is a private listener, so the server needs no public port.
5. Set `managedMachines.runnerUrl` to the tailnet address or the MagicDNS name of the server, for example `ws://100.64.0.1:8123`. The runner uses this URL for both transports: the WebSocket (`/tim-runner`) and the HTTP API (`/tim-runner/api/`).

#### Keys and membership

For each join, the server gets an access token with the OAuth client, and then creates one auth key. The key can be used one time, expires after 10 minutes, and adds an ephemeral, pre-authorized device with the configured tag. The OAuth secret and the access token stay on the server. The machine gets the key in its environment, and passes it to `tailscale up` in a temporary file that it removes. The key is never a command argument, and `tailscaled` does not have it in its environment.

Tailscale removes an ephemeral device that is offline for some time, for example a sleeping machine. A machine is a member only when `tailscale status` shows the state `Running`, the machine is online, and it has the tag. If it is not a member, the next enrollment creates a new key and joins again. A member gets no new key.

#### Guest requirements

- The commands of this step run as `root`.
- The machine needs `tailscale` and `tailscaled`. If it does not have them, it downloads the static build of the version that tim pins, checks its SHA-256, and installs both files in `/usr/local/bin`. This needs `curl`, `tar`, and `sha256sum`.
- The machine needs the TUN device `/dev/net/tun`, because tim uses kernel networking. Then the runner needs no proxy. If the device is missing, tim tries to create it. If there is still no usable device, the enrollment fails.
- tim starts `tailscaled` as a detached process when it does not answer. It does not use a service manager.

#### Host and runner

A managed machine has one host for its complete life. The host ID and the host name are the resource name of the machine.

- **Settings on the machine.** tim compares the result of `tim runner check --json` with the host, the `runnerUrl`, the token hash, and `managed: true`. If they differ, tim runs `tim runner configure --managed` with the token in `TIM_RUNNER_TOKEN`, so the token is not a command argument.
- **GitHub setup.** Then tim runs `tim runner setup-github` on the machine, on each enrollment and before the runner starts. See [GitHub access](#github-access).
- **Token rotation.** The server stores only the hash of a token. If the machine must be configured again and the server does not have the token, for example after a lost config file, tim replaces the token of the same host. The old token stops to work for new connections.
- **One runner.** tim starts `tim runner` as a detached process only when no matching runner is active. The files `runner.pid` and `runner.log` are in `~/.local/state/tim-runner/` (or `$XDG_STATE_HOME/tim-runner/`). A runner of a different build, URL, or token gets `SIGTERM`, and then tim starts the new one. Agents that the runner launched continue. The runner starts with `~/.local/share/tim-runner/bin` and `~/.local/bin` first on `PATH`, and with `GIT_TERMINAL_PROMPT=0`.

**Run it again after each wake.** A wake can stop all processes. A repeated enrollment starts only what is missing: `tailscaled`, the tailnet membership, or the runner. Calls for the same machine at the same time share one run.

#### Readiness

The enrollment succeeds only when all of these are true:

- The host has a connection that answers now. A connection can look open for 45 seconds after it is dead.
- The full source revision in `hello` is equal to the installed revision.
- `tim runner check` on the machine succeeds, so the plan API (HTTP) accepts the token.
- The host is not revoked.

A failure records a message without secrets in `last_error` of the machine. The message names the transport that does not work: the runner WebSocket or the plan API (HTTP). The enrollment changes the phase `creating` to `setup`, and does not change other phases. The caller sets `online` after the other setup steps.

#### Retirement

`retireRunner()` revokes the token of the host and closes its connection. Then the server refuses both transports, and the machine cannot be enrolled again. It does not contact the machine. Its ephemeral tailnet device expires by itself. You can repeat it. It fails while the machine has an active launch or [undelivered work](#delivery), because only the runner can deliver that work.

#### Security

A host token gives access to the plan data of **all** projects on the server. Use managed machines only for repositories that you trust.

#### Not verified with the real providers

The tests use local substitutes for Sprites and Tailscale. These points are not verified:

- A Sprites 2 machine has a usable TUN device.
- A detached process (`tailscaled` or the runner) continues after the command that started it ends.

### GitHub access

Git, `gh`, and tim on a managed machine use short-lived installation tokens of a GitHub App. The server creates them. The private key of the App stays on the server. A token has access to **only the repository of the project** of the machine. A managed machine never uses a personal token, and the server never sends one.

tim does not write a token to a remote URL, a git config, a command argument, a log, or a file on the machine.

#### How it works

1. A program on the machine needs a token. It sends `github-token` to the [runner HTTP API](#api) with its host token.
2. The server finds the managed machine of the host, its project, the repository, and the App installation. It creates a token for only that repository. It keeps the token in memory and creates a new one when less than 10 minutes remain.
3. The server refuses a host that is not a managed machine, a machine without a project, a machine in the phase `destroying` or `destroyed`, a revoked host, a repository that is not on GitHub, and an installation that belongs to a different account.

`tim runner setup-github` configures the machine. You can run it again. It works only when the runner settings have `managed: true` (`tim runner configure --managed`).

- **git.** The global git config gets a credential helper for `https://github.com` (`tim runner git-credential`) through the link `~/.local/bin/tim`. It replaces other helpers for this URL. It also rewrites `git@github.com:` and `ssh://git@github.com/` to HTTPS, because the machine has no SSH key. Other settings stay.
- **gh.** A launcher in `~/.local/share/tim-runner/bin/gh` gets a token for each call. It sets `GH_TOKEN`, removes `GITHUB_TOKEN` and the enterprise token variables, and runs the real `gh` of `PATH` with the same arguments. Without a token, `gh` does not run. The machine must have `gh` installed.
- **Login shells.** A marked block at the end of `~/.bash_profile`, `~/.bash_login`, or `~/.profile` puts the launcher first on `PATH`. This is necessary for agents that run commands with `bash -lc`.
- **tim.** When the global config has `managed: true`, API calls of tim get a token from the server. A process keeps a token until 5 minutes before it expires. tim does not read `GITHUB_TOKEN` and does not call `gh auth token`.

#### Setup on the server

1. Create a GitHub App with these repository permissions:

| Permission      | Access         | tim uses it for                                                               |
| --------------- | -------------- | ----------------------------------------------------------------------------- |
| Contents        | Read and write | Fetch, push, merge of pull requests, update of a branch                       |
| Pull requests   | Read and write | Pull requests, reviews, review threads, comments, labels, reviewers           |
| Issues          | Read and write | Issue reads and comments, pull request comments and reactions                 |
| Checks          | Read           | Check results of pull requests                                                |
| Commit statuses | Read           | Status results of pull requests                                               |
| Actions         | Read           | Logs of failed jobs (`tim pr fix-ci`)                                         |
| Administration  | Read           | Required checks of a protected branch. Without it, `tim pr status` can fail.  |
| Metadata        | Read           | GitHub adds it to all Apps. Repository rulesets.                              |
| Workflows       | Read and write | Only when agents push changes to files in `.github/workflows/` (not verified) |

2. Install the App on the account that owns the repository, and give it access to the repository.
3. On the server, run `tim github-app set --app-id <id> --private-key <file>`. tim stores the installations and their accounts. After a new installation, run `tim github-app installations`.
4. tim maps a project to the installation of the repository owner. For a different mapping, see `tim github-app status`.

The `TIM_GITHUB_APP_ID` and `TIM_GITHUB_APP_PRIVATE_KEY` (or `_PATH`) variables also work. `TIM_GITHUB_APP_INSTALLATION_ID` has no effect on tokens for managed machines.

#### Not supported

- **Other repositories.** A token has access to one repository. Private submodules, private package sources, and `gh` or git commands for a different repository fail.
- **A user identity.** An installation is not a GitHub user. tim does not find a user name: `tim pr refresh` needs `githubUsername` in the config of the machine. `gh` commands that need the current user (for example `@me` filters and `gh api user`) are expected to fail. The GitHub documentation does not state this for `GET /user` (not verified).
- **Authorship.** Pull requests, comments, and reviews that the API creates show the App as the author. The author of a commit is still the git setting of the machine.
- **Other credential helpers.** Do not add a general `credential.helper` (for example `store`) to the global git config of the machine after the setup. Git would also call that helper, and it could write the token to a file.
- **Long `gh` commands.** A `gh` process that runs longer than its token, for example `gh run watch`, does not get a new token. A token from the server has at least 10 minutes left.
- **Server-only commands.** `tim pr review-guide-comment` and the other [server-only commands](#plan-data-on-a-remote-host) do not run on the machine.
- **Not tested.** `jj git` commands and Git LFS with the helper, and all behavior against the real GitHub. The tests use a local substitute.

### Tools

`provisionTools()` in `src/lib/server/ephemeral/tool_install.ts` installs the programs of a machine. It installs only the programs that are missing, so it can be repeated. It does not update an installed program, also when the pinned version changes.

| Program  | How tim installs it                                                                              |
| -------- | ------------------------------------------------------------------------------------------------ |
| `git`    | `apt-get`, as root                                                                               |
| `unzip`  | `apt-get`, as root. The Bun release is a zip file.                                               |
| `gh`     | A pinned release with a SHA-256 value, in `/usr/local/bin`                                       |
| `bun`    | A pinned release with a SHA-256 value, in `/usr/local/bin`. The Claude executor needs it.        |
| `claude` | The official installer (`https://claude.ai/install.sh`, channel `stable`), in `~/.local/bin`     |
| `codex`  | The official installer (`https://chatgpt.com/codex/install.sh`), in `~/.local/bin`               |
| `jj`     | A pinned release with a SHA-256 value, in `/usr/local/bin`. Only when the server project uses jj |

An installer is downloaded completely before it runs, so a failed download is an error. After the installation, each program except `unzip` must start with `--version` and the `PATH` of the runner. The error names the program that fails. tim then runs `tim runner setup-github` again, so that the [gh launcher](#github-access) stays first in a login shell after an installer changed the profile. The real `gh` is not in `~/.local/bin`.

Claude Code and Codex are not pinned: a machine gets the version of the day of its installation, and Claude Code can update itself.

### Agent credentials

`readAgentSupply()` and `supplyAgentCredentials()` in `src/lib/server/ephemeral/agent_credentials.ts` supply the credentials. The caller gives the list of executors to prepare (`claude-code` and `codex-cli`). Both programs are always installed, but a machine gets only the credentials of the listed executors. A listed executor without a configured and readable credential fails before tim sends anything. The error names the setting and contains no secret. Secrets go only in environment variables of a command or in an upload, never in arguments.

| Setting          | What the machine gets                                                             |
| ---------------- | --------------------------------------------------------------------------------- |
| `claudeCode`     | `CLAUDE_CODE_OAUTH_TOKEN` (`oauthToken`), or `ANTHROPIC_API_KEY` and `CLAUDE_API` |
| `codex.authFile` | A copy of the file at `~/.codex/auth.json`, with mode 0600                        |
| `codex.apiKey`   | `codex login --with-api-key`, with the key on stdin                               |
| `environment`    | Variables for the sessions, the workspace setup commands, and the setup script    |
| `files`          | A copy of each configured file, with mode 0600. No profile directory is copied.   |

Create an `oauthToken` with `claude setup-token`.

Codex changes the refresh token in its copy of `auth.json`. Thus a later preparation uploads the file again only when the file of the server changed since the last upload, or when the machine has no file. A ChatGPT login that more than one machine uses can become invalid when one of them renews the token. An API key, or a separate login only for managed machines, is safer.

The variables are in `~/.config/tim/managed_session_env.json` of the machine, with mode 0600. Each preparation writes the complete file, so removed settings disappear. It also replaces each file from `files`, so changes to these copies on the machine are lost. The runner reads the file at each launch, so new credentials need no restart of the runner. A file that tim copied, and an `auth.json` of an executor that is not listed, stay on the machine until the machine is destroyed.

After the upload, `claude auth status` or `codex login status` must succeed for each listed executor. These commands do not prove that the provider accepts the credential.

### Permissions of sessions

The runner of a managed machine (`runner.managed`) starts each launch with the variables of the session file and `ALLOW_ALL_TOOLS=true`. The variables of the launch have priority. An ordinary runner gets neither, also if such a file exists. The executor settings keep their priority: an explicit `allowAllTools: false` of Claude Code and a read-only Codex role stay restricted.

**Limit for root:** Claude Code does not start with `--dangerously-skip-permissions` when the user is root (see the Claude Code documentation of permission modes), and it has no documented setting that permits this. tim does not work around this rule. Thus, when the default user of a machine is root, Claude Code sessions fail to start. The default user of a Sprites 2 machine is not verified.

### Project preparation

`prepareManagedMachine()` in `src/lib/server/ephemeral/project_prepare.ts` prepares a machine after [enrollment](#tailnet-and-runner-enrollment). The inputs include the executors and an optional base branch. It does these steps:

1. It refuses a machine without a project or host, a machine that is being destroyed, a directory project, and a project without a remote or with a remote that is a path on the server (a plain path or `file://`). These cannot give a new clone.
2. It sets the location of the project on the host to `setting_up`. A launch needs a `ready` location, so no launch can start.
3. It installs the [tools](#tools) and supplies the [credentials](#agent-credentials).
4. It examines the location of the host. A directory with a different repository is an error, and tim does not change it. Without a path or a directory, the runner clones the repository.
5. It runs the hidden command `tim runner prepare-project` on the machine:
   1. It updates the main checkout to the trunk of origin. Launches read the project config there.
   2. It selects the base: the given branch, or the trunk of origin. The branch must be on origin. There is no fallback to trunk.
   3. It selects and updates an auto workspace, the same as `--trunk` does, and runs the workspace setup commands there. The next session selects the same unlocked workspace. The command then releases the lock.
   4. It reads `managedMachineSetupScript` from the config of that workspace, and runs the script if necessary.
6. It sets the location to `ready` and records the script path and content hash. After a failure, the location is `failed` with the error, and it keeps its path, so that a retry uses the same checkout.

Calls for the same machine share one run, also when their inputs differ: a call during a run gets the result of that run, and its own executors and base branch have no effect. The error of the last failure is also on the machine record. A success clears it. The function does not set the phase `online`.

**The setup script.** The path is relative to the repository root. After all symbolic links are resolved, it must be a regular file inside the workspace. A configured script that does not exist is an error. The script runs when its path or content differs from the last successful run, or when that run was in a different workspace (the file `~/.local/state/tim-runner/prepared-workspace` on the machine has its path). An executable file runs directly, and another file runs with `bash`. It runs in the root of the workspace, without stdin, with the variables of `environment` and `GIT_TERMINAL_PROMPT=0`, and without the agent credentials. Its output goes to `~/.local/state/tim-runner/setup-script.log` on the machine. An error contains only the end of this log, without the known secret values. Values with fewer than 6 characters are not removed. The log file itself is not changed. Do not print secrets in the script.

The record of the last run is removed when tim cloned a new checkout, when the script failed, when no script is configured, and when the command gave no result (for example after a timeout). Thus a script that did not complete runs again. A failure before the script starts keeps the record.

**Limits:**

- The provider stops a command after 10 minutes. This limit is for the whole command of step 5, including the workspace setup commands and the script. Keep them shorter.
- A project that uses jj on the server (its primary workspace there has `.jj`) gets a colocated jj repository in the main checkout and in the prepared workspace. When a session needs one more workspace, it follows `workspaceCreation.cloneMethod` of the project; a plain `git` clone does not use jj.
- If the machine loses the answer of a clone that succeeded, the location has no path, and the next clone uses a new directory.

**Git identity.** A new machine has no name and email address for commits. Supply them with `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, and `GIT_COMMITTER_EMAIL` (and `JJ_USER` and `JJ_EMAIL` for jj) in `environment`, or copy a Git config file with `files`:

```yaml
managedMachines:
  files:
    - source: /home/me/.config/tim/managed-gitconfig
      target: ~/.config/git/config
```

**Not verified.** The tests use real Git, jj, and `tim runner` processes, but fake installers, releases, `claude`, `codex`, and a fake provider. Thus these are not verified: the official installers and releases on a Sprites 2 machine, `apt-get` and root commands there, the default user of the machine, and the logins with real Claude and OpenAI credentials.

### Launch queue

`ManagedLaunchQueue` in `src/lib/server/ephemeral/launch_queue.ts` is the queue and dispatcher of the launches of one provider. All state is in the [registry](database.md#managed-machines). `src/hooks.server.ts` creates and starts it as a part of [managed project chats](#managed-project-chats).

`enqueue()` stores the request and returns at once with the request ID, state, place in the queue, machine ID, delivery status, and last error. It does not wait for the machine. A repeated request ID returns the present status. `getStatus()` gives the same data later. Before `start()`, requests are only stored.

**Order and capacity.** Each provider processes its requests in arrival order, within its own `maxActiveMachines`. A machine is active when its phase is not `hibernated` or `destroyed`. A sleeping machine is active only while it has an active launch (it wakes). Thus `needs_attention` and `destroying` machines use a slot, because their resources can still run. A sleeping machine with undelivered work uses no slot.

**Machine selection.** Only the oldest queued request is examined. It gets one of these machines of its project:

1. An `idle` machine. It already uses a slot, so this also works at the limit.
2. If a slot is free, a `hibernated` machine.
3. If a slot is free, a new machine.

A machine with an active launch or [undelivered work](#delivery) is not reused, and also not a machine that a different tim server created. If the oldest request must wait, all later requests wait, also a request that could use an idle machine.

**Eligibility.** `getManagedLaunchRefusal()` (`launch_eligibility.ts`) examines the oldest request, also when no slot is free, and again before the preparation starts. It refuses a request when the provider is not the enabled provider, the project was removed or a machine cannot clone it, the [host policy](#project-locations-and-host-policy) of the project is invalid, requires a host, or requires a different provider, or the plan of the request is not in the project, is cancelled, or is not eligible for the action. It runs a third time after the preparation, immediately before the dispatch. At that time, the queue also refuses a plan that other work (a reservation, a session, or a locked workspace) holds. A refused request becomes `failed` with the reason. A refusal changes no plan.

**Cancellation.** `cancel()` accepts only a `queued` request. A cancelled request never starts.

**Dispatch.** A worker does the work on the machine:

1. `prepare()` creates or wakes the machine and prepares it. It starts no agent, and it can be repeated.
2. The dispatcher sets the machine to `online` and the launch to `unknown`.
3. `dispatch()` sends the launch.

The launch is `unknown` before the call. Thus after a crash, `assigned` shows that nothing was sent, and `unknown` shows that the launch was possibly sent.

| State       | Meaning                                                                                        |
| ----------- | ---------------------------------------------------------------------------------------------- |
| `queued`    | The request waits. It has no machine.                                                          |
| `assigned`  | A machine is reserved and in preparation. Nothing was sent.                                    |
| `running`   | The launch started. The job and session IDs are stored when they are known.                    |
| `unknown`   | The outcome of the dispatch is not certain. The launch keeps its machine and slot.             |
| `failed`    | Nothing started: the request was refused, the preparation failed, or the launch did not start. |
| `completed` | The process of the launch ended. The delivery of its results is separate.                      |
| `cancelled` | The request was cancelled in the queue.                                                        |

When a launch that has a machine fails, its delivery status is `not_required`:

- A machine that never had a dispatched launch becomes `destroying`, and the server [removes it](#cleanup-after-a-failed-setup). This applies when the preparation or the eligibility check fails and the machine has no other launch.
- When an eligibility check or an other-work check refuses a launch on a machine with earlier launches, the failure says nothing about the machine. An awake machine becomes `idle` with a new deadline. A sleeping machine that was not woken stays `hibernated` with a new deletion deadline. No error is on the machine.
- Other machines become `needs_attention` with the error: a reused machine after a failed preparation, and each machine after a failure of the dispatch. Such a machine can have work. The next [periodic check](#periodic-check) puts it to [sleep](#sleep) with its error.

**Recovery.** `start()` and `reconcile()` continue the launches that have no work in progress. An `assigned` launch repeats the eligibility check and the preparation. An `unknown` launch goes only to [`inspect()`](#uncertain-launches), and the dispatcher never sends it again. A `running` launch does not change. Call `reconcile()` also after a connection returns.

A result that arrives later (after the launch timeout, or after a server restart) is applied only when the launch is `unknown`, and only when it comes from the host of the machine. `complete()` records the exit of a `running` launch: the launch becomes `completed`, its delivery stays `pending`, and the machine becomes `finishing`. The [delivery check](#delivery) then starts.

The queue runs at `start()`, after each new, cancelled, or failed request, and after `setMachinePhase()`. Change the phase of a machine for a release, a sleep, or a deletion with this method, so that a waiting request can start. After `stop()`, the dispatcher claims nothing and sends nothing new.

### Choose a managed machine

The global config enables a provider (`managedMachines.provider`). The only provider is `sprites`, with the name **Sprites 2** in the web interface.

**Provider policy of a project.** The [host policy](#project-locations-and-host-policy) can name a provider in place of a host:

| Policy              | A launch without a choice | Another target                             |
| ------------------- | ------------------------- | ------------------------------------------ |
| `any`               | The server                | Each host, or the provider for this launch |
| `default` provider  | A managed machine         | Each host that the user chooses            |
| `required` provider | A managed machine         | Refused, also the server and each host     |
| `default` host      | The host                  | Each host, or the provider for this launch |
| `required` host     | The host                  | Refused, also each provider                |

Set it on the project settings page, or on the server machine:

```bash
tim project host-policy <project> default --provider sprites
tim project host-policy <project> required --provider sprites
```

The CLI and the settings page accept a provider that is not enabled now. Launches then fail until you enable it.

**Invalid policy.** A stored value that tim cannot read is not the same as `any`. Each launch of the project is refused with a request to set the host policy again. The settings page shows it as not valid, and a save of other settings does not change it.

**Choice for one launch.** The **Host** field of the plan page, the PR page, the session page, the list rows, the triage start dialog, and the New Chat dialog (project mode) has a **Managed machines** group. A provider that cannot be used shows its reason and starts nothing. tim never changes to a different target. When a provider is selected, the page shows what a launch can cost: the provider bills the machine, it stays awake for `idleMinutes` after its work, then sleeps for up to `sleepRetentionHours` before deletion, and at most `maxActiveMachines` are active.

**Supported work:**

- project chats: a trunk chat, and a chat on the branch of a pull request;
- the plan actions Generate, Run Agent, Review, and Generate Proof.

**Not supported** (the control is disabled with a reason, or the server refuses the request): plan chats, rebase, merge, autoreview, shell, update docs, create PR, PR stack, multi-child agent runs, proof fixes, the PR actions (fix reviews, fix CI, fix conflicts, review guide, autoreview, shell, and Decide), directory chats, automatic plan execution, draft preparation, [scheduled tasks](scheduled-tasks.md), project setup, and each other [server-only launch](#server-only-launches). Under a `default` provider policy, choose a host for these. Under a `required` provider policy, they do not run.

A launch needs the enabled provider, the managed launch service, and a repository project with a remote that a new machine can clone. A refusal names the missing item, and creates no queue row and no provider resource.

### Status, cancel, and retry

**Steps.** tim records the last step of a launch that was successful. The steps, in order, are: machine ready, runner installed, runner connected, project prepared, launch sent, and session started. The step stays after a failure, after the machine is deleted, and after a server restart. A preparation that runs again starts its steps again. The list is in `src/tim/launch/managed_steps.ts`.

**Status.** The action status of a page, the New Chat button, a chat proposal of a scheduled task, and the Hosts page show the same data of a launch: project, plan and action or chat, state, place in the queue, last step, error, job result, delivery of publication and results, phase of the machine, session link, and one sentence of advice after a failure or lost work. A plan page, a PR page, and a session page show a waiting launch again after a reload. List rows do not. The Hosts page shows all of them.

**Cancel.** **Cancel launch** shows only while the launch is `queued`. It also works when the service does not run. A cancel that comes after tim gave the launch a machine fails with a message and changes nothing. The parent of a queued [child session](session-tools.md) gets a notice.

**Hosts page.** The **Managed machines** area of **Settings → Hosts** shows:

- the number of active machines and the limit;
- the queue, in order, with **Cancel launch**;
- each machine that is not `destroyed`;
- recent failed launches that no machine shows: at most the newest 20 of the last 7 days.

The host of a managed machine shows only in this area. **Revoke** stays, and its confirmation warns when work is not delivered. Each machine shows its state, the connection of its runner, and its latest launch separately:

| State                                  | Level   | Meaning                                                               |
| -------------------------------------- | ------- | --------------------------------------------------------------------- |
| Setup in progress                      | Normal  | Creation, preparation, or wake for a new launch                       |
| Working                                | Normal  | A launch runs                                                         |
| Idle, ready for more work              | Normal  | Delivered. The idle period runs                                       |
| Asleep. All work is delivered.         | Normal  | A disconnected runner is normal here                                  |
| Asleep with work that is not delivered | Warning | See [Undelivered work](#undelivered-work)                             |
| Connection lost                        | Warning | The runner is offline, but the machine should be connected            |
| Setup failed                           | Error   | The preparation failed before the dispatch                            |
| Delivery pending                       | Normal  | The delivery check did not finish                                     |
| Delivery failed                        | Error   | The publication or results have an error                              |
| Cleanup pending                        | Warning | The deletion is not confirmed                                         |
| Needs attention                        | Error   | See [A machine that needs attention](#a-machine-that-needs-attention) |

A failed job with a confirmed delivery is not a machine problem.

**Retry delivery** shows for a `completed` launch whose delivery is not confirmed, when the service runs, the machine exists and is not being deleted, and its host is not revoked. It only checks the delivery again, and never starts the job or the agent again. While a check that you asked for runs, the page says so.

**Retry cleanup** shows for a `destroying` machine without a launch that blocks it, when the service runs. It tries the same deletion again. It cannot delete a machine with work that is not delivered.

The server computes these actions and checks them again when you use a button.

**When the service does not run** (no enabled provider, or a configuration error at the start), the page shows the stored data and says that tim does not check or clean up the machines now. You can cancel queued launches. Retry delivery and Retry cleanup are not available.

### Managed project chats

A server request can start a repository project chat on a managed machine: a trunk chat, or a chat on the branch of a pull request. The remote function `startChatOnHost` accepts `provider`, `prNumber`, and `chatId`. A chat of a pull request from the web interface uses this path when the provider is the target. It gets the same prompt, head branch, PR number, and title as a normal PR chat, but no link back to the page, and it runs in the checkout of the managed machine. For plan actions, see [Managed plan actions](#managed-plan-actions).

After a chat or a plan action ends, tim checks its [delivery](#delivery). After a confirmed delivery, tim [releases the machine](#release-and-reuse).

**Settings.** `managedMachines` needs `provider`, `providers.sprites`, `runnerUrl`, `tailscale`, and the credentials of the executor. When the service cannot start (for example, a token is missing), the server starts, writes the error to its log, and refuses managed chats with the status 400. The service reads the config only when the web server starts, so restart the server after you correct the settings.

**Request.** `launchChat()` (`src/lib/server/chat_launch.ts`) checks the request before it queues it. A refusal has the status 400, creates no queue row, and calls no provider. It refuses a directory chat, a `hostId` together with a provider, an unknown project, a project that a machine cannot clone, a provider that is not enabled or available, a host policy that does not permit the provider, a prompt that is too long, and an unknown pull request. `prNumber` and `chatId` are valid only with a provider. Without a provider, a chat of a pull request uses the PR action.

The result is `{ status: 'queued', chatId, hostId: null }` at once. The chat ID is the ID of the queue request and of the launch. A repeated request with the same chat ID and content starts nothing again. The query `getManagedLaunchStatus({ requestId })` gives the [status](#status-cancel-and-retry).

**Worker** (`ephemeral/managed_launch_worker.ts`). The preparation creates or wakes the machine, takes the keep-awake lease, [installs](#runner-build-and-installation) and [enrolls](#tailnet-and-runner-enrollment) the runner, and [prepares the project](#project-preparation) with the executor of the request. All of this is outside the launch timeout. The base branch is the trunk also for a pull request chat: `tim chat` checks out the branch itself, and a fork has no branch on origin.

The dispatch sends one normal chat launch spec to the host of the machine. A project target can have a `pullRequest`: the chat then runs on its branch, and the session is shown for the pull request. Each chat gets its [`launched_chat` record](database.md#launched-chats) immediately before the send, with the host of the machine.

When the host refuses a launch, the error of the launch has the text of the host without the known credentials. After a server restart, these credentials are not known, so the error is a fixed text.

**Publication.** `tim chat` commits and pushes by the [same rules](multi-workspace-workflow.md) as on other hosts. It does not do this for a trunk chat or for a pull request from a fork, and an agent can change the branch during a chat. Thus the end of a chat does not show that its work was published. The [delivery check](#delivery) shows it.

**Exit** (`ephemeral/managed_launch_service.ts`). A session is evidence of a launch only when it has the chat ID or the launch request ID, and runs on the host of the machine. The launch completes when one of these is true:

- The launch has jobs, and none of them is `running`. The `tim chat` and `tim review` processes record no job, so they end by one of the other rules.
- No session of the launch is active, and no process on the machine has `TIM_LAUNCH_REQUEST_ID=<id>` in its initial environment (`/proc/*/environ`). A failed check is not an exit.
- The launch response reports that the process already exited.

A disconnect, an offline host, a `session_sync` without the session, or a launch timeout is not an exit. It only causes a check. An `unknown` launch without evidence of a start is not completed, because the request can still be in transit. A background process that an agent leaves running keeps the variable, so the launch stays `running`.

**Waiting for the user.** A pause of the user releases nothing. The [periodic check](#periodic-check) renews the keep-awake lease of each machine with an `assigned`, `running`, or `unknown` launch. It wakes a sleeping machine first. It also checks the exit of running launches and inspects uncertain launches.

### Managed plan actions

A server request can run `generate`, `agent`, `review`, or `proof` on a managed machine. The remote functions `startGenerate`, `startAgent`, `startReview`, and `startProof` accept `provider` and `requestId`, and `queueOrStartAgent` accepts `provider`. With automatic plan execution on, `queueOrStartAgent` puts the plan in that queue, and a choice for one launch has no effect. Other actions, automatic plan execution, and draft preparation do not use managed machines. The settings, the exit rules, the leases, and the [delivery check](#delivery) also apply to plan actions.

**Request.** `launchAction()` (`src/lib/server/action_launch.ts`) does all checks before it queues the request. A refusal has the status 400 and creates no queue row and no reservation. It refuses:

- an action that is not one of the four, and a `hostId` together with a provider;
- a server without the managed launch service;
- all that [`getManagedLaunchRefusal()`](#launch-queue) refuses, for example a project without a remote;
- a plan that is not eligible. `src/lib/server/plan_eligibility.ts` has the rules, which are the same as for other hosts. For proof, the server reads the config of its own checkout. Without a checkout on the server, only the later check on the machine decides.

Work that is busy gives `already_running`. The project does not have to be on the server, and tim saves no workspace or location for the server.

The result is `{ status: 'queued', requestId, planId, hostId: null }` at once. The request ID is the ID of the queue request and of the launch. A repeated request with the same ID, plan, and action returns the stored launch, also when the plan is not eligible now. The query `getManagedLaunchStatus({ requestId })` gives the [status](#status-cancel-and-retry).

**Busy plans.** A request keeps its plan and the linked PRs from the queue until the exit, by the [usual rules](#launch-id-and-reservations). The conflict check reads the rows of `managed_launch`, so this continues after a restart. A user cannot clear such a launch. The server continues to check an uncertain launch.

**Agents.** The commands of a plan select their executors from the config of the project, and can use more than one. Thus the machine gets the credentials of each agent in `managedMachines.agents`. At least one is necessary. Configure each agent that the project uses.

**Branch.** Before the work starts, this branch must be on origin (`ephemeral/plan_base_branch.ts`). If it is not there, the launch fails, and tim does not use the trunk in its place:

| Action              | Branch                                                                                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `generate`, `agent` | The base branch of the plan. Without one, the branch of its base plan, if that plan has a recorded branch or started, and is not `done`, `cancelled`, or merged. |
| `review`, `proof`   | The branch of the plan, if it has one and its PR is not merged. None for an epic or a `done` plan: the command finds the code itself.                            |

In other cases, the preparation uses the trunk. The command itself then selects its base, as on other hosts. It can use the branch of the parent plan.

**Limit:** when the branch of the plan has commits on a different machine that were not pushed, `generate` and `agent` do not find them. The server cannot see them. Push the branch before you start the action.

**Dispatch.** After the preparation, the worker reads the config of the machine for a proof launch and gets new lock reports from the hosts. The queue then does its last checks. The dispatch sends one normal `plan-action` launch spec with the request ID, the plan number, and the plan UUID. The plan writes and the results use the [plan API](#plan-writes) and the [result records](#results-of-a-remote-host), as on other hosts.

**Session and job.** The launch gets the connection ID of its session and the UUID of its job when they arrive. A process that ends in about 2 seconds can have no session. `tim review` records no job.

**Draft preparation.** An agent run can request a [draft preparation](#background-work). The host of a managed machine is [reserved](#reserved-hosts), so the steps run on the policy host. If the project is not there, the preparation waits.

### Delivery

The end of a process, the publication of the repository work, and the delivery of the results are three different facts. After a managed launch is `completed`, tim confirms the last two. It never starts the job or the agent again for this.

Until both are confirmed, the machine is not reused and not destroyed. The registry, `deleteMachine()` of the provider adapter, and the [retirement](#retirement) of the runner refuse these changes. When the provider reports that a resource is absent, tim records `destroyed` and records the work as [lost](#comparison-with-the-provider). A `failed` delivery moves the machine to `needs_attention`. The server keeps the machine awake only for a [recovery period](#undelivered-work), and then puts it to sleep.

**Request and report.** The server sends `launch_delivery_request` to the host of the machine when the launch completes, when the host connects, and at each periodic check (each minute) while the delivery is not confirmed and the machine does not sleep. The runner does one check at a time and answers with `launch_delivery_report`. The report has a status (`pending`, `delivered`, `failed`, or `not_required`) and an error text for the publication and for the results. The runner removes known secrets from the text. A confirmed status (`delivered` or `not_required`) stays confirmed. The server accepts a report only from the host of the machine, and only for a `completed` launch. For `generate`, `agent`, and `proof`, the results stay `pending` until the server has the final job. A disconnect changes nothing. A runner without the `launch-delivery` capability gets no request, so the delivery stays `pending` without an error. Only **Retry delivery** tells you to update tim on the machine.

The delivery status of the launch comes from the two parts: `failed` when one part failed, else `pending` when one part is pending, else `not_required` when both are `not_required`, else `delivered`.

**Record on the machine.** Before the process of a managed launch starts, the runner records the launch in `runner/launches/<requestId>/` in the tim data directory, with the local work that each checkout of the project has at that time. The process of tim adds its process ID, the branch that it publishes, and its end. A request ID without a record gives `failed`. A launch request whose record exists starts no second process, also after a restart of the runner. While the process of a launch runs, the report is `pending`.

**Publication.** The check fetches `origin` and reads each checkout of the project on the machine, not only the branch of the launch. It passes when:

- each checkout has no uncommitted change, and
- `origin` has each local commit that is not empty, on any branch. This includes a detached `HEAD` and the stash, and for jj each visible commit.

Work that a checkout had before the launch, for example from a setup script, does not count while it does not change. The head of a pull request from a fork and commits that an earlier delivery confirmed also do not count. A local branch without new commits does not need a push. A fetch or status error is a failure. **Ignored files are not repository work**, and tim does not keep them. A file that a setup script or a command leaves untracked blocks the delivery, so add such files to `.gitignore`. On a managed machine, the report directory `.rmfilter/reviews/` of `tim review` ignores itself.

The result is `not_required` when the launch made no new commit or change.

When the check finds work and the launch published a branch ([round trip](multi-workspace-workflow.md#publication-on-managed-machines)), tim tries again: it commits the changes and pushes the branch, never with force. It does this only when the workspace is still on that branch. The commit and the push get the `managedMachines.environment` variables, for example the Git identity. They do not get the credentials of the agents. It does not commit or push for a trunk chat or a chat of a pull request from a fork. A push that is not a fast-forward stays `failed`.

**Results.** The check passes when the server has all of these:

- The final record. `generate`, `agent`, and `proof` need a job that ended. A killed job becomes `failed` and is sent. `review` records no job, so its process must record its end. A chat needs no record.
- All [result records](#results-of-a-remote-host) of the machine.
- The edits of plan files. Tim saves each copy in [`unsaved-plans/`](plan-operations-guide.md#conflicts-at-the-end-of-a-run), and each plan file that a killed process changed, with a three-way merge.
- The content of the outbox, `runner/outbox/` in the tim data directory. A managed machine keeps there an artifact that it could not upload or attach, and review findings that it could not save, for any reason. It sends them in the order in which it kept them. It adds saved findings to the issues of the plan, so that newer issues stay. A newer proof file replaces an older one with the same name of the same run.

A failed command can have a confirmed delivery.

**When a delivery fails.** The [status](#status-cancel-and-retry) of the launch and the Hosts page show both statuses and errors. During the recovery period, the server checks again each minute. **Retry delivery** (the remote function `retryManagedDelivery`) starts a check immediately, and [wakes a sleeping machine](#undelivered-work). To remove the cause, open a shell on the machine:

| Cause                                                 | Action                                                                                          |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Uncommitted changes or commits that are not on origin | Push the work, or remove it when you do not need it.                                            |
| A rejected push                                       | Remove the cause on the remote. When `origin` has different commits, merge or rebase, and push. |
| A plan conflict in `unsaved-plans/`                   | Make the necessary edits to the plan on the server, then delete the directory of the copy.      |
| An artifact or review that the server always refuses  | Get the content from `runner/outbox/<id>/` if you need it, then delete that directory.          |

The server shows a confirmed delivery after the next check. A machine that sleeps runs no check: use **Retry delivery** after you remove the cause.

### Reuse, sleep, and recovery

`src/lib/server/ephemeral/machine_lifecycle.ts` applies this policy. All deadlines are in the database, so a server restart does not change them.

#### Periodic check

The launch service checks all machines of its server each minute. The precision of each period is thus about one minute. A failure for one machine does not stop the work for the others. One machine has at most one sleep, recovery, or deletion at a time.

**The check needs the service.** If you remove `managedMachines.provider`, or if the service [cannot start](#managed-project-chats), tim does not check, recover, or delete the machines that exist. Their leases end and the provider suspends them, but their resources stay. Before you disable managed machines, wait until all machines are `destroyed`, or delete the resources at the provider.

A change of `idleMinutes` or `sleepRetentionHours` applies after a restart of the web server, and only to deadlines that tim sets after that.

#### Release and reuse

When the delivery of the last launch of a machine is confirmed, the machine becomes `idle` for `idleMinutes`. tim keeps it awake during this time. A new launch of the same project can use it. A `finishing` machine without a blocking launch is released by the next check.

A reused machine runs the complete [preparation](#project-preparation) again: the runner build, the connection, the credentials, the setup script rule, and the update of the checkout. Thus the next session has the commits that other people pushed to the base. Each launch has its own delivery.

#### Sleep

At the idle deadline, tim puts the machine to sleep. It records `hibernated` only after the provider confirms the sleep, with a deletion deadline of `sleepRetentionHours`. Until then, the machine keeps its phase and its slot, has a safe error, and tim tries again. A sleeping machine uses no slot.

- A launch that gets the machine during the sleep waits, and then wakes it.
- When the lease of an idle machine ended (for example, the server was stopped), tim records `hibernated` and does not wake it.
- A `needs_attention` machine without an active launch or undelivered work also goes to sleep, and keeps its error. No launch gets a sleeping machine with an error. tim deletes it at its deadline.
- A setup that never ended, with no completed launch, is deleted.

#### Undelivered work

tim never deletes a machine with work that is not delivered.

| Delivery  | The machine stays awake for         | Then                                      |
| --------- | ----------------------------------- | ----------------------------------------- |
| `failed`  | `idleMinutes`, in `needs_attention` | `hibernated`, without a deletion deadline |
| `pending` | 1 hour, in `finishing`              | `hibernated`, without a deletion deadline |

The period starts when the machine gets its present phase, or when the server started, whichever is later. Thus a delivery that a server stop interrupted gets a complete period. A sleeping machine with undelivered work uses no slot, is not reused, and is not deleted. tim does not wake it by itself. When a late report confirms the delivery, the machine gets a deletion deadline.

**Retry delivery** wakes the machine, starts its runner again, and checks the delivery. It never starts the job or the agent again. A sleeping machine needs a free slot. A `needs_attention` machine gets a new recovery period. The request fails when the machine is being deleted or was deleted, or when its host is revoked. A failed recovery records a safe error, and the machine becomes `needs_attention`.

#### Recovery of the runner

A wake can stop all processes. When a launch or a delivery needs the machine, tim installs and enrolls the runner again (not the project preparation). It does this when the wake did not keep the processes, or when the host was offline for about 2 minutes while the machine ran. A short disconnect does nothing. A disconnect never changes the phase or the state of a launch. An enrollment keeps a runner that runs already, and joins the tailnet again when Tailscale removed the node.

#### Uncertain launches

For an `unknown` launch, tim first looks for its job and session. Then it asks the runner with `launch_status_request` (capability `launch-status`). The runner answers from the [launch record](#delivery) and its recent requests:

| Answer         | Meaning                                              | Result of the launch |
| -------------- | ---------------------------------------------------- | -------------------- |
| `running`      | The process runs.                                    | `running`            |
| `ended`        | A record exists, and the runner sees no process.     | see below            |
| `starting`     | The start of the process is not finished.            | stays `unknown`      |
| `not_recorded` | The runner has no record and no request in progress. | `failed`             |

A process that just started can be without its process ID in the record. Thus for `ended`, tim also examines the processes of the machine. When there is no process, the launch is `completed`, and the delivery check starts. When a process runs, the launch is `running`. When the check fails, the launch stays `unknown`, and tim tries again at the next check.

Without an answer, or with an older runner, tim also examines the processes of the machine. It never sends the launch again.

#### Deletion

At the deletion deadline, the machine becomes `destroying`. tim revokes the token of its host, closes the connection, removes the project locations of the host, and deletes the resource. The machine is `destroyed` only after the provider confirms that the resource is absent. A failure keeps `destroying` with a safe error, and each check tries again, also after a restart. The host record, jobs, launches, results, and sessions stay as history.

#### Comparison with the provider

When the service starts, and then about every 10 minutes, tim compares its records with the resources of the provider. A provider error or a lost answer changes nothing. Sprites of other owners are never touched.

| Situation                                                               | Action                                                              |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------- |
| A resource with our owner label has no record                           | A warning in the log. tim does not delete it.                       |
| A `destroyed` machine still has a resource (a creation that ended late) | Delete the resource, when the machine has no blocking launch.       |
| A `hibernated` machine runs                                             | Put it to sleep again.                                              |
| The provider confirms that a recorded resource does not exist           | `destroyed`, the host is retired, and the work is recorded as lost. |

For a lost resource, the running jobs of the host become `failed`, a `running` or `unknown` launch becomes `failed`, and each delivery that was not confirmed becomes `failed` with a text that the work is lost. Such launches no longer keep their plans busy.

#### A machine that needs attention

A `needs_attention` machine, and a `hibernated` machine with an error or without a deletion deadline, can need you. The Hosts page shows the delivery errors and the error of the machine.

- **Undelivered work:** open a shell on the machine (wake it at the provider if necessary), [remove the cause](#delivery), and use **Retry delivery**.
- **Cleanup pending:** use **Retry cleanup**, or wait for the periodic check.
- **A failed setup or preparation:** correct the cause (for example, the setup script or a credential), and start the work again. It uses a different machine. tim deletes the broken one at its deadline.
- **The work is not needed:** tim has no command that deletes a machine with undelivered work. Delete the resource at the provider. The next comparison records the machine as `destroyed` and its work as lost.

### Cleanup and reserved hosts

#### Cleanup after a failed setup

For a machine in `destroying`, the service [retires the runner](#retirement) (which revokes the host token) and deletes the provider resource. When the provider confirms that it is absent, the machine becomes `destroyed` and its slot is free. Else it stays `destroying`, and the periodic check tries again, also after a restart. The error of the launch stays the setup error.

#### Reserved hosts

The host of a managed machine that is not `destroyed` belongs to its launches. Other chats, plan and PR actions, automatic runs, and the setup or creation of a project on it are refused. The host list shows it as unavailable with the reason "Reserved for managed launches".

## Configure the runner

On the runner machine, run the command that `tim host add` printed:

```bash
tim runner configure --server ws://server:8123 --host-id laptop --token timh_... --name laptop
```

| Option            | Required | Purpose                                                                  |
| ----------------- | -------- | ------------------------------------------------------------------------ |
| `--server <url>`  | yes      | The WebSocket URL of the server. It must start with `ws://` or `wss://`. |
| `--host-id <id>`  | yes      | The host ID from `tim host add`.                                         |
| `--token <token>` | no       | The host token from `tim host add`. The default is `TIM_RUNNER_TOKEN`.   |
| `--name <name>`   | no       | The display name of this host. The default is the host name.             |
| `--managed`       | no       | Only for [managed machines](#github-access). The server sets it.         |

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

The command replaces the complete `runner` section. Thus, give `--managed` each time.

Without `--token`, the command reads the token from `TIM_RUNNER_TOKEN`. Then the token is not visible in the list of processes. One of the two is necessary.

### Check the settings

```bash
tim runner check [--json]
```

This command sends one authenticated request to the plan API of the server, which also compares the API versions. It does not need a running `tim runner`, and it does not test the WebSocket. The exit code is 0 only for `ok`.

| Status           | Meaning                                                     |
| ---------------- | ----------------------------------------------------------- |
| `ok`             | The server accepts this host.                               |
| `not_configured` | A runner setting is missing or not valid.                   |
| `unreachable`    | There is no answer, or the server is not available.         |
| `refused`        | The server answered and refused, for example a wrong token. |

With `--json`, the output has `status`, `message`, `hostId`, `serverUrl`, `managed`, and `tokenHash` (the SHA-256 of the token, as the server stores it). It never has the token.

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

- **Handshake**: the runner sends `hello` with its protocol version, host ID, name, platform, and tim version. A built runner also sends `revision`, its full source revision. The tim version has only a short revision, so do not use it to compare builds. The server checks the protocol version and that the host ID matches the token. Then it sends `welcome` with the heartbeat interval.
- **Heartbeat**: the runner sends `ping` every 15 seconds. The server answers with `pong`.
- **Server timeout**: the server closes a connection that sent no message for 45 seconds (close code 4004). This is how the server finds a sleeping laptop, because a sleeping machine does not close its connection.
- **Runner timeout**: when the runner gets no `pong` for 45 seconds (3 intervals), it drops the connection and connects again. This finds a dead connection after the laptop wakes.
- **Replacement**: when a host connects again before the server noticed that the old connection is dead, the new connection replaces the old one. The server closes the old one with close code 4003. The host shows as online one time.
- **Reconnect**: the runner connects again after each connection loss, without user action. The wait starts at 1 second and doubles after each failure, up to 60 seconds. Each wait has a random part (50% to 100% of the value). There is no limit on attempts. A successful `welcome` resets the wait.
- **Reports**: the runner sends its projects and workspaces after `welcome`, when the server sends `request_report`, and every 5 minutes. Projects are matched to server projects by repository ID. A project without an origin remote has the ID `local__<project uuid>`. Each database makes its own UUID, so these IDs do not match across hosts. A runner that has not run migration 98 still reports the old folder-name ID. A report can add a missing location for a remote-based project, but it does not add or change project or workspace rows.
- **Protocol version**: the protocol has an integer version (now 1). It changes only for incompatible changes. Both sides ignore message types that they do not know.

## Session relay

The runner finds the tim sessions on its machine and relays them to the server. A session that you start by hand on the laptop (for example `tim chat` or `tim agent`) shows in the session list of the server within a few seconds.

### Which sessions the runner finds

The runner uses the same discovery as the web server uses for its own machine (`SessionDiscoveryClient`):

- It reads the `<pid>.json` files in the session directory of its machine (`~/.cache/tim/sessions/`). It watches the directory and also checks it again every 30 seconds.
- It connects only to loopback addresses. It skips sessions with a token.
- It removes the files of processes that do not run.

Discovery runs all the time while `tim runner` runs, also when the server link is down. While the link is down, the runner sends nothing and keeps nothing.

### Connection IDs and groups

- The server gives each relayed session the connection ID `<hostId>:<sessionId>`. A local session keeps its plain session ID. Host IDs cannot contain `:`. Thus equal session IDs or equal PIDs on two hosts never share a session, and a host cannot replace a server session.
- Each session has `hostId` and `hostName`. Both are `null` for a session on the server machine.
- A session with a Git remote is in the group of that remote, on all hosts. A remote session without a Git remote has the group key `|<hostId>|<path>`, so equal paths on two hosts make two groups. A local session without a Git remote keeps the key `|<path>`. HTTP notifications use this local key.

### Protocol messages

The relay and the launch operation add these messages. The messages for project setup are in [Project setup](#project-setup), and those for scheduled tasks are in [Scheduled task runs](#scheduled-task-runs) and [Result commands](#result-commands). The protocol version stays 1.

| Message                   | Direction        | Content                                                                                                                                          |
| ------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `session_open`            | runner to server | `sessionId`, `startedAt`. A session connected. Its full replay follows. The server removes the earlier transcript of this session.               |
| `session_frame`           | runner to server | `sessionId`, `frame`: one headless message of the session. The server checks it with `parseHeadlessMessage` and drops frames that are not valid. |
| `session_closed`          | runner to server | `sessionId`. The connection to the session closed. The session ended.                                                                            |
| `session_sync`            | runner to server | `sessionIds`: all sessions that the runner tracks now. The server ends the other sessions of this host.                                          |
| `action_config`           | runner to server | `requestId`, `ok`, and `config` or `error` (see [Host settings of actions](#host-settings-of-actions)).                                          |
| `image_response`          | runner to server | `requestId`, `ok`, and `mimeType` and `dataBase64`, or `error`.                                                                                  |
| `launch_result`           | runner to server | `requestId`, `ok`, `earlyExit`, `cwd` (the resolved directory that the host used), or `error`.                                                   |
| `directory_list`          | runner to server | `requestId`, `ok`, and `path` (the resolved parent directory) and `entries`, or `error`.                                                         |
| `session_command`         | server to runner | `sessionId`, `command`: one headless server message, for example a prompt answer or user input.                                                  |
| `image_request`           | server to runner | `requestId`, `imageId`.                                                                                                                          |
| `launch_request`          | server to runner | `requestId`, `launch`: a launch spec (see [Launch](#launch)).                                                                                    |
| `list_directories`        | server to runner | `requestId`, `path`: the text in the directory field.                                                                                            |
| `get_action_config`       | server to runner | `requestId`, `repositoryId`, `target` (`path` and `projectKind`).                                                                                |
| `launch_delivery_request` | server to runner | `requestId` of a managed launch (see [Delivery](#delivery)).                                                                                     |
| `launch_delivery_report`  | runner to server | `requestId`, `publication` and `results`, each with `status` and an optional `error`.                                                            |
| `launch_status_request`   | server to runner | `requestId` of a managed launch (see [Uncertain launches](#uncertain-launches)). It starts nothing.                                              |
| `launch_status`           | runner to server | `requestId`, `status`: `running`, `starting`, `ended`, or `not_recorded`.                                                                        |

A runner sends its capabilities in `hello`. The protocol version stays 1. The server does not send a request that needs a capability that the runner does not have. It shows "Update tim on host X" instead.

| Capability        | Meaning                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `launch-actions`  | The runner can start `plan-action` and `pr-action` launch specs.                                           |
| `action-config`   | The runner answers `get_action_config`.                                                                    |
| `draft-review`    | The runner can run `tim pr draft-review` and can read the `execution` field of a draft preparation answer. |
| `launch-delivery` | The runner answers `launch_delivery_request`.                                                              |
| `launch-status`   | The runner answers `launch_status_request`.                                                                |

The server accepts frames only for sessions that this host opened. The runner sends a `session_command` only to a session that it tracks, and only when the command type is in `RELAYED_SESSION_COMMAND_TYPES`: `prompt_response`, `user_input`, `pty_input`, `pty_resize`, `end_session`, `force_end_session`, `terminate_executor`, `set_session_title`, `notification_subscribers_changed`, `session_tools_granted`, and `session_tool_response`. The runner ignores other commands and logs a warning.

The session tools use the relay without new runner messages. The server sends `session_tools_granted` to a session with authorization. The session sends `session_tool_request` (`requestId`, `tool`, `input`) in a `session_frame`, and the server answers with `session_tool_response` (`requestId`, `ok`, and `result` or `error`). When the relay replaces the connection to a session, a request that is in progress fails, and its result is not known.

A runner with an older tim version starts a chat without the session tools, because it removes the unknown `sessionTools` field of the launch spec. It also does not forward the two new commands. A tool call then fails after 10 seconds with an error that the session has no permission or no connection. Update tim on the host and restart the runner.

The server sends each command on the connection that the host has at that time. When the host has no connection, the send fails, and the control in the web interface reports the failure.

### Host offline state

When the runner connection of a host closes (the runner stops, the network drops, or the heartbeat times out), the active sessions of that host get the status **host offline** (`host_offline`):

- The transcript stays visible. The session shows "Host offline" with an amber dot.
- Prompts and the process tree are cleared. Message input, prompt answers, end, force end, and terminal input are not available. Requests to end an executor return `offline`.
- The server does not send a "session ended" event or notification.
- Retention does not prune or compact the session, and "dismiss" and "dismiss inactive sessions" do not remove it.
- The session still counts as running for duplicate checks of plans and PRs, and for auto-run.

There is no timeout. A host offline session changes only in these cases:

- The runner connects again and sends `session_open` for the session: the session is active again.
- The runner connects again and sends `session_sync` without the session: the session ended.
- The host is revoked or removed: the session ended.

A connection that a newer connection of the same host replaces (close code 4003) does not make the sessions host offline.

### Replay on reconnect

After each `welcome`, the runner sends `session_sync` with the sessions that it tracks. Then it closes and opens again its connection to each session (`reconnectAll()`). Each session then sends its full history (`replay_start`, the history, `replay_end`). The runner keeps the messages of each session until `replay_end`, then sends `session_open` and the messages. The server removes the earlier transcript and the PTY output cache on `session_open`. Thus the transcript of a session that still runs has all output, also the output from the offline time, and no message shows two times.

**Limit.** The runner keeps no transcripts. When a session ends while the server link is down, its output from the offline time does not reach the server. The job, the plan changes, and the results of the run still arrive, because they use HTTP.

### Backpressure

Before it sends a relay message, the runner checks `bufferedAmount` of its WebSocket. When more than 8 MB wait, the runner closes the connection with close code **4005** (`backpressure`) and connects again with the normal reconnect. The reconnect gives a full replay, so no data is lost and no buffer grows without limit. This close code is not fatal.

On the server, commands to the runner are small. The server logs a warning when Bun reports backpressure (`send` returns `-1`), and does not queue commands.

### Session images

An image that a remote session shows is in the image cache of the remote machine. The session page adds the connection ID to the image URL (`/api/session-images/<imageId>?connectionId=...`). For a remote session, the server sends `image_request` to the runner. The runner reads the file with `resolveSessionImagePath()` and refuses image IDs that are not valid, missing files, and files larger than 10 MB. The server waits up to 15 seconds. When the host is offline, the request times out, or the image is missing, the server returns 404, and the page shows that the image is not available. Images of local sessions work as before.

### Server features for remote sessions

- The plan actions of the session page, for example **Run Agent**, are also available for remote sessions. They start on the [host choice of the page](web-interface.md#host-choice-for-actions), by default the [saved host of the plan, the tag rule host, or the host of the project policy](#project-locations-and-host-policy), which can be a different host from the host of the session.
- The **auto-run** scheduler counts running plans from the session manager, on all hosts. Active and host offline sessions count. So the scheduler does not start a plan again while it runs on any host. See [Background work](#background-work).
- The session list and the session detail show a host badge for remote sessions only.

## Launch

The server can start a chat, a [plan or PR action](#plan-and-pr-actions), or a [scheduled task run](#scheduled-task-runs) on a connected runner host. The web interface starts chats from the **New Chat** dialog (see [web-interface.md](web-interface.md#new-chat-on-a-host)). Two chat targets are available:

- A **project chat** in the location of the project on the selected host. The server sends the repository ID, the path on the selected host, and the project kind. When `path` is present, the runner checks that it is an absolute existing directory and uses it without looking up the project in its local DB. A repository project is a trunk chat (`--trunk`). A `directory` project runs in its project directory without `--trunk` or workspace flags. Older servers can omit `path` and `projectKind`; then the runner uses the old local DB lookup.
- A **directory chat**: a chat without a project in a directory on the host. The path must be absolute. The runner expands a leading `~`. The directory must exist. This runs `tim chat --project-chat-id <id>` without `--trunk` or `--branch`, so there is no workspace setup. The session info has `chatKind: 'directory'`, and the session is named "Chat" (not "Trunk Chat"). The session has no project and shows under its path in the "all projects" session list. Exception: when the directory is inside a Git repository, the session gets the remote and project of that repository.

Project chats (from the **New Chat** dialog, from the Triage tab, and from the `chat` proposal of a scheduled task), the plan and PR actions of the web interface, automatic plan execution, draft preparation, and scheduled task runs can start on a runner host (see [Project locations and host policy](#project-locations-and-host-policy)). The other launches start only on the server (see [Server-only launches](#server-only-launches)).

### Project locations and host policy

The `hostPolicy` project setting controls where launches of a project run when no plan or user choice selects a host (see [database.md](database.md#project-host-locations) for the stored value):

- `any` (the default): a launch without a host choice uses the server.
- `default`: a launch without a host choice uses the policy host. The user can choose another host.
- `required`: launches always use the policy host. The server refuses a request for another host.

A `default` or `required` policy can name a [managed machine provider](#choose-a-managed-machine) in place of a host.

**Development host of a plan.** A plan can save a host, for example a Mac for the iOS work of a project that usually runs on a Linux server. Set it on the create or edit page of the plan, or with `hostId` in the plan file. Clear it to use the project policy again. For plan actions and automatic plan execution, the order is: the choice for this launch, the saved host of the plan, the [tag rules](#tag-rules) of the project, the project policy.

- The saved host replaces a `default` policy, also one that names a provider. It does not replace a `required` policy: when the two are different, the server refuses the launch.
- The web form accepts only a registered host that the policy permits, and never the host of a managed machine. An edit of the plan file does not have these checks, so an incorrect ID causes a refusal only at the launch.
- The connection and the project location are checked only at the launch. The plan keeps the ID when the host is removed. Launches are then refused until you change or clear it. They never go to another host.
- **Run Children** without automatic plan execution is one `agent-multi` run on one host: the host that you select in the **Host** field, or else the host of the project policy. The saved hosts and the tag rules of the epic and of its children have no effect, although the **Host** field shows the host for the epic. With automatic plan execution, each child is queued and runs on its own saved host or tag rule host.
- `tim` commands that you start in a terminal run on that machine and ignore the saved host. Chats from the **New Chat** dialog and actions on PR pages use only the project policy.

#### Tag rules

The `tagHostRules` project setting links plan tags to hosts, for example `gpu` to a machine with a GPU. It is an ordered list of `{ tag, hostId }`. Set it in the **Hosts** section of the project settings page; there is no CLI command for it.

- When a plan has no saved host, the first rule in the configured order whose tag is one of the tags of the plan gives the host. The order of the plan tags has no effect.
- The choice for this launch and the saved host of the plan take precedence. When no rule matches, the project policy applies.
- A rule host replaces a `default` policy, also one that names a provider. A `required` policy ignores the rules.
- A rule names a registered host, never a provider or the host of a managed machine. The write checks this. When the rule host cannot be used, the launch is refused, as for a saved host of a plan. There is no fallback.
- The rules do not change the saved host of a plan. They apply at each launch.

Set the policy in the **Hosts** section of the project settings page, or with `tim project host-policy` on the server machine. The New Chat dialog preselects the policy host (see [web-interface.md](web-interface.md#new-chat-on-a-host)). Both the settings page and `tim project show` list the locations. The settings page can also set up and remove locations on runner hosts (see [Project setup](#project-setup)).

A write of the policy checks only that the host is registered. It accepts a host that is offline, revoked, or without a location. The launch then fails until you correct the problem. The CLI finds a host by its ID first, then by its exact name. When two hosts have the same name, use the host ID.

The server uses `selectLaunchHost()` (`src/lib/server/launch_host.ts`) to apply this policy. It checks a required-host mismatch, then host registration, then server-only restrictions, then token state, online state, and the project location. A runner location must be `ready`; a server location is the primary workspace. The server never changes to another host. For example, when the policy host is offline or was removed, the launch fails, also when the server has the project. Each refusal is a `LaunchHostError` with a code and a user-facing message.

When a runner reports a primary workspace for a remote-based repository ID that matches a server project, the server adds a `ready` location only if no location exists for that host. It ignores `local__` IDs and never changes an existing location.

A runner can start a project that its local database does not know, because the launch contains the path and the project kind. The runner passes the repository ID of the server project to the process of the chat or the scheduled task run in `TIM_PROJECT_REPOSITORY_ID`. This links the session to the server project, also for a `local__` project. The process also registers its trunk workspace under this ID, so the runner's database can get a project row with the `local__` ID of the server. The process removes the variable from its environment at startup, so that child `tim` processes do not inherit it.

### Plan and PR actions

The plan and PR buttons of the web interface start their command on the server or on a runner host. All of them use `launchAction()` (`src/lib/server/action_launch.ts`):

| Target | Actions                                                                                                                                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plan   | Generate, Run Agent, Run Children (`agent-multi`), Chat, Review, Autoreview, Review Guide, Proof, Proof Fix, Shell, Rebase, Merge, Update Docs, Create PR, Split PR, Upload Artifacts, Fix PR comments, and Fix CI. |
| PR     | Chat, Fix, Fix CI, Decide, Rebase, Shell, Autoreview, and Review Guide.                                                                                                                                             |

The host choice comes from the page (see [web-interface.md](web-interface.md#host-choice-for-actions)), the [saved host of the plan](#project-locations-and-host-policy), the [tag rules](#tag-rules), or the host policy, in this order. There is no fallback to a different host.

**Code between hosts.** Each host has its own checkout and workspaces. Code moves only through `origin`. Work that a host did not push stays on that host. When a push fails, the command fails, shows the error, and keeps the changes in the workspace. See [multi-workspace-workflow.md](multi-workspace-workflow.md#work-on-more-than-one-host).

#### Host settings of actions

Some actions depend on the configuration of the project, for example the proof instructions or the chat executors. For a runner host, the server sends `get_action_config`. The runner reads the config of the project directory and answers with these fields only (`actionConfigSchema` in `src/tim/launch/action_config.ts`): `proofConfigured`, `mediaUploadConfigured`, `developmentWorkflow`, `finish` (`updateDocsMode`, `applyLessons`), `chatExecutors`, `prFixExecutors`, `chatPrompts`, and `reviewGuideComments`.

The object is built field by field, and the schema refuses other fields. Thus tokens, keys, and other config values do not leave the host. When the runner cannot read the config, it sends a general error and writes the detail only to its own log, because a config error can quote config values.

The server waits up to 10 seconds and uses an answer again for 30 seconds. A new connection of the host removes the stored answers.

#### Launch ID and reservations

Each launch has a new ID. The process gets it in `TIM_LAUNCH_REQUEST_ID` and reports it in its session info and its job record.

Before the start, the server reserves the plan or PR (`src/lib/server/launch_lock.ts`). A plan and its linked PR block each other. A second launch of the same work, on any host, returns `already_running`. A running session and a locked workspace also block a launch. The runner reports the active plan of each locked workspace (`activePlan` in the report), and the server asks an online host for a new report before it decides.

| State      | Meaning                                                                                                                                                           |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `starting` | The request is open, or the host confirmed the start and no session registered yet. After a confirmed start without any sign of the run, it ends after 2 minutes. |
| `running`  | A session of the launch runs.                                                                                                                                     |
| `unknown`  | The host did not answer, or it was removed. The process can run. This state does not end with time.                                                               |

A reservation ends when the start failed, when the session of the launch names the plan or PR (the session then blocks a second launch) or ends, or when all jobs of the launch ended. An `agent-multi` launch keeps its reservation until its session ends. The reservations of runner hosts are stored in the database. After a restart of the server, they are `unknown`. The launches of [managed plan actions](#managed-plan-actions) have their own rows, which block a second launch in the same way.

An `unknown` launch ends by a late result, a session, or a job of the launch. The runner sends its recent launch results again after each reconnect. The user can also clear it on the plan or PR page. Do this only after you made sure that the process does not run on the host. A clear starts nothing.

#### Background work

**Automatic plan execution** starts `tim agent` on each plan's saved host, or else on the host of the first matching [tag rule](#tag-rules), or else on the project policy host. The runner needs the `launch-actions` capability. When a plan's selected host is offline or cannot be used, that plan stays queued and does not use an available concurrency slot. The scheduler finds the host again before it reserves a launch. It follows each run by the job with its launch ID. A run of a runner host keeps its slot while the host is offline. A plan goes to `needs_attention` only after a confirmed start failure, or when its run ended and the plan is still `queued` or `in_progress`.

**Draft preparation** runs each step (review, fix, and proof) on the host of the agent run while the policy permits it and the host has the project. If not, it uses the host of the policy. It waits for an offline host. A runner needs the `draft-review` capability. The review starts at most 2 times in one preparation. A fix or proof run must record its job in 5 minutes.

The review on a runner host is split:

1. The runner runs `tim pr draft-review`. It makes the review issues and the text of the review guide, and posts nothing.
2. The runner sends the review guide record and then the `draft-review-result` request. The result stays in its pending list until the server accepts it.
3. The server posts the review and the guide comment with its GitHub App. The App key and its tokens stay on the server. A repeated request posts nothing again.

### Server-only launches

These launches can run only on the server:

- **User actions:** Boardflow inbox chats, corrections runs and reviews, triage runs, and the `plan` proposal of a scheduled task.
- **Background runners:** the shepherd bot, scheduled triage and corrections runs, Boardflow inbox preparation and mention chats, and the Boardflow KB queue.
- **Webhook triggers:** Boardflow delegation, review guide comments, and review commands.

These launches use the primary workspace on the server. They do not start in these conditions, for a `default` policy and for a `required` policy:

| Condition                                                                              | Message                                                                                    |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| The policy names a runner host, and the project has a primary workspace on the server. | "Project X runs on host Y. This action can only run on the server."                        |
| The policy names a managed machine provider.                                           | "Project X runs on managed machines of Y. This operation cannot run on a managed machine." |
| The policy is [not valid](#choose-a-managed-machine).                                  | "The host policy of project X is not valid. Set the host policy again."                    |
| The policy names a host that was removed.                                              | "Required host Y does not exist." or "Host Y does not exist."                              |
| The project has no primary workspace on the server.                                    | "Project X is not on the server."                                                          |

A `default` runner host also stops these launches, because the content or the applications of such a project are frequently only on that host. A policy that names the server host has the same effect as `any`. A project that was created on a runner host has no primary workspace on the server, so it gets the last message for each policy that names a registered host.

- A user action shows the message. It writes nothing and starts nothing.
- A background runner skips the project. Queued items stay pending and do not fail, so they continue when the project can launch on the server again. The runner logs a skip one time for each project and reason, not on each tick. Exception: a fix that a shepherd bot run already requested is rejected with the message.
- Review guide comments and review commands are skipped with a log message. A Boardflow delegation imports the issue and then records the message as its error. The `import` action works for each project.

The helpers are in `src/lib/server/launch_host.ts`. All of them use `resolveServerLaunchCwd()`: `requireServerLaunchCwd()` for remote functions, `serverLaunchCwdOrThrow()` for server services, and `createServerLaunchSkipLogger()` for background runners. Do the check before you take a lock, claim an item, or write a row.

### Allowed commands only

The `launch` field of `launch_request` is a launch spec (`launchSpecSchema` in `src/tim/launch/launch_request.ts`). It is a discriminated union on `kind`:

- `chat`: `target`, `chatId`, `prompt`, `executor`, `model`, and `title`.
- `scheduled-task-run`: `runId`, `target` (the path and the project kind), `repositoryId`, and `agent` (the input of the agent, see [Scheduled task runs](#scheduled-task-runs)).
- `plan-action` and `pr-action`: `requestId`, `repositoryId`, `target` (the path and the project kind), the plan number and UUID or the canonical PR URL and number, and `action`. `src/tim/launch/action_spec.ts` has the actions and their options; an option of a different action is refused. `src/tim/launch/action_command.ts` builds the argv and the environment for both the server and the runner. Before the start, the host checks the directory, the project identity, and the plans (`action_validation.ts`). The server refuses these specs for a runner without the `launch-actions` capability with "Update tim on host X".

The process of a launch gets the launch ID in `TIM_LAUNCH_REQUEST_ID` and reports it in its session info and its job record. The process removes the variable at startup. See [Launch ID and reservations](#launch-id-and-reservations).

These rules apply:

- The spec has no argv, no shell text, and no arbitrary environment values. The runner builds the `tim chat` argv from the fields (`buildChatLaunchArgs()`) and builds the environment itself. For project targets, it sets the session repository ID from the validated `repositoryId` field.
- The runner validates the spec. An unknown `kind`, an unknown executor, or a field that is not valid gives `launch_result` with `ok: false` and a clear error. No process starts. Extra fields have no effect.
- The runner uses its own `tim` executable and its own config.

### Request ID and retries

The request ID of a launch is the chat ID, `scheduled-task-run-<runId>` for a scheduled task run, or the `requestId` of a plan or PR action. The runner keeps the request IDs of the last 10 minutes (`RunnerLaunchHandler`, `src/tim/runner/launch_handler.ts`). A request ID that is in progress or finished does not start a second process. The runner sends the same result again.

The server keeps each launch pending (`RemoteLaunchClient`, `src/lib/server/remote_launch.ts`):

- When the host connection drops, the launch stays pending. When the runner connects again, the server sends the same `launch_request` again. The dedup on the runner makes sure that only one process starts.
- The server waits up to 60 seconds in total. Then the launch fails with "The host did not answer the launch request. The chat may have started on the host." (or "The run may have started ..."). For a plan or PR action, the launch then stays reserved as `unknown`.
- When the host is removed or revoked, the launch fails at once.
- The server refuses a launch on a host that is offline, revoked, or not registered, before it sends anything.

### Errors

When the start fails on the host (project not on the host, directory missing, or `tim chat` exits early), `launch_result` has `ok: false` and the error. For an early exit, the error contains the startup log. The web interface shows the error as `Host <name>: <error>`.

### Scheduled task runs

A [scheduled task](scheduled-tasks.md#runs-on-a-runner-host) of a project whose policy names a runner host runs its agent on that host. The server creates the run and sends a `scheduled-task-run` launch. The runner starts the hidden command `tim scheduled-task agent-run --spec-file <file> --output <file>` in the location of the project. This command does only the agent part. It does not use the scheduled task tables.

| Message                     | Direction        | Content                                                                                              |
| --------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------- |
| `scheduled_task_heartbeat`  | runner to server | `runId`. The process of the run is active. The runner sends it every 30 seconds.                     |
| `scheduled_task_result`     | runner to server | `runId`, `ok`, and `output` (the content of the result file), or `error` and `reportedFailure`.      |
| `scheduled_task_result_ack` | server to runner | `runId`. The server stored the result, or does not want it. The runner deletes the files of the run. |

The runner keeps the state of each run in `runner/scheduled-task-runs/<runId>/` in the tim data directory:

| File          | Content                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------- |
| `spec.json`   | The launch spec.                                                                                              |
| `started-at`  | The start time in milliseconds. The time limits also apply after a restart of the runner.                     |
| `pid`         | The process ID of the run. The process updates the time of this file every 30 seconds as its local heartbeat. |
| `output.json` | How the agent ended. The process of the run writes it.                                                        |
| `result.json` | The `scheduled_task_result` message. The runner writes it before it sends it, and keeps it until the ack.     |

- **Detached process.** The run continues when the runner stops or loses its connection. A new runner process finds the active runs in these files.
- **Checks.** The runner checks each run every 5 seconds. A process that exits without an output, or that does not start in 2 minutes, gives a failure result.
- **Time limit.** After 2 hours, the runner stops the process and its agent, and sends a failure result. A later output does not replace this result. When the process sees that its run ended, it also stops itself. This is for a computer that was asleep.
- **Process IDs.** The operating system can use an ID again. Thus the runner sends heartbeats for a process, and stops it, only when the time of the `pid` file is less than 3 minutes old. The server never stores the process ID of a runner host.
- **Delivery.** The runner sends each result without an ack again after each `welcome`. The server stores a result only for a `running` run of the same host. It confirms all other results and ignores them. When the server cannot store a result, it sends no ack.
- **A launch without an answer.** When the host does not answer the launch in 60 seconds, the server fails the run. When the run did start on the host, its result is then confirmed and ignored.

### Result commands

After the server stores the result of a scheduled task run, it can start the [result command](scheduled-tasks.md#result-commands-on-a-runner-host) of the run on the same host.

| Message                              | Direction        | Content                                                                                                              |
| ------------------------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------- |
| `scheduled_task_result_command`      | server to runner | `requestId`, `runId`, `command`, `input` (the text for stdin), `path` (the location of the project), and `taskName`. |
| `scheduled_task_result_command_done` | runner to server | `requestId`, `runId`, `exitCode` (or null), `output` (the last 20,000 characters), and `error` (or null).            |

- **Execution.** The runner runs the command with `sh -c` in `path`. It uses the tim config and the project environment on the host, and does not use the scheduled task tables. The runner has the same 10-minute limit as the server. A command that cannot start, for example because the directory does not exist, also gives a `scheduled_task_result_command_done` message with an `error`.
- **Offline host.** The server does not send the message. A manual start is refused and changes nothing. An automatic command fails with "The host was offline".
- **Disconnect.** When the host disconnects, or when a new connection of the same host replaces the old one, the server fails the command. The same occurs when you revoke or remove the host. The command continues on the host while the runner is active. The server ignores a later answer. The server and the runner send each message only one time.
- **Runner stop.** When the runner stops, it sends SIGTERM to the active result commands and their children. This is different from the agent of a run, which continues.
- **No answer.** The server waits up to 11 minutes and 5 seconds. A runner with an older tim version ignores the message, so the command fails only after this time.

### Directory listing

The directory field of the New Chat dialog has autocomplete. For a runner host, the server sends `list_directories` with the text in the field, and the runner answers with `directory_list`. The server and the runner use the same function (`listDirectories()` in `src/tim/launch/list_directories.ts`):

- The runner expands a leading `~`. The text up to and including the last `/` is the parent directory, and the rest is the start of the name. The parent must be an absolute path.
- The answer has only subdirectories of the parent (symlinks to directories are included) whose names start with the partial name. Dot-directories show only when the partial name starts with `.`. The entries are sorted by name. The maximum is 200 entries.
- A missing or unreadable parent gives `ok: false` with the error.
- There is no root limit. Only the authenticated server can send the request.

The server waits up to 5 seconds and does not send the request again after a reconnect. On a timeout or an offline host, the web interface shows no suggestions.

### Project setup

The user can put a project on a connected runner host from the web interface: from the New Chat dialog, and from the **Hosts** section of the project settings page. There are two methods: clone the repository, or use a directory that is on the host. The New Project page uses the same messages to create a project on the host (see [Project create](#project-create)). The server service is `src/lib/server/project_host_setup.ts`. The runner handler is `RunnerSetupHandler` (`src/tim/runner/setup_handler.ts`).

| Message             | Direction        | Fields                                                                                                                     |
| ------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `inspect_directory` | Server to runner | `requestId`, `path`, `create?`                                                                                             |
| `directory_info`    | Runner to server | `requestId`, `ok`, `path?`, `exists?`, `isGitRepository?`, `gitRoot?`, `repositoryId?`, `remoteUrl?`, `created?`, `error?` |
| `clone_repository`  | Server to runner | `requestId`, `url`, `targetPath?`                                                                                          |
| `clone_result`      | Runner to server | `requestId`, `ok`, `path?`, `error?`                                                                                       |

The messages do not contain a project. A path must be absolute or start with `~/`. The runner expands the `~`.

**Directory check.** The runner reads the repository identity and never writes a project to its own DB. It sends `repositoryId` only when the ID comes from the origin remote, because other IDs are valid only on that machine. A missing directory gives `exists: false`. The Git fields then describe the nearest directory above it that exists, so that the server knows if the directory would be in a repository. With `create`, the runner creates the directory. For a setup, the server then applies these rules:

- A repository project with a remote needs a checkout with the same repository ID. The server refuses a different repository and a checkout without a remote.
- A `local__` repository project accepts each Git repository. The result says that the repository could not be compared.
- For a repository project, the location is the Git root. For a directory project, the location is the directory itself, also when a parent directory is a Git repository.
- Only a directory project can create the directory.
- A refusal writes nothing and does not change an existing location.

**Clone.** Only a repository project with a remote URL can use this method. The host uses its own Git credentials, and Git does not ask for a password. Without a target path, the runner uses `<tim data dir>/projects/<repository>` on the host, or the same path with `-2`, `-3`, and so on when that path exists. The runner refuses a target that is not empty.

**Location states.** A clone writes `setting_up`, and then `ready` with the path from the host, or `failed` with the error. The path is empty while the server does not know it. A chat can start only in a `ready` location. The user can try again after a failure.

**Timeouts.** The server waits up to 10 seconds for a directory check and up to 10 minutes for a clone. It sends each request only one time. When the host disconnects, or when a new connection of the same host replaces the old one, the request fails. A clone then becomes `failed` with "The host disconnected during the clone." The clone can still continue on the host. In that case, use the result as an existing directory, or choose a different target.

A runner with an older tim version ignores the setup messages and sends no answer. The setup then fails only after the timeout, which is 10 minutes for a clone. Update tim on the host and restart the runner.

**Limits.** The server refuses a setup on the server host and on a host that is offline, revoked, or not registered, before it sends a message. Only one setup of a project on a host can run at a time, and the user cannot remove the location during the setup. This check is in memory. Thus a `setting_up` location from before a server restart does not block a new clone. In the web interface, remove such a location, and then set up the project again.

**Remove.** This deletes only the location on the server. The files on the host stay. If the DB of the runner has a primary workspace of the same project, a later runner report adds the location again.

After each change of a location, the server sends a `host:updated` event, so that open pages refresh.

### Project create

The New Project page can create a project on a connected runner host. The server service is `src/lib/server/project_host_create.ts`. The rules for a source (repository, Git URL, or directory) are in `src/tim/projects/source_facts.ts`; the CLI on the runner machine uses the same rules (see [Runner HTTP API and CLI](#runner-http-api-and-cli)).

- **Detection** (`detectProjectOnHost()`): the server sends `inspect_directory` without `create` and applies its own rules to the answer. It writes nothing, and the host creates nothing. A Git URL without a target directory needs no message. An existing user-created project with the same repository ID is a problem, and a discovered project is adopted. An existing project that has a location on the host, and a path that is the location of another project on the host, are also problems.
- **Create** (`createProjectOnHost()`): the server does the detection again and checks the name and the policy. Then the host clones the repository (`clone_repository`, then `inspect_directory` to compare the repository ID) or creates the directory (`inspect_directory` with `create`). The server then checks the project, the path, the name, and the host again, because a clone can take minutes.
- **Result:** a user-created project, a `ready` location on the host, and the host policy. The server writes no workspace and no `last_git_root`. A repository without an origin remote and a directory get a new `local__<project UUID>` ID from the server. A failed clone writes nothing on the server.
- **Adopted project:** a discovered project keeps its plans, its settings, and its server location, if it has one. The selected policy replaces an earlier policy; `any` removes it.
- A directory in a repository, also a missing directory, uses the repository project. Its location is the Git root, and the host does not create the directory.

A project that has no location on the server can run project chats, plan and PR actions, automatic plan execution, draft preparation, and scheduled tasks on its host. [Server-only launches](#server-only-launches) are refused or skipped.

## Runner HTTP API and CLI

Two `tim` commands on the runner machine change projects on the server. They use the server URL and the token of the [runner config](#configure-the-runner). `tim runner` does not have to run. When the config is not complete, the commands stop with an error that shows the `tim runner configure` command.

These two commands read the local database of the runner machine to find the identity of a repository. After the change on the server, they refresh the local copy of the project, so that the next plan command finds it. If this refresh fails, the command shows a warning and still succeeds, because the server has the change. All plan commands use the same API (see [Plan data on a remote host](#plan-data-on-a-remote-host)).

### Add a location

```bash
cd ~/src/app
tim project location add            # choose the server project
tim project location add App        # the current directory is the location of App
tim project location add App ~/src/app --yes
```

This records a directory of this machine as the location of a project that is on the server.

- The project can be an ID, a UUID, a repository ID, or a name. An archived or discovered project does not show in the list, but you can name it.
- The first argument is always the project. To give a path, you must also give the project.
- Without a project, the command shows the server projects. It preselects the project with the same repository. With `--yes`, it uses that project, or stops when there is none.
- The command shows the project, the host, and the path, and then asks for confirmation. `--yes` skips the question.
- The rules for the directory are the same as for a setup from the web interface (see [Project setup](#project-setup)). The location of a repository project is the Git root. The location of a directory project is the directory itself, also in a repository.
- A new location replaces a `ready` or `failed` location, and the command shows the old path. The server refuses the request while the location is `setting_up`. This includes a location that stayed `setting_up` after a server restart. Remove such a location in the project settings, and then try again.

### Create a project on the server

```bash
tim project create --server                                       # the repository of the current directory
tim project create ~/notes --server --directory --create-dir      # a plain directory
tim project create --server --url git@github.com:acme/app.git     # clone on this machine
tim project create --server --host-policy default --name "App"
```

With `--server`, `tim project create` makes the project on the server. The project has a location on this host and no location on the server. The new project has an enabled [project agent](agent-conversations.md#setting), unless you give `--no-project-agent`. A server that is older than this flag ignores it. Without `--server`, the command stops on a [remote host](#plan-data-on-a-remote-host) and shows `--server`, because the server would not have the project.

1. The command checks the source on this machine.
2. It asks the server to check the create. The server writes nothing.
3. It shows the values and the answer of the server. If the server refuses, the command stops. It clones nothing and makes no directory.
4. It asks for confirmation. `--yes` skips the question.
5. It clones the repository or makes the directory on this machine. The default clone target is `<tim data dir>/projects/<repository>` on this machine.
6. The server checks the values again and writes the project.

If step 5 or step 6 fails after the clone, the clone stays on the disk, and the command shows its path. The same applies to a new directory.

The host policy is `required` with this host, unless you give `--host-policy default` or `--host-policy any`. You cannot use `--host` with `--server`, because the host is always this host. You also cannot use `--provider`: set a [provider policy](#choose-a-managed-machine) on the server after the create.

### API

The commands send `POST /tim-runner/api/<action>` with `Authorization: Bearer <host token>` and a JSON body. Files of artifacts have their own path and no JSON body (see [Artifact files](#artifact-files)). The CLI changes `ws://` to `http://` and `wss://` to `https://` in the server URL.

| Action                            | Body                                                                                                                            | Result                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `projects`                        | `{}`                                                                                                                            | `projects`: the same projects as `tim project list`, each with its `location` on this host or `null`.                                           |
| `project-location`                | `project`, `path`, `gitRoot?`, `repositoryId?`, `remoteUrl?`                                                                    | `project`, `path`, `previousPath`, `note?`. Writes a `ready` location.                                                                          |
| `project-create`                  | `source`, `kind`, `path`, `gitRoot?`, `repositoryId?`, `remoteUrl?`, `name?`, `description?`, `hostPolicy?: { mode }`, `check?` | `project`, `action`, `path`. With `check: true`: `action`, `name`, `existingProject`, and `problems`; the server then writes nothing.           |
| `plan-manifest`                   | `apiVersion`, `trackedProjects`                                                                                                 | `projects`, `trackedProjects`: which tracked projects changed, with their settings and plan versions. See [Plan data](#plan-data).              |
| `plan-snapshots`                  | `apiVersion`, `projectUuid`, `planUuids`                                                                                        | `plans`, `missingPlanUuids`: the complete data of at most 100 plans. See [Plan data](#plan-data).                                               |
| `plan-write`                      | `apiVersion`, `batch`, `applyOptions?`                                                                                          | `results`, `project`, `plans`, `deletedPlanUuids`, `settings`: the state after the write. See [Plan writes](#plan-writes).                      |
| `reserve-plan-ids`                | `apiVersion`, `projectUuid`, `count`                                                                                            | `startId`, `endId`: a range of plan IDs that no other plan gets. See [Plan IDs and projects](#plan-ids-and-projects).                           |
| `result-write`                    | `apiVersion`, `sentAt`, `record`                                                                                                | Only `ok`. Stores one result record: a job, review guide, or proof run. See [Result records](#result-records).                                  |
| `proof-state`                     | `apiVersion`, `planUuid`                                                                                                        | The newest proof run, all run times, and all manual checks of the plan. See [Results of a remote host](#results-of-a-remote-host).              |
| `review-list`                     | `apiVersion`, `target`, `selection`                                                                                             | `result`: one review guide with its issues and the paths of its changed files. See [Review guides of the server](#review-guides-of-the-server). |
| `review-issue-resolve`            | `apiVersion`, `issueId`, `resolved`, `target?`                                                                                  | `issue`: the new state of the issue. See [Review guides of the server](#review-guides-of-the-server).                                           |
| `plan-pr-links`                   | `apiVersion`, `planUuid`, `link`, `unlink`                                                                                      | Only `ok`. Adds links and removes explicit links. See [PR links and fix items](#pr-links-and-fix-items).                                        |
| `pr-state`                        | `apiVersion`, `prUrls`, `planUuids`                                                                                             | `prs`: links and fix items for these PRs and their cached open stacks.                                                                          |
| `pr-fix-items-write`              | `apiVersion`, `prUrl`, `items`, `updateItems`, `jobUuid?`                                                                       | Only `ok`. Replaces items by source, or updates the named items.                                                                                |
| `draft-preparation`               | `apiVersion`, `projectUuid`, `prUrls`, `planUuid`, `manual`                                                                     | `count`, `hasServerLocation`. Adds draft preparations. See [Draft preparation from a remote host](#draft-preparation-from-a-remote-host).       |
| `scheduled-task-list`             | `apiVersion`, `projectUuid`                                                                                                     | `scheduledTasks` of the project. See [Scheduled tasks of a remote host](#scheduled-tasks-of-a-remote-host).                                     |
| `scheduled-task-show`             | `apiVersion`, `projectUuid`, `scheduledTaskId`                                                                                  | `scheduledTask`, its latest `runs`, `undecidedProposalCount`. See [Scheduled tasks of a remote host](#scheduled-tasks-of-a-remote-host).        |
| `scheduled-task-add`              | `apiVersion`, `projectUuid`, `settings`                                                                                         | `scheduledTask`. See [Scheduled tasks of a remote host](#scheduled-tasks-of-a-remote-host).                                                     |
| `scheduled-task-set`              | `apiVersion`, `projectUuid`, `scheduledTaskId`, `settings`                                                                      | `scheduledTask`. Also enables and disables it. See [Scheduled tasks of a remote host](#scheduled-tasks-of-a-remote-host).                       |
| `scheduled-task-remove`           | `apiVersion`, `projectUuid`, `scheduledTaskId`                                                                                  | Only `ok`. See [Scheduled tasks of a remote host](#scheduled-tasks-of-a-remote-host).                                                           |
| `scheduled-task-run`              | `apiVersion`, `projectUuid`, `scheduledTaskId`                                                                                  | `runId`, `hostName` (`null` for the server). Starts the run. See [Scheduled tasks of a remote host](#scheduled-tasks-of-a-remote-host).         |
| `scheduled-task-proposal-list`    | `apiVersion`, `projectUuid`                                                                                                     | `proposals`: the undecided proposals. See [Scheduled tasks of a remote host](#scheduled-tasks-of-a-remote-host).                                |
| `scheduled-task-proposal-show`    | `apiVersion`, `projectUuid`, `proposalId`                                                                                       | `proposal`. See [Scheduled tasks of a remote host](#scheduled-tasks-of-a-remote-host).                                                          |
| `scheduled-task-proposal-edit`    | `apiVersion`, `projectUuid`, `proposalId`, `payload`                                                                            | `proposal`. See [Scheduled tasks of a remote host](#scheduled-tasks-of-a-remote-host).                                                          |
| `scheduled-task-proposal-apply`   | `apiVersion`, `projectUuid`, `proposalId`, `executor?`, `model?`, `start?`                                                      | `proposal`. See [Scheduled tasks of a remote host](#scheduled-tasks-of-a-remote-host).                                                          |
| `scheduled-task-proposal-dismiss` | `apiVersion`, `projectUuid`, `proposalId`                                                                                       | `proposal`. See [Scheduled tasks of a remote host](#scheduled-tasks-of-a-remote-host).                                                          |
| `github-token`                    | `{}`                                                                                                                            | `token`, `expiresAt`, `repository`: a token for the repository of this managed machine. See [GitHub access](#github-access).                    |

The host is always the host of the token. A body cannot name a host. `repositoryId` is only for an ID from an origin remote, because a `local__` ID is valid only on one machine.

A success has the status 200 and `{ "ok": true, ... }`. A `project-create` check with problems is also a success. A refusal has `{ "ok": false, "error": "..." }`, writes no project, plan, setting, or location, and has one of these statuses:

| Status | Cause                                                                                                                                                                                                                                                                                                                                                                  |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | The JSON, the body, or a header is not valid, or the server refuses a value, for example a different repository. Also a branch with more than one match, and the resolve of a note. Also a plan API version that is different from the version of the server.                                                                                                          |
| 401    | The token is missing or unknown.                                                                                                                                                                                                                                                                                                                                       |
| 403    | The token was revoked. The server records this as the last error of the host. Also a refused `github-token`.                                                                                                                                                                                                                                                           |
| 404    | The action, the project, the plan, the branch, the review issue, or the artifact file does not exist. Also a resolve with a target that has no review guide.                                                                                                                                                                                                           |
| 405    | The method is not `POST`, or not `GET` or `PUT` for an artifact file.                                                                                                                                                                                                                                                                                                  |
| 409    | A conflict: the project exists, the name or the path is in use, or a setup of the location is in progress. Also a plan write that conflicts with a newer change; the body then has `writeError`. Also a result record that belongs to a different machine, or that has the UUID of a manual review. Also a review issue that is not in the latest guide of the target. |
| 413    | The file of an artifact is too large.                                                                                                                                                                                                                                                                                                                                  |
| 422    | The operation engine rejected a write, for example because its target does not exist. The body has `writeError`. Also a scheduled task run or a proposal action that failed; `error` is the reason.                                                                                                                                                                    |
| 500    | An internal error. The details are only in the server log.                                                                                                                                                                                                                                                                                                             |
| 502    | `github-token`: the server could not create a token at GitHub. The answer has only the status of GitHub.                                                                                                                                                                                                                                                               |
| 503    | The runner API is not available, for example while the server starts, or the database is busy. The server did nothing, so the request can be sent again.                                                                                                                                                                                                               |

The CLI shows the `error` text without changes.

The WebSocket server permits 120 seconds without network traffic for all requests of this API, because a large body or an action that waits for a different service needs more than the 10 seconds of Bun.

A successful response of more than about 16 KB is compressed with gzip, if the `Accept-Encoding` header of the request contains `gzip`. `fetch` sends this header and decompresses the response.

**Why this is not a remote function.** The web interface uses only SvelteKit remote functions. This API is an exception, because its client is a program with a host token, not a browser. The WebSocket server (`src/lib/server/ws_server.ts`) serves it on the same port as `/tim-runner`, so a runner machine needs only one URL and one token. A host token does not open other paths. Do not use this API from the web interface.

### Plan data

A host can get a copy of the plan data of the server with two actions. Each [refresh](#plan-data-on-a-remote-host) uses them. The two actions only read. To change plan data, see [Plan writes](#plan-writes). `src/tim/plan_server/api_schema.ts` has all fields of the requests and responses.

1. `plan-manifest` finds the changes. The host sends its tracked projects, each with the project version of its last complete refresh (`knownVersion`), or `null`.
2. `plan-snapshots` gets the plans that are new or have a different version, in groups of at most 100.

A host token gives read access to the plan data and the settings of **all** projects. There is no permission for each project, because all hosts belong to one user.

**Tracked projects.** An entry has a `projectUuid` or a `repositoryId`. The response has one result for each entry, in the same order:

| `status`    | Meaning                                                                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unchanged` | The project version is equal to `knownVersion`. The result has no settings and no plan list.                                                                                |
| `changed`   | The result has the new version and the **complete** lists of settings and plans. A setting or a plan that is not in the list is not on the server.                          |
| `missing`   | The server does not have the project: it was deleted or never existed. This is not an error, and the other entries get their normal results. The server creates no project. |

**Project metadata.** `projects` has the metadata of the projects and their location on this host. It contains each `created` project, also when it is archived (with `archivedAt`). It contains a discovered project only when the host tracks it (with `origin: 'discovered'`). An archived or discovered project that the host tracks gets a normal result.

**Versions.** The server calculates the versions for each request. It stores no change log.

- Compare versions only for equality. Do not read their content.
- The version of a plan changes when the plan, its follow-up items, its dependencies, its tags, or its artifacts change.
- The version of a project changes when its metadata, a setting, or the version of a plan changes. The location is not part of it.
- Store the plan version from the `plan-snapshots` response, not the version from the manifest. The plan can change between the two requests.

**Missing plans.** `missingPlanUuids` has the requested plans that the project does not have now, for example because a plan was deleted after the manifest. When the project was deleted, it has all requested plans. This is not an error. The next manifest gives the correct state.

**API version.** The host and the server must have the same `PLAN_API_VERSION`. The server checks `apiVersion` before the other fields. It refuses a different version with the status 400, and the message names the machine on which you must update tim. Increase the constant for each change of a request, a response, or a snapshot. The constant is also part of all versions, so each host then gets all its tracked plans again.

### Plan writes

`plan-write` applies one batch of [plan operations](plan-operations-guide.md) on the server, in one transaction. The write router sends it on a remote host (see [Remote Mode](plan-operations-guide.md#remote-mode)).

**A host token gives permission to change the plan data and the settings of all projects**, and the metadata of a project. A host cannot create or delete a project with this action. It can attach an artifact only after it uploaded the file (see [Artifact files](#artifact-files)). If not, the status is 422 and the complete batch changes nothing.

The body has the batch envelope and the apply options. The server validates the envelope with the operation engine, so an invalid envelope gives the status 422 and not 400. A project that the server does not have also gives 422, and not 404.

The response has the state after the write:

| Field              | Content                                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `results`          | The result of each operation, in the order of the batch.                                                         |
| `project`          | The project metadata.                                                                                            |
| `plans`            | Each plan that the write changed, and each plan that an operation names. The format is that of `plan-snapshots`. |
| `deletedPlanUuids` | Each plan that the write deleted, and each named plan that does not exist.                                       |
| `settings`         | Each setting that an operation names. A setting that does not exist has `deleted: true`.                         |

**Write errors.** When the operation engine refuses a write, the body also has a `writeError` object: `{ "ok": false, "error": "...", "writeError": { "kind": "...", ... } }`. `kind` is `conflict` (status 409), or `rejected` or `validation` (status 422). The other fields are those of the error class in `src/tim/sync/errors.ts`. The status 409 has other causes too, so find a conflict from `writeError` and not from the status. Nothing was saved.

**New attempts.** The client tries again after a connection error, a timeout, and the statuses 502, 503, and 504. All attempts together have a limit of about 30 seconds (5 minutes for `plan-write` and `reserve-plan-ids`), and one attempt has a limit of 10 seconds. Each attempt sends the same operation UUIDs, so the server applies the batch one time. The client does not try again after a conflict or a refusal.

**Limit of agent shell tools.** An agent shell tool with a timeout shorter than five minutes can stop a `tim` command while it still tries a plan write. The change is then not confirmed. The user or the agent must check the plan before a new try.

**Was the change saved?** After the statuses 500 and 503, and when the client could not connect, the server saved nothing. After a timeout, a lost connection, and the statuses 502 and 504, the server can have saved the change. This is also true for an answer with the status 200 that the client cannot read; the client does not try again then. The error message says that the change can have been saved. Check the plan on the server before you do the change again.

### Artifact files

A refresh copies the rows of artifacts, but not their files. A host transfers a file with one of these requests. They need the same host token as the actions.

| Request                               | Content                                                                                                                 |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `PUT /tim-runner/api/artifact/<uuid>` | The body is the file. The answer is `{ "ok": true }`.                                                                   |
| `GET /tim-runner/api/artifact/<uuid>` | The answer is the file, also for a soft-deleted artifact. Status 404 when the server does not have the row or the file. |

An upload has these headers:

| Header                     | Value                                                                                              |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| `X-Tim-Project-Uuid`       | The project of the plan.                                                                           |
| `X-Tim-Plan-Uuid`          | The plan. It must exist in the project, or the status is 404.                                      |
| `X-Tim-Artifact-Extension` | The extension of the artifact filename in lowercase, with `encodeURIComponent()`. It can be empty. |
| `X-Tim-Artifact-Size`      | The number of bytes. The maximum is 100 MB, or the status is 413.                                  |
| `X-Tim-Artifact-Sha256`    | The SHA-256 as 64 lowercase hexadecimal characters.                                                |

**Order of an add.** The host uploads the file, and then sends `plan_artifact.attach` with `plan-write`. The server accepts the attach only when it has a file of the same size at the path of the artifact. So an artifact row on the server always starts with a complete file. If the upload fails or the server refuses the attach, the host removes its local file, and no machine has a new row. A [managed machine](#delivery) then keeps a copy in its outbox and sends it later. If the answer to the attach is lost, the host also removes its local file, but the server can have the artifact (see "Was the change saved?" above). The next refresh then gets its row, and the host can download the file.

**Checks of an upload.** The server validates all values before it reads the body or makes a directory (see [Safe Path Handling](path-safety.md#ids-of-a-request-that-become-a-path)). It writes a temporary file, and renames it only when the size and the SHA-256 are correct. If not, the status is 400. Status 409 means that the artifact was permanently deleted, or that it exists with different content or in a different plan. A repeated upload with the same content succeeds.

**Download.** `ensureArtifactFile()` in `src/tim/artifacts/service.ts` downloads a file when a command must read it, and checks the size and the SHA-256. Later commands use the local file. It downloads the file again when it is missing or has a different size. A hard delete on the server removes the local file at the next refresh.

When a download fails, `tim pr upload-artifacts` stops, because a PR comment without some files is misleading. Reference artifacts, the evidence for a proof fix session, and `tim artifact show` give a warning, and the work continues without the file. Code that reads the file of an artifact must call `ensureArtifactFile()` first. The web interface does not do this, because it is not supported on a remote host.

**Time limits and new attempts.** One attempt has a limit of 10 minutes. The client tries again only when the server is not available or the connection stops, and it starts no new attempt later than about 30 seconds after the first one. The server closes a connection that sends no data for 120 seconds.

**Safety window.** The file of a new artifact is on the server before its row. The artifact purge thus keeps files without a row for one hour (`ORPHAN_SAFETY_WINDOW_MS`). A file whose attach failed stays until a later purge.

### Plan IDs and projects

`reserve-plan-ids` reserves from 1 to 1000 plan IDs of a project. `reservePlanIds()` in `src/tim/plan_server/project.ts` sends it when a database handle has a plan server.

- The range starts after the highest plan ID and the counter of the server. The request has no maximum ID of the host, because the copy of a host can be old.
- A `discovered` project becomes `created` and gets a name, because it now gets plans. Only the server promotes a project. The host gets the new origin and name with the response of the plan write.
- A project that the server does not have gives the status 404.
- The client tries again in the same way as for a plan write. After a lost answer, the server can reserve a second range. This only makes a gap in the IDs. When all attempts fail, the plan is not created. There is no local ID as a replacement.

**The project must be on the server.** Before a host creates a plan, `resolveProjectForPlanWrite()` looks for the project in the copy. If the copy does not have it, or if its first refresh is not complete, the function refreshes the copy one time. If the server does not have the project, the command stops. The error shows the two solutions: `tim project create --server` creates the project, and `tim project location add` connects the directory to a project that is already on the server.

**`tim init` and `tim workspace register`** do not contact the server when there is a plan server. They record the workspace with the project of the copy. If the copy does not have the project, they make a local `discovered` project. When the server gets a project with the same repository ID, or with this directory as its location, the next refresh connects the workspace to it.

### Result records

`result-write` stores the newest state of one result record. `record` has a `kind` (`job`, `review`, or `proof-run`), the UUID of the record, and its complete data. It has no integer ID of the host and no `pid`. The server inserts the record one time and then updates it, so a repeated request is harmless. See [Results of a remote host](database.md#results-of-a-remote-host) for the rules.

- **Jobs.** The server stores the host of the token with the job. When the job belongs to the server or to a different host, the status is 409, and nothing changes. An unknown project is not an error. The job then has no project.
- **Times.** `sentAt` is the clock of the host. The client sets it again for each attempt. The server moves each time of the record by the difference between its own clock and `sentAt`. Thus the times are correct when the clock of the host is wrong, and when the host sends the record hours later.
- **Reviews.** The record has the data of the review, and `content` with the guide text, the issues, and the files with their patches and contents. `content` is null until the review ended. The server stores it only one time, so a repeated request does not undo changes of the user.
- **Proof runs.** A later request changes only the result, and keeps the time of the run. The status is 404 when the server does not have the project, and 409 when the run belongs to a different plan. A plan that is not on the server is not an error, because the results of deleted plans also stay.
- **Refused reviews.** The status is 404 when the server does not have the project, or when the review has no PR and the server does not have its plan. A PR review with an unknown plan is stored without the plan. The server does not need to know the PR. The status is 409 for the UUID of a manual review.
- **Limits of a review.** One attempt can take 5 minutes, and an attempt that is in progress can continue after the 30 seconds of the normal write retry. When the record has more than 100 MB, the host sends the files with their patches but without their contents, and shows a warning. The guide then has no expandable context.

### Review guides of the server

The review guide commands of a remote host use two actions. See [Results of a remote host](#results-of-a-remote-host) for the commands.

**Target.** `target` is one of these: `prUrl` with an optional `projectUuid`, `projectUuid` with `planId`, or `projectUuid` with `branch`. The server finds the target in its own database, because a host can have no data of the PR. For a PR, the server ignores a project that it does not have.

- `review-list` finds one review. With the `selection` `guide`, this is the latest review with a guide text, also of the linked PRs or plans. With `complete`, it is the latest complete review of the PR itself, also without a guide text. `complete` is valid only with `prUrl`. `result.review` is null when there is no such review. This is not an error. The answer has all issues, also the notes and the resolved issues. It has no patches and no file contents.
- `review-issue-resolve` sets the state of one issue. `issueId` is the ID on the server, which the web interface also shows. With a `target`, the issue must be in the latest guide of the target. The check and the change are in one transaction. The request has the definite new state, so a repeated request is harmless. The client tries again in the same way as for a plan write.

`src/tim/review_guides/lookup.ts` has the lookup and the rules. The commands on a machine without a plan server use the same module, so the messages are the same.

### Scheduled tasks of a remote host

The server owns the [scheduled task](scheduled-tasks.md) tables. `tim scheduled-task` on a remote host uses the `scheduled-task-*` actions, and never its local tables. `src/tim/plan_server/scheduled_task_schema.ts` has the fields of the requests and responses, and `src/lib/server/runner_scheduled_task_api.ts` has the actions.

**A host token can thus also set a result command.** A [result command](scheduled-tasks.md#result-command) is a shell command that the server, or a runner host, runs.

- Each request names the project with its UUID. A scheduled task or a proposal of a different project gives 404.
- In `settings`, an omitted key does not change the value, and `null` removes it. The server has the same checks as for the web interface (400), and it uses its own Boardflow credentials.
- A run that cannot start now (an active run, no primary workspace, or an unavailable host) and a proposal that is not pending give 409. A start or an action that fails gives 422 with the reason.
- Each change gets **one attempt**, also after a lost answer, because add, run, and apply are not idempotent. The client then says that the server possibly did the change. `run` and `apply` wait up to 110 seconds.
- A change of proposals and a delete update the open inbox pages.

An older server answers these actions with "Unknown runner API action".

### Draft preparation from a remote host

The server owns `pr_draft_preparation` and controls the preparation. The steps can run on a runner host (see [Background work](#background-work)). At the end of an agent run, and with `tim pr prepare`, a host sends a `draft-preparation` request. It never writes the table.

The host does the steps in this order:

1. The PR links of the run are [already on the server](#pr-links-and-fix-items).
2. An agent run checks the plan status and the project setting in its copy, and finds the PR.
3. The host sends its [pending results](#results-of-a-remote-host), so that the server has the proof result. If a result stays pending, the host does not send the request. A result that the server refused does not stop the request.
4. The host sends the request.

The server refreshes each PR from GitHub, and adds all rows as one batch. The end time of the agent run is the time when the server gets the request. With `manual: false`, the server checks its own project setting and skips each PR that cannot be prepared. With `manual: true` (`tim pr prepare`), it ignores the setting and refuses such a PR with status 400. An unknown project or plan gives status 404. A GitHub error gives status 503, and no row is added. A repeated request adds no row. `hasServerLocation` is false when the server has no primary workspace for the project. For a runner with the `draft-review` capability, the answer also has `execution` (`hostName`, `ready`, and `reason`), which names the host of the next step (see [Background work](#background-work)). tim uses it to tell the user when the preparation waits.

A request is not saved for later. When it fails at the end of an agent run, the run stays successful, and tim shows a `tim pr prepare <url>` command for each PR. `tim pr prepare` stops with the error. The host waits up to 60 seconds for each attempt and 90 seconds in total. After a timeout, the server can already have the rows. A second request is safe.

A machine without a plan server sends no request. It adds the rows to its own database, and its web server does the preparation.

### PR links and fix items

The server owns `plan_pr` and `pr_fix_item`. The PR status tables stay as local caches of GitHub. A host uses three actions:

- `plan-pr-links` adds links with source `explicit` or `auto`, and removes only explicit links. Before the transaction, the server gets each PR that is not in its cache from GitHub. If GitHub is not available, the action returns 503 and changes no links. A repeated link request is harmless. The action sends a PR update event after it writes.
- `pr-state` starts with the requested PR URLs and plans, then adds their open stacks from the server cache. It does not contact GitHub. Each result has the plan UUIDs and link sources, and the fix items without a machine-local job ID.
- `pr-fix-items-write` stores the checked items. It finds the server job by UUID, or stores no job when that job has not arrived yet. If PR or thread data is missing, the server tries to refresh it. A refresh failure gives a warning in the server log, but does not discard the items.

The host sends link writes before it changes its local junction rows. `tim pr link` and `tim pr unlink` stop with an error when the write fails. When PR creation or stack splitting cannot write its links, the PRs remain on GitHub and tim warns with one `tim pr link <plan-id> <url>` command for each PR. `tim pr status` sends only explicit links missing from its local database, and only warns when this fails. These writes do not use the [list of pending results](#results-of-a-remote-host), because the server and other hosts can change the same data. Thus tim does not send a failed write later.

Before `tim pr status`, `tim pr fix`, `tim pr fix-ci`, `tim pr decide`, `tim pr rebase`, `tim pr review-guide`, `tim pr record-fix-items`, and `tim autoreview` reads links, decisions, or stack data, a host gets the server state with `refreshPrState()` in `src/tim/results/pr_state.ts`. A new PR command that reads this data must do the same. The host gets each PR that is not in its cache from GitHub, and then replaces the local links and fix items of each PR. If GitHub fails for a PR, tim warns and copies only its fix items. A link to a plan that is not in the host copy is skipped. If the server is not available, tim warns once and uses the local data. If the server refuses the request, the command stops.

**For the PRs that it copies, the host deletes links and fix items that the server does not have.** This includes data that the host recorded before it shared this data with the server, because that data is never sent. Run `tim pr link` again for a link that you still need.

`tim pr record-fix-items` validates items on the host, sends them to the server, and writes them locally only after the server confirms the write. If the write fails, the command says no items were recorded on the host and that the same command can be run again. After a timeout, the server can already have the items; a second run is safe. When two sessions record items for the same source, the last write wins. Link and fix item writes use up to 60 seconds per attempt and 90 seconds in total. Without a plan server, links and items use the local database as before.

## Plan data on a remote host

A machine with a complete [runner config](#configure-the-runner) (`serverUrl`, `hostId`, and `token`) is a **remote host**. There is no separate setting. `tim runner` does not have to run. On a remote host, the plan data in the local database is a **copy** of the data of the server:

- Each `tim` command first refreshes the copy. Then it reads the copy.
- Each plan write goes to the server. The command succeeds only after the server saved the change (see [Plan writes](#plan-writes)).

A host token gives read and write access to the plan data of **all** projects of the server.

**The first connection replaces the local plan data** of this machine with the data of the server. There is no backup, no question, and no merge. Local plans that are not on the server are deleted.

**Start of a command.** The `preAction` hook in `src/tim/tim.ts` calls `activatePlanServer()` in `src/tim/plan_server/activation.ts`. It reads the runner settings only from the global config and the environment, so a `runner` section in a repository config has no effect. If the settings are not valid, the command stops. The refresh waits at most 5 seconds for the list of changes, and does not try again. The download of the plans can take longer.

**Long commands.** While a command runs, tim refreshes the copy every 30 seconds. It also refreshes before important reads: in the [agent loop](agent-execution-loop.md#refresh-on-a-remote-host), before a plan file is saved at the end of a run, when `tim agent-multi` checks a plan, before each proof run and fix session, and before each request to the tim MCP server. Such a read calls `refreshBeforeRead()`.

**Without a server.**

| Situation at the start of a command                                                               | Result                                                                                   |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| The project of the current directory has a copy                                                   | One warning with the time of the last refresh. The command uses the copy. A write fails. |
| The first refresh of the project is not complete, or this machine never completed a refresh       | The command stops with an error that names the server.                                   |
| The project of the current directory is not in the copy, but the machine has a different project  | One warning. The command continues, for example a chat in a repository without plans.    |
| The server refuses the request, for example because of a revoked token or a different API version | The command stops with the message of the server.                                        |

A plan write tries for up to 5 minutes and then fails. The copy does not change. When the server stops during a command, tim gives one warning, and the command continues with the copy. The next warning comes only after a refresh succeeded and a later one failed. All warnings go to stderr, so that JSON output on stdout stays valid.

**Commands without a refresh.** Some commands do not use plan data or must be fast, for example `tim workspace list`, `tim slack enable`, and `tim runner configure`. They send no plan data request at their start and continue when the runner settings are not valid, but their writes still go to the server. The list is `COMMANDS_WITHOUT_REFRESH` in `src/tim/plan_server/activation.ts`. An entry also applies to all subcommands. `tim project create` and `tim project location add` are in the list, because they refresh the copy after their change.

**Tests only.** `TIM_LOAD_GLOBAL_CONFIG=0` turns off the global config, and thus also this mode. Do not use it on a remote host: plan writes then go only to the local database, and a later refresh can remove them.

**Refresh by hand.** Normally this is not necessary.

```bash
tim runner refresh          # get the changes
tim runner refresh --full   # get all plans again
```

`tim runner refresh` never changes the plan data of the server. It first sends the [results of this machine](#results-of-a-remote-host), and shows how many were sent, are pending, or were refused, with the error of each refused result. Then it shows what it changed in each project.

**Commands that run only on the server.** These commands stop with an error on a remote host. The commands that only read data are refused too, because the local tables are empty or old.

- `tim sync backfill-uuids`
- `tim project delete`
- `tim host`
- `tim shepherd-bot`
- `tim triage-bot`
- `tim correct`
- `tim boardflow-inbox` and `tim boardflow-kb`
- `tim slack map`, `tim slack unmap`, `tim slack list`, and `tim slack mark-closed-notified`
- `tim slack digest` and `tim slack digest update`
- `tim pr review-guide-comment`

These related commands work on a remote host. All of them except `tim slack test` use only project settings, so a change goes to the server. `tim slack test` uses no server data.

- `tim slack enable`, `tim slack disable`, and `tim slack test`
- `tim slack digest enable` and `tim slack digest disable`
- `tim pr review-guide-comment enable`, `disable`, and `status`

Except for the first two commands, `activatePlanServer()` refuses the command before it opens the database or sends a request. The lists are `COMMANDS_ONLY_ON_SERVER` and `COMMANDS_ALLOWED_ON_REMOTE_HOST` in `src/tim/plan_server/activation.ts`. An entry also applies to all subcommands. When the runner settings are not valid, a command in the first list stops with the error of the settings, because this machine can be a remote host.

See [Data Owners](database.md#data-owners) for the owner of each table.

**PR status.** On a remote host, `tim pr status` gets the state from GitHub and needs a GitHub token, also when `TIM_WEBHOOK_SERVER_URL` is set. It does not process webhook events, because this can start automatic actions, such as a review, a second time. The server processes the events.

On a remote host, `tim artifact purge` and `tim cleanup` remove only local artifact files, and an agent run starts no purge. The artifacts and their files stay on the server. The next command that must read such a file downloads it again.

**Tracked projects.** A refresh copies the plans and settings only of the projects that this machine uses:

- the project of the current directory,
- each project with a workspace on this machine,
- each project with a `ready` location on this host whose directory exists,
- each project that this machine copied before.

For the other server projects, it copies only the metadata, for example the name. For each `ready` location, it also adds a local workspace, so that directory projects and repositories without a remote find their project. If the directory is already a workspace of a different local project, the workspace moves to the project of the server.

**First refresh.** The project gets the UUID, the name, the plans, and the settings of the server.

**Later refreshes** get only the plans that are new or changed. A normal refresh does not find a local change when the server data did not change. Use `--full` to get all plans of the tracked projects again and remove such local changes.

**Data that stays local:** workspaces and their locks, the local paths of a project, the base commit and the base change ID of a plan, and review notes. A refresh does not change plan files in `.tim/plans`, and it does not download artifact files (see [Artifact files](#artifact-files)). When a refresh deletes a plan, the local records of that plan, for example its base commit and its reviews, are deleted too.

**Projects that are not on the server.** A refresh removes the plans, the settings, and the name of each local project that the server does not have, also of a project that was deleted on the server. The project row, its workspaces, and its other local records stay. To create the project on the server, use `tim project create --server`.

**Errors of `tim runner refresh`.** When the server is not available or refuses the first request, the command changes no local data. When a refresh stops after it stored a part of the data, the error says that the copy is not complete. Run the command again. It gets only the plans that are not stored yet. After a stopped `--full` refresh, use `--full` again. This gets all plans again, but a normal refresh can miss the local changes that the first command did not replace yet.

Two processes can write the copy at the same time. When a different process stores data of a project during a refresh, the refresh of that project starts again, at most three times. Then it merges the data without deletions, and the output says that the copy is not complete. The command does not fail in this case. The next refresh completes the work. See [Plan Data Copy](database.md#plan-data-copy).

## Results of a remote host

The jobs, the review guides, and the proof results of a [remote host](#plan-data-on-a-remote-host) also show on the server. The host writes a result to its own database first, and then sends it. The table `pending_result` names each result that the server does not have in its newest state.

**Send times.** `sendPendingResults()` in `src/tim/results/send.ts` sends all pending results of the machine, also those of earlier commands. `sendResultsInBackground()` does the same, but makes only one attempt, and nothing waits for it.

| Time                                                                      | Send                                                                                                            |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| After a job or a review guide starts, and after the data of a job changes | In the background                                                                                               |
| When a recorded command or a review guide ends, before its session closes | The command waits, and tries for about 30 seconds. An attempt that sends a review can take longer               |
| At the start of each command that refreshes the plan data                 | In the background, after a successful refresh. A short command waits at most 2 seconds at its end for this send |
| With each refresh during a command (every 30 seconds)                     | In the background                                                                                               |
| While `tim runner` runs: at each connection, and every 30 seconds         | In the background, after the check for dead jobs                                                                |
| `tim runner refresh`                                                      | The command waits for one attempt                                                                               |

**When the server is not available,** the results stay on the host. At the end of a recorded command or a review guide, tim shows a warning. The exit code of the command does not change. A later send sends the results. This applies only to results: plan edits, [PR links, and fix items](#pr-links-and-fix-items) have no offline queue. For managed machines, see [Delivery](#delivery).

**Proof runs.** tim queues each change of a proof result, and sends it at the times in the table and before each read of the proof state. A new proof result does not start a send. Runs from before tim had this function are not sent, unless a fix loop changes their result later. Only the web interface writes manual checks, and a host never sends them. The evidence files are not result records and are not queued. A [managed machine](#delivery) keeps files that it could not upload. See [Proof Generation](proof-generation.md#on-a-remote-host).

**Proof state.** The server owns the proof runs and the manual checks. Before a command on the host uses them, `refreshProofState()` in `src/tim/results/proof_state.ts` sends the pending proof runs with one attempt, and then gets the newest run, the times of all runs, and the manual checks. It stores them in the local database, and they do not become pending. The times of the server replace the times of the host, so a wrong clock on the host does not change which sent run is the newest. A run that is still pending keeps its local content and time. When the server is not available or refuses the request, tim warns and uses the local rows. See [Proof Generation](proof-generation.md#on-a-remote-host) for the effect on the proof commands.

**Review guides.** `tim pr review-guide` and `tim review-guide generate` show on the server as `in_progress` at their start, and completely at their end. A failed run shows its error. After the end, the server owns the review: resolve and edit its issues there. Reviews from before tim had this function are not sent. A killed command leaves its review as `in_progress` on both machines. For a plan review, the web interface of the server then refuses to start a new guide for this plan (see [Plan Review Guides](web-interface.md#plan-review-guides-on-the-plan-detail-page)). Nothing clears this state automatically. Run `tim review-guide generate` in a terminal instead. The web interface has no live updates for reviews.

**Commands for review guides.** On a remote host, `tim review-guide list-issues`, `resolve-issue`, and `diffview`, and `tim pr review-guide materialize` use the review guides of the server. Thus they also find a guide that was made on the server or on a different host.

- The commands show and accept the review IDs and issue IDs of the server. The web interface shows the same IDs. The IDs in the local database are different, and the commands never use them.
- Each command first sends the pending review guides of the host, so that a new guide is included. If a guide stays pending or is refused, the command shows a warning and continues with the guides of the server.
- When the server is not available, the commands stop with an error. They do not use the local rows. The host stores no copy of the answer.
- A plan ID or a branch needs a project that is on the server. A PR URL works without it.
- The links between plans and PRs also come from the server. A link that only the host has is not used, so a plan ID can miss the guide of such a PR. Use the PR URL then.
- An open page of the web interface shows a resolved issue only after a reload.

`tim review` and the review of the agent loop are not result records. Their issues are plan data, which goes to the server directly.

**When the server refuses a result,** tim stores the error in `pending_result.last_error` and shows one warning for each result in each process. It continues with the next result, and tries the refused one again at the next send.

**Killed commands.** A killed process cannot record the end of its job. `tim runner` looks for such jobs in the local database at each connection and every 30 seconds. It marks them as `failed` and sends them. A job from before the machine became a remote host, or from before tim had this function, becomes `failed` only on the host and is never sent. If `tim runner` does not run, the job stays `running` on the server until a later start of the runner. The jobs of an offline host also stay `running`. There is no time limit, until the host is removed (see "Removed hosts" below).

A machine that is not a remote host sends nothing and has no pending results.

**Activity tab.** The **Activity** tab shows the host of each remote job, and its workspace path on that host. When the host of a running job is not connected, the job stays "Running" with a note that the host is offline and that the status is from the last contact. A host is connected only while `tim runner` runs. A command can also send its result without it, so an offline host does not mean that the job stopped. The page has no live updates. Load it again to see changes.

**Shepherd bot.** When the server gets the end of a job for the first time, it adds a `session_ended` trigger for the [shepherd bot](database.md#pr-shepherd-bot), with the same rules as for a local job. A repeated request adds no trigger. The remote host does not add a trigger to its own database.

**Removed hosts.** When you remove a host, its running jobs become `failed`, because no process can report their end. The host name of its jobs then shows as the host ID. This also applies to the automatic removal of [ephemeral hosts](#ephemeral-hosts). Only a connection of `tim runner` counts as contact there, so a job on an ephemeral host without `tim runner` can become `failed` while it still runs.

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

The web server and the runner use the same session launcher. A session and its workspace setup commands inherit `PATH` from the process that launches them on that host. A workspace `.env` file or a setup command's environment settings can override that value.

launchd and systemd do not read your shell startup files. Set the service's `PATH` to include the directories for `tim`, `git`, `jj`, and the tools your projects use. If workspace setup cannot find `pnpm`, run `command -v pnpm` in a terminal on the runner host. Add the directory from that output to the service's `PATH` and restart the service. If `pnpm` uses Node.js, also add the directory for `node`.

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

#### Update a runner that runs from a checkout

When the service runs `dist/tim` of a checkout, update the checkout, then run `scripts/update-local-runner.sh` from it. The script installs the dependencies, builds tim, restarts the service, and waits until the runner connects to the server. It does not fetch or move the checkout. It stops before the build when the service is not loaded, or when the service runs a different executable.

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

- Protocol (messages, close codes, version, `RELAYED_SESSION_COMMAND_TYPES`): `src/tim/runner/protocol.ts`
- Runner client: `src/tim/runner/client.ts` (`RUNNER_FATAL_EXIT_CODE`, `sendRelayMessage()`)
- Runner session relay: `src/tim/runner/session_relay.ts`
- Session discovery (shared by the server and the runner, with a sink interface): `src/tim/session_server/discovery.ts`. The server adapter to `SessionManager` is `src/lib/server/session_discovery.ts`.
- Server session relay (`RemoteSessionRelay`, `remoteConnectionId()`, `requestImage()`): `src/lib/server/remote_sessions.ts`
- Session status helpers for the web interface (`isSessionRunning()`, `isSessionDismissable()`): `src/lib/utils/session_status.ts`
- Report: `src/tim/runner/report.ts`
- Runner config and helpers: `src/tim/runner/config.ts`; results of `tim runner check`: `src/tim/runner/check_status.ts`
- Commands: `src/tim/commands/runner.ts`, `src/tim/commands/host.ts`
- Server hub: `src/lib/server/runner_hub.ts`; WebSocket path: `src/lib/server/ws_server.ts`
- Host table: `src/tim/db/host.ts` (see [Hosts](database.md#hosts))
- Managed machines: `src/tim/db/managed_machine.ts` (registry); `src/lib/server/ephemeral/` (Sprites 2 adapter and client, and `credentials.ts`, which reads credential references)
- Launch queue of managed machines, in `src/lib/server/ephemeral/`: `launch_queue.ts` (`ManagedLaunchQueue`, the worker interface), `launch_eligibility.ts`, and `clone_refusal.ts` (project checks, shared with the preparation)
- Delivery of managed launches: `src/tim/runner/launch_delivery.ts` (check and retry on the machine), `launch_records.ts` and `managed_machine_mode.ts` in the same directory, `src/tim/workspace/publication_check.ts`, `src/tim/results/outbox.ts`, and `recordManagedDelivery()` in `src/tim/db/managed_machine.ts`
- Reuse, sleep, recovery, and deletion of managed machines: `src/lib/server/ephemeral/machine_lifecycle.ts` (`MachineLifecycle`)
- Status and commands of managed launches in the web interface: `src/lib/server/managed_status.ts`, `src/lib/remote/managed_launches.remote.ts`, `src/lib/types/managed.ts`
- Managed project chats and plan actions, in the same directory: `managed_launch_service.ts` (`ManagedLaunchService`: sessions, exits, delivery requests, and the periodic check), `managed_launch_worker.ts` (preparation and dispatch), and `plan_base_branch.ts`; the checks of a request: `launchChat()` in `src/lib/server/chat_launch.ts` and `launchAction()` in `src/lib/server/action_launch.ts`; eligibility of plans: `src/lib/server/plan_eligibility.ts`; reserved hosts: `requireUnmanagedHost()` in `src/lib/server/launch_host.ts`
- Runner build and installation: `src/common/cli_build.ts` (build settings and source revision, shared with `build.ts` and `vite.config.ts`), `src/lib/server/ephemeral/runner_build.ts` (revision of the server, compilation, and cache), `runner_install.ts` in the same directory, and `src/tim/build_info.ts` (embedded values)
- Enrollment of managed machines, in `src/lib/server/ephemeral/`: `tailscale.ts` (API client), `tailnet_join.ts` (membership of the machine), `runner_enrollment.ts` (`enrollRunner()`, `retireRunner()`), `guest_command.ts` (guest errors without secrets); `waitForLiveHost()` in `src/lib/server/runner_hub.ts`
- GitHub access of managed machines: `getProjectRepositoryToken()` in `src/common/github/app_auth.ts`, `src/lib/server/runner_github_api.ts` (server); `src/tim/runner/managed_github.ts` (token provider of the machine), `src/common/github/token_provider.ts` and `credentials.ts` (provider registry and presence check), `src/tim/runner/github_setup.ts` (machine setup), `src/tim/commands/runner_github.ts` (commands); tests with a local GitHub in `src/lib/test-utils/fake_github.ts`
- Preparation of managed machines: `project_prepare.ts` (`prepareManagedMachine()`, the entry point), `tool_install.ts`, and `agent_credentials.ts` in `src/lib/server/ephemeral/` (server); `src/tim/runner/project_prepare.ts` (checkout, workspace, and setup script) and `src/tim/runner/managed_session_env.ts` (variables and permissions of sessions) (machine)
- Hosts page: `src/routes/projects/[projectId]/settings/hosts/`, `src/lib/remote/hosts.remote.ts`; add, new token, revoke, and remove, shared with the tools of the overseer: `src/lib/server/host_admin.ts`
- Plan and PR actions: `src/lib/server/action_launch.ts`, `start_launch.ts`, `launch_lock.ts`; host settings: `src/tim/launch/action_config.ts`; automatic plan execution: `src/lib/server/auto_run.ts`; draft preparation: `src/lib/server/draft_preparation.ts`, `draft_step_host.ts`, `draft_review_result.ts`, and `src/tim/commands/pr_draft_review.ts`
- Launch spec, argv, and cwd resolution (shared by the server and the runner): `src/tim/launch/launch_request.ts`; detached process start: `src/tim/launch/spawn_process.ts`; directory listing: `src/tim/launch/list_directories.ts`
- Runner launch handler (dedup): `src/tim/runner/launch_handler.ts`
- Scheduled task runs: `src/tim/runner/scheduled_task_runs.ts` and `scheduled_task_run_files.ts` (runner), `handleScheduledTaskAgentRunCommand()` in `src/tim/commands/scheduled_task_run.ts` (the process of the run), `src/lib/server/scheduled_task_remote_runs.ts` (server)
- Result commands: `src/tim/runner/result_command_handler.ts` (runner), `src/lib/server/scheduled_task_remote_command.ts` and `remote_result_command.ts` (server)
- Project setup: `src/lib/server/project_host_setup.ts` (server), `src/tim/runner/setup_handler.ts` (runner), `src/lib/remote/project_hosts.remote.ts` (remote functions); project create on a host: `src/lib/server/project_host_create.ts`; clone helpers that the runner shares with project create: `src/tim/projects/clone_repository.ts`; directory check and clone on a host: `src/tim/projects/host_directory.ts`; source rules: `src/tim/projects/source_facts.ts`
- Runner HTTP API: `src/lib/server/runner_api.ts` (server), `src/tim/runner/server_api.ts` (client), `src/tim/runner/server_api_schema.ts` (requests and answers); commands: `src/tim/commands/project_runner.ts`
- Plan data of the runner HTTP API: `src/lib/server/runner_plan_api.ts` (server), `src/tim/plan_server/api_schema.ts` (requests and responses, `PLAN_API_VERSION`), `src/tim/plan_server/client.ts` (client); refresh of the local copy: `src/tim/plan_server/refresh.ts`, `src/tim/db/plan_copy.ts`; writes to the server: `src/tim/plan_server/write.ts`; project lookup and plan IDs for new plans: `src/tim/plan_server/project.ts`; the plan server of a database handle: `src/tim/plan_server/mode.ts`; command start, background refresh, and `refreshBeforeRead()`: `src/tim/plan_server/activation.ts`
- Results of a remote host: `src/tim/results/pending.ts` (the list), `src/tim/results/send.ts` (the send), `src/tim/results/proof_state.ts` (the proof state of the server), `src/lib/server/runner_result_api.ts` (server), `storeRemoteJob()` in `src/tim/db/job.ts`, `src/tim/results/review_record.ts` (the record of a review); review guides of the server: `src/tim/review_guides/lookup.ts` (lookup and rules, for the server and the commands), `src/tim/review_guides/source.ts` (server or local data for the commands)
- PR links and fix items: `src/tim/results/pr_state.ts` (host), `src/lib/server/runner_pr_api.ts` (server)
- Artifact files of the runner HTTP API: `src/lib/server/runner_artifact_api.ts` (server), `uploadArtifact()` and `downloadArtifact()` in `src/tim/plan_server/client.ts` (client), `src/tim/artifacts/service.ts` (upload before an attach, `ensureArtifactFile()`), `src/tim/artifacts/storage.ts`
- Server launch service (`launchChat()`, `listHostDirectories()`): `src/lib/server/chat_launch.ts`; pending remote requests: `src/lib/server/remote_launch.ts` and `host_requests.ts`; host availability for the New Chat dialog: `src/lib/server/chat_launch_hosts.ts`
- New Chat remote functions: `src/lib/remote/chat_launch.remote.ts`
