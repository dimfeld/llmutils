# Web Interface (Plans Browser)

## SvelteKit Conventions

### Configuration and Imports (SvelteKit 3)

- All SvelteKit and Svelte options are in the `sveltekit({...})` plugin call in `vite.config.ts`. There is no `svelte.config.js`.
- Import from `src/lib` with `#lib/...` (the `imports` field in `package.json`). Include the extension: `#lib/utils.js`, `#lib/components/ui/button/index.js`, `#lib/components/PlanRow.svelte`, `#lib/stores/session_state.svelte.js`. The CLI can use these imports under Bun too.
- `$tim` and `$common` are Kit `alias` entries. Kit 3 deprecates `alias`, so each build shows a warning. The same aliases are in `paths` in `tsconfig.json`, because Bun does not follow `extends: "$app/tsconfig"`. Keep the two lists the same. After a change to them, run `./build.ts`: the type checks do not find aliases that Bun cannot resolve.
- The project has two TypeScript packages. `typescript` (version 6) supplies the JavaScript compiler API for Kit and `svelte-check`. `@typescript/native` (version 7) supplies `tsc` and the native type checker that `svelte-check` uses. Version 7 cannot be the only package yet: its API fails when Kit runs under Bun (`stdout._handle.fd` in `syncChannel.js`), which stops `build-web` and the tests.
- The built server serves only the static files that existed at build time. After a change in `static/`, build again and restart the server.
- A `server` or `remote` segment in a file or directory name (for example `remote.ts` or `x.server.test.ts`) makes a server-only or remote module.
- `handleError` receives all errors. The `kind` argument separates expected `error(...)` calls (`app`) from unexpected errors.
- `error()` takes a string message. Extra properties are the third argument.

### Navigation

- Use `refreshAll()` to run `load` functions and queries again.
- `goto` options: `replace: true`, `reset: false` (keeps scroll and focus; links use `data-sveltekit-reset="false"`).
- `goto(href, { shallow: true })` runs the navigation hooks, and discards the result of a `refreshAll()` or navigation that is in progress. For a background URL update, use `replaceState`.
- A click on a link to the current page refreshes the page data.

### Data Loading

- Child layouts should use `await parent()` to access data already loaded by parent layouts instead of re-querying the database. This avoids duplicate work and keeps data consistent.
- All DB imports must be in `#lib/server/` or `+page.server.ts` files — `bun:sqlite` cannot be imported client-side.
- The server context (`src/lib/server/init.ts`) is lazily initialized because SvelteKit may import server modules during `svelte-kit sync` or type checking without a running server.

The Shepherd list reads cached PRs by author before it loads their details. Its query returns
row summaries and the results of the Shepherd status checks. It loads merged rows without
review or check records. The PR detail view loads the review text and threads on demand.

### HMR-Safe Server State

Module-scoped state in SvelteKit server modules is **not** HMR-safe — dev-server reloads re-execute the module and reset the state. For any server-side state that must survive HMR (singletons, locks, caches), store it on `globalThis` using `Symbol.for()` keys. See `src/lib/server/session_context.ts` and `src/lib/server/launch_lock.ts` for the canonical pattern.

### Long-Running Background Services

Multiple background services (webhook poller, Slack notifier) run inside the single SvelteKit web-server process, started from `hooks.server.ts`. When adding another, follow the `start*` → handle-with-`stop()` pattern (see `webhook_poller.ts` / `slack_notifier.ts`) and watch for these process-shared-state hazards:

- **Keep env gates out of config-pure predicates.** A predicate like "is this service configured?" should be a pure function of config/DB so it stays unit-testable. Compose the env-dependent gate (e.g. `isWebhookPollingEnabled()` reading `process.env`) in a separate `shouldStart*` helper, and test the env gate on its own. Mixing the two forces tests to mutate `process.env` just to exercise config logic.
- **A "mark after an awaited side effect" optimistic-lock token must strictly change on every state transition.** Do not use a GitHub `updated_at`-derived timestamp (e.g. `last_event_at`) as the token: rapid transitions can share a timestamp, so a stale write can match and clobber a newer state. Use a locally-incremented counter (`pr_review_request.request_version`) that bumps on every applied change — that is the only durable identity that's guaranteed unique per transition. (See `database.md` / `slack-integration.md` for the concrete `request_version` mechanism.)
- **Sibling services can mutate shared DB rows while you `await`.** When a service loop reads rows, then `await`s a network call (Slack, GitHub), another service in the same process (e.g. the poller ingesting a webhook) can change those exact rows before the write completes. Snapshot the identity you read (the `request_version`, not just the row id) and re-check it at write time; mark only rows whose snapshot still matches. Trusting row ids alone silently overwrites concurrent updates.

### Server/Client Consistency

When broadening server-side behavior (e.g. making a check command-agnostic instead of filtering to specific commands), update all corresponding client-side logic to match. Otherwise the UI will be inconsistent with what the server enforces — for example, a client filtering sessions to `['generate', 'agent']` while the server blocks launches for any command type.

### CLI Code Reuse in Server Context

When reusing code originally written for CLI (same `process.cwd()` as the project), check for implicit cwd dependencies like `getGitRepository()`. These functions silently resolve to the wrong directory in the web server process. Always pass an explicit `cwd` or `gitRoot` (typically from the project's `last_git_root` in the DB) to any function that might resolve paths relative to the working directory.

### Reactivity Gotchas (Svelte 5)

- `$derived(() => { ... })` wraps the **function object itself**, not the return value. For multi-statement derivations, use `$derived.by(() => { ... })`.
- SvelteKit **reuses page components** across param-only navigations — local `$state` persists across route changes. Use `afterNavigate` to reset `$state` when needed, though best is to use a "writable derived" when possible.
- Setting a reactive variable that controls a `disabled` attribute doesn't immediately update the DOM. You must `await tick()` before interacting with the element if the interaction depends on the updated DOM state (e.g., focusing a previously-disabled textarea after setting `sending = false`).
- **Hidden items with tracked selection state**: When hiding empty content items in the UI but tracking selection by index (e.g., checkbox arrays), ensure the default checked state matches visibility. An item that is hidden but defaults to checked creates an invisible selection that can block form submission or produce unexpected import results. Default `checked` to `true` only when the item has visible content.
- **`state_referenced_locally` + intentional capture-once**: Svelte 5 warns on the `let x = $state(props.y)` pattern. When capture-once is intentional (e.g. an editor form that should not reset on prop refresh mid-edit), wrap the initializer in `untrack(() => ...)` to make intent explicit and silence the warning.
- **`$derived` is not a drop-in for `$state` when mutating in place**: Writable `$derived` arrays/objects do not re-run dependent derives when you mutate nested properties (`arr[i].prop = x`, `Object.assign(row, patch)`). Before switching a `$state` value to `$derived`, audit all write sites and convert them to immutable reassignment (`arr = arr.map(row => row.id === x.id ? { ...row, ...patch } : row)`).
- **Editor unmounts inside `{#if expanded}`**: If an inline editor lives inside a collapsible `{#if}` region, a separate collapse button can silently unmount the editor and discard unsaved state. Disable the collapse affordance while editing — don't rely on users to remember to Save/Cancel first.
- **Use the remote-query resource (`.current`/`.loading`/`.error`) for always-rendered, SSR-compatible components, not a top-level `await`**: A component that is always mounted (e.g. an always-visible picker or form field) and must render under SSR should read a remote query via its resource shape — `query.current`, `query.loading`, `query.error` — instead of a top-level `await getX()` in a `$derived`/markup position. Top-level async derived values can make SSR tests fail with `await_invalid`. Reserve `{#await}` / top-level `await` for content rendered lazily behind a boundary.
- **Do not `await` a value that depends on fast-changing state, and do not write `$state` in effects that run on each message**: The session store replaces a `session` object for every message. In async mode, each change to the input of a `$derived(await …)` makes a new pending Svelte batch. A `$state` write in an effect makes one more batch. During a busy session, Svelte then processes these batches again and again, and the browser shows "Page unresponsive". Read the query through `.current`, use plain variables for flags that the template does not read, and put a narrow `$derived` (such as `session.planContent`) between `session` and expensive work such as Markdown rendering. `SessionDetail.svelte` is the example.

### HTML & Component Gotchas

- **No nested `<a>` tags**: When wrapping a component in an `<a>` tag (e.g., making a row clickable), check for nested `<a>` tags inside — browsers handle nested anchors unpredictably (the inner link may not work, or clicking behavior differs across browsers). Render inner links as plain text when the outer element is already a link.
- **`<ul>` must contain `<li>` directly**: Don't wrap each row in a `<div>` to attach a scroll id or highlight ring — it breaks list semantics. Push the id/styling down into the list-item component via props, or make the outer wrapper the `<li>` itself.

### CLI Code Reuse (Client-Side)

- Client modules under `src/routes/` **cannot** import from `src/tim/commands/*` — those pull in `bun:sqlite`, `node:fs/promises`, workspace helpers, etc. Extract shared pure helpers to `src/common/` (or `src/lib/utils/`) and re-export from the command module for back-compat. Always check the transitive import chain when reusing a CLI helper on the client.

### Remote Function Error Shapes

- SvelteKit's `error(status, body)` accepts a structured body. Use it to tag distinct failure modes (e.g. `{ kind: 'persistence-failed', message, githubReviewUrl }`) and surface enough context for the UI to render a safe recovery path. Generic string errors force the UI to regex-match the message, and "Retry" on an already-completed remote side-effect causes duplicates. Augment `App.Error` in `src/app.d.ts` to type the extra fields.
- In the client, unwrap remote-function errors with `extractRemoteErrorMessage` from `#lib/utils/remote_error.ts` — it reads `err.body.message` → string body → `err.message` → `String(err)`. Raw `String(err)` at DOM error sites renders `[object Object]`.
- Separate remote side-effects from local DB persistence in catch blocks with nested try/catches. Conflating them either (a) records a synthetic failure row for a remote call that actually succeeded or (b) masks the real error when persistence also throws.
- Validate user-supplied ids at the remote boundary **before** making external API calls. Silently filtering unknown/duplicate/cross-entity ids inside the pipeline turns "invalid selection" into "partial success" — the worst kind of bug to debug. Share the validation between any preview/partition query and the commit command so they can't drift.
- **Do not collapse a picker/search remote error into empty results.** "No matches found" and "the search failed" are distinct UX states — keep the query's error (`.error`) separate from an empty `.current` and render each differently (empty state vs. error state with retry). Swallowing the error into an empty list hides failures from the user and will be flagged in review.

### UI Affordance Gating

- Gate an affordance on the conditions that actually determine success, not on the data that feeds the success path. Example: a "Jump to diff" button gated on `issue.file && issue.line` answers "is the issue anchored?" — not "is there a rendered annotation on the page?" — so the button stays visible for files the guide never renders. Derive the gate from whatever produced the DOM (e.g. parse the same markdown the page renders and collect surfaced filenames).
- When gating create/edit/delete affordances behind a feature flag, check **all** entry points: visible buttons, supporting hooks (line selection, gutter utility callbacks), and modal mounts. Hiding only the buttons can leave a back-channel (e.g. the diff-gutter "add issue" handler) that still creates rows the user can no longer manage. Drive the entire surface from a single prop and audit every consumer of that prop together.

### Directory Projects

A `directory` project (`project.kind === 'directory'`) has no Git repository. A project with no kind (rows from before the kind column) is a `repository` project. The web interface gates the Git features on the kind:

- **Tabs**: `tabsForProject`, `splitMobileTabs`, and `resolveTabSlugForIndex` in `src/lib/utils/tab_navigation.ts` take the project kind. For a directory project they remove the tabs in `GIT_ONLY_TAB_SLUGS` (Shepherd, Triage, Pull Requests, Corrections) and keep the order of the other tabs, so Ctrl+N follows the visible tabs. The root layout finds the kind of the current project in `data.projects` and passes it to `TabNav`, `MobileNav`, and the shortcuts.
- **Project switch**: `resolvePreservedTabForProjectSwitch(currentTab, targetKind)` (Ctrl+Shift+N) and `tabForProjectKind(currentTab, kind)` (the links of `ProjectSidebar` and `MobileProjectSwitcher`) open the Sessions tab when the target project does not have the current page (`GIT_ONLY_ROUTE_SLUGS`, which also has `import`).
- **Route guards**: `redirectIfDirectoryProject(db, params.projectId)` in `src/lib/server/directory_project.ts` sends a directory project to `/projects/<id>/sessions`. The loads of `prs/+layout.server.ts` (also for PR detail and PR review pages), `shepherd`, `triage`, `corrections`, `import`, and `active/pr/[prNumber]` call it. A new Git-only page must call it too.
- **Active Work**: `active/+layout.server.ts` returns `showPrs: false` for a directory project. The layout then does not query or refresh `getActionablePrs`, so there are no PR cards.
- **Import Issue**: `getIssueTrackerStatus` returns `available: false` for a directory project. This hides the Import entry on the Plans page. `getPreferredProjectGitRoot` returns the project directory, so it does not hide the entry by itself.
- **Server actions**: `startCorrectRunForProject` and `startCorrectReviewChat` call `assertProjectHasGitRepository`, which uses `assertProjectSupportsGit` from `src/tim/projects/git_support.ts`. The CLI uses the same helper (`createWorkspace`, `setupWorkspace` with a workspace option, `setupTrunkWorkspace`), so the error text is the same.
- **Chat launch**: `launchChat` starts a directory project chat in the primary workspace without `--trunk`, with `buildProjectDirectoryChatPrompt` (no trunk text). With no primary workspace, it refuses and starts no process. For a runner launch, the server sends the project path and kind in the launch target. `resolveLaunchTarget` uses those values without looking up the project in the runner DB. Older launch targets without a path keep the old DB lookup. `listChatLaunchHosts` offers the server only when it has the primary workspace of the project, and a runner host only when it has a ready `project_host_location` row.

### Routing Gotchas

- `resolve()` from `$app/paths` takes a route ID with parameters (starts with `/`) or a pathname (no leading `/`, for example ``resolve(`projects/${id}/sessions`)``). Both add the base path. `base` no longer exists.
- SvelteKit reserves filenames starting with `+` in route directories (e.g., `+page.svelte`, `+server.ts`). Test files must not use the `+` prefix — name them without it (e.g., `page.server.test.ts` instead of `+page.server.test.ts`).
- **Handle parent layout null fallbacks in child routes**: When a parent layout has a documented fallback path (e.g., DB lookup returning `currentProject = null`), child routes that depend on that data must handle the null case with their own DB lookup rather than assuming the parent always provides it. This commonly arises with `currentProject` in project-scoped routes.

## Architecture

- Route structure: `/projects/[projectId]/{tab}` where `projectId` is a numeric ID or `all`
- Tabs: `sessions`, `active`, `shepherd`, `triage`, `inbox`, `plans`, `prs`, `activity`, `settings`, `corrections`, `scheduled`, `agent`. The `all` pseudo-project does not have `triage`, `corrections`, `scheduled`, and `agent` (`isProjectOnlyTab` in `tab_navigation.ts`). `agent` shows only for a project with an enabled [project agent](agent-conversations.md#project-agents) (`agentEnabled` of `ProjectWithMetadata`)
- `src/lib/server/plans_browser.ts` is the abstraction layer between route handlers and `db_queries.ts`
- Display statuses (`blocked`, `recently_done`) are computed server-side in `db_queries.ts`, not stored in DB
- Cookie-based project persistence: `src/lib/stores/project.svelte.ts` manages the last-selected project ID (httpOnly cookie, server-read only)

### Trial Servers

`bun run dev` uses your real database, and the background services start with it. A server that you start only to look at a change must not use your data or your credentials. Otherwise, it can read the real webhook feed, send Slack messages, or write to Boardflow.

- Use a temporary database: set `XDG_CONFIG_HOME` to a temporary directory. Also set `HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, and `XDG_STATE_HOME` to temporary directories. The cache has the session files, and Boardflow also reads credentials from a file in the config directory.
- Unset `TIM_WEBHOOK_SERVER_URL`, `WEBHOOK_INTERNAL_API_TOKEN`, `SLACK_WORK_TOKEN` (and each other token that your Slack config names), `BOARD_URL`, `BOARD_ENV_FILE`, and `TIM_BOARDFLOW_ENV_FILE`. It is safer to start the server with `env -i` and only the variables that it needs.
- Do not load the `.env` file of the repository. `bun run dev` loads it, and Bun also loads it by default. Use `bun --no-env-file`.
- Set `TIM_WS_PORT` and the port of Vite to ports that are not in use, so that you do not disturb a server that is active.
- Stop only the server that you started.

```bash
T=$(mktemp -d)
env -i PATH="$PATH" HOME="$T" XDG_CONFIG_HOME="$T/config" XDG_CACHE_HOME="$T/cache" \
  XDG_DATA_HOME="$T/data" XDG_STATE_HOME="$T/state" TIM_WS_PORT=8193 \
  bun --no-env-file --bun vite dev --port 8194 --strictPort
```

## Overseer Page

`/overseer` is a global route. It has no project, so the root layout uses the all-projects view for it, and it does not change the last-project cookie. The header link is `OverseerLink.svelte`. See [agent conversations](agent-conversations.md#web-page).

`/overseer`, `/projects/[projectId]/agent`, and the [Agents subtab](#agents-subtab) of the Sessions tab all use `AgentPage.svelte`. Its `basePath` property keeps the conversation links on the page that shows it.

`MessageBox.svelte` is the text box with the send button. `MessageInput.svelte` (session input) and `AgentConversation.svelte` use it.

## Plan File Links in Agent Replies

Agents often link to materialized plan files (`.tim/plans/<number>.plan.md`). With the `planLinkProjectId` prop, `MarkdownContent.svelte` changes these links at render time to the in-app page of the plan with that number in that project. `plan_file_links.ts` has the accepted link formats, and `getPlanFileLinkTargets` gets the plan links. Session transcripts (`SessionMessage.svelte`) and project agent replies (`AgentConversation.svelte`) use it. A link stays as written when the session has no project, the project has no such plan, or for the overseer. The stored text does not change.

Only the plan number of the path is used. An absolute path to a plan file in the repository of another project thus opens the plan with that number in the project of the session, which can be the wrong plan. For a plan of another project, use the in-app link.

## Review Guide Viewer Pages

Two routes render stored review guides, both backed by the shared `src/lib/components/ReviewGuideView.svelte` presentational component:

- PR review: `/projects/[projectId]/prs/[prNumber]/reviews/[reviewId]`
- Plan review (no PR required): `/projects/[projectId]/plans/[planId]/reviews/[reviewId]` — loader asserts `review.plan_uuid === plan.uuid` (404 on mismatch), resolves any single linked PR through the shared review-detail loader, and renders `<ReviewGuideView ... />` with a back link to the plan detail page.

The top-level `/projects/[projectId]/reviews` page lists review guides generated in the past week with their plan or PR target, project, issue count, status, and generated time. It shows only the most recent guide per target, grouping by `plan_uuid` when present and otherwise by `pr_url`; `/projects/all/reviews` includes every project.

`ReviewGuideView` accepts `{ review, issues, linkedPlans?, reviewThreads?, submissionPrUrl?, allowGithubSubmission, reviewFiles?, viewedItems? }`. PR-only features are gated by the single `allowGithubSubmission` prop: linked-plans display, Submit Review dialog, existing GitHub review threads attached under matching guide diffs, the diff-gutter `+` utility / `NewReviewIssueModal` mount, and per-issue resolve/edit/delete controls. The header shows View in GitHub and View in Linear buttons whenever the guide has a direct `review.pr_url` or an indirect `submissionPrUrl` from a linked PR. Diff-override gating logic lives in `src/lib/components/review_guide_view_utils.ts` so it can be unit-tested independently.

Shared rendering behavior:

- **Inline diffs**: Markdown review guide ` ```unified-diff ` fenced blocks are rendered as Pierre `Diff.svelte` instances. `MarkdownContent.svelte` uses per-filename `diffOverrides` to pass annotation and interaction props to each diff segment. **Virtualize Review Guide Diffs** in Project Settings controls lazy mounting for these blocks and is saved in browser `localStorage`. The file header of each diff has a button that copies the file path; `ReviewGuideFilesView` and `ReviewFilePanel` hide that header and show the same button in their own.
- **Mermaid diagrams**: `markdown_parser.ts` wraps ` ```mermaid ` fenced blocks in a `<mermaid-diagram>` custom element (around the normal code block), so every `renderMarkdown`/`MarkdownContent` caller gets diagrams without changes. The root layout registers the element (`src/lib/utils/mermaid_diagram.ts`). It lazy-loads `mermaid` only when a diagram is on the page, renders with `securityLevel: 'strict'`, re-renders when the `dark` class on `<html>` changes, and shows an error plus the source when the diagram is invalid. Before the element upgrades (SSR, tests), the plain code block shows.
- **Issue annotations**: Existing review issues render as clickable diff annotations via `lineAnnotations` and the `annotation` snippet (`ReviewIssueAnnotation.svelte`). Annotation click scrolls to/highlights the matching issue card. The issue card "Jump to diff" action scrolls to/highlights the matching annotation node.
- **Notes**: Review-guide `<annotation file="..." line="..." type="...">...</annotation>` tags are extracted into `review_issue` rows with severity `note` and an `annotationKind` (`why`, `behavior-change`, `verify`, `question`, or `note`). Notes render in the sidebar's bottom group with Copy and Jump-to-diff actions, and they can still be deleted locally even though they remain non-actionable for resolution or plan conversion. Inline diff notes show their kind with a label, icon, and accent color (`src/lib/utils/annotation_kinds.ts`), preserve whitespace, and are excluded from GitHub submission. Chips above the issue list hide or show each kind in the diffs. On PR guides, a `question` note has an **Ask in review** action (`convertQuestionToComment`) that turns it into an `info` issue, so it can be submitted.
- **Expandable context**: New reviews store their files in `review_file`/`review_blob` (loaded as `reviewFiles` by `review_data.server.ts`). `src/lib/utils/review_guide_files.ts` builds Pierre diff metadata with full file contents (`isPartial: false`), so the reader can expand unchanged lines. A guide diff block that shows only some hunks of a file expands only into the lines between the omitted neighbor hunks (`computeAlignedContextBounds` in `src/common/review_guide_patch.ts`), where the old and new sides line up. Blocks that do not map to whole stored hunks (legacy guides) render as plain patches. Diff.svelte reads `fileDiff` only on first render, so `ReviewGuideView` caches one metadata object per segment.
- **Code excerpts**: ` ```code-excerpt file="..." start="N" end="M" rev="head|base" ` blocks (from `<excerpt>` tags) render as diffs of unchanged lines, expandable when the file contents are stored.
- **Sections**: The guide is parsed with `splitSections`, so each heading is its own segment and every segment knows its enclosing headings. A `<!-- priority: careful|skim|mechanical -->` comment under a heading sets the section priority, which shows as a badge and a TOC dot. `skim` and `mechanical` sections, and sections marked viewed, start collapsed. Top-level sections have a **Viewed** checkbox, stored with `setReviewGuideItemViewed`; the header shows section and file progress.
- **Files tab**: When the review has stored files, a **Files** tab (`ReviewGuideFilesView.svelte`) lists every changed file with its full diff, **Viewed** checkboxes, links to the guide sections that show it, and markers for changed lines that no guide diff shows (`computeGuideCoverage`). While this tab is open, the left sidebar shows a file tree, with added and deleted line counts, instead of the section list. `buildReviewFileTree` (`src/lib/utils/review_file_tree.ts`) puts the files into Implementation, Documentation, and Tests groups from file names (`*.test.ts`, `*_test.go`, `*.md`) and directory names (`tests/`, `__tests__/`, `testing/`, `docs/`). Clicking a file scrolls to it, and opens it when a filter hides it. Each file header stays at the top of the Files view while its diff scrolls. On the Files tab, **Jump to diff** on an issue scrolls to the issue in the file's full diff; when that diff does not show the issue, it switches to the guide.
- **URL state**: The query string records the tab (`tab=files`), and the section (`section=<slug>`) or file (`file=<path>`) at the top of the view (`readReviewGuideLocation` / `writeReviewGuideLocation` in `review_guide_view_utils.ts`). Changes replace the current history entry with SvelteKit shallow routing (`replaceState`) and never add one. `replaceState` is deprecated in Kit 3, but a shallow `goto` discards the result of a `refreshAll()` or navigation that is in progress. They are debounced, because browsers limit how often a page can change history. On load, the view reads `window.location` (shallow routing does not update `page.url`) and restores the tab, section, or file.
- **File links**: Inline code in the prose that names a stored file (`src/foo.ts`, `src/foo.ts:42`, or a unique path suffix) gets the `guide-file-link` class. Clicking it opens `ReviewFilePanel.svelte`, a side panel with the whole file (its full diff for a changed file) scrolled to the line.

PR-only (gated by `allowGithubSubmission`):

- **Inline edit**: Each `ReviewIssueCard` supports an Edit mode backed by `ReviewIssueEditor.svelte` (severity, category, file, `start_line`, `line`, side, content, suggestion). Save sends only changed fields in the patch payload.
- **Existing review threads**: The PR review-guide loader fetches cached PR review threads with `includeReviewThreads: true`. `ReviewGuideView` matches each thread by path, side, and line overlap with a guide diff hunk, then renders `PrReviewThreadList` under that diff with `showDiff={false}` so the thread comments are visible without repeating the hunk. Matched threads also appear in a compact "PR Threads" group at the bottom of the issue sidebar, with status badges, first-comment summaries, and a "Jump to diff" action that targets the same rendered guide diff.
- **Gutter-add issues**: The diff gutter `+` utility (`onGutterUtilityClick`) opens `NewReviewIssueModal.svelte` with content + optional suggestion fields. File/line/side are prefilled from the selected range. Save calls the `createReviewIssue` remote command.
- **GitHub submission**: The page includes a Submit Review dialog for choosing event, body, and issue subset, with partition preview and GitHub posting. The body field gets the focus. Each status is an `OptionRowButton` (shared with `ChatOptionsDialog`) that opens the preview; `getOptionShortcutNumber` maps 1/2/3 and Alt+1/2/3 to the rows. See `README.md` for the full submission flow details.

### Plan Review Guides on the Plan Detail Page

`PlanDetail.svelte` has a "Review Guides" section with **Generate Full Guide** and **Generate Guide Only** buttons that call the `startPlanReviewGuide` remote command in `src/lib/remote/plan_actions.remote.ts`. That command validates the plan belongs to the project (404 otherwise), rejects with 409 if a `pending`/`in_progress` plan review already exists (also one of a [remote host](runner.md#results-of-a-remote-host), or one that a killed command left), and starts `tim review-guide generate <planId> --auto-workspace` through the [shared launch path](#host-choice-for-actions). The guide-only button passes `--guide-only`, which skips issue extraction and only runs the guide generation prompt.

`PrDetail.svelte` has the same two buttons. They call `startPrReviewGuide` in `src/lib/remote/review_thread_actions.remote.ts` with an optional `guideOnly` flag, which starts `tim pr review-guide <prNumber> --auto-workspace --guide-only`.

The [launch reservation](runner.md#launch-id-and-reservations) of the plan blocks a second request. The button is disabled while `reviewGuideRunning` (local optimistic flag) is set or any review for the plan is still `pending`/`in_progress`.

Review history is rendered below the button: `#{review.id} - relative time`, status label, unresolved/total issue counts for complete reviews, with the latest first and a "No review guides yet" empty state. Each entry links to the plan review viewer route above.

Optimistic UI lifecycle: after the remote command succeeds, the page calls `refreshAll()` and a 15s safety-net timer unconditionally clears `reviewGuideRunning` — do not gate that reset on `hasInProgressReview`, since the row may have already transitioned to `complete`/`error` and would leave the button stuck.

### Upload Artifacts to PR Action

`PlanDetail.svelte` exposes an **Upload artifacts to PR** action that starts `tim pr upload-artifacts <planId> --auto-workspace --no-terminal-input` through the [shared launch path](#host-choice-for-actions), as **Generate Proof** does. The CLI command itself (config, upload client, comment builder) is described in [Proof Generation](proof-generation.md#uploading-artifacts-to-a-pr-comment).

Gating follows the affordance-equals-eligibility rule: the action is shown **only** when `mediaHostConfigured && hasUploadableArtifacts(plan) && hasLinkedPr`, and the `startUploadArtifacts` remote command (`src/lib/remote/plan_actions.remote.ts`) re-checks the same conditions server-side so the button and the action gate on identical real success conditions.

- `mediaHostConfigured` is a server-computed boolean passed into `PlanDetail` (computed from `isMediaHostConfigured` in the plan page `+page.server.ts` / `db_queries.ts`, the same way `proofConfigured` is surfaced).
- `hasUploadableArtifacts(plan)` lives in `src/lib/utils/artifact_upload_eligibility.ts` — a pure helper returning true when the plan has any non-deleted artifact (`deletedAt === null`). It is the single source of truth shared by client button visibility and the remote eligibility check.
- `hasLinkedPr` is derived from the plan's linked PRs (`plan.pullRequests.length > 0`).

After a successful launch the handler shows a success toast and calls `refreshAll()`; structured remote errors surface as an error toast.

### Proof Results

The plan page, the proof page, and the PR page show the newest stored proof result of a plan. The web code reads the result only through `src/tim/db/proof_run.ts` and the pure modules in `src/tim/proof/`. It does not copy the outcome rules.

- **Summary type.** `ProofSummary` in `src/tim/proof/summary.ts` is a union with a `kind` field:
  - `result`: the overall result, the check counts, the run time, the number of fix sessions, the failure sentence, and the number of failures that a fix session can work on.
  - `unreadable`: the newest row has a `result_json` that tim cannot parse or validate. The page shows "Proof: Result not readable" and does not fail.
  - `old_artifacts`: the plan has proof artifacts but no stored result. The page shows "Proof: No structured result" and keeps the **View proof** link.

  `buildProofSummary()` makes the summary from `readLatestProofRun()` / `readLatestProofRuns()`. These functions return `{ run }` or `{ error, runId, createdAt }` and do not throw for a broken row. `getPlanDetail()` returns the summary as `proofSummary` (`null` when the plan has no proof). `getLinkedPlansByPrUrl()` adds it as `proof` to each linked plan, with one query for all plans.

- **Label.** `src/lib/components/proof/ProofResultLabel.svelte` is the one result label. It has one color for each overall state: red for **Failed**, gray for **Not verified**, amber for **Passed with gaps**, green for **Passed**, and blue for **Accepted by hand**. When the user checked one or more checks by hand, the text adds "N by hand". Other kinds use a neutral border. With `href`, the label is a link to the proof page. `ProofSummaryLine.svelte` adds the counts, the relative run time, and the failure sentence. Use the `compact` prop to show only the label and the time, for example in the PR page list of linked plans. When you add a new state (for example the currency of the result), extend `ProofSummary` and the label together.
- **Plan page.** `PlanDetail.svelte` shows the summary line in the Artifacts area. The label links to the proof page. The **View proof** button stays only when the summary is not a `result`.
- **PR page.** `PrDetail.svelte` shows the compact summary line in place of the **View proof** link text. For old artifacts, it shows the label next to the **View proof** link.
- **Proof page.** The route `/projects/[projectId]/plans/[planId]/artifacts` loads the full stored result. `ProofResultView.svelte` shows the scenarios in this order: failures, gaps (reason, service, and the action to verify), passes (with the simulated stand-ins), and outdated expectations. It also shows the fix history, the failures that a fix session corrected, the not-a-defect reasons, the carried-over and state-change explanations, the run error, and the validation error. Agent Markdown goes through `renderMarkdown()` with the artifact URL resolvers. An evidence file that is not an attached artifact (or that is in `missingEvidence`) shows as text with "(not available)", not as a broken link. For a scenario that the newest run checked, a file with the same name from an earlier run does not count as its evidence. Thus a result from a remote host does not link to old evidence while its own files are missing. The file list and the report viewer stay below the result.
- **Epic scope.** When the result has a `scope`, `ProofResultView.svelte` shows the child plans and the tips that proof checked.
- **Fix failures.** The proof page shows a **Fix failures** button when `canFixProofFailures()` (`src/lib/utils/proof_eligibility.ts`) is true: the plan is eligible for proof, proof is configured, and the stored result has a failure without a not-a-defect reason. An epic is eligible when a direct child plan is implemented, so callers pass `epic` and `children`. For an epic result with several tips or a merged tip, `fixableFailures` is 0, so the button is hidden and the command refuses. The button calls the `startProofFix` remote command in `src/lib/remote/plan_actions.remote.ts`. The command does the same configuration and eligibility checks as `startProof`, reads the stored result again, and then starts `tim proof <planId> --fix --only-failed --auto-workspace --no-terminal-input` through the [shared launch path](#host-choice-for-actions). "Configured" is the setting of the selected host.

### Proof Currency

The plan page and the PR page show if the stored result is current for the code. The rules are in [Proof Generation](proof-generation.md#currency). The web code is in `src/lib/server/proof_currency.ts` and `src/lib/remote/proof_currency.remote.ts`.

- **What tim compares with.** `findProofComparisonTarget()` uses the clone from `getPreferredProjectGitRoot()` (the primary workspace, where the proof refs are). The head is `pr_status.head_sha` of the PR on the PR page. On the plan page, it is the head of the newest open linked PR, else the plan branch in the clone (local branch first, then `origin/<branch>`), else the state is **unknown**. The base is the effective base of the plan from `resolveEffectivePlanBaseDisplay()`. When the clone does not have that branch, tim uses trunk. It never uses the base branch of the PR. Missing commits are fetched from `origin` in the same way as the PR diff. A result with a `scope` covered an [epic](proof-generation.md#epics): tim finds the head of each current tip with the same rules, and `target.tips` has all heads when there is more than one tip.
- **Cache.** `getCachedProofCurrency()` keeps the answer in memory by run ID, head commit (all tip commits for an epic with several tips), and base branch. A new head or a new run computes it again. A failed computation is not kept. The cache is small and has no time limit, because the key changes when the inputs change.
- **Detail pages only.** The `getProofStatus` query runs from `ProofCurrencyStatus.svelte`. It returns the summary with the display result of the manual checks and the currency (`loadProofStatus()`). Only the plan page and the PR page use `ProofCurrencyStatus.svelte`. `getPlanDetail()` and `getLinkedPlansByPrUrl()` do not compute it, so lists stay fast.
- **Label.** `ProofResultSummary.currency` is optional. `ProofResultLabel` adds "· current", "· stale", or "· currency unknown" to the text, and a dashed outline for a stale result. `ProofSummaryLine` shows the changed file count next to the badge. Select the count to see the file names. It also shows the reason of an unknown state and how far the base moved.
- **Run proof again.** `ProofCurrencyStatus` shows a **Run proof again** button when the state is stale or unknown. It calls the existing `startProof` command, which does the configuration and eligibility checks. The plan page shows the button only when the plan is eligible for proof. The PR page shows it always, and shows the error of `startProof` when the plan is not eligible.
- **Changes since proof.** On the PR page, each linked plan with a result has a closed **Changes since proof** section (`ProofChangesSection.svelte`). It loads the `getProofChanges` query only when the user opens it. `loadProofChanges()` makes the merged tree with `git merge-tree --write-tree --merge-base=<old base> <new base> <checked commit>` and loads the diff from that tree to the head with `loadDiffFiles()` from `pr_diff.ts`. Thus, the diff has no changes that come only from a rebase. The section renders the files with `ReviewGuideFilesView`, as the PR diff tab does.
  - Exit code 1 of `git merge-tree`: the section shows the diff and a message that the base changed the same lines. The old side has conflict markers in these places.
  - The checked commit is not available: the section shows only the list of changed files from the map comparison.
  - Markdown and test files are in the diff, and a note names them as files that do not make the result stale.

### Proof Manual Checks

On the proof page, the user can check a gap by hand or accept a failure. The rules are in [Proof Generation](proof-generation.md#manual-checks).

- **Load.** The proof page uses `loadProofPageResult()` in `src/lib/server/proof_currency.ts`. It returns the summary, the stored result with the valid manual checks (`manualCheck` on each check), and the list of manual checks (`ManualCheckInfo`, without the patch). It compares with the same target as the currency, and it uses the cache.
- **Actions.** `ProofResultView.svelte` shows **Checked by hand…** on each gap and **Accept failure…** on each failure. The button opens an inline form with a required note. An active manual check shows in a blue box with the label, the time, the note, and **Remove**. It never looks like a pass. A manual check that does not apply shows in **Manual checks that no longer apply**, with the reason and **Remove**. The component gets `actions` from the page. Without `actions`, it shows no buttons.
- **Commands.** `src/lib/remote/proof_manual_checks.remote.ts` has `addProofManualCheck` (plan UUID, scenario ID, check title, kind, and note) and `removeProofManualCheck`. The logic is in `src/lib/server/proof_manual_checks.ts`:
  - The note must not be empty after trim. The newest result must have the check with the state of the kind (`fail` for `accepted`, `not_verified` for `checked`). Else the command fails with 400. An unknown plan or manual check gives 404.
  - tim computes the checked patch with `computeTargetPatch()` for the comparison target. When tim cannot compute it, the patch is NULL, and the manual check shows as unknown.
  - After a change, tim writes the proof block of the plan note with `updatePlanMetadataFromWeb()` (the web write path), and updates the PR description with `updateProofResultInPr()`. An error in these steps is a warning and does not fail the command.
  - The page calls `refreshAll()` after each command.

## Deferred Review

The `review_deferred` status means implementation is complete and review is set aside.
The plan detail page has **Defer review** and **Resume review** buttons. They use the
existing metadata write path. Deferred reviews are excluded from Active Work
and active plan counts. The Plans tab has a **Review deferred** filter and a collapsed
group for these plans. Selecting the filter opens the group. Dependency checks treat
implementation as complete; review and merge checks still treat review as unfinished.

## Active Work Tab

The Active Work tab (`/projects/[projectId]/active`) is a single-page scrollable dashboard with three sections: Needs Attention, Running Now, and Ready to Start. Each section is collapsible with a count badge and hidden when empty. An "All clear" message appears when all sections are empty.

### Route Structure

```
src/routes/projects/[projectId]/active/
├── +layout.server.ts       # Loads plans via getDashboardData()
└── +layout.svelte          # Scrollable dashboard with three stacked sections
```

### Data Loading

`getDashboardData(db, projectId)` in `plans_browser.ts` returns compact `DashboardPlan[]` rows containing only fields rendered or used for dashboard classification. It includes only `ready`, `in_progress`, `needs_review`, and `reviewed` display statuses. Full plan details are loaded separately by the nested detail route, so plan bodies, follow-up item descriptions, tags, issues, and other detail-only fields are not serialized into the dashboard layout payload.

Actionable PR data is loaded client-side via `getActionablePrs` query in `src/lib/remote/dashboard.remote.ts`. Returns `ActionablePr[]` covering user's own PRs (ready to merge, open, approved, or changes requested) and others' PRs where user has a pending review request. Each PR includes linked plan context when available. Check status is shown separately from the action badge. Classification logic is in `src/lib/utils/pr_actionability.ts` as pure functions. The query reads from cached DB data (does not require `GITHUB_TOKEN` at query time).

### Epics Ready for Proof

The **Ready for Epic Proof** section lists the epics that need the final proof run. The `getEpicsReadyForProof` query in `dashboard.remote.ts` calls `listEpicsReadyForProof()` in `src/lib/server/epic_proof_queue.ts`. tim never starts these runs automatically. An epic is in the list when all of these are true:

- The epic is not `done`, `cancelled`, or `deferred`, and the project has proof configured. Other statuses and the open follow-up items of the epic itself have no effect.
- Each child plan is implemented and reviewed. The child plans come from `buildEpicProofScope()`, so nested epics count through their plans, and `cancelled` and `deferred` plans have no effect. A child is reviewed when its status is `reviewed` or `done`. A `needs_review` child is also sufficient when it has a PR, tim has the state of all its PRs, and each PR is merged or is open and not a draft. PRs that were closed without a merge have no effect. `review_deferred` blocks the epic.
- The epic has no readable result for its child plans, the result is stale, or the result is **Failed** or **Not verified**. A result with an unknown currency does not count as stale.

When an epic and an epic above it are both reviewed, only the upper epic can be in the list, because its run covers both. The row also shows unresolved threads, failing CI, and missing approvals on the open PRs. These do not block the run. **Already merged** means that `--fix` is not possible. The layout does not wait for the query. It refreshes the query on `pr:updated`, when a `proof` session ends, and when the plans of the layout load again.

### Attention Derivation

`src/lib/utils/dashboard_attention.ts` provides pure functions to derive dashboard items from plans, sessions, and PR data:

- `deriveAttentionItems(plans, sessions, actionablePrs)` — assembles plan + PR attention items
- `deriveRunningNowSessions(sessions, projectId)` — filters active sessions for Running Now: interactive commands are included by default except explicit utility exclusions, and selected non-interactive work commands are included by allowlist. Results are sorted by `connectedAt` most recent first
- `deriveReadyToStartPlans(plans, sessions)` — filters ready non-epic plans with no active session, sorted by priority (urgent > high > medium > low > maybe)

Key types:

- `PlanAttentionItem` — groups multiple reasons per plan: `waiting_for_input`, `needs_review`, `reviewed`, `agent_finished`. Agent finished = offline session linked to `in_progress` plan still in session manager memory (restricted to known agent-like work commands). Includes `docsUpdatedAt`, `lessonsAppliedAt`, and `needsFinishExecutor` fields for determining Finish button behavior.
- `PrAttentionItem` — per-PR: `ready_to_merge`, `open`, `approved`, `changes_requested`, `review_requested`.
- `ActionablePr` — type for PR actionability data (defined here for the remote query to import).

### Dashboard Layout

The layout (`+layout.svelte`) combines server-loaded plan data with client-side session state from `useSessionManager()`. Sections are derived reactively using `$derived`:

- **Needs Attention**: Plan items (waiting for input, needs review, reviewed, agent finished) and PR items (ready to merge, checks failing, changes requested, review requested) in separate subsections with a divider
- **Running Now**: Active agent/generate/chat sessions with plan title, workspace, elapsed time, command badge. Clicking selects the session and navigates to Sessions tab
- **Ready to Start**: Ready plans sorted by priority with inline "Run Agent" button (handles `already_running`, tracks launched plan UUID)

Server data renders immediately. A subtle "Connecting to sessions..." indicator shows while SSE initializes (`initialized` flag). Subscribes to `pr:updated` SSE events for PR data refresh.

### Components

- `DashboardSection.svelte` — collapsible section with count badge, `▶`/`▼` toggle, Svelte 5 snippet-based content area. `defaultCollapsed` is a one-time initializer, not a live prop. Callers are responsible for not rendering when the section is empty
- `NeedsAttentionCard.svelte` — plan attention card with plan ID, title, reason badges (Waiting for input, Needs review, Agent finished), and action buttons. Uses `<a>` for plan navigation + separate `<button>` for actions (no nested interactive elements). Shows project name when `projectId = 'all'`. For `needs_review` plans, shows a Finish button that calls `startFinish` (spawning a process) or `finishPlanQuick` (instant status transition) depending on whether executor work is needed
- `PrAttentionCard.svelte` — PR attention card with PR title/repo as primary identity, action reason badge, check status dot, compact diff stats (+A / -D with green/red coloring), linked plan as secondary context. Opens GitHub URL on click
- `RunningNowRow.svelte` — compact row with command type badge, plan title, workspace name, elapsed time. The badge shows the raw command name, except `ci-fix` which is shown as "Fix CI". Selects session before navigating to Sessions tab
- `EpicProofRow.svelte` — epic row with the reason for the proof run, the number of reviewed plans, the hints, and a **Generate Proof** button. While the epic has an active session, it shows a link to the session
- `ReadyToStartRow.svelte` — plan row with priority badge and inline "Run Agent" button using `startAgent()` from `plan_actions.remote.ts`. Has its own [host choice and launch state](#host-choice-for-actions)
- `src/lib/utils/time.ts` — `formatRelativeTime()` helper for human-readable relative timestamps

## PR Status

### Design Guidelines

- **Escape-hatch buttons must be reachable from ALL states**: When adding a manual fallback action (e.g., "Full Refresh from GitHub API"), ensure it's visible in initial/empty/error states — not just the populated state. Users most need the escape hatch when the normal path has failed or hasn't populated data yet.
- **Distinguish fatal errors from non-fatal warnings**: API responses that conflate errors and warnings degrade UX by blocking state transitions (like `fetchedOnce`) on non-fatal issues. Return errors and warnings in separate fields so UI can show warnings without preventing the page from rendering cached data.

### Plan-Level PR Status

PR status data for individual plans is fetched and refreshed via remote functions in `src/lib/remote/pr_status.remote.ts`:

- **`getPrStatus`** (`query`): Returns cached PR status for the plan from the DB. Response (`PrStatusResponse`): `{ prUrls: string[], invalidPrUrls: string[], prStatuses: PrStatusDetailWithRequiredChecks[], latestReviewGuidesByPrUrl: Record<string, LatestReviewGuideSummary>, tokenConfigured: boolean, configuredUsername: string | null }`. `prStatuses` includes the union of explicit PR URLs and auto-linked (webhook branch-matched) PRs from the `plan_pr` junction table, with nested review threads (`includeReviewThreads: true`), and each row is passed through `withRequiredCheckRollupStates()` so `check_rollup_state` reflects the required checks only. Non-URL entries and non-PR URLs from the plan's `pull_request` field are returned in `invalidPrUrls` rather than silently dropped. `tokenConfigured` gates the Full Refresh button visibility. `configuredUsername` is the resolved GitHub username (from `config.githubUsername` or the `gh` login), which the client needs to decide whether the viewer authored a PR — for example for the "Fix CI" gate.
- **`refreshPrStatus`** (`command`): Webhook-first when `TIM_WEBHOOK_SERVER_URL` is set — ingests webhook events, then pre-filters explicit PR URLs to only those already cached in the DB before syncing junction links, preventing any GitHub API fetches. PRs not yet seen via webhooks are reported as "not yet available from webhooks". When webhooks are not configured, syncs `plan_pr` explicit junction links and refreshes each PR from GitHub using `Promise.allSettled` for per-PR partial failure tolerance. Handles missing `GITHUB_TOKEN` gracefully (syncs links from cached URLs only). Returns `{ error?: string }` — the actual data is delivered by calling `getPrStatus({ planUuid }).refresh()` before returning, which causes subscribed clients to re-fetch the query automatically. When a plan has no PR URLs, always calls `syncPlanPrLinks(db, uuid, [])` to prune stale explicit rows (even in webhook mode); auto-linked rows are preserved. Refresh paths build the effective PR URL set from the union of explicit URLs and auto-linked junction rows.
- **`fullRefreshPrStatus`** (`command`): Escape hatch that bypasses webhook ingestion and refreshes plan PR status directly from the GitHub API. Mirrors the pattern used by `fullRefreshProjectPrs`. Triggered by the "Full Refresh" button in `PrStatusSection`, which is visible in both the populated state and the initial empty/error CTA state.

GitHub App installation tokens are intentionally separate from these PR status refresh paths. PR status, issue import, and review-thread user actions use the personal-token resolver (`GITHUB_TOKEN`, then `gh auth token`). On the server, app tokens are used only by explicit app-authenticated workflows such as `tim pr review-guide-comment` and `tim github-app ...`, and to supply [managed machines](runner.md#github-access).

### Project-Level PR View

Project-wide PR data is managed via remote functions in `src/lib/remote/project_prs.remote.ts`:

- **`getProjectPrs`** (`query`): Returns cached PR statuses for the project's GitHub repository, partitioned into `authored` and `reviewing` groups by the authenticated GitHub user. Response includes `tokenConfigured` and `webhookConfigured` flags used to gate UI elements.
- **`refreshProjectPrs`** (`command`): Webhook-first when `TIM_WEBHOOK_SERVER_URL` is set — calls `ingestWebhookEvents(db)` then refreshes the query from cache. When webhooks are not configured, falls back to `refreshProjectPrsService()` which fetches all open PRs from the GitHub API directly.
- **`fullRefreshProjectPrs`** (`command`): Escape hatch that always calls `refreshProjectPrsService()` (direct GitHub API) regardless of webhook configuration. Triggered by the "Full Refresh from GitHub API" button in the web UI, which is only shown when `tokenConfigured` is true.

### Data Flow

- `EnrichedPlan` (list views) includes `pullRequests: string[]`, `invalidPrUrls: string[]`, `issues: string[]`, and `prSummaryStatus: 'passing' | 'failing' | 'pending' | 'none'` — computed by canonicalizing plan `pull_request` URLs and matching directly against `pr_status.pr_url`, not via `plan_pr` junctions, ensuring cached data is shown even before junction links are populated. `invalidPrUrls` contains non-URL strings and non-PR URLs from the plan's `pull_request` field (categorized via `categorizePrUrls()`).
- `PlanDetail` (detail view) includes `prStatuses: PrStatusDetail[]` with nested check runs, reviews, labels, and review threads (loaded with `includeReviewThreads: true`).
- `PrStatusSection` uses `$derived(await getPrStatus({ planUuid }))` as its primary data source. An `$effect` calls `refreshPrStatus` on mount/plan change, which updates the DB and refreshes the query — the `$derived` expression automatically picks up the new data.

### Components

- **`PrDetail.svelte`** — PR detail view with flat action buttons and expandable description, review guide comment, check, review, and review-thread sections. The **Description** and **Review Guide Comment** sections come from the `getPrContent` query (`src/lib/remote/project_prs.remote.ts`), which reads `pr_status_content` and removes the hidden marker from the guide comment. Each section is hidden when its text is empty. `PrFixItemsSection.svelte` shows the review items that tim recorded for the PR (`getPrFixItems`), in groups by outcome. A decision whose thread was resolved on GitHub is not in the open group. `PrFixItemText.svelte` shows one item, here and on the Shepherd page. The component refreshes the query on `pr:updated` events for its PR. The Check Runs section shows a plain **"Fix CI"** button only when `canFixCi()` says that the viewer authored the PR and the effective (required-check) rollup is failing. The action starts a no-plan `tim pr fix-ci --pr ...` session through `startPrCiFix` and uses the same launch-state labels as the review-thread fixer.
- **`PrStatusSection.svelte`** — PR detail section rendered inside `PlanDetail`. Takes only `planUuid` as a prop and fetches its own data via the `getPrStatus` query. For each linked PR: title as GitHub link, state badge (open/merged/closed/draft), checks summary badge (passing/failing/pending), review decision, diff stats in full format ("N files changed, +A / -D" with green/red coloring), labels as colored chips. Expandable sub-sections for individual check runs, reviews, and review threads (with thread count and unresolved count in summary). Review threads section hidden when no threads exist. Renders warning banners for invalid PR entries (non-URL strings, issue URLs). Triggers `refreshPrStatus` command on mount which refreshes data (via webhooks or GitHub API depending on configuration) and updates the query automatically. Subscribes to `pr:updated` SSE events via `useSessionManager().onEvent()` in `onMount`; auto-refreshes when the event's `prUrls` overlap with the component's explicit PR URLs or auto-linked PR URLs from `prStatuses`. Includes a "Full Refresh from GitHub API" button (visible when `tokenConfigured` is true) that calls `fullRefreshPrStatus` to bypass webhooks — shown in both the populated header and the initial empty/error CTA state. **"Fix Unresolved" button** at the section level (visible when unresolved review threads exist) spawns `tim pr fix` via `startFixThreads` command; disabled when a session is already active for the plan. The spawned fixer refreshes linked PR data before launching the agent, injects unresolved review threads with PRRT IDs and grouped comments, replies/comments, and then resolves each fully handled review thread.
- **Shared CI action eligibility** (`src/lib/utils/ci_fix_eligibility.ts`) — `canFixCi(pr)` is a pure helper used by both PR status components and the server launch path. It requires the viewer/author check (`isOwnPr`) and `checkRollupToSummaryStatus(pr.status.check_rollup_state) === 'failing'`. The gate uses the rollup because individual check-run rows can be missing after webhook ingestion. The server wrapper `isCiFixEligibleForUsername(db, prStatus, username)` (`src/lib/server/ci_fix_eligibility.ts`) first applies `withRequiredCheckRollupState()` and compares the author with `normalizeGitHubUsername()`, so both sides judge the same effective rollup. Clients get that same effective rollup from `getPrStatus` / the PR detail loader, and the author name from `configuredUsername`.
- **Fix Conflicts action** — `PrDetail.svelte` shows **"Fix Conflicts"** in the action row when `isPrRebaseEligible()` (`src/lib/utils/pr_rebase_eligibility.ts`) says the PR is open and GitHub reports it as `CONFLICTING`. The action starts a no-plan `tim pr rebase --pr ...` session (headless command `pr-rebase`) through `startPrRebase`, which runs the same eligibility check on the server. It uses the shared launch-state labels and links to the active `pr-rebase` session.
- **Plan-level Fix CI action** — `PrStatusSection.svelte` shows **"Fix CI"** for an eligible linked PR and starts the plan-scoped `tim pr fix-ci <planId>` flow through `startCiFix`. The button uses the same launch-state labels and disables itself while the plan's CI-fix session is starting or active.
- **PR readiness badges on related plans** — `getPlanDetail` sets `prReadiness` (`PlanPrReadiness`: `none`, `draft`, `ready`, `merged`) on dependency, sibling, and base-plan summaries. It looks at the explicit and auto-linked PRs of each plan with cached status and ignores closed, unmerged PRs. `draft` means at least one open PR is a draft, `ready` means all open PRs are ready for review, and `merged` means all of the PRs are merged. `PlanDetail.svelte` shows `PlanPrReadinessBadge` in the Children and Sibling Plans lists when the value is not `none`.
- **Per-PR actions on the plan page** — each open PR card in `PrStatusSection.svelte` has a row of actions below the badges. **Fix Conflicts** shows when `isPrRebaseEligible()` is true and starts `startPrRebase` for that PR (it links to the active `pr-rebase` session when there is one). **Mark ready for review** / **Convert to draft** shows for the viewer's own PRs when a GitHub token is set and calls `togglePrDraftStatus`. **Request tim review** shows when a GitHub token is set and calls `requestTimReviewLabel`. It is disabled when the `tim-review` label is already on the PR. After a draft change or a review request, the component refreshes `getPrStatus` instead of reloading the page.
- **`pr_fix_launch_state.ts`** — `getFixButtonState(input, defaultLabel = 'Fix Unresolved')` returns the shared button label and disabled state ("Starting...", "Fix Started", "Session Active", or the default label). The CI buttons pass `'Fix CI'` as the second argument; `FixButtonState['label']` is a closed union, so a new button label must be added there too.
- **`PrCheckRunList.svelte`** — Expandable list of individual CI check runs within a PR. Shows name, status/conclusion with color coding, link to details URL. Handles both CheckRun and StatusContext source types.
- **`PrReviewList.svelte`** — Expandable list of PR reviews. Shows reviewer name, review state (approved/changes requested/commented/pending/dismissed) with appropriate styling.
- **`PrReviewThreadList.svelte`** — Flat list of PR review comment threads ordered by file path and line number. Each thread shows: file path + line number linked to GitHub comment (`#discussion_r{databaseId}`), resolved/outdated badges, diff hunk in `<pre>` block, and all comments with author, body (plain text), and timestamp. Resolved threads are collapsed by default (`<details>` element); unresolved threads are expanded. Copy button on individual comments formats structured text with file:line context via `formatReviewCommentForClipboard()` from `src/lib/utils/pr_display.ts`. Line number display uses fallback chain (`line ?? original_line ?? start_line ?? original_start_line`) since outdated threads often have null `line`. Comment permalink and diff hunk use first non-null value across all comments in the thread. **Action buttons on unresolved threads**: "Convert to Follow-up" creates a follow-up item from the thread (title from file:line, description from comment bodies + diff context, with `[source:review-thread:{threadId}]` duplicate guard); "Resolve" calls the GitHub GraphQL `resolveReviewThread` mutation and updates local cache; "Reply" expands an inline textarea for posting a reply. All actions use submission guards keyed by thread_id. Takes `planUuid` prop (plumbed from `PrStatusSection`).
- **`PrStatusIndicator.svelte`** — Compact colored dot badge for plan list views showing overall PR health. Green = all checks passing, red = any failing, yellow = pending, gray = no status data. Used in `PlanRow.svelte` and `ActivePlanRow.svelte` when `pullRequests.length > 0`. Status derived from `EnrichedPlan.prSummaryStatus`.

### PR Diff Tab

`PrDetail.svelte` has two tabs, **Overview** and **Diff**. The tab is the `tab` query parameter, and the route pages pass it as a prop (`readPrDetailTab`). `thread=<thread_id>` names a review thread to show; the **View in diff** links in the overview's thread list use it. The diff loads on the first visit to the tab and then stays mounted, so its scroll position and filters survive a visit to the overview.

- **Source of the diff** (`src/lib/server/pr_diff.ts`): No review guide, checkout, or workspace is necessary. `loadPrDiff` fetches the PR's `base_sha` and `head_sha` into the object store of the project's primary workspace (or last git root), and then uses `git diff` from the merge base, and `git cat-file` for file contents. The fetch makes no refs and does not touch the working copy, so it is safe in a clone that is in use. Git's object store is the cache, so the DB does not store the diff. Without a usable clone, the diff comes from the GitHub compare API; then unchanged lines cannot be expanded.
- **Components**: `PrDiffTab.svelte` loads the diff and shows a **Load new diff** button when the PR head moves. `PrDiffView.svelte` shows the diff. It shares `ReviewGuideFilesView`, `ReviewFileTree`, and `DiffStyleToggle` with the review guide. Files with more than 2000 changed lines start closed. Each file row in the tree shows its added and deleted line counts.
- **Review threads in the diff** (`src/lib/utils/pr_diff_threads.ts`): Each thread is an annotation on its line. GitHub gives no current line for most outdated threads, so `relocateThreadLine` finds the commented code in the current file from the diff hunk that is stored with the comment. These threads also show the original hunk, so the reader can compare the old and the current code. A thread on a line that the diff does not show goes to the closest line that it does show, with a note. Threads on files that are not in the diff are in a section below the files.
- **Moving between comments**: The sidebar lists the threads in diff order. It starts closed; the **Comments** button toggles it, and turning on **My comments** opens it. Click a card, use the arrow buttons, or press `n` / `p`. **My comments** and **Hide resolved** filter the diff, the sidebar, and the navigation. After a jump the view holds the thread in place for a short time, because diffs near it render late and change height.
- **New comments and reviews**: The gutter `+` button (click, or drag for more than one line) opens `NewReviewIssueModal`, and **Submit review** opens `SubmitReviewDialog`. Both are the review guide dialogs, with `noun="comment"`. The comments are `review_issue` rows in a `manual` review (`review.kind`), so the commands in `pr_review_submission.remote.ts` work without changes. `openPrDraftReview` gets or creates the manual review for the PR and the head commit on the screen. Line numbers are only correct on that commit, so when the PR gets new commits, unsent comments stay with their version and `PrDiffTab` shows a **Show that version** button. After a submit, the tab refreshes the PR from GitHub, and the sent comments come back as review threads. Render dialogs outside the `@container` element, because containment changes `position: fixed`.
- **Viewed files**: `pr_viewed_file` stores the hash of the patch that the user saw. The mark goes away when the patch of the file changes. A rebase that only moves line numbers keeps it. When the reader marks a file whose start is at or above the top of the view, `ReviewGuideFilesView` scrolls to the next file that is not viewed, because the closed file would otherwise pull later files out of view. The review guide's **Files** tab does the same.
- **Annotation context and state**: `Diff.svelte` renders annotations in its own template and moves each one into the node that the diff library shows. They are normal children, so they can use context-based components such as tooltips. Do not use `mount()` for them. It makes a separate effect root, and Svelte continues to update that root while it removes the view around it. The annotation then reads data that is gone, and the error leaves the old diff on the page (`PrDetailNavigation.svelte.e2e.test.ts`). `ReviewGuideFilesView` keeps the annotation array of a file while its content is the same, because a new array mounts the annotations again and would discard a reply in progress.

### Push-Based PR Updates via SSE

PR data is automatically pushed to connected browsers via `pr:updated` SSE events, eliminating the need for manual refresh in most cases.

**Server-side flow**: After webhook ingestion (both periodic polling and manual refresh), `emitPrUpdatesForIngestResult()` from `src/lib/server/pr_event_utils.ts` derives affected project IDs from PR URLs (via `getProjectIdsForPrUrls()`, which parses owner/repo, constructs repository IDs, and queries the project table) and calls `sessionManager.emitPrUpdate(prUrls, projectIds)`. The emission is guarded by `eventEmitter.listenerCount('pr:updated')` to skip DB lookups when no SSE clients are connected. SSE emission failures are logged with `console.warn` but don't fail the parent operation. The server also emits the event when a remote host changes [PR links or fix items](runner.md#pr-links-and-fix-items).

**Client-side handling**: Components subscribe via `useSessionManager().onEvent()` in `onMount` and check for relevant overlap:

- **`PrStatusSection`** checks if the event's `prUrls` overlap with its explicit PR URLs or auto-linked PR URLs from `prStatuses`, then calls `getPrStatus({ planUuid }).refresh()`.
- **`/prs/+layout.svelte`** checks if `event.projectIds` includes the current `projectId` (or always refreshes for "all" projects), then calls `getProjectPrs({ projectId }).refresh()`.

Shared overlap utilities live in `src/lib/utils/pr_update_events.ts`: `hasRelevantPrUpdate()` for URL set intersection and `shouldRefreshProjectPrs()` for project ID matching.

**Design note**: `eventEmitter.listenerCount('pr:updated')` is used instead of `sseSubscriberCount` to guard DB lookups, because `sseSubscriberCount` is incremented after event subscriptions are attached in `createSessionEventsResponse()`, creating a race window where events could be dropped during SSE setup.

## PR Shepherd

The Shepherd tab (`src/routes/projects/[projectId]/shepherd/`) lists the user's own PRs that are in the `pr_shepherd` table. See [PR Shepherd](database.md#pr-shepherd) for the data model and the server logic.

- **Data**: the page reuses `getProjectPrs` and its `authored` list. `EnrichedProjectPr.shepherd` is set for active shepherd rows. The page refreshes on `pr:updated`, like the PRs layout.
- **Model**: `buildShepherdList()` in `src/lib/utils/pr_shepherd.ts` groups open PRs into stacks with `groupPrsIntoStacks()` (base branch of one PR = head branch of another, same repo). It keeps a stack when at least one member is shepherded, so unwatched stack members show dimmed with a **Watch** button. Other open PRs go in the expanded "Your other open PRs" section, with the most recently updated first. Groups sort by root PR number.
- **Status**: `evaluatePrShepherd()` is pure and is also used on the server for notifications, so the page and the inbox always agree. Blocking items (conflicts, failing CI, changes requested, unresolved threads) give `needs_attention`. Being behind the base branch is a non-blocking hint.
- **Actions**: `ShepherdPrRow.svelte` shows a button for each attention item. It reuses `startPrRebase`, `startPrCiFix`, and `startFixPrThreads` with the shared `getFixButtonState()` labels. `updateShepherdedPrBranch` (`src/lib/remote/pr_shepherd.remote.ts`) calls GitHub's `updatePullRequestBranch` mutation with `REBASE` or `MERGE` and the cached head SHA as `expectedHeadOid`. `markPrReadyForReview` backs the **Mark Ready for Review** button on open draft rows, watched or not. `setPrShepherded` adds or removes a PR. These commands accept only the user's own open PRs.
- **Draft preparation**: `EnrichedProjectPr.draftPreparation` is set for an open draft whose `pr_draft_preparation` row is not `ended`. `ShepherdPrRow.svelte` then shows the label from `PR_DRAFT_PREPARATION_LABELS` instead of **Draft**, the number of open decisions (feedback on this PR, as in the inbox item), and the error with a **Retry** button (`retryPrDraftPreparation`, which wakes the `DraftPreparationRunner`). A prepared PR has a green **Mark Ready for Review** button. The state makes no statement about CI. The `proving` state shows **Running proof**.
- **Proof result in the Shepherd tab**. The list shows the stored proof summary for each linked plan immediately. When a row comes within 400 pixels of the visible area, `ShepherdPrRow.svelte` calls `getProofStatus` to apply manual checks and compare the proof with the PR head. The row shows the stored result until the comparison completes or if the request fails. The label links to the proof page.
- **Decisions**: `PrDecisionsSection.svelte` is in the right column of the page on large screens, and comes first on small screens. It has `id="decisions"` for links. Without open decisions, the Shepherd page shows its `emptyMessage`; without that prop the section shows nothing. **Decide all** calls `startPrDecide` one stack after the other, for each stack without a running fix session (`findActiveStackSession()`), on the PR that `getStackDecideTarget()` picks (`src/lib/utils/pr_decide_target.ts`): the PR with the largest scope count, and on a tie the one nearer the tip. It does not go to the session pages. Data comes from the `getStackDecisions` query (`src/lib/remote/pr_decisions.remote.ts`, with the logic in `src/lib/server/pr_decisions.ts`). The query refreshes on `pr:updated`, and when a `pr-fix` or `pr-decide` session starts or ends (`isPrFixSessionChange()` in `src/lib/utils/pr_fix_events.ts`). `PrDecisionStack.svelte` shows one stack and its **Decide** buttons. A button opens `PrDecideDialog.svelte`, which shows the items of the session (`getDecideScope()`, from `scopePrNumbers`) and an optional text field. The items have numbers that the user can write in the text. The list stays the same while the dialog is open. `numberDecisions()` (`src/tim/shepherd_bot/decision_numbers.ts`) makes the numbers for the dialog and for the prompt. `PrDecideLauncher` (`src/lib/components/pr_decide_launcher.svelte.ts`) has the state of the dialog and of the launch, one for each stack. `PrDecideAction.svelte` is the same button and dialog for one PR, on `PrDetail.svelte` and on the PR cards of `PrStatusSection.svelte`. It reads `getStackDecisions().current`, so the page does not wait for it, and it shows nothing without decisions in the scope of the PR. Each stack can collapse. A stack with an active session starts collapsed, after `sessionManager.initialized` is true. After that, only the user changes it. `startPrDecide` refuses when a session runs or starts in the stack (`getStackActivity()` in `src/lib/server/stack_sessions.ts`), and then spawns `tim pr decide <url> --auto-workspace --no-terminal-input`, with `--message=<text>` and `--item-ids=<ids>` when the user wrote a text. The IDs give the order of the items in the dialog, so the numbers in the prompt stay the same when the items change before the agent starts. The prompt tells the agent to apply the decisions in the text and to ask only about the other items. When the user submits text, the dialog closes immediately and the launcher stays on the page. If the launch fails, the dialog opens again with the text and the error. Without text, the launcher goes to the session page when the session connects. It does not do this for other sessions, or after a launch timeout of 30 seconds. The scope count comes from the same functions that the command uses. See `pr_fix_item` in [the database guide](database.md).
- In each decision stack, the item count on a PR opens the decide dialog for that PR and its predecessors. The count shows the items on that PR, while the dialog shows the full scope.
- **Stack merge**: `StackMergeDialog.svelte` is the **Merge…** button on single PR rows and in the header of each stack group (shown when `GITHUB_TOKEN` is set; the page load returns `tokenConfigured`). It passes the PR numbers of the tim stack, bottom first, to `getStackMergeInfo` (`src/lib/remote/pr_stack_merge.remote.ts`), which loads the live state with one GraphQL query (`fetchStackMergeInfo` in `src/common/github/stack_merge.ts`), including the native GitHub stack (`PullRequest.stack`) of the first PR that is in one. `buildStackMergeModel()` and `getStackMergeSelection()` (`src/lib/utils/pr_stack_merge.ts`) are pure: native stacks let any open PR be the top of the merge; inferred stacks only the bottom PR. `startStackMerge` calls `PUT /pulls/{n}/merge-async` (the only merge API that can merge a native stack) and `getStackMergeResult` polls it; `setStackAutoMerge` calls `enablePullRequestAutoMerge` / `disablePullRequestAutoMerge` with `includeStack` for native stacks. The server re-checks the target on GitHub and refuses a PR whose base branch is the head of another open PR when it is not in a native stack. This check and the GitHub requests for a merge or for turning auto-merge on are in `src/lib/server/pr_merge_operations.ts`, which the [merge tool of the agents](session-tools.md#pr-merges-and-auto-merge) also uses. `runStackMergeInBackground()` and `runStackAutoMergeInBackground()` (`src/lib/utils/run_stack_merge.ts`) run after the dialog closes and report in toasts. When a merge is final, the server refreshes the covered PRs and sends `pr:updated`.
- `PrDetail.svelte` has a **Watched** badge (a link to the shepherd page) and a "N behind base" badge when `behind_by` is set. It has no Watch button; add or remove PRs on the shepherd page.
- `PrReviewActionsMenu.svelte` is the **Review** popover on `PrDetail.svelte`. It combines mark ready for review (`togglePrDraftStatus`), the `tim-review` label (`requestTimReviewLabel`), and the reviewer picker (`requestPrReviewers`) into one submit, which runs the steps in that order. The submit does not wait: `runPrReviewActionsInBackground()` (`#lib/utils/run_pr_review_actions.ts`) runs the steps after the popover closes and reports the results in toasts, so the user can go to another PR and submit again. The component takes a `target` and optional `stackTargets` (the other open PRs in the `PrDetail` stack chain, same repo). `planPrReviewActions()` (`#lib/utils/pr_review_actions.ts`) finds the actions that apply to each selected PR. PRs run in parallel; the steps of one PR run in order. The server commands send a `pr:updated` event after they refresh the PR, so pages update without `location.reload()`. **Convert to draft** is a separate button in the same popover and also runs in the background.
- **Shepherd bot**: `ShepherdBotPanel.svelte` shows on numeric project pages. It reads `getShepherdBotStatus` (polled every 10 seconds) and toggles the bot with `setShepherdBotRunning`. `PrShepherdSummary.botEnabled` drives the **Bot** badge and the **Add to Bot** / **Remove from Bot** row buttons (`addPrStackToShepherdBot`, `removePrStackFromShepherdBot`). In a stack, the stack header has **Remove Stack from Bot** and the rows only offer **Add to Bot (from root)**. See [PR Shepherd Bot](database.md#pr-shepherd-bot) for the server side.

## Triage

The Triage tab (`src/routes/projects/[projectId]/triage/`, numeric projects only) shows the triage bot's ranked recommendations. See [Triage Bot](database.md#triage-bot) for the server side.

- **Data**: `getTriageBotOverview` (`src/lib/remote/triage_bot.remote.ts`) returns the setting and its revision, the active and latest runs, the candidates, and the ignored items. The page polls it every 10 seconds. **Find Work** calls `runTriageBot`.
- **Settings**: `TriageSettingsPanel.svelte` saves the `triageBot` project setting with `updateProjectSetting`, which validates it with `triageBotSettingSchema`.
- **Ignore**: `ignoreTriageItem` / `unignoreTriageItem`. A browser `prompt()` asks for an optional note.
- **Defer**: `deferTriageItem` / `undeferTriageItem`. A browser `prompt()` asks for an optional note. The server copies the candidate's details to the deferred row. The overview's `deferred` list shows in an open `<details>` section below the recommendations, with the same `itemRow` snippet as the candidates, so the same actions are available.
- **Start work**: `TriageStartDialog.svelte` loads `getTriageItemDetail`, lets the user change the title and content, add context, and choose Regular or Simple. It calls `prepareTriageItemWork`, then `startGenerate` or `startAgent` from `plan_actions.remote.ts` (so the usual host choice and duplicate checks apply). Then the dialog closes and the user stays on the Triage page.
- **Ask agent**: each item has a `SessionChatButton` with a trunk-chat target. Its `buildInitialPrompt` prop calls `buildTriageItemChatPrompt` (`src/lib/utils/triage_item_chat.ts`), which puts the item context and tool hints before the user's request. There is no separate data model: the request is an ordinary trunk chat session. The **Discuss...** button of the Boardflow inbox uses the same component with an `inboxThreadId` target. For it, the server builds the first message and selects the branch (`startBoardflowInboxChat`); see [Boardflow integration](boardflow-integration.md).

## Corrections

The Corrections tab (`src/routes/projects/[projectId]/corrections/`, numeric projects only) shows the report of `tim correct`: the mistakes that repeat in code reviews. It shows results and starts work, but it has no accept or reject buttons. The user records decisions with the CLI or in the review chat.

- **Data**: `getCorrectOverview` (`src/lib/remote/correct.remote.ts`) returns the interval, the latest run, and the latest run that has a report. These can be different runs, because a newer run can be active or can have failed. The page polls it every 10 seconds. `getCorrectReport` returns the Markdown of one run. It is a separate query, because the report is large and does not change.
- **Run now**: `runCorrect` calls `startCorrectRunForProject` (`src/lib/server/correct.ts`), which creates the run and starts `tim correct run --run-id <id>` in the primary workspace. The range is the last 30 days. When the process cannot start, the run is marked as failed.
- **Review with agent**: a `SessionChatButton` with the `correctReview` target. `startCorrectReview` builds the prompt on the server and starts a trunk chat. The browser sends only the executor and the model, so the dialog hides its text fields (`modelOnly`). When no class waits for a decision, the server returns a message and starts no chat.
- **Automatic runs**: `CorrectScheduleForm.svelte` saves the `correct` project setting (`correctSettingSchema`: `refreshIntervalDays`, a whole number from 1 to 365, or null for off) with `updateProjectSetting`.
- **Runner**: `CorrectRunner` (`src/lib/server/correct.ts`, started from `hooks.server.ts`) does a check every minute. It starts a run when the interval has passed since the last run of any kind, also a failed or manual one. The range is at least 30 days. When the last completed run with a full range is older, the range starts at that run, so that there is no gap. The runner ends a run as `interrupted` after 3 minutes without a heartbeat, when its process is gone, or after 2 hours. `onRunEnded` is called once for each run that ended while the runner was active, and `hooks.server.ts` uses it to send `inbox:updated`. The run is a separate process that can add an inbox item but cannot send events to the browser. The timer and the check for dead runs (`periodic_runner.ts`) are shared with `TriageBotRunner`.

## Scheduled

The Scheduled tab (`src/routes/projects/[projectId]/scheduled/`, numeric projects only) shows the scheduled tasks of a project, with a form to create and edit them, and the history of their runs. See [scheduled-tasks.md](scheduled-tasks.md) for the rules.

- **Data**: all functions are in `src/lib/remote/scheduled_tasks.remote.ts`. The tab polls each 10 seconds, and the run page each 5 seconds. The form shows the next three times of the schedule, which the server calculates, because `Bun` does not exist in the browser.
- **Run page**: `/projects/<id>/scheduled/runs/<runId>` (`getScheduledTaskRunPath`) shows the summary, the proposals, the custom data, and the result command with its output. For a run on a runner host, it also shows the name of the host. The button of the result command then starts the command on that host, and shows an error when the host is offline or does not have the project.
- **Run now**: enabled when the project has a primary workspace, or when its host policy names a runner host. When that host cannot start the run, the page shows the error of the server.
- **Proposals**: `ScheduledTaskProposalCard.svelte` is used on the run page and in the inbox. It saves the edits after a short delay, and the editor of each type is a separate component.
- **Boardflow types**: without credentials, the form does not let you select them. The editors get the projects and people from `getBoardflowLists`.
- **Runner**: `ScheduledTaskRunner` (`src/lib/server/scheduled_tasks.ts`, started from `hooks.server.ts`) does a check each minute. It uses `periodic_runner.ts`, as `CorrectRunner` does, and sends `inbox:updated` after a run ends.

## Inbox

### Push-Based Inbox Updates via SSE

The PR inbox uses the same push model with an `inbox:updated` event whose payload is `{ projectIds: number[] }` — only the affected projects, no item payload. The global toolbar query refreshes on every event. Project-scoped consumers can use the project IDs to skip unrelated refreshes.

**Server-side flow**: `processInboxSignals()` (`src/lib/server/inbox_producer.ts`) collects the project IDs it wrote rows for and, at the end of the batch, calls `sessionManager.emitInboxUpdate(projectIds)` — guarded by `hasInboxUpdateListeners()`, and skipped when no row was written. `emitInboxUpdate()` also ignores an empty array, so an idle tick produces no frame. The session manager gets into the producer through `ingestWebhookEventsWithInbox()` (`src/lib/server/webhook_ingest_orchestrator.ts`), which every ingest caller uses; web callers pass `getSessionManager` and the CLI passes nothing (no SSE clients exist there). See [Inbox](database.md#inbox) for the producer's relevance and filtering rules.

**Adding another event type** touches four places, and `inbox:updated` is the smallest complete example: the `SessionManagerEvents` map plus the server `eventTypes` array in `src/lib/server/session_manager.ts`, the payload type in `src/lib/types/session.ts`, the client `eventTypes` array in `src/lib/stores/session_state.svelte.ts`, and a case in `applySessionEvent` in `src/lib/stores/session_state_events.ts`. Like `pr:updated`, `inbox:updated` is a **no-op** in `applySessionEvent`: it changes no session-store state, and components subscribe directly through `sessionManager.onEvent()`. Omitting the client `eventTypes` entry is the silent-failure case — the server emits and nothing listens.

### Inbox Remote Functions

`src/lib/remote/inbox.remote.ts` is the only web entry point to the inbox. Every function takes `projectId` as a string that matches `/^(\d+|all)$/` — the same convention as `getActionablePrs` in `dashboard.remote.ts`.

- `getInboxItems({ projectId, includeRead })` reads undismissed rows through `listRecentInboxItems()`, enriches them, and returns `{ items, unreadCount, totalCount }`. Without `includeRead` it returns at most 50 unread rows (the toolbar bell); with `includeRead: true` it returns at most 100 rows including already-read ones (the full page). `unreadCount` and `totalCount` are separate indexed counts over the whole scope, not over the returned page, so the header counts stay correct when the limit truncates the list.
- `markInboxItemsRead({ ids })`, `markAllInboxItemsRead({ projectId })`, and `dismissInboxItem({ id })` call the matching `src/tim/db/inbox_item.ts` helper and then refresh the affected query scopes on the server, so open clients get fresh data without a round trip of their own.

**Refresh scopes**: each mutation helper returns the project IDs of the rows it actually changed (see [Inbox](database.md#inbox)). The command refreshes `getInboxItems` for `'all'` plus each distinct affected project ID, in parallel, and for **both** argument shapes (`{ projectId }` and `{ projectId, includeRead: true }`) — remote query caches are keyed by the full argument object, so refreshing only one shape leaves the other surface stale. The `'all'` scope is always refreshed because the toolbar bell subscribes to it; per-project scopes are refreshed only when a row in that project changed, so a no-op mutation costs one refresh instead of one per project.

**Cross-tab consistency**: each mutation also calls `sessionManager.emitInboxUpdate(projectIds)` through `emitInboxUpdateIfAvailable()`. Server-side query refresh only reaches the client that issued the mutation; the SSE event is what makes _other_ open tabs (and the bell alongside the page in the same tab) update after a mark-read, mark-all-read, or dismiss. The helper swallows a missing session manager, because tests and early startup have no SSE layer.

**Enrichment** lives in `src/lib/server/inbox_enrichment.ts` rather than in the remote file, so tests can call `enrichInboxItems(db, rows)` against an in-memory database with no SvelteKit request context. The full-screen inbox page uses the same function. Per row it adds:

- `viewHref` — the internal `/projects/{projectId}/prs/{prNumber}` route, but only when a `pr_status` row for that project and PR number exists locally (batched through `listExistingPrStatusProjectNumbers()` in `src/tim/db/pr_status.ts`). Otherwise it falls back to the external GitHub URL, so a link never points at a PR page the web UI cannot render. A `pr_draft_prepared` item links to the Shepherd page, which has the **Retry** and **Mark Ready for Review** buttons. That lookup resolves each project's `repository_id` to `owner`/`repo` first and then matches `pr_status` rows on owner, repo, and number (case-insensitively), instead of rebuilding a repository ID inside SQL. Both stages are chunked (500 project IDs, 200 pairs) so a large inbox cannot exceed SQLite's variable limit, and the result is filtered back against the deduplicated input pairs, so a project whose `repository_id` is not a parseable GitHub one simply yields no match.
  A `correct_report` row has no PR. Its `viewHref` is `/projects/{projectId}/corrections`. A `scheduled_task_result` row also has no PR, and links to the page of its run.
- `planHref` — set when exactly one plan links to the row's PR, resolved with one batched `getLinkedPlansByPrUrl()` call. A PR with several linked plans is ambiguous, so it gets no plan link.
- `action` — a launch descriptor `{ type, projectId, prNumber, planUuid? }`. Kind maps to type: `review_requested` → `review-guide`, `pr_comment` → `pr-fix`, `ci_failure` → `ci-fix`, `merge_queue_removed` → `github` (the external link is the action), and `pr_merged` / `pr_approved` / `review_thread_reply` / `shepherd_bot` / `pr_draft_prepared` → `null` (view-only). `review_thread_reply` means someone replied in a review thread where the user wrote a comment, on a PR the user does not own — running a PR fix there would edit another person's branch, so it gets a view link only. The descriptor only names the action; it does not spawn anything.

`src/lib/server/object_hrefs.ts` holds the shared `planHref(projectId, planUuid)`, `prHref(projectId, prNumber, prUrl)`, `correctionsHref(projectId)`, and `scheduledTaskRunHref(projectId, runId)` helpers. They are plain functions over IDs, used by both the inbox enrichment and the activity route (`src/routes/projects/[projectId]/activity/+page.server.ts`), which keeps its own job-type-specific `viewHref` logic on top of them.

### Toolbar Inbox Indicator

`InboxIndicator.svelte` is mounted in the global header. It queries `getInboxItems({ projectId: 'all' })`, so one bell aggregates unread items from every project. The query is consumed through its resource's `.current` value instead of top-level `await`; a temporary query error therefore does not tear down the always-mounted header.

The bell is always visible: blue with an unread-count badge when items are unread, dim gray otherwise. Hovering it opens a dark popover with up to 10 rows. Each row shows a kind icon, PR title, kind label, repository and actor, relative time, and an aggregation count when several events were combined. Because the bell query omits `includeRead`, every row in the popover is unread by definition — rows are styled unread unconditionally (tinted background, bold title, blue dot) rather than branching on `read_at`, which would render a read-looking row only in the moment between a mark-read click and the refresh. Pure display derivation (trigger label, count wording, per-kind icon key and label) lives in `inbox_indicator_state.ts` with its own unit test.

Opening the popover does not change read state. A row with an internal `viewHref` is a button that marks the item read and calls `goto()`; a row with an external `viewHref` is an anchor with `target="_blank" rel="noopener noreferrer"` that marks the item read on click. **Mark all read** appears only when something is unread and updates every project. The popover also has a loading state, an error state with a **Retry** button, and an **All caught up** empty state; mutation failures raise a toast through `extractRemoteErrorMessage` instead of breaking the header. The footer links to `/projects/{projectId}/inbox` using the current route's project, falling back to the first row's project, and is hidden when neither is known.

The popover's `open` state is bound so internal navigation can close it explicitly (`popoverOpen = false` before `goto()`, including in the footer link's intercepted click handler). A hover-triggered popover does not close by itself when the route changes underneath it, so without this it stays pinned over the destination page.

The component subscribes to `sessionManager.onEvent()` in `onMount()` and calls the inbox query's `.refresh()` when it receives `inbox:updated`. It removes that subscription on unmount. Because SSE is the primary update path, it also refreshes the query every 60 seconds as a polling fallback.

### Full Inbox Page

Route `src/routes/projects/[projectId]/inbox/+page.svelte` renders the full inbox. It has no `+page.server.ts` — data loads via `getInboxItems({ projectId, includeRead: true })` from the remote layer, so both read and unread items appear with distinct styling. The `projectId` comes from the route param and may be `'all'` or a numeric project ID.

The page and the toolbar bell show PR comments, replies in review threads, corrections reports, and results of scheduled tasks. New review decisions show only in the Decisions section of the Shepherd page.

`ScheduledTaskInboxSection.svelte` shows the undecided proposals of scheduled tasks above the table, grouped by run. It has its own query, because a proposal is not an inbox item: to read or dismiss the item does not decide on the proposals. The section is not visible when there are no undecided proposals. The bell counts only unread inbox items.

Layout follows the Activity page: `max-w-6xl` container, header with "Inbox" title plus `{unread} unread · {total} total` counts and a "Mark all read" button (rendered only when something is unread), a bordered table with `hover:bg-muted/40` rows, and a dashed-border empty state.

Each row shows:

- **Kind badge** with per-kind label and color pair following the `bg-{c}-100 text-{c}-800 dark:bg-{c}-900/30 dark:text-{c}-300` convention: review_requested (purple), pr_comment (blue), review_thread_reply (sky), pr_approved (green), pr_merged (violet), ci_failure (red), merge_queue_removed (amber), correct_report (teal), scheduled_task_result (indigo).
- PR title (falling back to `pr_url`), repository, actor, and the summary excerpt.
- Aggregated `event_count` with a per-kind noun ("3 comments", "3 failures") when greater than 1.
- Relative time (`formatRelativeTime(last_event_at)`) with the absolute first and latest event times in an `openOnHover` Popover.
- View link using the enriched `{href, external}` from `viewHref` — external links get `target="_blank" rel="noopener noreferrer"` and a `↗` suffix.
- Per-kind action button and a Dismiss button (icon-only with aria-label).

**Loading and error states** are three-way, not two-way: a spinner-style box only while loading with no data yet, a full-box error with **Retry** when the query failed and there is no data, and — when a _refresh_ fails but stale data is still in hand — an inline red banner with **Retry** above the still-rendered list. Collapsing the last case into the full-box error would blank out a working list on a transient refresh failure.

**Per-kind actions** reuse existing launch commands — no new spawn paths:

| Kind                                                                                             | Action           | Launch command                                                                                                         |
| ------------------------------------------------------------------------------------------------ | ---------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `review_requested`                                                                               | Run Review Guide | `startPrReviewGuide({ projectId, prNumber })`                                                                          |
| `pr_comment`                                                                                     | Fix PR           | `startFixPrThreads({ projectId, prNumber })`; prefers `startFixThreads({ planUuid })` when enriched with a linked plan |
| `ci_failure`                                                                                     | Fix CI           | `startPrCiFix({ projectId, prNumber })`; prefers `startCiFix({ planUuid })` when enriched with a linked plan           |
| `merge_queue_removed`                                                                            | View on GitHub ↗ | No launch — a plain external link to the PR page, suppressed when the row's view link is already the same external URL |
| `pr_approved` / `pr_merged` / `review_thread_reply` / `correct_report` / `scheduled_task_result` | (view only)      | No action button                                                                                                       |

The `projectId` passed to launch commands is always the item's own numeric project ID from the enriched action descriptor, not the route param (which may be `'all'`).

Each row has an `InboxLaunchAction.svelte` with its own [host choice and launch state](#host-choice-for-actions). On `already_running` with a `connectionId`, the page navigates to `/projects/{itemProjectId}/sessions/{connectionId}`. A failed launch or a failed navigation shows the error and a **Retry** button.

**Read semantics**: opening the page marks nothing read. Clicking a view link or an action button calls `markInboxItemsRead({ ids: [id] })` alongside the navigation/launch — the mutation is fired without awaiting, so it never blocks navigation, and its failure surfaces as a toast. "Mark all read" calls `markAllInboxItemsRead({ projectId })` scoped to the route's project (`'all'` marks everything). Dismiss calls `dismissInboxItem({ id })`. Unread rows are visually distinct: a blue-tinted row background, a blue dot with `role="img"` and an "Unread" label, and a semibold title.

**Live updates**: the page subscribes to `inbox:updated` via `sessionManager.onEvent()` and refreshes the query on that event. A 60-second polling fallback mirrors the toolbar indicator. Both are cleaned up on unmount. Refresh failures during these background updates are swallowed, since the visible refresh-error banner is driven by the query's own error state.

Pure display and state helpers are extracted to `src/routes/projects/[projectId]/inbox/inbox_page_state.ts` (`getKindBadge`, `getEventCountLabel`, `formatAbsoluteTime`, `getActionButtonConfig`) with a colocated unit test. The file must not start with `+` — SvelteKit rejects unknown `+` files in a route directory. The same rule applies to the page's `inbox-page.svelte.e2e.test.ts`.

### Tab and Keyboard Shortcuts

Tab descriptors are defined once in `src/lib/utils/tab_navigation.ts` as `BASE_TABS` and `PROJECT_TABS` (base tabs plus Triage, Settings, Corrections, and Scheduled). Both `TabNav.svelte` and the keyboard shortcut layer import from this single source of truth. **To add a tab, add a `{ label, slug }` entry to `BASE_TABS`** — rendering order, `Ctrl+1..N` shortcuts, and `Ctrl+Shift+N` project-switch preservation all derive from it automatically.

The current order for a numeric project is: Sessions (Ctrl+1), Active Work (Ctrl+2), Shepherd (Ctrl+3), Triage (Ctrl+4), Inbox (Ctrl+5), Plans (Ctrl+6), Pull Requests (Ctrl+7), Activity (Ctrl+8), Settings (Ctrl+9), Corrections, and Scheduled. The last two have no shortcut. They are last so that the other shortcuts do not change. All Projects has no Triage, Settings, Corrections, or Scheduled tab, so there Inbox is Ctrl+4 through Activity at Ctrl+7, and Ctrl+8 and Ctrl+9 do nothing.

`handleGlobalShortcuts` forwards **all** of Ctrl+1..9 to the tab callback (`TAB_DIGIT_MAX = 9`) and lets `resolveTabSlugForIndex()` decide validity — it returns `undefined` for an out-of-range index and for Settings on the all-projects pseudo-project. A digit cap in the key handler is a second, easy-to-forget copy of the tab count: the cap used to be 5, which silently made the Settings tab unreachable by keyboard once the list grew past five entries.

## Open Follow-up Items

The `tasks` array of a plan (stored in `plan_task`) holds follow-up items from review or from a user. The planner does not write it. The web interface does not show done/total counts. It shows an "N open follow-ups" badge (`OpenFollowUpsBadge.svelte`), and only when N > 0.

- Plan rows (`PlanRow.svelte`), dashboard ready rows (`ReadyToStartRow.svelte`), and Run Children rows (`RunChildrenPanel.svelte`) compute the open count from the counts in the server data (`taskCounts.total - taskCounts.done`, or `taskCount - doneTaskCount`).
- **`getPlanOpenFollowUpCount`** (`query.batch` in `src/lib/remote/plan_task_counts.remote.ts`): Returns `{ open }` for a plan by UUID (the `plan_task` rows that are not done). It gives a 404 for an unknown plan. `SessionDetail` uses it for the badge next to the plan link in the session header. `SessionRow` uses it when the live session stream has no plan tasks.
- The plan detail page and the session plan pane show a "Follow-up items" section (with the open count) only when the plan has items. Done items stay in the list with a done marker.

## New Project Page

`/projects/new` (`src/routes/projects/new/+page.svelte`) creates a project on the server or on a runner host. For the server, it uses the same create service as `tim project create` (`src/tim/projects/create_project.ts`). For a runner host, it uses `src/lib/server/project_host_create.ts` (see [Project create](runner.md#project-create)).

- **Entry points**: the "+" link under the project list in `ProjectSidebar`, the **New project** entry in `MobileProjectSwitcher`, and the **New project** button on `/projects/all/settings/projects`.
- **Route**: the static `projects/new` route has priority over `projects/[projectId]`, so the `[projectId]` layout does not run. The page renders `ProjectSidebar` itself with `selectedProjectId="new"`, so no project avatar is selected and the "+" link is current. The root layout uses `projectId = 'all'` on this route (tab bar, mobile switcher, New Chat), so `new` is never used as a project ID, and the last-project cookie does not change.
- **Steps** (`NewProjectForm.svelte`): step 1 chooses the host and the source (local repository, Git URL with an optional target directory, or directory with "Create the directory if it does not exist") and calls `detectNewProject`. Step 2 shows the detected values (`detectionRows()`), the problems, the adopt or convert notice, and a link to an existing user-created project. The user edits the name (prefilled with the suggested name) and the description. **Enable the project agent** is selected by default; it is absent for a conversion, and a stored setting of an adopted project stays. For a Git URL, the target directory is editable; a changed target needs **Check again** before the create. The create button is disabled when the action is `refuse`. After the create, the page calls `goto('/projects/<id>/sessions', { refreshAll: true })`, so that the root layout reloads the project list. A create error shows on step 2.
- **Host select**: the server is always first and preselected, also when the host list does not load. A host that is not online shows its state and cannot be selected. When the selected host goes offline, it stays selected, the page shows the reason, and **Check** is disabled. The page never changes to a different host. The directory fields list the directories of the selected host.
- **Runner host**: the check asks the host and writes nothing. An empty clone target means the default directory on the host. In step 2, a change of the target needs **Check again**, also when the user clears it. Step 2 also shows the **Host policy**: `Required` (preselected), `Default`, or `Any`. A new check from step 1 sets it to `Required`; **Check again** keeps the choice. The new project has no location on the server, so for now only chats and scheduled tasks run for it.
- **Helpers**: `src/lib/utils/new_project.ts` builds the host list, the detect and create requests, and the display rows. The create request pins the Git URL clone target to the detected target directory, when there is one.
- **Remote functions** (`src/lib/remote/projects.remote.ts`): `detectNewProject` (command, writes nothing) returns the service `ProjectDetection` with a `displayName` on `existingProject` and `conflictingProject`. `createProject` (command) returns `{ projectId, displayName, action }`. Both accept an optional `hostId`; an absent or empty ID and the server host ID mean the server. `createProject` accepts `hostPolicy` only for a runner host (default: `required` with that host). An unknown, revoked, or offline host gives a 400 error. The service throws `ProjectCreateRefusedError` for refusals (detection problems, a name in use, a failed clone, identity conflicts); the remote function converts it to `error(400, message)`. Other errors pass through as 500.
- **Sidebar**: a new project shows in the sidebar although it has no plans, because the automatic rule of `isProjectShownInSidebar()` is `origin === 'created'`.

## Settings

The Settings tab (`/projects/[projectId]/settings`) has sub-tabs. `settings/+layout.svelte` renders the sub-tab bar. `src/lib/utils/settings_tabs.ts` defines the sub-tabs (`settingsTabsForProject`, `settingsTabUrl`, `activeSettingsTab`).

| Sub-tab  | Route               | Contents                                                                                                                                                          |
| -------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project  | `settings`          | Name, description, location, archive, adopt, and delete (`ProjectIdentitySettings.svelte`), then the per-project settings in the database. Numeric projects only. |
| Global   | `settings/global`   | Settings that are saved in this browser (`localStorage`), for example review guide diff virtualization.                                                           |
| Projects | `settings/projects` | **Projects** (`ProjectsManager.svelte`): Active, Discovered, and Archived sections.                                                                               |
| Hosts    | `settings/hosts`    | The hosts of the remote runner feature. See [Hosts Page](#hosts-page).                                                                                            |

- Settings is a top tab in every context. In the all-projects context it is the last tab, so that the Ctrl+N shortcuts of the other tabs do not change (`ALL_PROJECTS_TABS` in `src/lib/utils/tab_navigation.ts`).
- The all-projects context has no Project sub-tab. `/projects/all/settings` redirects to `/projects/all/settings/global`.
- `resolvePreservedTabForProjectSwitch` keeps `settings` on a project switch. The sub-path is not kept: a switch to a project opens its Project sub-tab, and a switch to all projects opens Global.
- The Projects sub-tab has a **New project** button that opens `/projects/new` (see [New Project Page](#new-project-page)).
- The **Projects** sub-tab (`ProjectsManager.svelte`) groups the projects with `groupProjectsForManagement()` (`src/lib/stores/project.svelte.ts`). Each section is sorted by `displayName`.
  - **Active**: user-created projects (`origin === 'created'`) that are not archived, each with its `sidebarVisibility` control.
  - **Discovered**: projects that are not archived and whose `origin` is not `created` (`discovered`, or no origin), with **Adopt** and **Delete**. The section is hidden when it is empty.
  - **Archived**: archived projects of any origin, with **Unarchive** and **Delete**. The section is hidden when it is empty.
  - The eye button at the bottom of `ProjectSidebar` and the link in `MobileProjectSwitcher` open `/projects/all/settings/projects`. The sidebar marks the eye button as current only on that page. A hidden project cannot be reached from the sidebar, so this page is where you show it again.
- The **Project** sub-tab starts with a **Project** section (`ProjectIdentitySettings.svelte`):
  - **Name** and **Description** save with `updateProjectMetadata`, separately from the batched settings save, because they are project columns and not `project_setting` rows. A server error (for example a name that another project uses) shows next to the save button. An empty description clears it.
  - **Location** shows the primary workspace path (read-only, from the `getProjectHosts` query).
  - **Archive** / **Unarchive**, and **Adopt** for a discovered project.
  - **Delete project** opens `ProjectDeleteDialog.svelte`.
- `ProjectDeleteDialog.svelte` is used by both sub-tabs. While it is open it loads `getProjectDeleteSummary` and shows the counts of the records that the delete removes, and that files on disk are kept. **Cancel** changes nothing. **Delete** calls `deleteProject`, closes the dialog, and then calls `ondeleted`. The Project sub-tab goes to `/projects/all/sessions` with `goto(..., { refreshAll: true })`, before anything reloads the deleted project's data. The Projects sub-tab calls `refreshAll()`.
- A delete removes only database records. It never removes checkouts, plan files, or project directories.
- Every other action calls `refreshAll()` after it, so that the sidebar and every name site reload from the root layout data.
- An archived project is hidden from the sidebar, the mobile project switcher, and the Ctrl+Shift+number shortcuts (`isProjectShownInSidebar()` returns false before it checks `sidebarVisibility`). Its pages still open by URL, and a chat can still start there.

### Route Structure

- `settings/+page.server.ts`: Loads the current settings with `getProjectSettingsWithMetadata()` and the host policy. The hosts, the locations, and the primary workspace path come from the `getProjectHosts` query. It redirects the `all` context to the Global sub-tab.
- `settings/+page.svelte`: Form with controls for each known setting. Tracks dirty state and submits changed settings with the `updateProjectSettings` remote command.
- `settings/projects/+page.server.ts`: Loads the `sidebarVisibility` revision of each project (`sidebarVisibilityRevisions`). The project list comes from the root layout data. Each visibility change in `ProjectsManager` saves at once with `updateProjectSetting` and then calls `refreshAll()`.
- `settings/global/+page.svelte`: Reads the browser setting in `onMount` and writes it in a function binding of the switch.

### Remote Functions

`src/lib/remote/projects.remote.ts` has the project management functions. They call `src/lib/server/project_admin.ts`, which the [tools of the overseer](session-tools.md#project-and-host-tools) also use, and do not write project rows directly. Put a new check there, not in the remote function, so that it applies to both. Each one returns `error(404)` when the project does not exist.

- `updateProjectMetadata` (command): `{ projectId, name?, description? }`. Values are trimmed. An empty name is refused with 400; an empty description clears it. A name in use (case-insensitive) is refused with 400 and the service message.
- `archiveProject` and `unarchiveProject` (commands): `{ projectId }`. They call `setProjectArchived`.
- `adoptProject` (command): `{ projectId, name? }`. A project that is already user-created is refused with 409. A project with no name gets a unique default name.
- `getProjectDeleteSummary` (query): `{ projectId }`. Returns the counts from `getProjectDeleteSummary()` in `src/tim/sync/project_delete.ts` with `projectId`, `displayName`, and `repositoryId` (no full project row).
- `deleteProject` (command): `{ projectId }`. Deletes the project and its database records.

The management commands return `{ projectId, displayName, name, description, origin, archivedAt }`.

`src/lib/remote/project_settings.remote.ts` provides `updateProjectSetting`, which validates setting names against a `settingValueSchemas` registry and rejects unknown settings. Takes `{ projectId, setting, value }`.

`src/lib/remote/project_hosts.remote.ts` has the functions for the locations of a project on the hosts (see [Project setup](runner.md#project-setup)):

- `getProjectHosts` (query): `{ projectId }`. Returns the project kind, `hasRemote`, the primary workspace path, and each host with its state and location. It does not return the host policy, which the page loader gives with its revision.
- `setUpProjectOnHost` (command): `{ projectId, hostId, method: 'clone' | 'existing', path?, create? }`. `path` is necessary for `existing`. The command waits for the host, so a clone can take minutes. It returns `{ location, note? }`. A failed clone is a normal result with a `failed` location. A refused setup is a 400 error.
- `removeProjectHostLocation` (command): `{ projectId, hostId }`.
- Both commands refresh `getProjectHosts` and `getChatLaunchOptions`.

### Available Settings

- **Show in Sidebar** (`sidebarVisibility`: `'show' | 'hide'`, no setting means automatic): Controls whether the project shows in the sidebar. Automatic shows a project when its `origin` is `created` (also when it has no plans) and hides a `discovered` project. An archived project (`archivedAt` set) never shows in the sidebar or the mobile project switcher, but its pages still open by URL. To return to automatic, send an empty string, which clears the setting. `SidebarVisibilityControl.svelte` is the three-way control that both settings pages use.
- **Featured** (boolean, default `true`): Controls whether the project appears in the main sidebar list or is grouped in a collapsed "Other Projects" section at the bottom. The `ProjectSidebar` component splits projects into featured and non-featured groups using `$derived`. The "Other Projects" section auto-opens when the selected project is non-featured.
- **Abbreviation** (string, max 4 chars): Custom abbreviation for the project avatar in collapsed sidebar mode. Overrides the auto-generated abbreviation from `getProjectAbbreviation()`. Setting to empty string clears the override.
- **Color** (enum from `PROJECT_COLOR_PALETTE`): Custom avatar background color for collapsed sidebar mode. Overrides the auto-generated color from `getProjectColor()`. Setting to empty string clears the override.
- **Branch Prefix** (string, max 20 chars): Prefix for auto-generated branch names (e.g. `di/`). Overrides the config file `branchPrefix` value for this project. If the prefix doesn't end with `/`, `-`, or `_`, a `/` is automatically appended.
- **Automatic Plan Execution** (`autoRun` object): Enables execution of queued plans for this project and stores a required positive `maxConcurrent` limit. A plan with a saved development host runs there; other plans use the [tag rules](runner.md#tag-rules), then the [host policy](runner.md#background-work). A plan waits when its selected host cannot run it. The scheduler skips it before it fills a concurrency slot, so another runnable plan can start. The web service starts queued non-epic plans that are runnable (planned or simple), after their dependencies complete. Follow-up item done counts do not matter. The service counts the running plan sessions in the session manager (on all hosts, also host offline sessions) against the limit.
- **Hosts** (`hostPolicy`, no setting means any host): `ProjectHostSettings.svelte` edits the [host policy](runner.md#project-locations-and-host-policy): any host, a default host, or a required host. The page sends the policy in the settings batch only when it changed. Thus a policy for a removed host does not block a save of other settings. Any host sends an empty string, which clears the setting. The server refuses a host that is not registered. A warning shows when the policy names a host that does not exist or that has no ready location. The select also has the [managed machine providers](runner.md#choose-a-managed-machine). For a provider, the section shows the cost, and a warning when the provider cannot be used now. A stored policy that is not valid shows as not valid and asks for a new choice, and a save of other settings does not change it. Hosts of managed machines are not in the select or in the locations. The section also lists the server and each registered runner host, with the path, state, and error of the location:
  - The server row (the primary workspace) is read-only.
  - **Set up** shows for a runner host with no location or with a `failed` location. It opens `ProjectHostSetupDialog.svelte`. The button is disabled when the host is offline or revoked, and the row shows the reason.
  - **Remove** shows for each location on a runner host. It asks for a confirmation, which says that the files on the host are not deleted. Use it also for a "Setting up" location that stays after a server restart.
  - The page loads this data with the `getProjectHosts` query, and not in the page loader. On a `host:updated` event it refreshes only the query, so that unsaved settings stay.
- **Tag Rules** (`tagHostRules`, in the **Hosts** section): `TagHostRulesEditor.svelte` edits the ordered [tag rules](runner.md#tag-rules). As for the host policy, the page sends the rules only when they changed. The server refuses a changed list while one of its rules names a removed host, so remove that rule first. An empty list clears the setting.
- **Draft Preparation** (`draftPreparation: { enabled }`, default off): Reviews and fixes the draft PRs of an agent run when the run ends. The server controls the preparation. Its steps run on the host of the agent run or on the policy host (see [Background work](runner.md#background-work)). See `pr_draft_preparation` in [the database guide](database.md).
- **Project Agent** (`projectAgent` object, enabled for a new project, off without the setting): Enables the agent of the project, and sets its default agent and model and its events. A save applies at once, so a disable stops the processes of the agent. See [the setting](agent-conversations.md#setting).

### Hosts Page

`settings/hosts/+page.svelte` shows the server host and each runner host. It is the same in every project context. See [docs/runner.md](runner.md) for the feature.

- `src/lib/remote/hosts.remote.ts`. The commands call `src/lib/server/host_admin.ts`, which the [tools of the overseer](session-tools.md#project-and-host-tools) also use:
  - `listHostsWithStatus` (query) returns `HostView[]` (`src/lib/types/host.ts`). `listHostViews()` in `src/lib/server/hosts.ts` builds it. The result has no token hash. The state comes from `hostState()`: the server host is always `online`; a revoked host is `revoked`, also when it is connected; a host that the `RunnerHub` has connected is `online`; a host that never connected is `never_connected`; other hosts are `offline`. Without a hub, runner hosts are offline. Each reported project has `serverProject`, the server project with the same `repository_id`, or null ("not on server"). The report of the server host is built from the server DB with `buildRunnerReport()`.
  - `addHost` (command) returns the host ID, the token, the guessed server URL, and the `tim runner configure` command. The page shows them one time. A `HostIdError` becomes a 400 error with its message.
  - `createHostToken` (command) replaces the token of a runner host that never connected, and returns the same data as `addHost`. It refuses a host that connected, is revoked, or belongs to a managed machine with 409. Thus it cannot cut off a runner that works.
  - `revokeHost` and `removeHost` (commands) change the DB, then call `RunnerHub.disconnectHost()`, so that a connected runner is disconnected at once. The server host cannot be revoked or removed.
  - `addHost`, `revokeHost`, and `removeHost` refresh `listHostsWithStatus`.
- `HostCard.svelte` shows one host: state badge, markers for the server, managed, and ephemeral hosts, platform, version, last contact, last error, reported projects and workspaces, and the New token, Revoke, and Remove buttons (runner hosts only; New token only for a host that never connected; no New token or Remove button for the host of a [managed machine](runner.md#managed-machines)). `src/lib/utils/host_display.ts` has the labels.
- `ManagedMachines.svelte` and `ManagedMachineCard.svelte` show the [managed machines area](runner.md#status-cancel-and-retry). Hosts of managed machines show only there. The page also refreshes on the `managed:updated` event.
- The page refreshes the query on the `host:updated` SSE event (`sessionManager.onEvent`), and every 30 seconds as a fallback.

### Sidebar Integration

`getProjectsWithMetadata()` in `db_queries.ts` returns the project metadata (`name`, `description`, `kind`, `origin`, `archivedAt`) and `displayName`, sorted by `displayName` without regard to case. `displayName` is the stored name, or the name derived from `repository_id` (`getProjectDisplayName()` in `src/common/project_display.ts`). Every place in the web interface that names a project uses `displayName`; do not derive a name from `repository_id` in a component. The function also loads the `featured`, `abbreviation`, `color`, and `sidebarVisibility` settings for each project, adding them as fields on `ProjectWithMetadata` (`featured: boolean` defaults to `true`; `sidebarVisibility` is `'auto' | 'show' | 'hide'` and defaults to `'auto'`; `abbreviation?: string` and `color?: string` are optional). `getSidebarOrderedProjects()` in `src/lib/stores/project.svelte.ts` keeps only the projects for which `isProjectShownInSidebar()` is true, featured first. The sidebar and the Ctrl+Shift+number project shortcuts both use it, so they stay in the same order. The sidebar's "All Projects" link keeps the current tab when the all-projects context has it (`settings` too), and falls back to `sessions` for a project-only tab such as Corrections.

### Collapsible Sidebar

The `ProjectSidebar` component supports two modes controlled by `sidebarCollapsed` from `UIStateStore` (default: collapsed):

- **Collapsed mode** (~48px wide): Column of colored rounded-square avatar buttons with 2-letter abbreviation text. "All Projects" shows "ALL". Each project uses custom abbreviation/color from settings if set, otherwise auto-generates via `getProjectAbbreviation()` / `getProjectColor()` from `src/lib/stores/project.svelte.ts`. Selected project has blue highlight. Featured and unfeatured projects separated by a thin divider. Toggle button (chevron) at top expands.
- **Expanded mode** (w-56): Full sidebar with project names, plan counts, and attention indicators. Collapse toggle in the "Projects" header row.

Auto-generation utilities in `src/lib/stores/project.svelte.ts`:

- **`getProjectAbbreviation(displayName)`**: Splits on spaces, dashes, underscores, dots; takes first letter of first two words (uppercase). For `owner/repo` format, owner is first word. Single word → first two letters.
- **`getProjectColor(displayName)`**: Hashes display name to an index into `PROJECT_COLOR_PALETTE` (predefined hex colors that work on light and dark backgrounds). Deterministic.

## Sessions Tab

The Sessions tab (`/projects/[projectId]/sessions`) provides real-time monitoring of tim agent processes via a WebSocket + SSE architecture.

### Server Infrastructure

The sessions system uses a discovery-based architecture where the web GUI discovers and connects to agent processes:

1. **Agent-side embedded servers**: Each tim long-running command (`agent`, `generate`, `chat`, `finish`, `review`, `run-prompt`, `shell`) starts its own embedded WebSocket server via `HeadlessAdapter`. The server broadcasts output messages, supports replay for late-connecting clients, and routes incoming prompt responses and user input. Session discovery is via PID info files in `~/.cache/tim/sessions/`. See the README "Embedded Session Server" section for environment variable configuration.

   **PTY sessions** (`tim shell`): When a session is marked `pty` in its `session_info`, it streams raw terminal bytes instead of structured output messages. See [PTY Sessions](#pty-sessions) below for the distinct protocol and replay behavior.

2. **Session discovery client** (`src/tim/session_server/discovery.ts`, with the `SessionManager` adapter in `src/lib/server/session_discovery.ts`): The web interface discovers agent processes by scanning `~/.cache/tim/sessions/` for session info files and connects to each agent's embedded WebSocket server as a client. Uses `fs.watch()` with debounced re-scan (500ms) for real-time discovery of new/removed processes, plus periodic reconciliation polling (30s) for PID liveness checks and stale file cleanup. Handles connection retry with exponential backoff (100ms to 5s) for cases where the PID file appears before the server is ready. Enforces loopback-only connections: non-loopback hostnames in session info files are rejected with a warning (full `127.0.0.0/8` range and `::1` accepted; wildcard binds like `0.0.0.0` and `::` are mapped to `127.0.0.1` and `[::1]` respectively). Processes with `token: true` are skipped (bearer token auth deferred to remote workspace plans). Survives HMR via the session context singleton pattern.

3. **Tim-gui WebSocket server**: The web interface also runs a WebSocket server on port 8123 for the HTTP notification endpoint and the browser-facing PTY relay (`/pty`, see [PTY Sessions](#pty-sessions)).

- **WebSocket server** (`src/lib/server/ws_server.ts`): Listens on port 8123 (configurable via `TIM_WS_PORT` env var or `headless.url` config). Accepts HTTP POST notifications at `/messages`, browser PTY websocket upgrades at `/pty`, `tim runner` connections at `/tim-runner`, and the runner HTTP API at `/tim-runner/api/*`. It listens on `127.0.0.1` by default. See [WebSocket Server Access](#websocket-server-access) for the authorization rules. It is not used for agent session connections (those go through the discovery client). Message parsing uses shared utilities from `src/logging/headless_message_utils.ts`.
- **Session discovery client** (`src/tim/session_server/discovery.ts`): Watches the session directory, manages WebSocket client connections to discovered agent processes, and passes messages to a `SessionDiscoverySink`. The server sink (`src/lib/server/session_discovery.ts`) feeds them into SessionManager via `handleWebSocketConnect/Message/Disconnect`. `tim runner` uses the same client with a relay sink. Uses the session info file's `sessionId` as the `connectionId` for SessionManager. Session registration is gated on validated `session_info` (sessionId must match PID file); reconnections to existing offline sessions buffer messages until `replay_end` to protect existing session history.
- **Session manager** (`src/lib/server/session_manager.ts`): Central state management singleton. Tracks active/offline/host_offline/notification sessions, passes structured messages through to the client as-is (category set to `'structured'`), handles replay buffering, prompt tracking, and project resolution from DB. Display category computation (lifecycle, llmOutput, toolUse, etc.) is done client-side via `src/lib/utils/message_formatting.ts`. Also tracks SSE subscriber count via `registerSSESubscriber()`/`unregisterSSESubscriber()` and broadcasts `notification_subscribers_changed` messages to all connected agents when the count crosses the 0↔1 boundary, enabling agents to suppress duplicate command-based notifications when the web UI is open. Newly connected agents receive the current subscriber status immediately on WebSocket connect.
- **Session context** (`src/lib/server/session_context.ts`): HMR-safe singleton (uses `Symbol.for`) exposing `getSessionManager()`, `getWsConnections()`, `getSessionDiscoveryClient()` / `setSessionDiscoveryClient()`, `getWebhookPoller()` / `setWebhookPoller()`, `getRunnerHub()` / `setRunnerHub()`, and `getRemoteSessionRelay()` / `setRemoteSessionRelay()` for use by SSE and API routes.
- **Runner hub** (`src/lib/server/runner_hub.ts`): Keeps the open `tim runner` connections by host ID, checks `hello`, answers `ping`, stores reports, closes connections without a heartbeat, and removes old ephemeral hosts. The online state is in memory only. Each change of a host calls `SessionManager.emitHostUpdated(hostId)`, which sends the `host:updated` SSE event (`{ hostId }`). See [docs/runner.md](runner.md).
- **Remote session relay** (`src/lib/server/remote_sessions.ts`): Shows the sessions that runner hosts relay. `ensureRunnerHub()` creates it and sets it as the session handler of the hub. A remote session has the connection ID `<hostId>:<sessionId>` and non-null `hostId` and `hostName` in `SessionData`. See [Session relay](runner.md#session-relay).
- **Server init** (`src/hooks.server.ts`): Starts the WebSocket server, session discovery client, webhook poller, Slack review-request notifier, runner hub, and operation log pruner on SvelteKit boot via the `init` export. `ensureRunnerHub()` creates the row of the server host (its `nodeId`, host name, platform, and version) and starts the hub. The init tracks the hub for rollback, and the shutdown handler stops it before the WebSocket server. `startWebSocketServer()` gets the hub through a `getRunnerHub` getter, so that a hub that is created after HMR is used. The services for the [session tools](session-tools.md) and the [agent conversations](agent-conversations.md) start before session discovery, so that they see each session that connects, and stop before it. The pruner runs in all configurations (see [Operation Log Retention](plan-operations-guide.md#operation-log-retention)).

### Remote sessions

Sessions on a connected runner host show in the session list and the session detail with a host badge (the host name). Local sessions have no badge, but a child session in the list always shows its host. A remote session without a Git remote is in its own group for each host; the group label has the host name in parentheses.

Session statuses:

- `active`: the session runs. Its host is connected, or it is a local session.
- `host_offline`: the runner of the session's host disconnected while the session was active. The transcript stays. Controls are not available, because they need `status === 'active'`. The session is not pruned, not dismissed, and does not cause a "session ended" notification. `isSessionRunning()` in `src/lib/utils/session_status.ts` counts it as running for plan and PR checks.
- `offline`: the session ended.
- `notification`: an HTTP notification. Always local.

The plan actions of the session page (**Run Agent** and the attention actions) are available for sessions of all hosts. They start on the [host choice of the page](#host-choice-for-actions), which is not always the host of the session. They are hidden when the server does not have the plan. Images of remote sessions are fetched through the runner. See [Session relay](runner.md#session-relay).

### Parent and Child Sessions

A chat can start other sessions. See [session-tools.md](session-tools.md). `SessionData.parentChatId` is the chat ID of the session that started this one. `SessionManager` sets it from the `launched_chat` row each time it gets `session_info`, and only when the session runs on the host of the launch. The session itself cannot set it.

- `nestChildSessions()` in `src/lib/utils/session_nesting.ts` moves a child directly below its parent, also when the child is in another project group or on another host. A child stays in its own group when its parent is not in the list, for example after the user dismissed the parent. The function removes a group that has no sessions left, and it keeps each session when the records make a cycle.
- `sessionGroups` uses this function, so the count of a group, its collapse button, and the keyboard navigation use the order on the screen. `SessionGroup.nestingLevels` gives the indent of each child. When a parent ends, it moves to the end of its group together with its children.
- `SessionRow.svelte` indents a child and always shows its host (**Server** for the server machine).
- `SessionRelations.svelte` in the session header shows a **Started by** link in a child, and the children with their state in a parent. The links use the project of the target session.
- A message from another session (`source: 'session'` on `user_terminal_input`) has a different color and the label "From session: NAME".

### Message Processing

- Incoming agent messages follow the headless protocol: `session_info` → `replay_start` → historical messages → `replay_end` → live messages
- **Dynamic session info updates**: The headless adapter can re-send `session_info` after initial handshake (e.g., after workspace switching in `setupWorkspace()`). The server handler is idempotent — it replaces `session.sessionInfo`, recomputes `groupKey`, `projectId`, and `parentChatId`, and emits `session:update`. The web UI re-groups the session automatically via reactive `sessionGroups`.
- Messages during replay (`replay_start`..`replay_end`) are added to the session's message list but NOT emitted as SSE events
- **Replay prompt suppression**: Prompts received during replay are deferred to internal state (`deferredPromptEvents` array in `SessionInternals`) rather than stored in `session.activePrompts`. On `replay_end`, all deferred prompts are promoted to active prompts and emitted individually. `getSessionSnapshot()` and `cloneSession()` strip `activePrompts` while `isReplaying` is true. `sendPromptResponse()` rejects during replay as a safety guard.
- Each message becomes a `DisplayMessage`. Structured messages are passed through with `body: { type: 'structured', message: StructuredMessagePayload }` and `category: 'structured'`. The client computes display categories and formatting via `src/lib/utils/message_formatting.ts`. Non-structured TunnelMessages (log/error/warn/stdout/stderr) retain server-side formatting into text/monospaced body types with `category: 'log' | 'error'`. Messages carry the optional `agentName` from the tunnel or headless adapter, and `SessionMessage` renders it as the message source. stdout/stderr also carry an optional `origin` (`'lifecycle'`) propagated from the `writeStdout`/`writeStderr` logging calls (tagged by `LifecycleManager` in `src/tim/lifecycle.ts` and threaded through the tunnel protocol). `SessionDetail` hides `origin === 'lifecycle'` messages by default behind a header toggle; terminal/log-file rendering ignores `origin`.
- Debug tunnel messages are suppressed
- Non-tunnel `agent_session_end` structured messages set `triggersNotification` when the session's `session_info.interactive` flag is true, except for explicitly opted-out session commands such as `agent` and `review-guide`. The client uses this for browser notifications and the blue attention dot, so new interactive commands should set `interactive: true` in headless session metadata rather than adding command names to a web UI allowlist. An agent process is an exception: the browser notification for a successful turn does not show when a [report of the agent](agent-conversations.md#browser-alerts) replaces it.
- `MessageCategory` on the wire is simplified to `'log' | 'error' | 'structured'`. The richer display categories (lifecycle, llmOutput, toolUse, fileChange, command, progress, error, userInput) are computed client-side from the structured message's `type` field via `getDisplayCategory()`.

### Live process tree and targeted termination

Each live headless session has an in-memory `SessionProcessRegistry`. The registry is the
authoritative source for the session process tree. It is not stored in the plan database or in
job history. A node has these main fields:

- `processId` — an opaque, session-scoped ID. It is not an OS PID and must not be used as one.
- `parentProcessId` — the tree parent. A `tim` node is a child of an executor. An executor is a
  child of a `tim` node.
- `kind`, `label`, `ownerProcessId`, `startedAt`, and `state` — the process kind, display label,
  direct control owner, start time, and one of `starting`, `running`, `exited`, or `orphaned`.
- `control` and `threadId` — the controls available for an executor (`terminate`, `end`, or
  `both`) and an optional provider execution ID.
- `pid`, `command`, and `startIdentity` — optional OS details. `startIdentity` is an opaque
  `ps lstart` value. The UI also keeps `endedAt`, exit code, and signal details when a process
  exits.

`command` is diagnostic metadata for display. Provider prompts can make a command line very long,
so validation allows up to 64 KiB and `startIdentity` up to 2048 characters. Registration and
update paths normalize a longer command to a bounded value with a `…[truncated]` suffix before it
reaches the registry, whether it arrives from the local owner, the tunnel client, or the tunnel
router. This normalized value never feeds a process-identity check; each owner keeps the full
captured command privately for that purpose.

The registry returns a stable parent-before-child order. This makes a tree such as
`root tim -> orchestrator executor -> subagent tim -> subagent executor` and parallel executor
branches deterministic. The registry is active only when a headless server or an inherited
tunnel is available. A normal CLI run without either transport keeps its existing behavior.

#### Process identity propagation

The root `HeadlessAdapter` creates the root `tim` node and sets these environment variables for
tracked children:

| Variable                | Meaning                                                      |
| ----------------------- | ------------------------------------------------------------ |
| `TIM_SESSION_ID`        | The live session ID.                                         |
| `TIM_PROCESS_ID`        | The opaque ID of the current node.                           |
| `TIM_PARENT_PROCESS_ID` | The opaque tree parent of the current node.                  |
| `TIM_OWNER_PROCESS_ID`  | The `tim` node that owns the current executor, when present. |

Executor spawn helpers create a new opaque executor ID and pass the explicit relationship values
to the child. A nested `tim` command reads these values, registers itself below the executor that
started it, and replaces the values for its own children. It then owns its direct executors. This
prevents stale parent or owner values from leaking into a new root child.

#### Lifecycle and protocol direction

The existing Unix-socket tunnel keeps its output, prompt, and user-input behavior. Process
lifecycle messages use JSONL in the client-to-server direction:

- `process_register` adds a `tim` or `executor` node. Executor nodes can declare `control` as
  `terminate`, `end`, or `both`, and can include a provider-specific `threadId`.
- `process_update` changes mutable metadata such as PID, command, start identity, thread ID, or
  state.
- `process_exit` records normal completion and exit details.
- `process_remove` removes one node, optionally with its subtree.
- `terminate_executor_result` returns a result from an owner that handled a targeted request.

The tunnel server validates each message and binds each registered `tim` owner to the stable
client channel that sent it. It accepts an executor only when its owner is a registered `tim`
node on that same channel. A server-to-client `terminate_executor` message can then reach only
that owner. User input remains broadcast to tunnel clients, as before; process control is
targeted.

The embedded session WebSocket uses these agent-to-server messages for the browser session:

- `process_tree_snapshot` is a complete, ordered tree sent during every connection replay,
  before normal output replay (or before PTY scrollback for a PTY session).
- `process_tree_update` is a complete, ordered tree sent after each live registry change. The
  client does not need to reconstruct the tree from individual lifecycle events.
- `executor_termination_result` carries the correlated `requestId`, opaque `executorId`, result
  status, and an optional error.

The server-to-agent message `terminate_executor` carries the request ID, opaque executor ID, and
an optional `action` (`terminate` or `end`). It is separate from `end_session` and
`force_end_session`, which remain session-wide controls.

#### Ownership and safe control

The root registry routes a targeted request to the tunnel channel bound to the selected executor's
`tim` owner. An executor owned by the root `tim` process uses the same owner API without a tunnel
hop. The web server never accepts an arbitrary PID and never signals a PID from the browser.

Before an owner sends `SIGTERM`, it must have the direct-child handle and captured process
metadata. It takes a fresh process list and requires all of these values to match:

1. PID
2. PPID equal to the current owner process
3. full command, compared against the command the owner captured from the process list
4. opaque `lstart` start identity

A missing process is already exited. A process-list failure, or a child whose process-list details
were never captured, is unknown and is not permission to signal. A mismatch is a stale target and is not signalled. `ESRCH` from the signal operation means
that the process exited during the race, so the stop is treated as complete. Other signal errors
are reported and the live handle remains retryable.

The remote commands `terminateExecutor` and `endExecutor` validate the opaque ID, send the
targeted request through the session WebSocket, and wait up to 10 seconds for the correlated
result. The adapter uses `requested` as its immediate result when it routes a nested request. The
web action then waits for the owner result. Direct root-owner requests normally return
`terminated`, `already_exited`, or `ended`; nested requests return the owner's final result.
Results are grouped as follows:

- success: `terminated`, `requested`, `already_exited`, `ended`;
- safety: `stale_target`, `unknown_process_state`;
- signal: `signal_failed`;
- graceful end: `end_not_supported`, `end_failed`;
- target validation: `unknown_executor`, `not_executor`, `not_owned`, `owner_not_registered`;
- routing: `owner_not_connected`, `send_failed`, `request_timeout`;
- session or client failure: `offline`, `session_not_found`, `request_failed`.

The UI reports these statuses instead of treating a failed or stale control request as successful.

Graceful end is an owner capability, not a signal operation. For example, Codex app-server
owners call `turn/interrupt` for the selected thread and then let that executor finish its normal
cleanup. A shared app-server has no new child process for each `tim subagent`, so the owner
registers a logical `Codex thread` executor node with no PID and the thread ID in its metadata.

#### Process-control implementation boundaries

The common session-process module is the type and validation authority for node, lifecycle, and
termination payloads. Tunnel and headless parsers delegate to these validators, so a payload
cannot be valid in one transport and invalid in the other. `SessionProcessOwner` receives one
domain lifecycle sink: the root uses a registry adapter and a nested `tim` process uses a tunnel
adapter. Common process code does not depend on tunnel message types.

`TunnelProcessRouter` owns channel authorization, owner cleanup, and targeted control routing.
It keeps channel capabilities only; the session registry remains the only process tree. Executor
tunnel servers are created through `createExecutorTunnelServer()`, which obtains the current
registry from the owner context. When the context is inactive, the lifecycle sink and router are
safe no-ops and normal non-headless CLI behavior is unchanged.

#### Session state and reconnect behavior

`SessionManager` keeps `processTree` in `SessionData` and emits `session:process-tree` for both
snapshots and live updates. The SSE `session:list` snapshot includes the current tree, and the
SSE stream sends later `session:process-tree` events without a page reload. The client store
replaces the tree with each complete snapshot and copies each node, so replay and live updates
converge to the same state. A reconnect receives the current complete tree again. When the agent
WebSocket disconnects, the offline session clears its process tree; a later reconnect restores it
from the next snapshot.

Normal executor exit removes the direct-child control handle and leaves an `exited` node for the
live session view. When a `tim` owner exits, its live descendants become `orphaned`. A tunnel
client disconnect removes the nodes owned by that channel and their subtrees. Late exit and
removal messages are safe and idempotent. The root adapter removes all process tracking during
session teardown and restores the previous environment values.

#### Session controls and UI behavior

The Session Detail page renders active (`starting` or `running`) nodes as an accessible
`role="tree"` list. The underlying registry can retain exited and orphaned nodes for lifecycle
tracking, but the UI does not display them. Each visible row shows the kind, useful label, lifecycle
state, elapsed time, and PID when available. A live executor row in an active session exposes only
the controls declared by that node. **End** requests graceful executor shutdown. **Terminate**
sends the safe SIGTERM operation. Both controls require confirmation, show a live status, and
announce the result through an `aria-live` region and a toast. A logical executor such as a shared
Codex thread has an End control but no PID. `tim` rows, exited rows, orphaned rows, offline
sessions, and notification sessions do not get targeted controls.

**End Session** remains graceful and uses the current executor-specific path. Claude closes its
input or uses its existing fallback; Codex app-server interrupts the active turn; and a PTY
session closes its terminal. **Force End** first asks the root registry to terminate every live
registered executor, routing nested requests to their owners, and then runs the executor-specific
force path. Root adapter shutdown also fans out termination requests before it tears down the
session server. These actions do not change the targeted Terminate action into a session-wide
PID operation.

Process state is ephemeral. It exists only while the session manager or tim process is alive and
is never written to the plan database or job history.

### PTY Sessions

The `tim shell` command (`src/tim/commands/pty.ts`) runs an interactive login shell (`zsh -l` by default, overridable via `--shell` / `$SHELL`) inside a `Bun.Terminal` PTY in a prepared workspace, and exposes it as a `pty` session over the same embedded-server / discovery transport as other sessions. PTY sessions use a **distinct, raw-byte protocol** that bypasses the structured-message and replay machinery:

- **`session_info.pty: true`** marks the session as a PTY. The handshake also carries the initial `cols`/`rows`. PTY sessions never run the structured replay sequence — no `replay_start` / `replay_end` is emitted.
- **`pty_output`** (agent→client): raw terminal bytes from the PTY `data` callback, base64-encoded inside a JSON frame (`{ type: 'pty_output', data }`). Broadcast live to all connected clients via `HeadlessAdapter.broadcastPtyOutput()`.
- **`pty_input`** (client→agent): raw keystroke bytes, base64-encoded (`{ type: 'pty_input', data }`). Decoded and written to `terminal.write()`.
- **`pty_resize`** (client→agent): `{ type: 'pty_resize', cols, rows }`, forwarded to `terminal.resize()`.

These message types are defined in `src/logging/headless_protocol.ts` (`HeadlessPtyOutputMessage`, `HeadlessPtyInputServerMessage`, `HeadlessPtyResizeServerMessage`) and validated by the parsers in `src/logging/headless_message_utils.ts`.

**Agent-side raw scrollback buffer.** Instead of structured replay, the `HeadlessAdapter` keeps a bounded raw-byte buffer of recent PTY output (`maxPtyBufferBytes`, default 512 KB — roughly one screenful plus modest scrollback), evicting oldest bytes when over the cap. On each new client connection the entire buffer is resent as `pty_output` frames, so a late-joining or reconnecting client (e.g. after a web-server restart) renders a populated screen. The buffer lives on the agent because it survives web-server restarts and discovery re-fetches `session_info` on every reconnect.

**Lifecycle.** `end_session` closes the PTY/shell gracefully (`terminal.close()`); `force_end_session` sends `SIGTERM` to the shell process. When the shell process exits, the PTY closes, the adapter is torn down, and the session-info file is removed.

**Token-less embedded server.** `SessionDiscoveryClient` skips token-authenticated sessions, so `tim shell` starts its embedded server without a bearer token (`createHeadlessAdapterForCommand({ ..., disableBearerToken: true })` in `src/tim/commands/pty.ts`, threaded through `src/tim/headless.ts`). This forces the token off even when `TIM_WS_BEARER_TOKEN` is set, so the web server can discover and connect to the PTY agent.

#### Web-server relay (agent ↔ browser)

The web server is the middle hop: it relays raw PTY bytes between the agent (via `SessionDiscoveryClient`) and browser clients. The agent→server hop reuses the discovery-client transport (the web server is a client of the agent's embedded server), so a web-server restart reconnects to still-running PTY agents and re-fetches `session_info`. PTY frames ride opaquely as base64 over both JSON-text hops — the relay never decodes them.

- **`SessionManager` threading** (`src/lib/server/session_manager.ts`): `session.pty` is set from `session_info.pty` and mirrored onto `SessionData` (both the server type and its client mirror in `src/lib/types/session.ts`, which also carries `cols`/`rows`). For PTY sessions, incoming `pty_output` frames are forwarded **raw** to subscribers via `broadcastPtyOutput()` — they are **not** turned into `DisplayMessage`s and never pushed onto `session.messages`. Browser→agent traffic routes agent-ward through `trySend`: `sendPtyInput()` (raw base64 keystrokes) and `sendPtyResize({ cols, rows })`.
- **PTY subscribers**: browser sockets register per `connectionId` (= the discovery `sessionId`) via `registerPtySubscriber()`, which returns an unsubscribe function. `pty_output` is **broadcast** to all subscribers, so **multiple viewers** per PTY session are supported: input from any viewer interleaves into the one agent shell, and resize is **last-resize-wins**. A subscriber whose `send` throws is dropped (logged via `debugLog`); the subscriber set is cleared on dismiss/disconnect.
- **Browser `/pty` websocket** (`src/lib/server/ws_server.ts`): the browser-facing socket is a dedicated path on the standalone `Bun.serve` :8123 server, **not** an adapter-node `+server.ts` endpoint (those are SSE-only and cannot upgrade websockets). Clients connect to `ws://<host>:8123/pty?connectionId=<id>&ticket=<ticket>`. A client that is not local needs the ticket or the bearer token (see [WebSocket Server Access](#websocket-server-access)). The upgrade requires `GET`, a non-empty `connectionId`, and a passing **Origin check** (`isAllowedPtyOrigin` — missing Origin allowed, otherwise loopback origins or same-host accepted, foreign sites rejected with 403). On open, the socket registers a PTY subscriber that forwards each frame via `ws.send`. Incoming browser frames are dispatched by shape: a `{ type: "resize", cols, rows }` JSON control frame (validated by `isPtyResizeFrame`) calls `sendPtyResize`; any other text frame is treated as an opaque base64 keystroke payload and passed to `sendPtyInput`. `WebSocketData` is now a discriminated union (`kind: 'agent' | 'pty'`) so the shared `open`/`message`/`close` handlers route by socket kind.
- **Exposing the port to the client**: `src/routes/+layout.server.ts` surfaces `ptyWebSocketPort` (from `resolveHeadlessServerConfig`) in layout load data so the browser can build the `/pty` URL. Only the port is exposed. Do not add the `token` from the same function to the load data. The host is derived client-side from `window.location` (the server's bind host may be a non-browser-reachable wildcard/loopback address), and the `/pty` path is fixed.

**Browser terminal component** (`src/lib/components/Terminal.svelte`): wraps the framework-agnostic `@wterm/dom` `WTerm` class in a Svelte 5 component. Props: `connectionId: string`, `wsPort: number`, `requestTicket: (connectionId) => Promise<string>`, optional `cols`/`rows`. `SessionDetail.svelte` supplies `requestTicket`, which calls the `createPtyTicket` remote command. In `onMount`, creates a `WTerm` instance in a container `div`, calls `await term.init()`, requests a ticket, then opens a `WebSocket` to `${ws|wss}://${window.location.hostname}:${wsPort}/pty?connectionId=<id>&ticket=<ticket>` (the scheme follows `window.location.protocol`; the port comes from `ptyWebSocketPort` in layout load data). Incoming text frames are decoded from base64 and written into the terminal via `term.write(bytes)`; binary frames are passed directly. Keystrokes captured by `onData` are UTF-8-encoded, base64-encoded, and sent as raw text frames. Terminal resize events (`onResize`) send a `{ type: 'resize', cols, rows }` JSON control frame. If the ticket request fails, or the socket closes before it opens, the component writes a message in the terminal. The second message names `headless.listenAddress`, because the default listen address refuses browsers on other machines. Teardown (`term.destroy()`, `ws.close()`) runs in `onDestroy`. Note the usual `afterNavigate` teardown rule does **not** apply here: the session detail page wraps `SessionDetail` (and thus `Terminal`) in `{#key session.connectionId}`, so a session switch fully remounts the component and `onDestroy` covers every teardown case. `afterNavigate` must **not** be used for teardown here because it fires on _arrival_ (the navigation that mounted the component), which would tear the terminal down immediately on mount before it connects. `SessionDetail.svelte` branches its `messagesPane` snippet on `session.pty`: when true, renders `Terminal` instead of the structured message list and suppresses `MessageInput` (all input goes through the terminal); when false, the existing message-list + input behavior is unchanged.

### WebSocket Server Access

`ws_server.ts` does one authorization check at the start of `fetch`, before it selects a path or reads a body. The check applies to all paths, also unknown paths. If it fails, the response is 401.

- **Listen address**: `headless.listenAddress` or `TIM_WS_LISTEN_ADDRESS`. The default is `127.0.0.1`. `resolveHeadlessServerConfig` applies it.
- **Local requests** need no credentials. A request is local only if its peer address is a loopback address and it has no `Forwarded` or `X-Forwarded-For` header. A proxy on the same machine, such as `tailscale serve`, adds this header for remote clients. Do not use the `Host` header for this decision, because the client controls it.
- **Other requests** need `Authorization: Bearer <token>`. The token is `headless.token` or `TIM_WS_TOKEN`. With no token, the server rejects these requests. It also writes a warning at startup if the listen address is not loopback. The server does not accept the token in the URL.
- **PTY tickets**: a browser cannot set an `Authorization` header on a websocket. Thus `Terminal.svelte` gets a ticket from the `createPtyTicket` remote command and puts it in the `/pty` URL. `PtyTicketStore` (`src/lib/server/pty_tickets.ts`) holds the tickets in memory. A ticket works one time, for one `connectionId`, for 30 seconds, and only on `/pty`. Tickets also work when no token is set. The `Origin` check still applies.

To use `tim shell` terminals in a browser on a different machine, set the listen address to `0.0.0.0` or to one address, such as the Tailscale address. With one address, clients that use `localhost:8123` cannot connect. Clients on the same machine that use that address are not local, so they need the token.

The web interface has no login. Each person who can open it can get a PTY ticket, so you must protect its own port separately. Keep the token in the environment variable or in a config file that is not committed.

Do not use `TIM_WS_BEARER_TOKEN` for this server. It sets a token on the embedded server of each agent, and the discovery client skips those sessions.

#### The runner path

`/tim-runner` and the runner HTTP API below it (`/tim-runner/api/*`) are the only exceptions to the general check. `fetch` handles them first, with their own, stricter check:

- The request must have `Authorization: Bearer <host token>`, also from loopback. Without it, the response is 401 and there is no upgrade. The server does not accept the token in the URL, and `headless.token` does not open this path.
- Without a runner hub, the response is 503.
- With a bearer header, `RunnerHub.authenticateToken()` hashes the token and finds the host by `token_hash`. The server upgrades the request also for an unknown or revoked token. The runner cannot read the HTTP status of a failed upgrade, so the hub sends a typed `error` message (`unauthorized` or `revoked`) and closes with code 4001. A revoked attempt is recorded as the last error of the host.
- `/tim-runner/api/*` uses the same host-token check, but it answers with an HTTP status: 401 for an unknown token and 403 for a revoked token. It is a machine API for the CLI on a runner machine and an allowed exception to the rule that the web interface uses only remote functions (see [Runner HTTP API and CLI](runner.md#runner-http-api-and-cli)).
- A host token gives no access to the other paths. Those paths still use the general check.
- Through the runner HTTP API, a host token can read and change the plan data and the settings of all projects (see [Plan data](runner.md#plan-data) and [Plan writes](runner.md#plan-writes)).
- The database stores only the SHA-256 hash of a host token (`host.token_hash`, see [Hosts](database.md#hosts)). The token is shown one time, when the host is registered.

The protocol and the close codes are in `src/tim/runner/protocol.ts` and [docs/runner.md](runner.md).

### Message Limits

- **WS sessions**: Capped at `MAX_SESSION_MESSAGES` (5000). When exceeded, oldest messages are trimmed via `trimSessionMessages()`.
- **Notification sessions**: Capped at 200 messages.
- **SSE snapshots**: `getSessionSnapshot()` caps messages per session at `MAX_SNAPSHOT_MESSAGES` (500) to limit CPU/memory on new SSE client connections. Full message history is still available via incremental SSE events.
- **Notification message IDs**: Use a monotonic per-session counter (`nextNotificationId` in `SessionInternals`) instead of `messages.length + Date.now()`, preventing duplicate IDs after the 200-message cap trims old messages.

### Defensive Message Handling

- `formatTunnelMessage()` wraps structured message processing in try/catch with a fallback text body for malformed payloads, preventing crashes from unexpected agent protocol additions. Validates structured payloads are plain objects with a string `type` before passing through; rejects malformed payloads to a text log fallback.
- `handleStructuredSideEffects()` validates structured payloads before acting on them: `prompt_request` requires `requestId`, `promptConfig`, and valid `choices` (array or absent); `prompt_answered` requires `requestId`. Malformed payloads are silently skipped rather than installing invalid prompt state.
- WebSocket message dispatch in `ws_server.ts` wraps `sessionManager.handleWebSocketMessage()` in try/catch so malformed client frames cannot crash message processing for that socket.
- Client-side `formatStructuredMessage()` in `src/lib/utils/message_formatting.ts` has a default case returning a generic text fallback for unknown structured message types. `SessionMessage.svelte` wraps `formatStructuredMessage()` calls in try/catch for graceful degradation on malformed payloads. `ReviewResultDisplay.svelte` validates input arrays and issue entries independently.
- Browser notifications (`session_notifications.ts`): `extractMessageText()` handles structured message bodies via `formatStructuredMessage()`, so events like `agent_session_end` trigger notifications correctly even though they arrive as structured bodies rather than text.

### New Chat on a Host

The **New Chat** button in the app bar (`NewChatButton.svelte`, shortcut Alt/Option+T) shows on every project view and on "all projects". It opens `ChatOptionsDialog` with the `launch` prop. Only this dialog shows the host selector and the mode choice. The other chat dialogs do not set `launch`. The triage chat uses the host of the [host policy](runner.md#project-locations-and-host-policy), plan and PR chats use the [host choice of the page](#host-choice-for-actions), and inbox and correct chats are [server-only launches](runner.md#server-only-launches).

- **Mode**: on a project view, the user chooses **This project** (a trunk chat in the primary workspace of the project; for a directory project, a chat in the project directory without `--trunk`, see [Directory Projects](#directory-projects)) or **A directory** (a chat without a project). On "all projects", only the directory mode is available.
- **Host selector**: it shows when there is more than one host. The server is first, then the runner hosts. A host that is not online is disabled with the reason (`Offline`, `Never connected`, `Revoked`). In project mode, a chat can start on a runner host only when the host has a ready location for the project. The user can also select an online runner host without a ready location, to set up the project there, unless the policy requires a different host. In directory mode, any online host can be chosen.
  - **Project mode** follows the host policy. The dialog preselects the `default` or `required` host, or the server when there is no policy. It does not read or write the remembered host. The choice of the user resets when the dialog opens. With a `default` or `required` policy, the host selector also shows when there is only one host. A `required` host is fixed: the selector is disabled, and a note names the host.
  - **Directory mode** does not follow the policy. It uses the last host that the user chose for a directory chat, from `localStorage` (`tim:chat-launch-host`). When that host is not registered any more, it uses the server.
  - **No fallback**: when the selected host cannot be used (offline, revoked, removed, or without the project), the dialog keeps it selected, shows the reason, and disables the model rows and their number keys. It never selects a different host. The user can choose one, but not when the policy is `required`.
  - **Set up on this host** shows below the reason when the selected host has `setupAvailable`: an online runner host without a location, or with a `failed` location, that the policy permits. It opens `ProjectHostSetupDialog.svelte`. After the setup, the host is usable. While a setup runs (`locationState: 'setting_up'`), the dialog says that the project is being set up, and no chat can start on that host.
  - `NewChatButton.svelte` loads the hosts again each time the dialog opens and on each `host:updated` event, so that an old state does not block a start. New data does not change the selected host, the title, or the prompt.
- **Setup dialog** (`ProjectHostSetupDialog.svelte`): the settings page and the chat dialog use it. The methods are a clone (only for a repository project with a remote URL) and an existing directory. A directory project can also create the directory. The dialog stays open on an error, and shows the path and an optional note after a success. The user can close it during a setup; the setup continues. The chat dialog does not start a chat from a number key while the setup dialog is open.
- **Directory field** (`DirectoryInput.svelte`): it is required in directory mode. When it is empty, it shows the recent directories of the chosen host (see [Recent Directories](database.md#recent-directories)). When the user types a path, it shows the subdirectories of the chosen host that match the last path segment. It requests a new list when the text up to the last `/` (or the first letter of the segment) changes, with a 150 ms debounce, and filters the list locally while the user types. Arrow keys move the selection. Tab or Enter completes the full path with a trailing `/`. Escape closes the list. A change of the host clears the suggestions. Old answers are ignored.
- **Navigation**: after the start, the button waits for the session with `sessionInfo.projectChatId === chatId` (also a relayed remote session). A project chat opens in the current project. A directory chat opens at `/projects/all/sessions/<connectionId>`. A start failure shows the error from the host, for example its startup log.

Remote functions (`src/lib/remote/chat_launch.remote.ts`):

- `getChatLaunchOptions({ projectId? })` (query): the hosts, the host policy, the preselected host, and the project data for the setup dialog (`listChatLaunchHosts()` in `src/lib/server/chat_launch_hosts.ts`), and the chat options and saved prompts of the project, or the global defaults without a project.
- `startChatOnHost` (command): calls `launchChat()` in `src/lib/server/chat_launch.ts`. For a project chat, a null `hostId` means "no choice", so the host policy selects the host. It does not mean the server. A `ChatLaunchError` becomes an HTTP error with its status and message. `startTrunkChat` is for the triage page. It also calls `launchChat()`, without a host. With `provider` (and optionally `prNumber` and `chatId`), the chat runs on a [managed machine](runner.md#managed-project-chats) and the result is `queued`. In project mode, the dialog has the providers in a **Managed machines** group and shows the cost. `SessionChatButton` then shows `ManagedLaunchStatus` and opens the session when it starts.
- `managed_launches.remote.ts`: `getManagedLaunchStatus({ requestId })` and `getManagedMachines` (queries), `cancelManagedLaunch`, `retryManagedDelivery`, and `retryManagedCleanup` (commands). They refresh the affected queries, and map a refusal to the status 404 or 409 with safe text. `lib/server/managed_status.ts` computes the permitted actions.
- `startGenerate`, `startAgent`, `startReview`, `startProof`, and `queueOrStartAgent` (in `plan_actions.remote.ts`) also accept `provider`. The action then runs on a [managed machine](runner.md#managed-plan-actions) and the result is `queued` with a `requestId`. Their schema is strict, so that another action cannot drop a provider without an error.
- **`managed:updated`** (SSE event, no data): the launch service sends it after a change of a managed launch or machine, at most one time in 250 ms. `ManagedLaunchStatus`, `ActionLaunch`, and the Hosts page then read their data again.
- `getTrunkChatOptions` (query, in `trunk_chat_actions.remote.ts`): `available` is true only when the policy host can start the chat now. The chat proposal of a scheduled task also uses this query, and it starts its chat with `launchChat()` too. When `available` is false, **Start chat** is disabled there.
- `listHostDirectories({ hostId, input })` and `getRecentDirectories({ hostId })` (commands, so that nothing is cached). A null `hostId` is the server host. For a runner host, the listing goes through the runner protocol (see [Directory listing](runner.md#directory-listing)).

### Chat Links

The connection ID of a chat is not known when the chat starts. `/projects/<id>/sessions/chat/<chatId>` is a stable link to a chat (trunk or directory) that uses its chat ID. The page waits until the session is in the session list, and then opens it. An applied `chat` proposal of a scheduled task has this link.

### Notification Suppression

When the web UI has active SSE subscribers (i.e., a browser tab is open), agent-side command-based notifications (`sendNotification()` in `src/tim/notifications.ts`) are automatically suppressed to prevent duplicate notifications. The mechanism works as follows:

1. **SSE subscriber tracking**: `SessionManager` tracks the number of active SSE connections. When the count crosses the 0↔1 boundary, it broadcasts a `notification_subscribers_changed` message (with `hasSubscribers: boolean`) to all connected agents via their WebSocket connections.
2. **Agent-side handling**: `HeadlessAdapter` receives the message and updates its `_hasNotificationSubscribers` flag. On WebSocket disconnect, the flag resets to `false`.
3. **Suppression check**: `sendNotification()` checks `hasNotificationSubscribers()` on the current `HeadlessAdapter` (via `getLoggerAdapter()`) and skips the notification command when the web UI is actively listening.

This is distinct from `hasConnectedClients()`, which counts raw WebSocket connections (including the server-side session discovery client) and is still used for `session_ended` broadcast in `destroy()`.

### Notification Sessions

HTTP POST to `/messages` on port 8123 (with a bearer token when the client is not local, see [WebSocket Server Access](#websocket-server-access)) creates lightweight "notification" sessions (capped at 200 messages). When a WebSocket session later connects with the same group key (normalized gitRemote + workspacePath), the notification session is reconciled into the full session. Remote URLs are normalized via `parseGitRemoteUrl().fullName` to canonicalize equivalent remote formats (HTTPS vs SSH, with/without `.git` suffix) into the same group key.

### SSE Endpoint & API Routes

Browser clients receive real-time updates via SSE and interact with sessions through remote `command()` functions:

- **SSE endpoint** (`src/routes/api/sessions/events/+server.ts`): `GET` returns a `ReadableStream` with SSE headers. On connect, calls `registerSSESubscriber()` and sends `session:list` snapshot, replays any buffered events, then sends `session:sync-complete` to signal that initial state is fully loaded. After sync, streams live events (`session:new`, `session:update`, `session:disconnect`, `session:message`, `session:prompt`, `session:prompt-cleared`, `session:dismissed`, `session:plan-content`, `session:process-tree`, `pr:updated`, `inbox:updated`). Uses subscribe-before-snapshot pattern with buffering to avoid lost-event race conditions. On stream teardown, calls `unregisterSSESubscriber()` to update agent notification suppression state.

#### SSE Implementation Gotchas

- **ReadableStream cancel() must not call controller.close()**: When an SSE client disconnects, the `cancel()` callback fires, but the stream is already being torn down by the consumer. Calling `controller.close()` inside `cancel()` throws. Only use `cancel()` for cleanup (unsubscribing listeners, etc.).
- **Subscribe before snapshot**: If you take the snapshot first and subscribe second, events emitted between those two calls are lost. Subscribe first, buffer events during snapshot delivery, then flush and stream normally.
- **EventEmitter listeners must not throw**: An exception thrown from an EventEmitter listener propagates through `emit()` and aborts delivery to remaining listeners. Always wrap SSE `controller.enqueue()` calls (and any other potentially-failing operations) in try/catch inside listener callbacks.
- **Session actions** (`src/lib/remote/session_actions.remote.ts`): remote `command(...)` functions for session interactions:
  - `sendSessionPromptResponse`: validates `{ connectionId, requestId, value }` and forwards prompt responses. Throws 400 for wrong requestId, 404 for missing session.
  - `sendSessionUserInput`: validates `{ connectionId, content }` and sends free-form text to interactive sessions.
  - `terminateExecutor`: validates `{ connectionId, executorId }`, requires an opaque process ID, and returns the correlated safe-termination status. It does not expose a PID signal API.
  - `dismissSession`: validates `{ connectionId }` and removes offline/notification sessions.
  - `endSession`: validates `{ connectionId }` and sends an `end_session` message to the agent process. Claude uses its graceful input-close path, Codex app-server interrupts its active turn, and a PTY session closes its terminal. Throws 404 for missing session.
  - `dismissInactiveSessions`: bulk-dismisses all inactive sessions, returns `{ dismissed: number }`.
- **Shared helpers** (`src/lib/server/session_routes.ts`): `formatSseEvent()`, `createSessionEventsResponse()` used by the SSE endpoint.

### Key Design Decisions

- Each WebSocket connection creates a new session (no reconnection merging)
- Vite HMR may restart the discovery client during dev; it reconnects to discovered agents on restart
- SSE subscribes before taking snapshot to avoid lost-event race window, with event buffering during snapshot delivery
- `sendPromptResponse` validates requestId against the `activePrompts` array and removes the matched prompt on success — prevents duplicate responses from multiple browser tabs. Multiple prompts can be active simultaneously (e.g., from concurrent subagents); the UI shows the oldest first
- SSE enqueue calls are wrapped in try/catch for resilience against closed streams
- **Webhook poller** (`src/lib/server/webhook_poller.ts`): Periodic ingestion of webhook events via `ingestWebhookEventsWithInbox(db, { sessionManager })` (the shared wrapper around `ingestWebhookEvents` that also runs the inbox producer). Enabled by `TIM_WEBHOOK_POLL_INTERVAL` env var (seconds, minimum 5, clamped to max 86400). First poll is delayed 15 seconds after startup to avoid churn during HMR reloads. Uses an in-flight guard to skip overlapping ticks. Requires `TIM_WEBHOOK_SERVER_URL` and `WEBHOOK_INTERNAL_API_TOKEN` to also be set. Returns `null` (no-op) when not configured. Accepts an `onPrUpdated` callback invoked after successful ingestion with non-empty `prsUpdated`; wired in `hooks.server.ts` to emit `pr:updated` SSE events via `emitPrUpdatesForIngestResult()` from `src/lib/server/pr_event_utils.ts`. The same `hooks.server.ts` call passes the `sessionManager` option, which the orchestrator hands to the inbox producer so it can emit `inbox:updated`.
- **Slack notifier** (`src/lib/server/slack_notifier.ts`): Background review-request notification loop. Starts when at least one Slack workspace has `reviewNotifier.enabled: true`, reads pending `pr_review_request` rows with `notified_at IS NULL`, groups them by PR, applies a fixed 30-second debounce, posts one Slack channel message per enabled repo/PR targeting an opted-in workspace, and marks rows notified after a confirmed send. When machine-local `githubWebhooks.ignoreSideEffectsBefore` is set, pending rows before that timestamp are marked notified without posting. It is kicked by the webhook poller's `onPrUpdated` callback and also runs about every 15 seconds so debounced requests can fire without another webhook.
- **Shutdown**: `hooks.server.ts` registers SIGTERM/SIGINT handlers that stop the operation log pruner, Slack notifier, webhook poller, discovery client, and WebSocket server, then call `process.exit(0)` for clean production shutdown. HMR-safe cleanup uses `Symbol.for` singleton pattern. Custom signal handlers suppress default Node.js termination, so explicit `process.exit()` is required.

### Client-Side Session Store

`src/lib/stores/session_state.svelte.ts` is a Svelte 5 runes-based reactive store managing all session state:

- **SSE connection**: Established from root `+layout.svelte` so it stays open across all tab switches. Auto-reconnects on disconnect.
- **SSE event handling**: Event application logic is extracted into `src/lib/stores/session_state_events.ts` as pure functions for testability without Svelte runtime. Uses `push()` instead of spread for O(1) message append.
- **Session grouping utilities**: `getSessionGroupKey()` and `getSessionGroupLabel()` are extracted into `src/lib/stores/session_group_utils.ts` as a plain TypeScript module (no Svelte/remote-action dependencies) for testability. Re-exported from `session_state.svelte.ts` for backward compatibility.
- **Client-side message cap**: `MAX_CLIENT_MESSAGES` (5000) mirrors the server-side cap to prevent unbounded browser memory growth. Messages are trimmed after push.
- **Initialization tracking**: The `initialized` flag is set to `true` only when the `session:sync-complete` event is received, indicating that the snapshot and all buffered catch-up events have been processed. It resets to `false` on SSE reconnect. Pages that need to distinguish "not yet loaded" from "not found" should gate on this flag.
- **State**: `sessions` (SvelteMap for reactivity), `selectedSessionId`, `lastSelectedSessionIds` (SvelteMap keyed by route projectId — remembers last-viewed session per project), `connectionStatus` (connected/reconnecting/disconnected), `initialized`
- **Derived**: `sessionGroups` — sessions grouped by `groupKey`, with the current project's group sorted to top. Group labels resolved from project display name (when `projectId` matches a known project) or workspace path (last 2 components). A child session is in the group of its parent.
- **Actions**: `sendPromptResponse(connectionId, requestId, value)`, `sendUserInput(connectionId, content)`, `dismissSession(connectionId)`, `endSession(connectionId)` — all call remote `command()` functions from `src/lib/remote/session_actions.remote.ts`.
- **SvelteMap reactivity**: SvelteMap only tracks `.set()`/`.delete()`/`.clear()` — after mutating nested properties on stored objects, the entry must be re-set to trigger reactivity.
- **Per-project session memory**: `lastSelectedSessionIds` tracks the last-viewed session per project route. When the user navigates away from a session detail and returns to the Sessions tab, the empty-state page (`sessions/+page.svelte`) redirects to the remembered session if it still exists. Uses `replace: true` to avoid back-button loops. On session dismissal or SSE reconnect, falls back to the most recently connected remaining session via `findMostRecentSessionId()`. Stale entries (sessions no longer in the sessions map) are pruned during fallback.

### Agents Subtab

`/projects/[projectId]/sessions/agents` lists the overseer and all enabled project agents. `agents/overseer` or `agents/<project ID>` shows one of them with `AgentPage.svelte`. The Sessions layout shows `AgentList.svelte` instead of `SessionList.svelte` for these routes. The list rules are in `src/lib/utils/agent_list.ts`.

- The list is the same in each project. `[projectId]` is only the project context of the page, and the agent is the last segment of the URL.
- A row is an agent, not a session. An agent without a live session also has a row and a page.
- A row needs attention when the agent has an [unread report](agent-conversations.md#unread-reports), or when one of its sessions needs attention. With an unread report, the row opens the conversation of that report. Showing a conversation on a visible page clears its session notification; an active prompt still needs attention. The dot on the subtab uses the same rules for all agents. It does not depend on **Show Agents**, which applies to the sessions list and to the dot on the Sessions tab.
- The session of a project agent gets its project from the launch record, because the agent can run outside the checkouts of its project.

### UI State Store

`src/lib/stores/ui_state.svelte.ts` is a client-side store managing transient UI preferences that persist across route navigation but reset on page refresh. Initialized in root `+layout.svelte` alongside SessionManager, accessed via Svelte context (`setUIState()` / `useUIState()`).

- **Session-scoped state** (keyed by `connectionId`): `planPaneCollapsed` (boolean), `messageDraft` (string). Accessed via `getSessionState(connectionId)` / `setSessionState(connectionId, patch)`.
- **Global state**: `sidebarCollapsed` (boolean, default true) — persisted via cookie for SSR-safe hydration. Read server-side in `+layout.server.ts` via `getSidebarCollapsed(cookies)`, written client-side via `document.cookie`. Toggled via `toggleSidebar()`.
- **Cleanup**: `clearSessionState(connectionId)` removes all state for a session. Wired to `session:dismissed` SSE events via an `onEvent` callback in root layout. Cleanup logic extracted to `src/lib/stores/ui_state_cleanup.ts` for testability.

### UI Components

- **`SessionList.svelte`** — Grouped session sidebar (left pane, w-96). Groups are collapsible by project. Shows all sessions regardless of selected project.
- **`SessionRow.svelte`** — Individual session entry with status indicator dot (green=active, gray=offline, blue=notification), command name, plan title/ID, and dismiss button for offline/notification sessions. The command name is shown as-is, except `unknown` becomes "connecting..." and `ci-fix` becomes "Fix CI" — the same label the activity page and `RunningNowRow.svelte` use.
- **`SessionDetail.svelte`** — Message transcript view with session header (command, plan, workspace, status), End Session button with inline confirmation for active sessions, export buttons (copy to clipboard, download as markdown), scrollable message list, prompt area between the messages and the message box, conditional message input bar. The header is a container (`@container`): when it is narrow (a phone or a small floating window), the secondary actions move into `SessionOverflowMenu.svelte`. Diff and plan buttons always stay in the header. Plan title in the header is a clickable link to the plan detail page. Next to the plan link, shows an "N open follow-ups" badge when the plan has open follow-up items, fetched via the `getPlanOpenFollowUpCount` remote query. Uses `{#key connectionId}` for remount on session switch. Auto-scroll is scroll-position-based: active when at bottom, disabled when user scrolls up, resumes on scroll to bottom. While it is off, a button at the bottom jumps to the latest message and says when there are new ones. Touch, wheel, key, and pointer events end a programmatic scroll, because older Safari versions have no `scrollend` event. When the session has an associated plan (`sessionInfo.planId != null`), the view splits into two panes below the header: left pane shows the message stream, right pane shows live plan content via `PlanContentPane`. The split is side-by-side on `lg+` screens and stacked vertically on smaller screens. A toggle button (PanelRightOpen/PanelRightClose icon) in the header collapses/expands the plan content pane — when collapsed, the messages pane takes full width. Collapse state persists across session navigation via `UIStateStore`. Toggle logic extracted to `src/lib/components/session_detail_state.ts` for testability. A second header toggle (Wrench icon, shown only when the session has lifecycle-origin output) controls whether stdout/stderr from workspace lifecycle commands is rendered; this output is hidden by default and its visibility (`showLifecycleOutput`) also persists per-session via `UIStateStore`.
- **`SessionPrDiffPane.svelte`** — The PR diff in the session view, for sessions with `sessionInfo.linkedPrUrl`. It loads the PR with `getPrDiffTarget` and shows the same `PrDiffTab` as the PR page. The **PR diff** header button toggles it (`prDiffOpen` in `UIStateStore`). While it is open, it takes the place of the plan pane. It shows beside the transcript when the panes have at least 1000px, else the **Transcript** / **PR diff** toggle selects one. `SessionDetail` measures this width and does not use the screen width, because the session can be in a floating window. It is also not a container query, because containment changes `position: fixed` in the diff's dialogs. The transcript stays in the same element when a side pane opens or closes, so that a PTY terminal does not reconnect. `pr:updated` events refresh the pane. When the PR is in a stack, a selector chooses between **Whole stack** (the default) and each PR. `getPrStackDiffTarget` returns the PRs from `getStackDiffPrs()` (`src/lib/server/pr_stack_diff.ts`): the path from the bottom of the stack to the PR, and then up through the PRs above it until a fork (`getLinearStackThroughPr()` in `src/tim/shepherd_bot/stack.ts`). `PrStackDiffTab` loads `getPrStackDiff`, which is `loadPrDiff()` from the base of the bottom PR to the head of the tip PR. The stack diff is read-only: `PrDiffView` with `readOnly` shows no review threads, no comment or review controls, and no viewed marks, because a line in it does not belong to one PR. A single PR uses `PrDiffTab` with all of its features. A `pr:updated` event for any PR in the stack refreshes the pane, and the refresh button refreshes all PRs of the stack.
- **`PlanContentPane.svelte`** — Renders live plan file content for plan-associated sessions. Accepts `content: string | null` prop. Shows "Waiting for plan content..." placeholder when null. When present, renders the markdown body (YAML frontmatter already stripped agent-side) as preformatted text in a scrollable `<pre>` container with line-by-line span-based colorizing for markdown elements (headers, code blocks, bold, inline code, list markers). No auto-scroll — user controls scroll position. Content updates arrive via `session:plan-content` SSE events and persist in session snapshots across reconnects. When the session stream has plan tasks, the pane shows them above the content in a "Follow-up items" section with the open count.
- **`SessionMessage.svelte`** — Renders messages by body type: text (colored by category), monospaced (preformatted code blocks), todoList (items with status icons), fileChanges (paths with +/~/- indicators), keyValuePairs (structured metadata table), structured (raw structured message data formatted client-side via `formatStructuredMessage()`, with dedicated components for specific types like `ReviewResultDisplay`). Conversation text (agent responses and user messages) uses the normal font and has a **Copy** button; user messages are bubbles on the right. All other output is compact monospaced text. The `hidden_tool_calls` summary is a button that shows the calls of that group in place (`expandedGroupIds` in `summarizeHiddenToolCalls`). Long content truncated with expandable reveal.
- **`SessionImageDisplay.svelte`** — Renders a `show_image` structured message (sent by the agent `ShowImage` tool) as an inline image with its optional caption (markdown) and file name. A click opens the full-size image in a new tab. When the image cannot load (for example, the cached copy was pruned after two days), it shows a short "no longer available" note with the original path. The image comes from `GET /api/session-images/[imageId]`, which serves only files in the session image cache (`src/common/session_images.ts`) and only by their generated `<uuid>.<ext>` ID. The endpoint rejects symlinks, and sends `nosniff` and a sandbox CSP so that an SVG cannot run scripts when it is opened directly. `show_image` messages are kept when inactive session history is compacted.
- **`ToolResultImage.svelte`** — Renders an image from a tool result (for example, when Claude reads a screenshot with `Read`) below the tool result text. The image comes from the base64 block in `llm_tool_result.result`, not from the session image cache. `src/common/tool_result_images.ts` finds the blocks (PNG, JPEG, GIF, and WebP only) and makes the short text that replaces the base64 data in `resultSummary`. A click opens the full-size image in a new tab through a blob URL, because browsers block navigation to `data:` URLs. These images follow the tool call visibility setting.
- **`PromptRenderer.svelte`** — Renders by prompt type: confirm (Yes/No buttons with default highlighted), input (text field with submit), select (radio group), checkbox (checkbox group), prefix_select (clickable word segments for bash command prefix authorization — selected words highlighted in accent color, remaining dimmed; "Submit Prefix" and "Allow Exact Command" buttons). Uses `{#key requestId}` for state reset. Shows header/question fields from promptConfig when present. Falls back to raw JSON display for unsupported types.
- **`MessageInput.svelte`** — Textarea input where Enter inserts a newline and Shift+Enter, Cmd+Enter, or Ctrl+Enter sends the draft. It is `readonly` and not `disabled` during a send, so that the focus and the on-screen keyboard stay. It takes the focus on mount only without a touch screen. A failed send keeps the text and shows an error. Hidden (not disabled) when session is offline or non-interactive. Saves unsent text per-session via `UIStateStore` on every keystroke (`oninput` handler, not `$effect`). Restores draft when returning to a session. Draft cleared on successful send. Draft logic extracted to `src/lib/components/message_input.ts` for testability.
- **`Terminal.svelte`** — `@wterm/dom` terminal for PTY sessions (`session.pty === true`). Renders instead of the message list in `SessionDetail.svelte`; `MessageInput` is hidden. See [PTY Sessions](#pty-sessions) for the relay protocol and teardown (via `onDestroy` + the page-level `{#key session.connectionId}` remount; not `afterNavigate`).
- **Category colors** (`src/lib/utils/session_colors.ts`): Maps `DisplayCategory` values to Tailwind color classes — lifecycle=green, toolUse=cyan, fileChange=cyan, command=cyan, progress=blue, error=red, log=muted, llmOutput and userInput=foreground. Each color has a light and a `dark:` variant. For structured messages, the display category is computed client-side via `getDisplayCategory()` from `src/lib/utils/message_formatting.ts`.

### Session Export

Session transcripts can be exported as markdown via two buttons in the `SessionDetail` header (ClipboardCopy and Download icons from lucide-svelte). Both buttons are disabled when the session has no messages.

- **Copy to clipboard**: Calls `exportSessionAsMarkdown()`, writes to clipboard via `navigator.clipboard.writeText()`, shows toast confirmation.
- **Download as file**: Calls `exportSessionAsMarkdown()`, creates a Blob download with filename from `generateExportFilename()` (format: `session-{command}-{planId}-{timestamp}.md`).

Export utilities live in `src/lib/utils/session_export.ts`:

- **`formatMessageAsMarkdown(message)`**: Converts a `DisplayMessage` to markdown. Resolves structured messages via `formatStructuredMessage()`. Handles all body types: text as-is, monospaced in fenced code blocks (dynamic fence length via `computeFence()` to handle content containing backticks), todoList as markdown checkboxes, fileChanges as bullet list with diff markers, keyValuePairs as bold-key lines (multiline values in fenced code blocks), review_result with verdict/issues/recommendations/action items.
- **`formatSessionHeader(session)`**: Markdown header with command, plan, workspace, git remote, and timestamps (UTC). Only includes fields that have values.
- **`exportSessionAsMarkdown(session)`**: Composes header + all messages.
- **`generateExportFilename(session)`**: Filesystem-safe filename with sanitized command and planId.

## Small Screens

Below the Tailwind `md` breakpoint (48rem), the app shell changes:

- **`MobileNav.svelte`** is a bottom bar with Sessions, Active Work, Inbox, Plans, and a **More** sheet for the other tabs, the theme, and a new window. `splitMobileTabs` in `tab_navigation.ts` selects the tabs.
- **`MobileProjectSwitcher.svelte`** in the app bar takes the place of `ProjectSidebar`, which is hidden.
- The session page uses the full height: the root layout hides the app bar and the bottom bar for this route (`fullScreenOnMobile`). `SessionDetail` shows a link to the session list when it gets `backHref`. `/sessions` does not redirect to the last session on a small screen, because the back link goes there.
- **`on_screen_keyboard.ts`** sets `--app-height` and `--safe-bottom` from the visual viewport while the iOS keyboard is open. Use `var(--safe-bottom)`, not `env(safe-area-inset-bottom)`, for space at the bottom. Other browsers resize the page because of `interactive-widget=resizes-content` in `app.html`.
- Text fields have a minimum text size of 16px on touch screens (`layout.css`), because iOS zooms the page when a focused field has smaller text.
- Do not show a control only on hover. Use the `pointer-fine:` and `pointer-coarse:` variants, so that the control is always visible on a touch screen.

## Keyboard Navigation

The Sessions, Agents, Plans, and Active Work lists support **Alt+ArrowDown** / **Alt+ArrowUp** (Option+Down/Up on macOS) to navigate to the next/previous item in the list. The shortcut fires regardless of focus state, including when in text inputs.

### Behavior

- Navigation respects collapsed groups and active filters — only visible items are navigable
- When no item is selected, Alt+Down selects the first visible item; Alt+Up selects the last
- At list boundaries, the shortcut does nothing (no wrap)
- The navigated-to item is scrolled into view via `scrollIntoView({ block: 'nearest' })`
- Events with Ctrl, Meta, or Shift modifiers are ignored to avoid shortcut conflicts
- On the Sessions tab, Alt+Arrow skips inactive (offline or notification-only) sessions and goes to the next/previous session with `active` status
- On the Sessions tab, **Alt+Shift+ArrowDown** / **Alt+Shift+ArrowUp** jump to the next/previous session that needs attention (blue dot), skipping other sessions
- On the Agents subtab, Alt+Arrow does not skip agents without a live session. Alt+Shift+Arrow goes to agents that need attention

### Implementation

Each list component (`SessionList.svelte`, `AgentList.svelte`, `PlansList.svelte`, active work `+layout.svelte`) adds its own `<svelte:window onkeydown>` handler. Since only one list is mounted at a time, there's no conflict. Shared logic lives in `src/lib/utils/keyboard_nav.ts`:

- **`isListNavEvent(event)`** — Returns `'up'` or `'down'` for Alt+Arrow events, `null` otherwise
- **`getAdjacentItem(items, currentId, direction)`** — Computes the adjacent item ID with boundary clamping
- **`isMatchingListNavEvent(event)`** — Returns `'up'` or `'down'` for Alt+Shift+Arrow events, `null` otherwise
- **`getAdjacentMatchingItem(items, currentId, direction, matches)`** — Like `getAdjacentItem`, but skips items that do not match the predicate
- **`scrollListItemIntoView(itemId)`** — Finds `[data-list-item-id]` element and scrolls it into view

Row components (`SessionRow`, `PlanRow`, `ActivePlanRow`) have `data-list-item-id` attributes for scroll targeting.

### Global Keyboard Shortcuts

The root layout (`+layout.svelte`) registers a `<svelte:window onkeydown>` handler for global keyboard shortcuts:

| Shortcut                       | Action                                                                          | Context                                                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cmd+K / Ctrl+K**             | Open command bar scoped to current project                                      | Always active, even in text inputs                                                                                                                                                                            |
| **Cmd+Shift+K / Ctrl+Shift+K** | Open command bar searching all projects                                         | Always active; when on "All Projects", behaves same as Cmd+K                                                                                                                                                  |
| **Ctrl+/**                     | Focus the search input on the Plans tab                                         | Suppressed when focus is in a text input, textarea, select, or contenteditable element                                                                                                                        |
| **Cmd+E**                      | Open the End Session confirmation                                               | Session detail page for an active session; Enter confirms, Escape cancels                                                                                                                                     |
| **Alt/Option+D**               | Open or close the PR diff                                                       | Sessions with a PR, and the PR detail page (Overview / Diff tabs). See `shouldTogglePrDiff` for which view gets the key                                                                                       |
| **Alt/Option+Shift+S**         | Open the sessions list of the current project                                   | All views, also in text fields                                                                                                                                                                                |
| **Alt/Option+Shift+G**         | Open the [Agents subtab](#agents-subtab)                                        | All views, also in text fields                                                                                                                                                                                |
| **Alt/Option+Shift+O**         | Open the overseer, at its unread conversation if it has one                     | All views, also in text fields                                                                                                                                                                                |
| **Alt/Option+Shift+A**         | Open the agent of the current project, at its unread conversation if it has one | Only for a project with an enabled agent, also in text fields                                                                                                                                                 |
| **Alt/Option+C**               | Clear inactive sessions                                                         | Sessions page, also in text fields (it never types "ç")                                                                                                                                                       |
| **Alt/Option+T**               | Open the New Chat dialog                                                        | All views, also in text fields. Ignored in a terminal or when a modal dialog is open. See `shouldOpenTrunkChat`                                                                                               |
| **Ctrl/Cmd+W**, **Ctrl/Cmd+M** | Close or minimize the focused floating window                                   | `FloatingWindow` keydown, so only the window with the focus. Ignored in a terminal or when a modal dialog is open. A browser tab keeps Ctrl+W; it works in the installed app. See `getFloatingWindowShortcut` |
| `Ctrl+\`                       | Collapse or expand the item list                                                | Sessions, Active Work, Plans, and Pull Requests; `CollapsibleItemSidebar`, wide screens                                                                                                                       |
| **Ctrl+1**                     | Navigate to Sessions tab                                                        | Always active, even in text inputs                                                                                                                                                                            |
| **Ctrl+2**                     | Navigate to Active Work tab                                                     | Always active                                                                                                                                                                                                 |
| **Ctrl+3**                     | Navigate to Shepherd tab                                                        | Always active                                                                                                                                                                                                 |
| **Ctrl+4**                     | Navigate to Triage tab (numeric projects)                                       | Inbox tab on All Projects                                                                                                                                                                                     |
| **Ctrl+5**                     | Navigate to Inbox tab (numeric projects)                                        | Plans tab on All Projects                                                                                                                                                                                     |
| **Ctrl+6**                     | Navigate to Plans tab (numeric projects)                                        | Pull Requests tab on All Projects                                                                                                                                                                             |
| **Ctrl+7**                     | Navigate to Pull Requests tab (numeric projects)                                | Activity tab on All Projects                                                                                                                                                                                  |
| **Ctrl+8**                     | Navigate to Activity tab                                                        | Numeric projects only; does nothing on All Projects                                                                                                                                                           |
| **Ctrl+9**                     | Navigate to Settings tab                                                        | Numeric projects only; does nothing on All Projects                                                                                                                                                           |

Tab navigation uses `goto()` with `projectUrl()` to build the correct route for the current project context.

The shortcut logic lives in `src/lib/utils/keyboard_shortcuts.ts`:

- **`isTypingTarget(event)`** — Returns `true` if the event target is an `<input>`, `<textarea>`, `<select>`, or `[contenteditable]` element
- **`handleGlobalShortcuts(event, callbacks)`** — Matches key combinations using `event.code` (physical key codes like `Slash`, `Digit1`) for locale independence, and calls the appropriate callback

The search input in `PlansList.svelte` has a `data-search-input` attribute for targeting by the Ctrl+/ shortcut.

## Command Bar

A global command bar (`Cmd+K` / `Ctrl+K`) provides quick navigation to any destination in the app. The user types a search query and sees matching results organized by category.

### Shortcuts

- **Cmd+K / Ctrl+K**: Open command bar scoped to current project
- **Cmd+Shift+K / Ctrl+Shift+K**: Open command bar searching all projects
- When on "All Projects", both shortcuts force all-projects mode

### Component

`src/lib/components/CommandBar.svelte` uses `Command.Dialog` from the existing `bits-ui` command component (`src/lib/components/ui/command/`). Props: `bind:open`, `projectId`, `allProjects`.

Result groups:

- **Navigation**: Static tab items (Sessions, Active Work, Pull Requests, Plans) plus **New Plan** (`plans/new`), filtered client-side. Shown when query is empty or matches. New Plan needs a concrete project, so it is hidden in All Projects.
- **Plans**: Server-side search results via `searchCommandBar` remote query. Shows plan ID, title, status badge. In all-projects mode, shows project name. Only shown when query is non-empty.
- **Pull Requests**: Server-side search results. Shows PR number, title, repo. In all-projects mode, shows project name. Only shown when query is non-empty.
- **Sessions**: Client-side filtered from `SessionManager` (active sessions only). Shows plan title and command. Only shown when query is non-empty.

### Hybrid Filtering

Navigation items use the built-in Command component client-side filtering (instant). Plans and PRs use a debounced (~200ms) server-side search via `src/lib/remote/command_bar_search.remote.ts`. Sessions are filtered client-side from the in-memory session store. The Command component's `shouldFilter` is set to `false` to allow server-controlled results for plans/PRs; navigation items are filtered manually in `src/lib/components/command_bar_utils.ts`.

### Server Search

`src/lib/remote/command_bar_search.remote.ts` provides the `searchCommandBar` query. Accepts `query` string and optional `projectId`. DB query helpers in `src/lib/server/command_bar_queries.ts`:

- **`searchPlans(db, query, projectId?, limit?)`**: Searches by title (LIKE) and exact planId match. Terminal-status plans (done/cancelled/deferred) only returned on exact planId match. Results ordered with exact ID matches first.
- **`searchPrs(db, query, projectId?, limit?)`**: Searches by title (LIKE) and exact pr_number match. Joins through `plan_pr` and `project` tables to resolve `projectId`. Results limited to PRs with a resolvable project.

Both functions limit to 10 results per category by default.

### Item Selection

On selecting an item, the command bar calls `goto(targetUrl)` and closes. Plans and PRs always navigate to their owning project context (e.g., `/projects/5/plans/42`), regardless of the current project. Sessions navigate to `/projects/{projectId}/sessions?session={connectionId}`.

## Accessibility (ARIA)

Components use ARIA attributes to support screen readers and assistive technology:

- **`PrStatusIndicator`**: The colored dot has `role="img"` and `aria-label` set to the status description (e.g. "PR checks passing") so screen readers announce status without relying on color alone.
- **`FilterChips`**: Toggle buttons use `aria-pressed` to communicate active/inactive filter state.
- **`SessionList` / `PlansList`**: Group collapse buttons have `aria-expanded` and descriptive `aria-label` (e.g. "Toggle Running group"). Decorative triangle indicators use `aria-hidden="true"`. The plans search input has `aria-label="Search plans"`.
- **`TabNav`**: The `<nav>` element has `aria-label="Main navigation"`. Active tab links use `aria-current="page"`.
- **`ProjectSidebar`**: The `<nav>` element has `aria-label="Project navigation"`. Selected project links use `aria-current="page"`. Sidebar toggle buttons have `aria-label` descriptions.
- **`SessionDetail`**: The header status dot has `role="img"` and `aria-label` set to the status text.
- **`MessageInput`**: The textarea has `aria-label="Send input to session"`.
- **`PrStatusSection`**: The icon-only refresh button has a dynamic `aria-label` that reflects the current state ("Refreshing PR status..." while loading, "Refresh PR status" otherwise).
- **Skip-to-content link**: The root layout (`+layout.svelte`) includes a visually-hidden skip link as the first child, targeting `id="main-content"` on the content wrapper in the project layout (`projects/[projectId]/+layout.svelte`). Uses `sr-only focus:not-sr-only` Tailwind classes so it appears only on focus. The target element has `tabindex="-1"` for programmatic focusability.
- **End-session confirmation** (`SessionDetail`): The inline confirmation bar, below the header row, has `role="alertdialog"` and `aria-label="Confirm end session"`. When opened, focus moves to the confirm button via `$effect` + `tick()`. Pressing Escape cancels the confirmation. On cancel, focus returns to the "End Session" button, or to the overflow menu button when the header is narrow.

### Guidelines for new components

- Icon-only buttons must have `aria-label`.
- Color-only indicators need `role="img"` and `aria-label` (or a `sr-only` text span).
- Toggle buttons should use `aria-pressed`.
- Collapse/expand controls should use `aria-expanded`.
- Navigation landmarks (`<nav>`) should have `aria-label` to distinguish them. Active links use `aria-current="page"`.
- Inline confirmation dialogs should use `role="alertdialog"`, move focus to the confirm button on open (via `$effect` + `tick()`), handle Escape to cancel, and return focus to the trigger element on dismissal.

## Plan Actions

The plan detail view supports triggering CLI commands directly from the web UI. These actions are available:

- **Generate**: For plans that are not planned yet — spawns `tim generate` to flesh out the plan. It is the primary action for these plans
- **Re-plan**: For planned plans — an item in the Actions menu that spawns `tim generate` again. The generate prompt then tells the planner to check the plan against the current code and update it
- **Run Agent**: For runnable plans (planned or simple) whose status is not work-complete — spawns `tim agent` to execute the plan
- **Finish**: For `needs_review` plans with no open follow-up items, and for epics with no open follow-up items in any status — sets the plan to `done`. A `done` plan with no open follow-up items can also run Update Docs from the Actions menu when docs or lessons are still pending
- **Chat**: For any plan regardless of status — spawns `tim chat` with an executor selection dialog
- **Rebase**: For plans with a branch — spawns `tim rebase` to update the branch onto the latest trunk
- **Merge to Main**: For completed plans in trunk-based projects — spawns `tim merge` to squash the branch, push it as the new trunk, and set the plan to `done`. It also merges the unmerged plans of the stack below the plan. On an epic, the action is **Merge All to Main** and merges all child plans.

### Eligibility

The server rules for generate, agent, review, and proof are in `src/lib/server/plan_eligibility.ts`. The launches on managed machines use the same rules.

- **Generate** (`isPlanEligibleForGenerate`): The status is not `done`, `needs_review`, `review_deferred`, `reviewed`, `cancelled`, or `deferred`. A planned plan (or a legacy plan with tasks) is eligible too; generation then re-plans it.
- **Re-plan** (`PlanDetail.svelte`): The plan is planned, the status is eligible for Generate, and the Finish action is not shown.
- **Agent** (`isPlanEligibleForAgent`): Plan is runnable (`EnrichedPlan.runnable`: planned or simple) and its status is not work-complete (`done`, `needs_review`, `review_deferred`, `reviewed`, `cancelled`) or `deferred`. Follow-up item done counts do not matter: a planned `in_progress` plan whose follow-up items are all done can still run, and the agent marks it complete with `tim mark-complete`. Run Children, agent-multi, and the session page Run Agent button use the same rule.
- **Finish** (`finishPlanQuick`, `startUpdateDocs`): The plan is in `needs_review` or `done` and has no open follow-up items, or it is an epic with no open follow-up items (any status). Open follow-up items block Finish.
- **Action buttons** (`PlanDetail.svelte`): A planned plan shows Run Agent and no Generate. A plan that is not planned and not simple shows only Generate. A simple plan that is not planned shows Generate and Run Agent. A plan is planned when `planGeneratedAt` is set or (legacy) it has tasks (`isPlanPlanned` in `src/tim/plans/plan_state_utils.ts`). Components get `planned` and `runnable` from the server and do not import the helpers.
- **Chat** (`isPlanEligibleForChat`): Any existing plan is eligible, including plans in terminal statuses (done, cancelled, deferred).
- **Rebase** (`isPlanEligibleForRebase`): Plan status must be `in_progress`, `needs_review`, `reviewed`, or `done` (states where a branch is expected to exist).
- **Merge to Main** (`isPlanEligibleForMerge` in `src/lib/utils/merge_eligibility.ts`, used by the server and the client): The project has `developmentWorkflow: trunk-based`, and the plan status is `needs_review`, `reviewed`, or `done`. An epic is eligible when it is not cancelled or deferred, and all its direct child plans that are not cancelled or deferred (at least one) have one of these statuses. `tim merge` checks the deeper levels.
- **Queue Plan**: When project automatic execution is enabled, pending non-epic plans with complete dependencies can be queued. Follow-up item done counts do not matter. The metadata editor refuses to set `queued` for an epic, a plan in a work-complete status, or a plan that is not planned or simple. A plan that is not runnable (not planned and not simple) prompts for confirmation and is marked simple when queued. A planned plan is queued without a change to `simple`.

### Executor Selection Dialog

When launching a Chat session, a dialog opens with the executor/model choices from the project's
`chat` configuration. Each choice uses the configured executor and optional model. If `chat` is not
configured, the dialog shows Claude Code and Codex CLI with their default models.

The dialog closes immediately when the user selects a choice. The page shows the launch progress: the Chat action on the plan page shows its starting state, and `SessionChatButton` is disabled and shows a status message. The page also shows launch errors.

### Button States

- **Hidden**: Plan is ineligible for any action
- **Generate / Run Agent / Chat**: Eligible, no active session → clickable
- **Running...**: Active session exists for this plan (any command) → links to the session. Chat sessions use violet theming, generate uses blue, agent uses green.
- **Starting**: Remote command call in flight → disabled with spinner
- **Error**: Spawn failed → error message shown briefly

### Button Layout by Plan State

- **Not planned, not simple (stub plan, non-terminal)**: Generate is the only launch button. Run Agent is not offered.
- **Not planned, simple (non-terminal)**: Generate and Run Agent are both shown. The plan can run now, or you can plan it first.
- **Planned (non-terminal, not work-complete)**: Run Agent is shown and Generate is not. The Actions menu has **Re-plan**.
- **`needs_review` with no open follow-up items, or an epic with no open follow-up items**: Finish (or Update Docs when finish work is pending) is the primary action.
- **Work-complete or terminal status**: Standalone "Chat" button (violet themed)

**Duplicate prevention**: Both actions share command-agnostic duplicate detection — only one plan-scoped session (generate, agent, chat, review, or any other command publishing a `planUuid` in session info) can be active per plan at a time. All identity checks use the plan UUID (not numeric planId) for cross-project safety. Three layers of protection:

1. **Client-side session check**: Session store filters for any active session with a matching `planUuid` for immediate UI feedback.
2. **Server-side session check**: `SessionManager.hasActiveSessionForPlan(planUuid)` (no command filter) rejects launches when a session is already active.
3. **Launch reservation** (`src/lib/server/launch_lock.ts`): keeps the plan or PR from the launch request until its session registers, also across hosts. See [Launch ID and reservations](runner.md#launch-id-and-reservations).

### Host choice for actions

Each page or list row with plan or PR actions has one action state (`createActionPage()` in `src/lib/stores/action_page.svelte.ts`). The initial choice is the [saved host of the plan](runner.md#project-locations-and-host-policy), or else the host of a matching [tag rule](runner.md#tag-rules), or else the target of the host policy. A manual choice does not change the saved host or the host of queued runs. The state has two parts:

- `ActionHost` (`action_host.svelte.ts`): the host for the actions of this page. `getActionHostOptions` gives the hosts, the host policy, and the [settings of the selected host](runner.md#host-settings-of-actions). The page does not store the choice, and the choice resets when the page shows a different target. A `required` host is fixed. There is no fallback: when the selected host cannot be used, the page shows the reason and keeps the choice. Actions that depend on the settings (for example proof or the chat executors) use the settings of the selected host, and wait while they load.
- `ActionLaunch` (`action_launch.svelte.ts`): the state of the launches of the page. A `queued` result with a `requestId` gives the phase `managed`, which has no session timeout. `managedFinished` is true after the launch failed, was cancelled, or completed, so that a list row shows its button again.

**Managed machine providers.** `ActionHost` also offers the providers. `providerActions` (an option of `createActionPage()`) names the actions of the page that a managed machine can run, or is null. Controls use these members:

- `providerRequest` (`hostId` or `provider`): only for Generate, Run Agent, Review, Proof, and chats that accept a provider.
- `request` (`hostId` only): for all other actions. It **throws** when a provider is the target, so that no caller starts on a different target. Read it inside `launch.run()` or a different path that shows the error, never during render.
- `unsupportedReason`: disable the control with it. A component that shares the state of a page must check it, not only `problem`.

`ActionHostControl.svelte` shows the host selector, and has a compact form for list rows. The page shows nothing when the server is the only choice (no other host, and no policy). `LaunchStatus.svelte` shows the launch state, with `ManagedLaunchStatus.svelte` and `ManagedLaunchDetails.svelte` for a managed launch. A component inside a page reads the state of the page with `useActionPage()`; a component without a page makes its own.

**List rows** (for example the shepherd rows, the ready-to-start rows, and the inbox) have their own action state. A row reads the launch state only after its first launch, so that a long list does not send a request for each row. A page with one target reads it on load (`watch: true`), and thus shows an unknown launch at once.

**Launch states**

| State           | The page shows                                                                                                                         |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| pending         | "Starting ... on host X…" until the session with the launch ID appears, at most 30 seconds.                                            |
| started         | A link to the session.                                                                                                                 |
| finished        | The process ended with success during the start, so there is no session.                                                               |
| already running | The reason that blocked the launch, with host, command, workspace, and session link when they are known.                               |
| unknown         | A warning and **Clear launch**, which asks for a confirmation. See [Launch ID and reservations](runner.md#launch-id-and-reservations). |
| error           | The error, with the name of the host.                                                                                                  |

### Server-Side Infrastructure

All plan and PR actions use one launch path. To add an action:

1. Add the action to `planActionSchema` or `prActionSchema` in `src/tim/launch/action_spec.ts`, and its argv to `src/tim/launch/action_command.ts`. The spec has no argv, environment values, or server paths. A runner and the server build the command with the same code.
2. Add the remote command. For a plan, call `launchPlanAction()` (`src/lib/server/plan_launch.ts`); for a PR, call `launchPrAction()` (`pr_tim_launch.ts`). Both call `launchAction()` (`action_launch.ts`), which selects the host, checks eligibility, reserves the targets, and starts the process. Accept an optional `hostId` and pass it on.
3. In the component, use the action state of the page: send `host.request` with the command, and run it with `launch.run()`.

Do not spawn a process or take a lock in a remote function. Do not use `getPrimaryWorkspacePath()` for a launch, because it does not apply the host policy.

- **Server process start**: `spawnDetachedTimProcess()` in `src/tim/launch/spawn_process.ts` starts the command through the hidden `__daemon-launch`/`__daemon-monitor` stages. Each stage uses `Bun.spawn` with `{ detached: true }`, so agents survive a restart of the web service (also PM2 restarts on macOS and Linux). stdout and stderr go to a log file, and the monitor reports the startup status through a short-lived status file, so the request keeps an early-failure check of about 2 seconds. The executable defaults to `tim`; `TIM_PATH` or the project `timPath` config value selects a different one. The process writes a session info file, and the discovery client connects to it.
- **Launch reservations** (`src/lib/server/launch_lock.ts`): see [Launch ID and reservations](runner.md#launch-id-and-reservations). The state is stored on `globalThis` for HMR safety.
- **Session lookup**: `SessionManager.hasActiveSessionForPlan(planUuid, command?)` and `hasActiveSessionForPr(canonicalPrUrl, command?)`. Duplicate checks use them without a command filter.
- **`TIM_LINKED_PR_URL`**: a PR command gets the canonical PR URL in this variable, so that its first session info already has `linkedPrUrl`.
- **Server-only launches** use `requireServerLaunchCwd()` or the related helpers in `src/lib/server/launch_host.ts`. See [Server-only launches](runner.md#server-only-launches).

## Plan Metadata Writes (Create / Edit)

The backend for web plan creation and metadata editing. This is the server foundation that create/edit UI plans call — no Svelte routes or forms live here, only the service and remote-function layer. Writes never touch SQLite directly; they flow through the write router (`src/tim/sync/write_router.ts`), operation folding, and the DB-first/materialization semantics in `docs/plan-operations-guide.md`. The backend reuses the _semantics_ of `tim add` and `tim set` but does not call the CLI handlers, which depend on CLI process context, terminal/editor behavior, and cwd-based project resolution.

Writable metadata fields are `title`, `goal`, `details`, `priority`, `status`, `simple`, `tags`, `parent`, `basePlan`, and `dependencies`. Referenced plans are always identified by **UUID** in payloads — numeric plan IDs are display/search affordances only and are not globally unique.

### Server Service (`src/lib/server/plan_metadata.ts`)

- **`createPlanFromWeb(db, input)`**: Rejects non-concrete project IDs (`all` or non-positive), loads the project row and its preferred git root, loads repo-effective config from that git root, normalizes all fields, validates references, generates a title from the goal and details when the title is blank (`generatePlanTitle` in `src/tim/title_generation.ts`), allocates the next numeric plan ID (`reserveNextPlanId`), builds a batch with a single `plan.create` operation, rematerializes affected parent files, and returns `{ planUuid, projectId, planId }`, where `planId` is the ID that the plan has in the database.
- **`updatePlanMetadataFromWeb(db, input)`**: Loads the target plan by UUID, validates route project ownership (route `all` is allowed for existing-plan edits, but the plan's _actual_ project controls validation/config/writes), normalizes submitted fields, computes diffs against current DB state, and adds only changed text/scalar/parent/dependency/tag operations to one atomic batch. Returns `{ planUuid }`.
- **Tag validation** loads the effective config from the **target project's preferred git root** (`getPreferredProjectGitRoot`), not `getServerContext().config`, then calls `validateTags()`.
- **Reference validation** (`resolvePlanMetadataReferences`) enforces same-project references, missing-reference errors, self-reference rejection; parent/dependency cycle rejection and graph consistency are enforced downstream by `operation_fold.ts`.
- **Status normalization** (`normalizePlanStatus`): Only persisted raw statuses are accepted (`pending`, `in_progress`, `needs_review`, `reviewed`, `done`, `cancelled`, `deferred`). Display-only statuses (`ready`, `blocked`, `recently_done`, exported as `displayOnlyPlanStatuses`) are rejected at this boundary.
- **Status side effects** (`applyWebStatusUpdateSideEffects`): Mirrors `tim set --status`. For terminal/review statuses (`done`, `needs_review`, `reviewed`, `cancelled`) it runs the parent-completion cascade (`checkAndMarkParentDone`). Plans touched by the cascade are added to the rematerialization set.
- **Materialized-file consistency**: Primary materialized files under `.tim/plans` are kept in sync. Before writing, existing primary files for the edited plan and its ancestors are synced (`syncMaterializedPlan` with `skipRematerialize`); after the batch commits, only files that already existed are rematerialized (`rematerializeExistingPrimaryPlans`) — web writes don't create materialized files that weren't already present.

### Plan Picker Search (`src/lib/server/plan_picker_queries.ts`)

`searchPlanPickerOptions(db, input)` is a narrow, purpose-built query for relationship pickers (parent / dependency / base-plan autocomplete) — it deliberately does **not** reuse `getPlansForProject()` or `EnrichedPlan`, which are too heavy per keystroke. It:

- Scopes to one concrete `projectId` and searches by title (`LIKE`, escaped) and exact numeric `plan_id`, ordered with exact-ID matches first.
- Excludes the current plan in edit flows (`currentPlanUuid`).
- Applies relation-specific eligibility: `basePlan` accepts any other plan; `dependency` excludes plans that already (transitively) depend on the current plan; `parent` excludes ancestors of the current plan and plans the current plan depends on (cycle prevention).
- Returns only the projection `{ uuid, projectId, planId, title, status, priority, parentUuid, basePlanUuid }`.
- Bounds work with paging caps (`MAX_FILTERED_CANDIDATE_PAGE_SIZE`, `MAX_FILTERED_CANDIDATE_SCAN`) — filtered search past the cap is best-effort and may omit later matches.

**Picker gotchas (learned the hard way):**

- **Don't apply the SQL `LIMIT` before graph-eligibility filtering.** When a relation type filters candidates by graph eligibility (parent/dependency cycle checks), applying the result `limit` at the SQL level first can truncate the candidate set before any ineligible rows are dropped — valid options then silently disappear from autocomplete. Filtered searches must either push eligibility into SQL or scan in bounded pages (`MAX_FILTERED_CANDIDATE_PAGE_SIZE`/`MAX_FILTERED_CANDIDATE_SCAN`) and apply the limit only after eligibility, never before.
- **Base-plan eligibility is intentionally lighter than parent/dependency.** A `basePlan` reference is a soft pointer and has no cycle constraints, so it accepts any other plan. Do **not** load the full relationship/ancestry graph for base-plan searches — that graph load is pure cost the base-plan path doesn't need. Only the parent/dependency relation types pay for graph traversal.

### Remote Functions

- **`src/lib/remote/plan_metadata.remote.ts`**: `createPlan` and `updatePlanMetadata` commands. Both call the service and pass any thrown error through `throwStructuredPlanMetadataError`.
- **`src/lib/remote/plan_picker.remote.ts`**: `searchPlanPicker` query wrapping `searchPlanPickerOptions`.

### Structured Remote Errors (`src/lib/server/plan_metadata_errors.ts`)

Errors are surfaced as structured `error(status, body)` bodies so the UI can render predictable field- and form-level messages. The `PlanMetadataValidationError` class carries a `kind`, `message`, and optional `field`. `toPlanMetadataRemoteError()` maps both `PlanMetadataValidationError` and the errors of the operation engine (`SyncWriteConflictError` and `SyncWriteRejectedError`) into the same shape. Error kinds and their HTTP statuses:

| Kind                | Status | Meaning                                                |
| ------------------- | ------ | ------------------------------------------------------ |
| `validation_failed` | 400    | Field/normalization failure, or another rejected write |
| `invalid_reference` | 400    | Unknown referenced plan UUID                           |
| `project_mismatch`  | 400    | Reference or route project mismatch                    |
| `not_found`         | 404    | Project or plan not found                              |
| `cycle_detected`    | 409    | Parent/dependency cycle                                |
| `sync_conflict`     | 409    | Stale revision, text-merge failure, or deleted target  |

`App.Error` in `src/app.d.ts` is augmented with these `kind` values plus the optional `field`, so the client can read `err.body.field` to attach messages to form inputs.

## Create Plan Route

The web UI for creating a plan. It is the client slice that consumes the "Plan Metadata Writes" backend above — the shared metadata form, relationship pickers, route, and sidebar entry point. The same form is reused in edit mode by the "Edit Plan Route" below (via the `mode` prop).

### Route Structure

```
src/routes/projects/[projectId]/plans/new/
├── +page.server.ts   # parent()-based load; redirects when project is not concrete
└── +page.svelte      # Mounts PlanMetadataForm and calls the createPlan remote command
```

The server load calls `await parent()` and **redirects to `/projects/all/plans`** when `projectId === 'all'` or the id isn't finite — plan creation requires a concrete project/repository context (the backend rejects all-project creation as defense in depth). For concrete projects it returns `{ numericProjectId }`. Route code stays thin: `+page.svelte` owns only `submitting` / `errorMessage` state and the submit handler, while the form owns all field state.

On submit, `+page.svelte` normalizes the form value into the `createPlan` payload (referenced plans by UUID; empty optionals dropped), then on success calls `refreshAll()` and `goto('/projects/{projectId}/plans/{result.planUuid}')`. On failure it keeps the form mounted, preserves input, and renders the structured remote error via a local `extractErrorMessage` helper (`err.body.message` → string body → `err.message` → `String(err)`).

### Shared Metadata Form (`src/lib/components/PlanMetadataForm.svelte`)

A mode-aware (`'create' | 'edit'`) form that owns local state for `title`, `goal`, `details`, `priority`, `status`, `simple`, a comma-separated `tags` input, and parent / base-plan / dependency selections. Props: `projectId`, `mode`, `initialValue`, `submitLabel`, `submitting`, `error`, `currentPlanUuid`, `cancelHref`, and an `onsubmit(value)` callback.

- **Defaults**: empty title/optionals, `status: 'pending'`, `priority: 'medium'`, `simple: false`, no relationships.
- **Initial-value capture is once**: each field initializer is wrapped in `untrack(() => initialValue.x ?? default)` so a prop refresh mid-edit doesn't reset the form (see the `state_referenced_locally` note above).
- **Status options are persisted raw statuses only** (`pending`, `in_progress`, `needs_review`, `reviewed`, `done`, `cancelled`, `deferred`) — display-only statuses are never offered, matching the backend's `normalizePlanStatus` boundary.
- **Layout**: a sticky action bar (submit, Cancel, unsaved-changes state, error) stays visible while the form scrolls. All short fields and the relationships come before Details, because Details can be very long.
- **Unsaved changes**: a `beforeNavigate` guard in the form asks before it discards changes. The guard is off while `submitting` is true, so the route page must keep `submitting` true until its `goto` after the save completes. Tests that mock `$app/navigation` must include `beforeNavigate`.
- **Client validation is minimal**: submit is gated only on a non-empty trimmed title (`canSubmit`). In create mode, a goal or details is sufficient, because `createPlanFromWeb` then generates the title; server/domain validation remains authoritative.
- **Cancel link** resolves to the plan detail page in edit mode (when `currentPlanUuid` is set) or the plans list otherwise, overridable via `cancelHref`.

Payload normalization lives in `src/lib/components/plan_metadata_form_utils.ts` (`normalizePlanMetadataFormPayload`, `parsePlanMetadataTags`) as pure functions so it's unit-testable without the Svelte runtime. Tags are split on commas, trimmed, lowercased, and emptied entries dropped; relationship selections are reduced to their UUIDs.

### Relationship Pickers

Two components share `PlanSearchCombobox.svelte`, which wraps the `searchPlanPicker` remote query (200ms debounce; searches only while open). An empty query returns the newest open plans as suggestions. Arrow keys move, Enter selects (it does not submit the form), and Escape closes:

- **`PlanPicker.svelte`** — single-select, clearable. Click the selection to search for a replacement; Escape or blur keeps the old one. Optional `suggestions` show as one-click buttons (the base plan offers the dependencies). Used for parent and base plan. Binds `selected: PlanPickerOption | null`.
- **`PlanPickerMulti.svelte`** — multi-select, removable chips. Used for dependencies. Binds `selected: PlanPickerOption[]` and filters already-selected UUIDs out of the dropdown.

Both take `relation` (`'parent' | 'basePlan' | 'dependency'`) and an optional `currentPlanUuid` (passed through to the query for edit-flow exclusion / cycle filtering), display `#{planId}: {title}` with the status, store **UUID** selections, and render distinct loading (`Searching...`), error, and empty (`No matching plans`) states in the dropdown.

### Sidebar Entry Point

`PlansList.svelte` takes a `newPlanHref?: string | null` prop and renders a **New Plan** action beside the existing **Import Issue** action when present. `plans/+layout.svelte` derives `newPlanHref` as `/projects/{projectId}/plans/new` only for concrete projects (`null` for `all`), so creation is hidden in `/projects/all/plans`.

### Tests

Component/browser tests cover form defaults, required-title gating, payload normalization, relationship selection, picker loading/empty/selected states, submitting/error states, concrete-project sidebar visibility vs. all-project hiding, remote submission, and success navigation — see `PlanMetadataForm.test.ts`, `plan_metadata_form_utils.test.ts`, `PlanPicker.svelte.e2e.test.ts`, `PlanPickerMulti.svelte.e2e.test.ts`, `PlansList.test.ts`, and `plans/new/page.{server,svelte.e2e,}.test.ts`.

## Edit Plan Route

The web UI for editing an existing plan's metadata. It reuses the shared `PlanMetadataForm` (in `mode="edit"`) and the `updatePlanMetadata` remote command from the "Plan Metadata Writes" backend above. The route lives under the existing plans route tree so the split-view layout (left `PlansList`, right detail pane) stays intact — editing just swaps the right pane from read detail to the form.

### Route Structure

```
src/routes/projects/[projectId]/plans/[planId]/edit/
├── +page.server.ts   # Loads the plan via the shared detail path, projects it into the form's initial value
└── +page.svelte      # Mounts PlanMetadataForm in edit mode and calls the updatePlanMetadata remote command
```

The server load resolves the target plan with the same UUID-aware path as the plan detail route (`getPlanDetailRouteData(db, planId, projectId, 'plans')`), 404s when the plan is missing, and honors the loader's `redirectTo` (appending `/edit`) so canonicalizing redirects still land on the edit subroute. It maps the loaded plan into a `PlanMetadataFormInitialValue` — `title`, `goal`, `details`, `priority`, `status`, `simple`, `tags`, and `parent`/`basePlan`/`dependencies` projected to `PlanPickerOption`s — and returns the plan UUID, `planId`, `title`, the route project id, the plan's **actual** owning project id, and a `cancelHref` pointing back to `/projects/{routeProjectId}/plans/{planUuid}`.

### All-Project Scoping

The edit route renders under `/projects/all/plans/[planId]/edit` because the plan already identifies its owning project. The form's `projectId` and the `updatePlanMetadata` payload's `projectId` are both set to the plan's **actual** project id (`actualProjectId` from the load), not the synthetic `all` route id — so picker queries and the write scope to the real project. Cancel/back navigation keeps the current route's project id (`all` stays `all`) for coherent in-context browsing.

### Submit & Navigation

`+page.svelte` owns only `submitting` / `errorMessage` state. On submit it calls `updatePlanMetadata` with the plan UUID and the normalized field values (referenced plans by UUID; empty optionals sent as `null`), then on success calls `refreshAll()` and `goto(cancelHref)` to return to the plan detail page. On failure it keeps the form mounted with the user's current values and renders the structured remote error via `extractPlanMetadataErrorMessage`. The form is wrapped in `{#key data.planUuid}` so navigating between plans remounts it with fresh initial values.

### Detail-Page Edit Affordance

`PlanDetail.svelte` exposes the edit entry point as an **Edit** button (pencil icon) in the header action area linking to `/projects/{projectId}/plans/{plan.uuid}/edit`, using the current route project id so all-project browsing stays coherent. The detail component only navigates — it holds no inline editing state.

### Tests

Component/browser and loader tests cover initial value population from the loaded plan, submitting changed metadata through the `updatePlanMetadata` remote path, navigation/invalidation after success, validation error rendering without losing input, the detail-page edit affordance, and all-project mode scoping to the edited plan's actual project — see `plans/[planId]/edit/page.{server,svelte.e2e}.test.ts`.

## Issue Import

The web interface provides a two-step wizard for importing issues from configured issue trackers (GitHub or Linear) into tim plans. This mirrors the CLI `tim import` command but with a visual content selection UI.

### Route Structure

```
src/routes/projects/[projectId]/import/
├── +page.server.ts       # Loads tracker config, validates project, checks capabilities
└── +page.svelte          # Two-step wizard: identifier input → content selection
```

The import route is only accessible for specific projects (not the `all` pseudo-project). The server load function reads the effective config from the project's `last_git_root` to determine tracker availability and capabilities.

### Entry Point

An "Import Issue" link button appears in the plans layout sidebar (`+layout.svelte`) when `issueTrackerAvailable` is true and the project is not `all`. The `issueTrackerAvailable` flag is computed in `plans/+layout.server.ts` using `getIssueTrackerStatus()` from `src/lib/server/issue_import.ts`.

### Wizard Flow

**Step 1 — Issue Identifier:**

- Text input for issue ID, URL, or branch name
- Radio group for import mode: "Single issue", "With subissues (separate plans)", "With subissues (merged into one plan)"
- Subissue modes are hidden when the tracker doesn't support hierarchical fetching (e.g. GitHub)
- "Simple plan (skip generation)" checkbox: when checked, every plan created by the import (parent and any subissue children, regardless of mode) is persisted with `simple: true`. Re-importing into an existing plan with the box checked sets `simple: true` on that plan; leaving it unchecked never clears an existing `simple: true` (opt-in only). State persists across Step 1 ↔ Step 2 navigation.
- "Fetch Issue" button calls the `fetchIssueForImport` query with loading spinner and error display

**Step 2 — Content Selection:**

- Displays fetched issue title and metadata
- For single mode: checkboxes for issue body (checked by default when non-empty) + each comment (unchecked by default)
- For separate/merged mode: combined tree view with parent content, then each subissue as a top-level checkbox (checked by default) with nested body + comment checkboxes. Unchecking a subissue hides its content
- Optional base plan selector: lists eligible plans ordered by `updatedAt` descending. Eligible plans are any plan whose status is not `done`, plus `done` plans updated within the past week. The selected plan is stored as `basePlan`, not as a resolved `baseBranch`.
- "Import" button calls the `importIssue` command
- On success: redirects to `/projects/[projectId]/plans/[newPlanUuid]`

### Design Principle: Delegate Parsing to the Tracker

Don't enumerate tracker-specific identifier formats (e.g., `owner/repo#123`, `TEAM-123`) in the web layer — let the tracker's own parser handle them. Adding special-case validation creates a maintenance burden and risks the web being narrower than what the tracker actually accepts.

### Duplicate Detection

The web import reuses the CLI's duplicate-detection behavior. When importing an issue whose URL already exists as a plan, the existing plan is updated instead of creating a duplicate. This uses `getImportedIssueUrlsFromPlans()` from `src/tim/commands/import/import_helpers.ts`.

### Remote Functions

`src/lib/remote/issue_import.remote.ts` provides:

- **`checkIssueTrackerStatus`** (`query`): Returns tracker availability, type, display name, and hierarchical support for a project
- **`fetchIssueForImport`** (`query`): Takes identifier string, mode, and projectId. Fetches issue data from the configured tracker API. Returns `IssueWithComments` data for the selection UI
- **`importIssue`** (`command`): Takes already-fetched issue data, selected content indices, import mode, an optional `simple` flag, and an optional `basePlan` id. Creates plans transactionally and returns the parent plan UUID for redirect. When `simple: true`, the flag is propagated to all newly-created stubs and applied as an opt-in update to existing plans matched by issue URL.

### Server-Side Logic

`src/lib/server/issue_import.ts` contains:

- **`getIssueTrackerStatus(gitRoot)`**: Checks tracker configuration and capabilities
- **`fetchIssueForImport(identifier, mode, gitRoot)`**: Parses identifier, creates tracker client via factory, fetches issue (with or without children)
- **`createPlansFromIssue(projectId, issueData, mode, selectedContent, options?)`**: Reserves plan IDs, builds plans via `createStubPlanFromIssue()`, writes to DB via `writeImportedPlansToDbTransactionally()`. Handles all three modes (single, separate, merged) with proper parent-child relationships and dependencies. Accepts `options.simple` which is forwarded to every `createStubPlanFromIssue()` call and, for existing-plan update branches in all three modes, sets `simple: true` on the existing plan when not already set (treated as a content change so the no-op early-return doesn't skip the write). The flag is opt-in only — never set back to `false`. Accepts `options.basePlan` to store a soft base-plan reference on imported or updated plans after validating that the selected base plan is still eligible.

### Shared Import Helpers

Core import logic is extracted into `src/tim/commands/import/import_helpers.ts` for reuse by both CLI and web:

- `writeImportedPlansToDbTransactionally()` — Atomic DB write for imported plans
- `reserveImportedPlanStartId()` — Plan ID reservation
- `getImportedIssueUrlsFromPlans()` — Duplicate detection via issue URL lookup
- `applyCommandOptions()` — CLI option application
- `PendingImportedPlanWrite` type

## Review Issue Management

When the agent runs its final review in non-interactive mode (e.g. launched from the web UI with `--no-terminal-input`), any found issues are saved as `reviewIssues` on the plan and the plan status is set to `needs_review`. The agent exits automatically without prompting.

The `PlanDetail` component displays review issues with per-issue action buttons and a bulk action:

- **Add all as follow-ups**: Converts every saved review issue into a follow-up item via `convertAllReviewIssuesToTasks`, removes all converted issues from `reviewIssues`, and sets plan status to `in_progress`.
- **Dismiss** (X button): Removes a single review issue by index via `removeReviewIssue`
- **→ Follow-up** (arrow button): Converts the issue into a follow-up item (using `createTaskFromIssue` from review.ts) and removes it from `reviewIssues`, setting plan status to `in_progress` via `convertReviewIssueToTask`
- **Clear All** (header button): Removes all review issues via `clearReviewIssues`, with a confirmation dialog. This is a full clear: unlike the CLI's `tim review-issues clear`, it also removes rejected entries (the rejected-findings ledger described in `docs/review-iteration-policy.md`), so it behaves like `tim review-issues clear --all`.

All mutations use `refreshAll()` to refresh the page after completion.

- **Remote commands** (`src/lib/remote/review_issue_actions.remote.ts`): `removeReviewIssue`, `convertReviewIssueToTask`, `convertAllReviewIssuesToTasks`, and `clearReviewIssues` are `command()` exports. Each reads the plan by UUID, parses `reviewIssues` JSON, and writes plan mutations through the batch write path. Conversion actions append new follow-up items (stored as tasks) and set `status = 'in_progress'`. The function names keep "Task" because follow-up items are stored in the `tasks` array.

## Rate Limit Indicator

The header bar includes a rate limit indicator (`RateLimitIndicator.svelte`) that shows current Claude and Codex API usage at a glance.

### Data Flow

1. **Executor formatters** emit structured messages containing rate limit data:
   - Claude Code: `rate_limit_event` → `LlmStatusMessage` with `rateLimitInfo` field (utilization, rateLimitType, resetsAt, isUsingOverage, surpassedThreshold)
   - Codex CLI: `turn.completed` → `TokenUsageMessage` with `rateLimits` field (primary/secondary with used_percent, window_minutes, resets_in_seconds)
2. **`handleStructuredSideEffects()`** in `SessionManager` intercepts these messages:
   - `llm_status` with `source === 'claude'` and status starting with `'Rate limit'` → `extractClaudeRateLimit()`
   - `token_usage` with `rateLimits` present → `extractCodexRateLimit()`
3. **`RateLimitStore`** (`src/lib/server/rate_limit_store.ts`) holds entries in a `Map<string, RateLimitEntry>` keyed by `'provider:label'`. Auto-prunes expired entries (based on `resetsAtMs`).
4. **`rate-limit:updated` SSE event** pushed to browsers when data changes. Initial state included in SSE snapshot for new connections.
5. **Client store** (`session_state.svelte.ts`) holds `rateLimitState` as reactive `$state`, updated via `applySessionEvent()`.

### UI Behavior

- **Hidden** when no rate limit data has been received
- **Gauge icon** color based on worst-case `usedPercent` across all entries (ignoring `belowThreshold` entries):
  - Neutral (gray): usage ≤ 80% or no numeric data
  - Yellow: 80-90% used
  - Red: ≥ 90% used
- **Click popover** shows per-entry rows with: provider + window label, usage percentage (or "< 75%" for Claude when under threshold), reset countdown, and staleness indicator

### Claude-Specific Behavior

Claude reports rate limits in two modes: when over 75% utilization, an exact percentage is provided; when under 75%, no utilization number is given. The store handles this by setting `usedPercent: null` with `belowThreshold: true`, displayed as "< 75%" in the popover.

## Dark Mode

The web interface supports light, dark, and system-preference color modes using the `mode-watcher` package.

### How It Works

- `ModeWatcher` component in `src/routes/+layout.svelte` manages the `.dark` class on `<html>`, persists the user's preference to localStorage, and injects a `<head>` script to prevent FOUC (flash of unstyled content) on page load.
- CSS variables for dark mode are defined in `src/routes/layout.css` under the `.dark` class (lines 42-74). The Tailwind `@custom-variant dark (&:is(.dark *))` directive enables `dark:` utility classes.
- A cycling toggle button in the header (right of TabNav) switches between light → dark → system modes using Sun/Moon/Monitor icons from `@lucide/svelte`. Uses `setMode()` and `userPrefersMode` from `mode-watcher`.
- The `themeColors` prop on `ModeWatcher` dynamically updates the `<meta name="theme-color">` tag to match the current mode. A static fallback meta tag in `src/app.html` covers the pre-JS state.

### Color Strategy

A hybrid approach is used for dark mode colors:

- **Semantic tokens** (`bg-background`, `text-foreground`, `text-muted-foreground`, `border-border`) where they map well to existing CSS variables
- **`dark:` variant classes** for colored states that don't have semantic equivalents (badges, selected states, hover effects) — e.g., `bg-blue-100 dark:bg-blue-900/30`
- **shadcn/ui components** (`src/lib/components/ui/`) already include `dark:` variants and need no changes
- **Session message area and app bar** follow the theme like the other pages. Do not use fixed dark grays there

### When Modifying Components

- Use semantic tokens over hardcoded grays where possible
- For colored badges/pills, follow the existing `bg-{color}-100 text-{color}-800 dark:bg-{color}-900/30 dark:text-{color}-300` pattern
- Ensure sufficient contrast in dark mode — `text-gray-400` is the minimum for readable secondary text on `bg-gray-900` (avoid `text-gray-600` which has ~2.35:1 contrast ratio)

## PWA Support

The web interface is installable as a Progressive Web App, allowing it to run as a standalone desktop/mobile app without browser chrome.

### Key Files

- `static/manifest.webmanifest` — App metadata (name, icons, display mode, theme color). Uses relative URLs and `start_url: "."` for base-path compatibility.
- `src/service-worker/index.ts` — SvelteKit service worker. It reads `version` from `$app/env` and `immutable`/`assets` from `$app/manifest`. It has its own `tsconfig.json`, which `check-web` checks.
- `src/app.html` — PWA meta tags (manifest link, theme-color, apple-mobile-web-app-capable, apple-touch-icon). Uses `%sveltekit.assets%` for base-path safety.
- `src/routes/+layout.svelte` — Service worker registration in `onMount`, badge effect reacting to `sessionManager.needsAttention`
- `src/lib/utils/pwa_badge.ts` — Feature-detecting wrappers for `navigator.setAppBadge()` / `navigator.clearAppBadge()`
- `static/icon-192.png`, `static/icon-512.png`, `static/favicon.png` — App icons

### Service Worker Caching Strategy

- **Static assets** (`immutable` + `assets` lists from `$app/manifest`): Cache-first with versioned cache name (`cache-${version}`). These include hashed JS/CSS bundles and static directory contents.
- **API routes** (`/api/`): Network-only — never cached. SSE streams and REST endpoints must always hit the server.
- **Everything else** (navigation, external): Not intercepted — browser handles normally.

### Update Behavior

- Kit registers the worker as a module. The registration in the root layout must also use `type: 'module'`, or the two registrations replace each other.
- Install event calls `self.skipWaiting()` for immediate activation of new versions
- Activate event deletes old versioned caches and calls `clients.claim()`
- Root layout listens for `controllerchange` and calls `location.reload()` to pick up new assets
- First-visit guard: `controllerchange` reload is skipped when `navigator.serviceWorker.controller` is null (first service worker install), avoiding an unnecessary reload

### App Badge (Attention Indicator)

When installed as a PWA, the app icon displays a badge dot whenever any session needs user attention. This uses the Badging API (`navigator.setAppBadge()` / `navigator.clearAppBadge()`).

- **Badge shown**: A visible session in any project has an active prompt or an unread notification. Overseer and project agent sessions count only when shown in the session list.
- **Badge cleared**: No visible sessions need attention. Acknowledging a notification clears its attention state; an active prompt still needs attention.
- `SessionManager.needsAttention` is a `$derived` property that uses the same visibility and attention rules as the Sessions tab, across all projects.
- A `$effect` in the root layout calls the badge API whenever `needsAttention` changes
- Feature-detected and silently no-ops when the Badge API is unavailable (non-PWA context, unsupported browser)

### Key Behaviors

- **Workspace `plan_id` is project-scoped, not globally unique.** Any lookup from a workspace's `plan_id` (text plan number) to a plan UUID must include the project ID to avoid collisions across projects. The "All Projects" mode is the most visible case — workspace plan links use a `planNumberToUuid` map keyed by `${projectId}:${planId}`.
- "Recently Active" toggle defaults to filtered; toggle state is `$state` that persists across project switches (not wrapped in `{#key}`)
- Plan detail sub-route reuses `PlanDetail` component; `getPlanDetailRouteData()` accepts a `tab` parameter for cross-project redirect URLs
- Dependency/parent links in PlanDetail point to the Plans tab (not Active Work) since dependencies can be any status

## Floating session windows

The shared session SSE stream loads session metadata and sends activity timestamps for ordinary messages. It sends notification message bodies so browser notifications can show their text. When a session detail opens, the client starts a separate SSE stream for that session's transcript. `SessionManager.openSession()` returns a release function, and the stream closes when every view that opened it (route detail or floating window) has released it, or when the session is dismissed. Do not keep transcript streams open for sessions that no view shows: the server uses HTTP/1.1, so the browser permits only 6 connections per origin, and open SSE streams that use up these connections block all other requests. The initial transcript snapshot and later messages use the same session store, so route details and floating windows share one subscription per session.

The shared stream throttles `session:activity` for each session to one event per `SESSION_ACTIVITY_THROTTLE_MS` (1 second), and sends the latest timestamp at the end of the window. A pending activity event goes out before any other event for the same session, so the order stays correct. The client ignores main-stream activity for a session with an open transcript, because the transcript messages already update that session. Each update to a session replaces its object in the store and runs all session-wide derived state again, so keep high-frequency events off the main stream.

In the transcript view, `reuseUnchangedMessages` (`src/lib/utils/stable_display_messages.ts`) keeps the previous objects for derived messages (merged output runs, hidden tool call summaries) that did not change, so the keyed list does not render them again. `SessionRow` gets the open follow-up count from the live `session.planTasks` when present, so the badge updates while the session runs. Otherwise it reads the batched `getPlanOpenFollowUpCount` query through `.current`, so that a row never suspends the session list.

The root layout owns `SessionWindows` through Svelte context. It uses the shared session store and renders `SessionDetail` in `FloatingWindow`, which handles pointer and keyboard movement, resizing, and bounds. Each connection ID has one window. Window order controls which window is in front. On a small screen (below `md`), a window fills the screen. Minimized windows stay mounted to preserve local content state. Closing a window removes only its view.

The window host stays mounted across routes and has its own stacking context below modal dialogs. Floating session links use the session's project ID. Floating views hide the plan pane so that the message area has more space.

Plan chat opens its session in this host after discovery. `SessionChatButton` is shared by PR detail and both plan and PR review guide pages. Plan review guides launch chat with the plan UUID and open the session after discovery. `startPrChat` uses the [shared launch path](#host-choice-for-actions). The launch passes the PR URL in the initial prompt and `TIM_LINKED_PR_URL` so discovery can identify the session immediately. PR chat uses an automatic workspace; it reads the PR through `gh` and does not assume that the workspace has the PR branch checked out.
