# Slack Integration

This document describes tim's Slack integration: workspace configuration, per-repo opt-in settings, GitHub-to-Slack user mappings, the `tim slack` CLI, the web-server notifier that sends debounced review-request channel messages, [review reactions](#review-reactions) on those messages, and the [daily PR digest](#daily-pr-digest) of stuck PRs.

## Status and Scope

Slack review-request notifications provide:

- machine-local Slack workspace configuration
- a workspace-scoped user mapping store
- per-repo Slack settings managed by CLI
- an outbound Slack `chat.postMessage` client for review-request messages
- a web-server notifier that batches pending individual review requests and posts one Slack channel message per PR
- emoji [review reactions](#review-reactions) added to the latest review-request message when a review is submitted
- a once-per-day [daily PR digest](#daily-pr-digest) of approved-but-unmerged and awaiting-review PRs, per digest-enabled repo

## Workspace Configuration

Slack workspaces are named in global tim config:

```yaml
slack:
  workspaces:
    work:
      token: '${SLACK_WORK_TOKEN}'
      reviewNotifier:
        enabled: true
    personal: { token: '${SLACK_PERSONAL_TOKEN}' }
```

The `slack` block is machine-local: tim strips it from repo and local config and restores it only from the global config. Put workspace tokens in `~/.config/tim/config.yml`; do not put them in `.tim/config/tim.yml` or `tim.local.yml`.

Each workspace has:

- `token` - the Slack bot token, either literal or containing `${ENV_VAR}` placeholders
- `reviewNotifier.enabled` (optional) - set to `true` to opt this workspace into event-driven review-request messages. Missing or `false` disables review-request messages for repos targeting this workspace.
- `dailyDigest` (optional) - schedule for the [daily PR digest](#daily-pr-digest):
  - `enabled` - set to `true` to opt this workspace into daily digest runs. Missing or `false` disables daily digests for repos targeting this workspace.
  - `time` - `HH:MM` 24-hour local time the digest fires (default `00:00`); rejected at load if not `HH:MM`
  - `timezone` - IANA time zone the `time` is interpreted in (default: the server's local zone); rejected at load if not a valid IANA zone
  - `staleAfterHours` - legacy setting retained for compatibility; awaiting-review digest entries no longer use a minimum wait threshold
  - `weekdays` - local weekdays when the scheduled digest may fire, using lowercase names (`monday` through `sunday`); defaults to Monday through Friday
  - `reviewGroups` (optional) - prioritized grouping for the "Awaiting review" section. An ordered list of `{ name, label }` entries: PRs carrying the matching GitHub `label` are listed under a `*Awaiting review — {name} ({label})*` section, in the order the groups are configured. A PR matching more than one configured label is placed only in the highest-priority (earliest) group. PRs matching no configured label fall into a trailing default group (rendered without a label suffix). Empty groups are omitted. When `reviewGroups` is absent, the section renders as a single ungrouped `*Awaiting review*` block (unchanged behavior).
  - `defaultGroupName` (optional) - title for the trailing default group when `reviewGroups` is set (default `Regular Priority`)

```yaml
slack:
  workspaces:
    work:
      token: '${SLACK_WORK_TOKEN}'
      reviewNotifier:
        enabled: true
      dailyDigest:
        enabled: true
        time: '09:00'
        timezone: 'America/New_York'
        weekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday']
        reviewGroups:
          - { name: 'ASAP', label: 'review-p-0' }
          - { name: 'High Priority', label: 'review-p-1' }
        defaultGroupName: 'Regular Priority'
```

Token placeholders are expanded from `process.env` at read time. tim fails loudly if a referenced workspace does not exist, if its token is missing or empty, if a referenced environment variable is unset or empty, or if the expanded token is empty. Review-request messages are opt-in per workspace through `reviewNotifier.enabled: true`; daily digests are opt-in per workspace through `dailyDigest.enabled: true`, with the `dailyDigest` schedule also per workspace (so different workspaces can fire at their own local time). Whether a given repo participates is the per-repo `dailyDigest` opt-in below.

## Slack App Setup

Create or configure a Slack app for each workspace that should receive review-request messages.

1. Give the bot token `chat:write`. Daily digest pin/unpin behavior also needs `pins:write`; digest posts still send if pinning fails, but tim logs a warning. [Review reactions](#review-reactions) need `reactions:write`; reactions are best-effort and missing scope only produces warnings. [Message reuse](#message-reuse) for the daily digest needs `channels:history` for public channels and `groups:history` for private channels; without it, tim logs a warning and posts a new digest each day. After you add a scope, reinstall the app in the workspace.
2. Store the token in an environment variable, such as `SLACK_WORK_TOKEN`.
3. Add the workspace entry to `~/.config/tim/config.yml`.
4. Invite the bot to each channel that a repo will use.

Example shell setup:

```bash
export SLACK_WORK_TOKEN="xoxb-..."
```

Example global config:

```yaml
slack:
  workspaces:
    work:
      token: '${SLACK_WORK_TOKEN}'
      reviewNotifier:
        enabled: true
```

## Per-Repo Settings

Repos opt in through a `project_setting` row named `slack`, with this shape:

```json
{
  "enabled": true,
  "workspace": "work",
  "channel": "#code-reviews",
  "dailyDigest": true
}
```

These settings are written by the `tim slack` CLI and stored in the local database, not in committed config. One repo targets one workspace and one channel. Repos without an enabled Slack setting do not send review-request notifications, and repos targeting a workspace without `reviewNotifier.enabled: true` are skipped. `dailyDigest` is a separate repo opt-in (default off) for the [daily PR digest](#daily-pr-digest); digest posts also require the target workspace to have `dailyDigest.enabled: true`.

The `enable`, `disable`, and `list` commands resolve the current GitHub repository from the working directory and look up the matching tim project. Run them from a checkout that tim already knows as a project.

## User Mappings

GitHub-to-Slack mappings are keyed by `(workspace, github_login)` because Slack user IDs are scoped to a workspace. A mapping can be reused by every repo that targets that Slack workspace.

Mapped reviewers render as real Slack mentions, such as `<@U123456789>`. Unmapped reviewers are still included by GitHub login in a code span, such as `` `octocat` ``, without pinging anyone.

The optional display name is for operator readability in `tim slack list`. Re-mapping without `--display` preserves an existing display value.

## CLI Reference

All commands validate that any supplied workspace name exists in `slack.workspaces`.

On a [remote host](runner.md#plan-data-on-a-remote-host), only `enable`, `disable`, `test`, `digest enable`, and `digest disable` work. Run the other commands on the server.

### Enable a Repo

```bash
tim slack enable --workspace <name> --channel <#channel>
```

Enables Slack review notifications for the current repo's tim project. The command stores `{ enabled: true, workspace, channel }` in the repo's `slack` project setting.

Example:

```bash
tim slack enable --workspace work --channel "#code-reviews"
```

### Disable a Repo

```bash
tim slack disable
```

Disables Slack review notifications for the current repo's tim project. The previous workspace and channel are preserved in the stored setting so `tim slack list` can still show the last configured target.

### Send a Test Message

```bash
tim slack test --workspace <name> --channel <#channel> [--message <text>]
```

Sends a simple test message through the selected workspace's bot token. This validates token resolution, Slack API access, and bot membership in the target channel without requiring the current repo to be enabled for Slack notifications.

Example:

```bash
tim slack test --workspace work --channel "#code-reviews"
tim slack test --workspace work --channel "#code-reviews" --message "Review notifications are connected."
```

### Mark Closed PR Requests Notified

```bash
tim slack mark-closed-notified [--dry-run]
```

Marks pending review-request notification rows for cached closed or merged PRs as already notified. This is useful after first enabling Slack notifications in a workspace that already has historical PR review-request rows.

Use `--dry-run` first to see how many rows would be changed:

```bash
tim slack mark-closed-notified --dry-run
tim slack mark-closed-notified
```

### Map a User

```bash
tim slack map <github-login> <slack-user-id> --workspace <name> [--display <name>]
```

Creates or updates a GitHub-to-Slack mapping in the selected workspace.

Example:

```bash
tim slack map octocat U123456789 --workspace work --display "Octo Cat"
```

### Unmap a User

```bash
tim slack unmap <github-login> --workspace <name>
```

Removes a mapping from the selected workspace. If the mapping does not exist, tim reports that no mapping was found.

### List Settings and Mappings

```bash
tim slack list [--workspace <name>]
```

Shows the current repo's Slack project setting and lists user mappings. With `--workspace`, the mapping table is filtered to that workspace. The repo's `dailyDigest` status (enabled/disabled) is shown alongside the Slack setting.

### Enable / Disable the Daily Digest

```bash
tim slack digest enable
tim slack digest disable
```

Toggles the [daily PR digest](#daily-pr-digest) for the current repo. `enable` requires Slack to already be enabled for the repo (a workspace and channel must be set) and errors clearly otherwise. The digest posts to the same channel as review-request notifications when the target workspace also has `dailyDigest.enabled: true`.

### Run the Daily Digest Now

```bash
tim slack digest [--dry-run]
```

Runs the daily digest immediately for every workspace with `dailyDigest.enabled: true` and digest-enabled repos. `--dry-run` computes and prints the digest sections for each repo without posting to Slack (and without requiring a usable Slack token), so you can preview what the scheduled run would send. Without `--dry-run`, it posts to Slack just like the scheduled run. Manual runs ignore the configured `weekdays`; weekdays only constrain the web server's scheduled timer.

### Update the Latest Daily Digest

```bash
tim slack digest update [--dry-run] [--pin] [--refresh] [--refresh-concurrency <count>]
```

Posts or updates the current repo's daily digest message with the same rule as the scheduled run. If a digest message is stored for today (in the workspace `timezone`), the command updates it in place. If not, the command updates the previous digest message when it is still the latest message in the channel (see [Message reuse](#message-reuse)). Otherwise, the command posts a new message, pins it, and unpins the latest previous digest message for the same repo/channel. An empty digest is not posted as a new message, but it can replace today's existing message. `--pin` also pins an updated message for today and unpins the latest previous digest message. `--dry-run` prints the lookup key (`workspace`, configured channel, repo, and digest date), reports whether today's Slack message was found, and prints the current computed digest without calling Slack. Thus, a dry run cannot tell whether a previous message would be reused.
`--refresh` fetches current status and digest history from GitHub for all cached open PRs in the repo before computing the digest. Without `--refresh`, the command uses the cached PR data. It refreshes two PRs at once by default; use `--refresh-concurrency <count>` with `--refresh` to choose a different number. It also works with `--dry-run`; the preview does not call Slack, but the GitHub refresh updates the local database. If any PR refresh fails, the update stops before calling Slack.
For a PR that is still a draft, the refresh saves its current status and skips review threads and digest timeline queries.
The command prints each PR when its refresh starts and completes, then prints a completion count.

## Posted Message Shape

The notifier posts one Slack channel message per PR once the debounce window has elapsed. The outbound client builds one Slack Block Kit section for that review-request message. The message includes:

- a linked PR title pointing at `linear.review/{owner}/{repo}/pull/{number}`
- the PR author
- cached PR size when available (`files changed` and `+/-` counts)
- requested reviewers, with mapped reviewers as Slack mentions and unmapped reviewers as GitHub logins; mixed or repeated batches are annotated as `new` or `re-request`

The fallback text also includes the PR title, author, cached PR size when available, and reviewer GitHub logins. Slack API failures are logged and returned to the caller as `{ ok: false, error }`; token misconfiguration throws so the caller can fail loudly.

## Notifier Behavior

The notifier runs inside the SvelteKit web server, next to the GitHub webhook poller. It starts from `src/hooks.server.ts` when webhook polling is active and at least one Slack workspace has `reviewNotifier.enabled: true`. It is kicked after webhook ingestion reports PR updates through the poller's `onPrUpdated` callback, and it also runs on a low-frequency internal interval of about 15 seconds so a PR can send after its debounce window even if no later webhook arrives.

On each tick, the notifier reads pending review requests from `pr_review_request` joined to `pr_status`, using `removed_at IS NULL AND notified_at IS NULL` and `pr_status.state = 'open'`. It groups rows by PR, resolves the PR repo to a tim project, reads that project's `slack` setting, and skips repos that are not enabled or target a workspace without review-notifier opt-in. If an enabled repo references an undefined workspace or a workspace with no usable token, the notifier logs a loud error and leaves those rows pending.

Debounce is fixed at 30 seconds per PR. A PR is eligible only after `now - max(requested_at)` across its pending reviewers is at least 30 seconds. Because the notifier re-queries pending rows each tick, reviewers added within the window join the same message.

Mapped reviewers are sent as Slack user mentions like `<@U123456789>`. Unmapped reviewers are still included by GitHub login without a ping. Reviewer rows are marked `new` when their current pending request is the first stored request for that reviewer on the PR, and `re-request` when the reviewer had already been requested before. If every reviewer in a notification is a re-request, the message title is `Review Re-Requested`; mixed batches keep `Review Requested` and distinguish each reviewer on the reviewers line. All-new batches omit the `new` annotation. Team review requests are out of scope for v1; the webhook ingest path only inserts individual `requested_reviewer` logins into `pr_review_request`.

Notification state is durable in the database. After Slack confirms a successful post, the notifier sets `notified_at` for exactly the rows included in the message. If posting fails, `notified_at` stays null and the rows are retried on a later tick. This is at-least-once delivery: a crash between Slack success and the DB update can duplicate a message, but the normal retry path avoids silently dropping notifications.

Marking is guarded by a per-row `request_version`. The notifier records each pending row's version when it reads the batch, and marks `notified_at` only where the version still matches. If a reviewer is removed and re-requested while a Slack send is in flight, the re-request bumps `request_version` (and resets `notified_at` to null), so the stale mark does not apply and the fresh request is picked up on a later tick. A reviewer re-requested after a prior notification is therefore notified again, since the re-request clears `notified_at`.

When Slack is first enabled for a repo that already has outstanding unremoved review requests, those historical pending rows still have `notified_at` set to null. The notifier will post them once after the debounce window passes unless the machine-local global config sets `githubWebhooks.ignoreSideEffectsBefore` to a later ISO timestamp. With that cutoff set, pending review-request rows whose `requested_at` is before the cutoff are marked notified without posting to Slack.

If those historical rows include closed or merged PRs, run `tim slack mark-closed-notified` to suppress them.

## Review Reactions

After the notifier posts a review-request message, tim records the message's Slack channel ID and timestamp in `slack_review_request_message`, keyed by PR. Only the latest message per PR is tracked: a later post for the same PR (such as a re-request) replaces the stored coordinates, so reactions always land on the newest message. Tracked rows older than two weeks are pruned on each notifier tick (and ignored by the reaction path even if the notifier is not running).

When webhook ingestion sees a `pull_request_review` "submitted" event for a PR with a tracked message, tim adds an emoji reaction to that message:

- `:white_check_mark:` (✅) for an approved review
- `:speech_balloon:` (💬) for a commented review
- `:arrows_counterclockwise:` (🔄) for a changes-requested review

Reviews from bot accounts do not trigger reactions: authors whose webhook payload account type is `Bot` (or whose login ends in `[bot]`) are skipped. If the payload does not include the author's account type, tim falls back to reacting only for reviewers that have a Slack user mapping in the message's workspace.

Reactions are best-effort and event-driven: a failed `reactions.add` call is logged and not retried, a duplicate delivery is harmless (`already_reacted` is treated as success), and reviews submitted on PRs with no tracked message (for example, posted before this feature was enabled or pruned after two weeks) are ignored. The `githubWebhooks.ignoreSideEffectsBefore` cutoff also applies, so enabling webhooks against a backlog does not replay reactions for historical reviews.

## Daily PR Digest

Separate from the event-driven review-request notifier, tim can post a once-per-day digest of PRs that are stuck. It requires both workspace opt-in (`dailyDigest.enabled: true`) and per-repo opt-in (`tim slack digest enable`), then posts one message per digest-enabled repo to that repo's configured channel. The Slack `channel` and `ts` returned by `chat.postMessage` are stored per workspace, channel, repo, and local digest date so refreshes can update the latest stored message in place. When a new daily digest post is created, tim pins the new post and unpins the latest previous digest post for that repo/channel; updates keep the existing pin unless `--pin` is requested.

The digest has four PR sections:

- **Approved, not yet merged** - open, non-draft PRs whose review decision is `APPROVED` and that have at least one stored approval from a non-bot reviewer (`[bot]`-suffixed logins and `Copilot` do not count). The approval time is the latest non-bot approval. Entries include cached PR size when available (`files changed` and `+/-` counts) and how long ago the latest known approval was submitted when local review data has that timestamp.
- **Awaiting review** - open, non-draft PRs that are not already approved and have an assigned individual human reviewer who has not reviewed since being requested. Bot review requests (`[bot]` logins and `Copilot`) are ignored. Each entry lists cached PR size when available, the waiting reviewer(s), and how long they've waited. PR entry links point at `linear.review/{owner}/{repo}/pull/{number}`. The footer includes both the GitHub "View all PRs awaiting your review" search link and a Linear reviews link. When `dailyDigest.reviewGroups` is configured (see [config](#config)), this section is split into prioritized `*Awaiting review — {name} ({label})*` subsections by PR label, with unmatched PRs in a trailing default group.
- **Awaiting Review Response > 24 hours** - open, non-draft PRs where the latest review from a non-bot reviewer (other than the PR author, excluding `DISMISSED` reviews) was submitted more than 24 hours ago, and every active review request predates that review. These are PRs waiting on the _author_ to respond rather than on a reviewer, and are excluded from the approved and awaiting-review sections. Bots are identified by the conventional `name[bot]` login suffix. Each entry lists cached PR size when available, the reviewer who last reviewed, what they did (requested changes / commented / approved), and how long ago.
- **Other PRs ready for review for > 3 days** - open, non-draft PRs with a recorded `ready_at` timestamp older than three days and at least one active review request for a human (not a bot or Copilot) that were not already shown in the approved, awaiting-review, or awaiting-review-response sections. Each entry lists cached PR size when available, how long the PR has been ready, and the time since the previous non-dismissed review, or notes that there has been no previous review.

If all sections are empty for a repo or channel, no new message is sent. If a stored digest message already exists, update runs can still replace it with an empty digest so merged or otherwise-cleared PRs disappear from the Slack post.

What counts as "stale":

- The clock starts at `pr_review_request.requested_at` (reset when a reviewer is re-requested).
- There is no minimum wait threshold for the digest; pending review requests are included immediately.
- **Any** submitted review (`APPROVED`, `CHANGES_REQUESTED`, or `COMMENTED`) by that reviewer after the request clears the nudge — the goal is to surface genuinely-silent reviewers. A `DISMISSED` review does not clear it, since a dismissed review means the PR needs attention again.
- Team review requests are not tracked individually (`pr_review_request` stores only individual logins), so the awaiting-review bucket covers individual reviewers only. A PR whose only request is to a team will not appear in that bucket.

The digest never uses Slack `@`-mentions: authors and reviewers are always rendered as plain GitHub logins. It is informational and must not ping people daily. A PR that qualifies for multiple sections appears only in the first matching section above.

### Message Reuse

When there is no digest message for today, tim calls `conversations.history` to find messages that are newer than the previous digest message for the repo. If there are none, tim updates the previous message in place, keeps its pin, and stores it as today's message. Slack does not mark the channel as unread for an update.

Pin, join, and leave notices do not count as newer messages. Other tim digests in the same channel also do not count, so repos that share a channel can all reuse their messages. All other messages count, including review-request notifications. Thread replies count only if they are also sent to the channel. If the check fails, tim logs a warning and posts a new message.

### Enablement

The digest requires, in order:

1. A Slack workspace token in global config (same as review-request notifications).
2. The workspace opted into daily digest runs (`dailyDigest.enabled: true`).
3. The repo enabled for Slack (`tim slack enable --workspace <w> --channel <#c>`).
4. The digest opted in for the repo (`tim slack digest enable`).
5. **Webhook polling enabled** — the digest uses the local database as its source, then refreshes every cached open PR in each repo from GitHub before it posts or updates the Slack message. The refresh updates PR status, reviews, labels, merge state, current requested reviewers, review-request history, and ready-for-review timestamps. If a refresh fails, tim skips that repo's digest so it does not post stale data. Open PR status is retained until the PR closes so the digest has a durable source.

### Schedule and Scheduler

The `time`/`timezone` schedule is configured per workspace (see [Workspace Configuration](#workspace-configuration)), defaulting to `00:00` in the server's local zone.

The scheduler runs inside the SvelteKit web server (`src/hooks.server.ts`), alongside the notifier and webhook poller. It starts only when webhook polling is enabled, at least one workspace has `dailyDigest.enabled: true`, and at least one repo targeting that workspace has the digest enabled. It uses one `setTimeout` timer per eligible workspace (not `Bun.cron`, which is UTC-only): on each fire it runs that workspace's digest, then recomputes the next fire from the IANA `timezone` and reschedules, which naturally handles DST transitions (a configured time that does not exist on a spring-forward day rolls to the next valid day). Timers are `unref`'d so they never keep the process alive, and they stop cleanly on shutdown and HMR re-init.

A misconfigured workspace (missing or unusable token) is logged once and skipped without aborting the run or affecting other workspaces' projects. Each repo is processed in isolation, so one repo's failure does not block the others.

The digest is a stateless snapshot — unlike the review-request notifier, it has no durable per-message dedup. A process restart near the fire time or a manual `tim slack digest` run could post the same digest twice; this is acceptable for an informational daily summary.

### Manual Run

`tim slack digest` runs the digest immediately for all workspaces with `dailyDigest.enabled: true`; `tim slack digest --dry-run` previews the computed buckets without posting (and without requiring a usable token). See [Run the Daily Digest Now](#run-the-daily-digest-now).

## Example Setup

```bash
export SLACK_WORK_TOKEN="xoxb-..."
```

`~/.config/tim/config.yml`:

```yaml
slack:
  workspaces:
    work:
      token: '${SLACK_WORK_TOKEN}'
      reviewNotifier:
        enabled: true
      dailyDigest:
        enabled: true
```

From a repo that exists as a tim project:

```bash
tim slack enable --workspace work --channel "#code-reviews"
tim slack test --workspace work --channel "#code-reviews"
tim slack map your-github-login U123456789 --workspace work --display "Your Name"
tim slack list

# Optional: after the workspace has dailyDigest.enabled: true, opt this repo into
# the daily PR digest, then preview it
tim slack digest enable
tim slack digest --dry-run
```

With the web server running and webhook polling configured, review requests in enabled repos use these settings and mappings automatically. Digest-enabled repos in workspaces with `dailyDigest.enabled: true` additionally receive the daily digest at the workspace's configured `time`/`timezone`.
