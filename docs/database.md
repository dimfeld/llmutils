### bun:sqlite Transaction Patterns

- All DB functions are **synchronous** (matching bun:sqlite's native API)
- `db.transaction()` returns an object with `.immediate()`, `.deferred()`, `.exclusive()` methods — it does NOT return a function directly
- Use `.immediate()` for all write transactions consistently: `db.transaction().immediate(() => { ... })`
- Inner `db.transaction().immediate()` calls within an existing transaction automatically use savepoints — no special handling needed for nesting
- Single-statement DELETEs (and other single-statement writes) don't need transaction wrappers since individual SQL statements are already atomic in SQLite
- The connection `busy_timeout` is 5000 ms. Another tim process can hold the write lock for longer. When a write comes after expensive work that must not be lost, run it with `retryOnSqliteBusy()` (`src/tim/db/sqlite_retry.ts`). The function must be safe to run more than once, so put non-idempotent writes in one transaction and retry the whole transaction.
- `openDatabase()` wraps `db.transaction` with `installSlowTransactionLogging()` (`src/tim/db/sqlite_lock_timing.ts`). Each outermost transaction that holds the lock (`holdMs`) or waits in `BEGIN`/`COMMIT` (`waitMs`) for longer than `TIM_SQLITE_SLOW_TX_MS` (default 1000; `0` disables it) adds one JSON line to `getLogDir()/sqlite-slow-transactions.log`, with the pid, argv, mode, and caller stack. For a `deferred` transaction, the wait for the write lock occurs inside the body, so it shows as `holdMs`. Single statements outside a transaction are not measured. `:memory:` databases are not wrapped.

### Schema Migrations

- `ALTER TABLE ADD COLUMN` in SQLite supports inline `REFERENCES other_table(col) ON DELETE ...`, so adding an FK with delete behavior does not require a table rebuild.
- `CHECK` constraints on an added column **do** require a table rebuild. For enum-like validation on a newly-added nullable column, prefer write-path validation in the DB helper layer — it's less invasive and catches bad data at the same moment.
- **Table-rebuild migrations must build the `*_new` table to match the CURRENT table shape (all current columns), not an old historical shape.** When a migration alters a CHECK constraint (e.g. adding a status enum value), it can only do so by rebuilding the table — but it's easy to copy an outdated column list from an earlier migration's rebuild as a starting template. Doing so silently drops or renames columns added by intervening migrations and fails against real migrated DBs. Base the `*_new` table on the table's present-day definition (current column count), then copy rows and rename. The v6→v41 status-enum migrations are the precedent; v41's first draft had to be corrected from a stale `filename`-column shape to the current 32-column shape.
- Nullable back-compat columns (e.g. `side` defaulting to `'RIGHT'` on read when NULL) are fine, but keep the read-path fallback in one place and throw on unexpected non-null values so data corruption doesn't hide.
- **Even an index-only migration has obligations beyond the `CREATE INDEX`.** Adding a migration that only creates an index still bumps the schema version, so the schema-version tests (expected version number, migration count) must be updated in lockstep. Use `CREATE INDEX IF NOT EXISTS`.

- **Opening a database migrates it.** Each `tim` command and the web server run the pending migrations when they open the database, and there is no downgrade. All checkouts use the same database by default, so a development build with a new migration can break the installed `tim`. To test against real data, put a copy at `$XDG_CONFIG_HOME/tim/tim.db` in a temporary config directory. `TIM_DATABASE_FILENAME` is only a file name in the config directory. An absolute path in it does not select a file in a different directory.

### Cross-Table Integrity

- Integrity constraints that span multiple tables (e.g. "this submission belongs to the same review as these issues", or "don't stamp an issue that's already claimed by another submission") cannot be expressed as a composite FK in SQLite. Enforce them in the DB helper layer with an explicit pre-check inside the same transaction as the write, not in the caller — callers forget.

### Partial-Update Validation

- Validating partial-update patches against a zod schema requires loading the pre-state and merging with the patch before validation. Validating only the patch fragment allows partial updates to create invalid merged states (e.g. updating `line` alone to a value lower than the existing `start_line`, inverting the range). See `validatePatch` in `src/routes/.../review_issue_editor_utils.ts` for the pattern.

### SQL Security

- Always use parameterized queries (`?` placeholders), even for values that have been validated as integers or other safe types. This maintains consistent security patterns and prevents accidental injection if validation is later removed.

### Shared Utilities

- `SQL_NOW_ISO_UTC` in `src/tim/db/sql_utils.ts` provides the canonical SQL expression for generating ISO-8601 UTC timestamps — always import from there instead of duplicating the `strftime` call

### Data Import / Migration

- Import functions should preserve legacy field values (status, timestamps, etc.) rather than applying defaults that lose data
- The `shouldRunImport`/`markImportCompleted` pattern uses a persistent `import_completed` flag in `schema_version`, not record counts, to prevent redundant filesystem scans on subsequent opens
- One-time migration on DB creation is sufficient — re-importing legacy data on every command invocation can overwrite newer DB state
- Hierarchical imports (parent + children from a single GitHub issue) are written to the DB atomically in a single transaction via `writeImportedPlansToDbTransactionally()`. File writes happen after the transaction with `skipDb: true`. The plan snapshot is refreshed after each successful import so subsequent imports in the same batch see newly created plans

### Querying / Listing Patterns

- When migrating from filesystem scanning to DB queries for listings, ensure cleanup operations also update DB state — otherwise deleted entries reappear in listings
- Filter criteria for DB-backed listings must not rely on fields set by unrelated operations (e.g., `last_git_root` is set by workspace/lock flows but shouldn't make a project appear in external storage listings). Use explicit marker fields instead

### Workspace Lock Design

- Stale lock detection requires both PID liveness check AND age-based timeout (24h default) to handle PID recycling edge cases — checking only PID liveness is insufficient
- Stale locks are cleaned up on read (`getLockInfo`, `isLocked`), not just on acquisition
- Stale lock cleanup uses targeted deletes (`releaseSpecificWorkspaceLock`) matching `workspace_id + pid + started_at` to avoid TOCTOU races where a replacement lock could be deleted
- Invalid `started_at` values (producing `NaN` lock age) are treated as stale, matching the DB layer behavior
- Cleanup handlers (`process.on` exit/SIGINT) are properly unregistered on `releaseLock` using a Map keyed by workspace path — prevents listener leaks
- Lock storage is fully DB-backed

### Plans and Workspaces

- tim has no persistent assignment of a plan to a workspace. Migration 94 drops the old `assignment` table.
- A plan is active in a workspace only while the workspace has a valid (not stale) row in `workspace_lock` and `workspace.plan_id` names the plan. Use `getActivePlanWorkspaces(db, projectId)` or `getActiveWorkspacesForPlan(db, projectId, planId)` in `src/tim/db/workspace_lock.ts`. Do not write new SQL for this.
- `workspace.plan_id` stays after the lock ends as a record of the last use. Workspace selection does not use it.

### ON CONFLICT / Upsert Patterns

- `ON CONFLICT DO UPDATE SET col = excluded.col` will overwrite existing values with whatever was passed — including `NULL` when the caller provides sparse input. Use `COALESCE(excluded.col, col)` for columns that should preserve their existing value when the new value is null. This is especially important for `recordWorkspace`-style functions that may be called from multiple processes with different subsets of fields populated.
- **COALESCE prevents clearing nullable fields**: The `COALESCE(excluded.col, col)` pattern is only appropriate when null means "not provided." For update functions that need to support explicitly clearing a nullable column to NULL, use conditional field building instead — build the SET clause dynamically, only including columns present in the input (use `'field' in input` to distinguish "omitted" from "explicitly null"). See `updateReview()` in `src/tim/db/review.ts` for the pattern.
- When calling `getOrCreateProject()` followed by `updateProject()`, compare existing field values against the new values before updating. Skipping the update when all fields match avoids unnecessary `updated_at` timestamp bumps that make projects appear modified when they weren't.
- When adding a provenance/source column to a junction table, include it in the primary key so both sources can coexist for the same entity pair. `INSERT OR IGNORE` with a single-column key won't allow inserting a second row with a different source — the first source wins silently.
- Multi-step DB mutations (e.g., upsert + clear child rows + update related rows) should be wrapped in a single transaction for atomicity, even if each individual statement seems independent. This prevents partial state from being visible to concurrent readers or from persisting if a later step fails.
- **Match ordering semantics within a module**: When adding SQL dedup logic (e.g., correlated subqueries for "latest per group"), ensure the ordering matches the module's existing convention. If the module defines "latest" as `ORDER BY created_at DESC`, don't use `MAX(id)` — ID ordering and timestamp ordering can diverge when records are inserted out of chronological order or across time zones.

### Plan Tables

SQLite is the source of truth for plans, tasks, dependencies, tags, artifacts, and project settings. A plan file is only a working copy (see [Plan Materialization](#plan-materialization)).

Each entity has one table, and no table has a second copy of the data. Older versions had a copy of six tables with the suffix `_canonical`, for the sync between machines. Migration v93 dropped these copies. Before the first migration of an upgrade from a version below 93, `assertNoCanonicalOnlyRows()` looks for data that is only in a copy. If it finds such data, the upgrade stops, the error names the rows, and the database does not change. Data that was deleted on purpose has a row in `sync_tombstone` and does not stop the upgrade.

**Tables** (migration v2, extended through v41):

- `plan`: Core metadata (uuid PRIMARY KEY, project_id FK, plan_id, title, goal, details, status, priority, parent_uuid, epic, filename, timestamps). The `status` column is constrained by a `CHECK(status IN (...))` listing the valid plan statuses: `pending`, `in_progress`, `needs_attention`, `needs_review`, `reviewed`, `done`, `cancelled`, `deferred`. Migration v55 added `review_deferred`, and migration v54 added `needs_attention`. `reviewed` (sits between `needs_review` and `done`) was added in migration v41, which rebuilds `plan` to expand the CHECK constraint (SQLite cannot alter a CHECK in place). It counts as work-complete for dependency/stacked calculations but is not terminal. Additional columns added in later migrations: `assigned_to`, `simple`, `tdd`, `discovered_from`, `base_branch`, `base_plan_uuid` (TEXT, nullable, soft reference to another plan for stacked PR branch resolution), `base_commit` (TEXT), `base_change_id` (TEXT), `issue` (JSON), `pull_request` (JSON), `branch`, `host_id` (nullable TEXT for the stable plan host ID, added in migration v128), `temp` (INTEGER), `docs` (JSON array), `changed_files` (JSON array), `plan_generated_at` (TEXT), `review_issues` (JSON array of objects), `docs_updated_at` (TEXT), `lessons_applied_at` (TEXT), `structural_review_at` (TEXT, added in migration v50; records when the standalone `--structural-only` review last completed). There is no unique constraint on `(project_id, plan_id)`, so duplicate numeric IDs are possible. `tim list` warns about them, but no command repairs them. `base_commit` and `base_change_id` are DB-managed fields for stacked PR base tracking — they are not imported from plan files during file→DB sync.
- `plan_task`: Follow-up items per plan, stored as tasks (plan_uuid FK with CASCADE, task_index, title, description, done). UNIQUE on `(plan_uuid, task_index)`. The items come from review or from a user; the planner does not write them. Legacy plans can also have planner-written tasks here, which work as open or done follow-up items.
- `plan_dependency`: Dependencies by UUID (plan_uuid FK with CASCADE, depends_on_uuid, composite PK). No FK on `depends_on_uuid` since the referenced plan may not exist yet.

**CRUD module** (`src/tim/db/plan.ts`):

- `nonSyncedUpsertPlan(db, projectId, input)`: INSERT ON CONFLICT(uuid) DO UPDATE helper that does not use the operation engine, replacing tasks and dependencies in the same transaction. Runtime plan mutations must use `src/tim/sync/write_router.ts`; this helper is reserved for file-to-DB sync internals, legacy cleanup paths, and tests.
- `getPlanByUuid`, `getPlansByProject`, `getPlanTasksByUuid`, `deletePlan`, `getPlansNotInSet`
- `getPlansNotInSet` uses a temporary table for the UUID exclusion set instead of a dynamic `NOT IN (?)` clause, avoiding SQLite's `SQLITE_MAX_VARIABLE_NUMBER` limit (default 999)
- All functions are synchronous, write operations use `db.transaction().immediate()`

**Sync module** (`src/tim/db/plan_sync.ts`):

- `toPlanUpsertInput(plan, idToUuid?)`: Converts a plan schema object to the upsert input of `nonSyncedUpsertPlan()`, resolving parent, dependency, `discoveredFrom`, and `basePlan` references to UUIDs.
- `clearPlanSyncContext()`: A no-op kept for tests that still call it between cases.
- Plan writes go through `writePlanFile()` / `writeValidatedPlanToDb()` in `src/tim/plans.ts`, which route through the operation engine.
- Stale write protection: when a plan includes `updatedAt`, direct DB upserts are skipped if that timestamp is older than the existing row's `updated_at`. `tim sync --force` disables this guard. All file→DB sync paths (including `syncMaterializedPlan`) rely on this guard — `force: true` is reserved for explicit user-initiated sync operations, never used in generic resolution or workspace reuse paths. **Important**: any sync path that modifies data must refresh `updatedAt` to a current timestamp before calling `nonSyncedUpsertPlan()`, otherwise the stale-write guard may cause subsequent syncs to silently skip updates.

**Repository identity**: `getRepositoryIdentity()` is always called from `process.cwd()` (the caller's git context), never from the plan file directory. This prevents mis-associating plans to the wrong project.

**UUID resolution**: When resolving parent/dependency UUIDs from numeric IDs, the sync module queries the DB's plan ID→UUID mapping directly. The `plan.references` field is no longer used for resolution.

**Deletion ordering**: Plan deletion commands (`tim remove`, `tim cleanup-temp`) use file-then-DB order: delete the plan file first, then remove the DB row.

### Plan Materialization

Plan materialization writes plan files from DB data to disk at well-known paths, enabling agents to edit plans as files while the DB remains the source of truth. Module: `src/tim/plan_materialize.ts`.

**File layout**: Materialized plans live at `{repoRoot}/.tim/plans/{planId}.plan.md`. For a `directory` project, the directory is in external storage (see [Project Identity](#project-identity-repository_id)). Every materialized plan is an editable working copy. `ensureMaterializeDir()` creates the directory and writes a `.gitignore` with `*.plan.md` to prevent accidental commits.

**Shadow copies**: Each materialized plan has an identical hidden shadow copy at `.tim/plans/.{planId}.plan.md.shadow`. The shadow records the exact state written during materialization and is used during sync to detect which fields the user actually changed (vs. round-tripped unchanged). Shadow files use the same YAML+markdown format as plan files and are parsed by `readShadowPlanFile()` — a side-effect-free parser that avoids the UUID auto-generation behavior of `readPlanFile()`.

**Core functions**:

- `materializePlan(planId, repoRoot, options?)`: Queries plan from DB, converts via `planRowToSchemaInput()`, and writes both the plan file and shadow copy using `generatePlanFileContent()` (a single serialization pass). Returns the file path.
- `materializeRelatedPlans(planId, repoRoot, options?)`: Materializes parent, children, siblings, and dependency plans as editable `.plan.md` files with shadows. It preserves an existing materialized file so local edits are never overwritten.
- `syncMaterializedPlan(planId, repoRoot, options?)`: Syncs any materialized plan. It (1) reads the shadow file if present, (2) reads the current file, (3) uses `diffPlanFields()` to detect changed fields — skips DB sync if nothing changed, (4) if changes are detected, reads current DB state and calls `mergePlanWithShadow()` to overlay only changed fields from the file onto the DB state, and (5) re-materializes the plan, updating both the file and shadow. When shadow is missing or corrupt, it falls back to full-overwrite behavior. When `force: true`, it bypasses merge and syncs the file plan directly. Options include `skipRematerialize` to avoid double re-materialization when called from `withPlanAutoSync()`.
- `withPlanAutoSync(planId, repoRoot, fn)`: Auto-sync wrapper for commands that modify plans while agents may be editing the materialized file. Syncs file→DB before `fn()` (with `skipRematerialize`), re-materializes DB→file after. Uses try/finally with error suppression in the finally block to prevent re-materialization errors from masking `fn()` errors. **`fn()` must read the plan from the database and not from the file**: the sync before `fn()` does not write the file again, so the file can be older than the database. A write of the data from the file then reverts changes that were made elsewhere.
- `savePlanFileAfterRun(planId, repoRoot, { config })` (`src/tim/plan_run_save.ts`): Saves the plan file after a coding agent worked on it. It calls `syncMaterializedPlan()`, and returns the plan from the database. Use this result and not the file. If the save fails, it copies the plan file and the shadow file to `unsaved-plans/` in the tim data directory, and throws an error that gives the location. `tim agent`, `tim chat`, `tim generate`, `tim autoreview`, `tim pr fix` (for a plan), and `tim review --autofix` use it.
- `setPlanFieldAfterRun(planUuid, field, value, config)` (`src/tim/plan_run_save.ts`): Writes one single-value field to the database, and does not change the plan file.

**Shadow diff and merge**:

- `diffPlanFields(shadow, current)`: Compares all user-editable fields between shadow and current file plans using `Bun.deepEquals()`. Returns `{ changedFields: Set<string>, hasChanges: boolean }`. Compared fields: title, goal, details, status, priority, parent, branch, hostId, simple, tdd, discoveredFrom, assignedTo, baseBranch, basePlan, temp, epic, planGeneratedAt, dependencies, issue, pullRequest, docs, changedFiles, tags, tasks, reviewIssues. Excludes: id, uuid, createdAt, updatedAt, references.
- `mergePlanWithShadow(dbPlan, shadowPlan, filePlan)`: Starts from `dbPlan`, overlays only the fields that differ between `shadowPlan` and `filePlan`. This preserves DB-side changes (e.g., from web UI) to fields the user didn't edit in the file. When shadow is null, returns `filePlan` unchanged (full overwrite for backward compatibility).

**Task order without a shadow file**: When there is no shadow file, a sync also takes the task order from the plan file. On a database handle with a plan server, the sync ignores this order, because no operation moves a task. The next materialization writes the order of the server to the file.

**Trailing whitespace in details**: Plan file parsers remove trailing whitespace from the details, so a file cannot keep it through a round trip. New details are stored without it (`normalizePlanDetails()` in `src/tim/plan_details.ts`). Older rows can still end with a newline. They are not migrated, and sync does not treat that difference as an edit or a conflict. See [Conflict Semantics](plan-operations-guide.md#conflict-semantics) for the merge rule.

**Path helpers**: `getMaterializedPlanPath(repoRoot, planId)`, `getShadowPlanPath(repoRoot, planId)`, `getShadowPlanPathForFile(planFilePath)`.

**CLI entry points**: `tim materialize <planId>` writes the working copy, `tim sync <planId>` syncs a single materialized file back to DB, `tim sync` (no args) scans `.tim/plans/` for all `*.plan.md` files and syncs them all (supports `--verbose` for progress output), and `tim cleanup-materialized` removes stale files.

**`skipDb` / `skipFile` options on `writePlanFile()`**: `skipDb` prevents the DB write; used by materialization to avoid circular sync when writing a file that was just read from the DB. `skipFile` prevents the file write; used when only the DB needs updating. When `filePath` is null, file writing is automatically skipped. `writePlanFile()` does not update the shadow file. If you use it on a materialized plan, call it in `withPlanAutoSync()` or call `materializePlan()` after it. Otherwise the next sync handles the written values as new edits, and can put an old status back.

**UUID safety**: `syncMaterializedPlan()` extracts the UUID from raw file YAML before calling `readPlanFile()`, because `readPlanFile()` auto-generates UUIDs for files missing them (which would corrupt a materialized file with a wrong UUID).

**`readPlanFile()` write side effect**: `readPlanFile()` is not a pure read operation. When a plan file is missing a UUID, it auto-generates one and persists it back to disk via `writePlanFile()`, which also triggers a DB insert. Callers that need read-only behavior (e.g., reading plan files for comparison or diffing) should use `readShadowPlanFile()` instead — it parses the same YAML+markdown format but has no side effects.

### DB-First Plan Resolution and Writing

The plan system uses DB-first access: the SQLite database is the source of truth for plan data, with files as optional materialized views.

**Plan resolution** (`src/tim/plans.ts`):

- `resolvePlanByNumericId(planId: number, repoRoot, options?)`: Strictly-typed resolver for numeric plan IDs. Returns `{ plan: PlanSchema, planPath: string | null }` where `planPath` is the materialized file path (via `getMaterializedPlanPath()`) if one exists on disk, or `null` for DB-only plans. Throws `PlanNotFoundError` if the plan is not found in the DB — no file fallback. Options: `context` (pre-resolved `ProjectContext`).
- `resolvePlanByUuid(uuid: string, repoRoot, options?)`: Strictly-typed resolver for plan UUIDs. Validates UUID format up front and rejects numeric strings/file paths. Not project-scoped (unlike the numeric variant). Used by internal consumers — no CLI command accepts a UUID positional.
- `parsePlanIdentifier(planArg: string | number)`: Small dispatcher that returns `{ planId?, uuid? }` for the handful of call sites (e.g. MCP identifier tools) that genuinely accept either form. Those sites then dispatch to the appropriate resolver.
- `parsePlanIdFromCliArg(arg: string): number` / `parseOptionalPlanIdFromCliArg(arg: string | undefined): number | undefined`: Boundary parsers used in Commander `.action` handlers. CLI commands call these once and pass `number` (or `number | undefined`) onward — handler signatures across `src/tim/commands/**` are strictly numeric.
- When a Commander option uses `parsePlanIdOption` as its argument coercer, the option value is already `number | undefined` by the time the command body sees it. Do not add defensive `typeof !== 'number'` / `Number.isNaN` / `Number.isInteger` checks in the command body — those branches are unreachable and inconsistent with the rest of the codebase. Keep only the domain validations (target exists, self-reference, etc.).
- `PlanNotFoundError` (`src/tim/plans.ts`): Custom error class for plan-not-found conditions. Use `instanceof PlanNotFoundError` to check errors — avoids false positives from broad string matching against unrelated "not found" messages.
- `resolvePlan()` in `plan_display.ts` delegates to the split resolvers. Returns nullable `planPath` — callers must handle `null`.

**Plan writing** (`src/tim/plans.ts`):

- `writePlanToDb(input, options?)`: Validates, normalizes (fancy quotes, deprecated fields), and writes a plan to the DB in a single transaction (`nonSyncedUpsertPlan` + `upsertPlanTasks` + `upsertPlanDependencies` + `upsertPlanTags`). Returns the validated `PlanSchema`. Accepts optional `ProjectContext` to avoid redundant queries.
- `writePlanFile(filePath, input, options?)`: DB-first write function. `filePath` can be `string | null` — when null, only the DB is written (file write is skipped). When `filePath` is null, either `cwdForIdentity` or `context` must be provided (throws otherwise) so the correct project can be resolved for the DB write. Options: `skipFile` (skip file write), `skipDb` (skip DB write, used by materialization to avoid circular sync), `skipUpdatedAt`, `cwdForIdentity`, `context`.

**Project context** (`src/tim/plan_materialize.ts`):

- `resolveProjectContext(repoRoot, repository?)`: Returns `ProjectContext` with `projectId`, `rows`, `planIdToUuid`/`uuidToPlanId` maps, `duplicatePlanIds`, and `maxNumericId` (highest plan ID in DB). Caches results per repo root. Used by `resolvePlanByNumericId()`, `writePlanToDb()`, and `generateNumericPlanId()`.

**ID generation** (`src/tim/id_utils.ts`):

- `generateNumericPlanId(tasksDir, options?)`: Reserves the ID with `reservePlanIds()` (see [Plan IDs](plan-operations-guide.md#plan-ids)). An error of the reservation goes to the caller; there is no fallback to a local ID. The `tasksDir` parameter is a legacy artifact that will be removed in a future cleanup.

### Plan Loading from DB

`src/tim/plans_db.ts` provides `loadPlansFromDb(searchDir, repositoryId)` — a shared function that assembles `PlanWithFilename` objects from DB rows (plans, tasks, tags, dependencies) for a given project. Returns `PlansLoadResult` with `plans: Map<number, PlanWithFilename>` and `duplicates`. Uses `planRowToSchemaInput()` to convert DB rows to `PlanSchema` objects with full field coverage.

**`planRowToSchemaInput(row, tasks, deps, tags, uuidToPlanId?)`** converts a single plan's DB data to `PlanSchema`. Handles all fields including JSON-stored columns (`issue`, `pullRequest`, `docs`, `changedFiles`, `reviewIssues`). Resolves `parent_uuid`, `base_plan_uuid`, and dependency UUIDs back to numeric plan IDs — if a `uuidToPlanId` map is provided it uses that, otherwise it queries the DB for needed UUIDs. This shared converter is used by both `loadPlansFromDb()` (bulk loading) and `resolvePlanByNumericId()` (single-plan resolution).

**`planRowForTransaction(row, uuidToPlanId)`** is a convenience wrapper that fetches tasks, dependencies, and tags from the DB for a given plan row, then delegates to `planRowToSchemaInput()`. Used by commands that need to resolve a plan within a DB transaction (e.g., `add`, `set`, `create_plan`). **`invertPlanIdToUuidMap(planIdToUuid)`** converts a `Map<number, string>` (planId→UUID) to the `Map<string, number>` (UUID→planId) format expected by `planRowToSchemaInput`. Both are exported from `plans_db.ts` to avoid duplication across command modules.

Used by `tim list`, `tim ready`, `tim show` (for `--next-ready` dependency resolution), and the MCP `list-ready-plans` tool. All commands use DB-only access.

### Parent Cascade (DB-First)

Parent completion and status cascading is handled by `src/tim/plans/parent_cascade.ts`, a consolidated module replacing the previous two separate implementations in `mark_done.ts` and `commands/agent/parent_plans.ts`.

**Key functions**:

- `checkAndMarkParentDone(config, plan, options?)`: Queries `getPlansByParentUuid()` to find all children of the parent, checks their statuses from DB. If all children are work-complete (`done`, `needs_review`, `review_deferred`, `reviewed`, or `cancelled`) and the parent isn't already done, cancelled, or deferred, moves the parent forward to the least advanced status of its non-cancelled children (`needs_review` → `review_deferred` → `reviewed` → `done`) via `writePlanFile()` with auto-materialization. With `planAutocompleteStatus: 'done'` the parent goes directly to `done`. Recursively checks grandparent.
- `markParentInProgress(config, plan, options?)`: Sets parent status to `in_progress` if currently `pending`. Uses DB queries to look up parent by UUID.

**`ParentCascadeOptions`**: Both functions accept optional callbacks (`onParentMarkedDone`, `onParentMarkedInProgress`) for logging, allowing CLI and agent code to provide different output behavior.

**Pattern**: Parent cascade operations must run _after_ writing the child's updated status to the DB. The functions use `withPlanAutoSync()` internally when the parent has a materialized file, ensuring file↔DB consistency.

### MCP Tool DB-First Patterns

MCP tools that modify plans follow a consistent DB-first pattern using `withPlanAutoSync()`:

**Read-modify-write tools** (`update_plan_details`):

1. Resolve plan via `resolvePlan()` (DB-first) for initial ID extraction
2. Wrap modification in `withPlanAutoSync(planId, repoRoot, async () => { ... })`
3. Inside the wrapper: re-resolve from DB, modify in-memory, write back via `writePlanToDb()` or `writePlanFile()`
4. Auto-sync handles file→DB before and DB→file after

**Create tool** (`create_plan`):

- Writes new plan directly to DB via atomic transaction (`nonSyncedUpsertPlan` + `upsertPlanTasks` + parent update in single `db.transaction().immediate()`)
- Generates numeric ID from `reservePlanIds()` (from the database, or from the server on a remote host), and reports the ID that the plan has in the database after the write
- Syncs parent materialized file before transaction, re-materializes after (async I/O outside synchronous transaction)
- No tasks directory required

**Read-only tools** (`get_plan`, `list_ready_plans`):

- `get_plan` uses DB-first `resolvePlan()`
- `list_ready_plans` is DB-only

### CLI Command DB-First Patterns

All CLI commands use DB-first access — the SQLite database is the source of truth, with files as optional materialized views.

**`tim add`**: Creates new plans directly in the DB without requiring a tasks directory or output file. Generates numeric IDs from `resolveProjectContext().maxNumericId`. Parent updates (adding child to parent's dependencies) happen atomically in the same DB transaction. When the `--edit` flag is used, the plan is materialized to `.tim/plans/{planId}.plan.md`, opened in `$EDITOR`, synced back to DB, then the temporary materialized file is cleaned up.

**`tim edit`**: Materializes the plan from DB to `.tim/plans/{planId}.plan.md`, opens `$EDITOR`, syncs the edited file back to DB via `syncMaterializedPlan()`, then cleans up the materialized file. Pre-existing materialized files are preserved (only temp files created by the edit command are deleted). The editor's exit code is checked before syncing — non-zero exit skips the sync.

**`tim set`**: Loads plan from DB via `resolvePlanByNumericId()`, applies metadata changes in-memory, writes to DB via `writePlanToDb()`. Multi-plan updates (parent/child cascading, dependency changes) use DB transactions for atomicity. Re-materializes the plan file if one exists on disk. Uses `checkAndMarkParentDone()` from `parent_cascade.ts` for parent status cascading.

**`mark_done.ts`** (`setTaskDone()` for `tim follow-up done`, `markPlanComplete()` for `tim mark-complete`): Loads the plan from the DB, marks the follow-up item done or completes the plan, updates `changedFiles` from Git, and writes to the DB via `writePlanToDb()`. When the last open follow-up item is marked done, or `tim mark-complete` runs on a plan with no open items, it sets the plan status to `getCompletionStatus(config)` (defaults to `needs_review`). Workspace locks stay for `needs_review` plans. Re-materializes if a materialized file exists. Parent cascade (`checkAndMarkParentDone()`) runs after the child's status is written to DB. Marking the last open follow-up item done and `tim mark-complete` (`markPlanComplete()`) both go through the same `completePlanWork()` helper, so the two completion paths cannot drift apart.

**`tim follow-up` / `tim mark-complete`** (`src/tim/commands/follow_up.ts`, `src/tim/commands/mark_complete.ts`; the hidden aliases `tim add-task`, `tim set-task-done`, and `tim remove-task` use the same handlers): All use `resolvePlanByNumericId()` from `plans.ts` to resolve plans by numeric ID or UUID. Writes go through `writePlanFile()` (DB-first, then optional file materialization).

**`tim list` / `tim ready`**: DB-only via `loadPlansFromDb()`. All filtering, sorting, and display logic operates on DB-loaded plans. No `--local` file-scanning fallback. Filenames in JSON/structured output are checked with `fs.existsSync()` before inclusion — DB-only plans get empty filenames instead of bogus synthesized paths, matching the MCP `list_ready_plans` behavior.

**`tim show`**: Resolves plans from DB via `resolvePlanByNumericId()`. When `--next-ready` is used, finds the next ready dependency using `loadPlansFromDb()` and DB-backed readiness checks, falling back to the parent plan when all dependencies are complete. Plan context display assembled from DB data; `planPath` may be null for DB-only plans.

**`tim generate` / `tim chat`**: Resolve plans from DB via `resolvePlanByNumericId()`. Both commands derive the repo root from the loaded config via `resolveRepoRoot()`, which correctly handles `--config` for cross-repo plan resolution. The repo root is computed once and shared between plan resolution and workspace setup. Plans are materialized into the workspace at `.tim/plans/{planId}.plan.md` via `setupWorkspace()` (which accepts a `planId` option). The executor edits the materialized file during execution. After the executor finishes, also when it fails, `savePlanFileAfterRun()` (`src/tim/plan_run_save.ts`) merges the edits of the file into the DB, before the workspace sync deletes the file.

**`tim agent`**: Uses DB-backed plan discovery functions from `plan_discovery.ts` for all plan resolution modes (`--next-ready`, `--latest`, `--next`, `--current`, direct argument). `resolvePlanByNumericId()` resolves the plan, then materializes into the workspace via `setupWorkspace()`. The harness does not write any task into the plan and does not set the completion status: the orchestrator completes the plan with `tim mark-complete` (see [Agent execution loop](agent-execution-loop.md)). `batch_mode.ts` uses `setPlanStatusById()` in `withPlanAutoSync()` for its own status changes (for example, reopening a plan to `in_progress` before an iteration, and after the final review when the user declines to continue with appended follow-up items). At the end of the run, `savePlanFileAfterRun()` merges the edits of the plan file. After a failed run, the agent sets `needs_attention` with `setPlanFieldAfterRun()`, also when the save failed, but only if the status in the DB is not a complete, cancelled, or deferred status. Workspace locks stay for `needs_review`. When reusing a workspace branch, existing materialized files are synced back to DB before re-materializing to prevent data loss from unsynced edits.

**`tim autoreview` / `tim pr fix`**: For a plan target, `savePlanFileAfterRun()` merges the edits of the plan file into the DB after the executor and the lifecycle shutdown commands finish, also when the executor fails. This occurs before the workspace sync deletes the file. PR and branch targets without a plan do not save a plan file.

**`tim review`**: When no plan is specified, auto-detects the plan via `autoSelectPlanForReview()`: extracts plan ID from the current branch name using `/^(\d+)-/` pattern and resolves via `resolvePlanByNumericId()`. If found, validates any existing materialized file's ID before reusing, and materializes fresh from DB to avoid stale file overwrites. When a plan is explicitly specified via `tim review <planId>`, uses `resolvePlanByNumericId()`. Write operations (`resolveReviewPlanForWrite()`) use `resolveRepoRoot()` with `configPath` threading for correct cross-repo resolution. `gatherPlanContext()` in `context_gathering.ts` uses `resolvePlanByNumericId()` for plan resolution and `loadPlansFromDb()` for hierarchy (parent chain, completed children), returning `repoRoot` and `gitRoot` in `PlanContext` so callers don't re-derive them from CWD. For `--autofix` flows, `ensureReviewPlanFilePath()` materializes DB-only plans before invoking the executor, memoizing to avoid redundant materialization. After the autofix executor edits the materialized file, `savePlanFileAfterRun()` merges the edits into the DB. If this save fails, the review materializes the plan again, stores the result for the findings, and then fails with the save error. Both explicit `tim review 123 --autofix` and branch-name auto-selected DB-only plans are covered.

`tim review` also supports **planless review targets** that touch no plan rows. `resolveReviewTarget()` (`review_target.ts`) returns a `ReviewTarget` union of `plan` | `current` | `branch` | `pr`. `--current` reviews the current worktree in place, `--branch <branch>` prepares a managed workspace on the requested branch, and `--pr <pr-url-or-number>` validates the PR against the current repository and prepares its head branch in a workspace. No-arg `tim review` still tries branch-name plan auto-selection first, then falls back to a `current`-worktree planless target; it never auto-selects a linked PR or plan from PR status. Planless targets are intentionally ephemeral: they perform no plan writes, no saved issues, no plan-status/notification updates, and require no `plan_pr` link. Plan-owned options (`--save-issues`, `--issues`, `--create-cleanup-plan`, `--cleanup-*`, `--structural-only`, and `--include-structural`) are rejected before any workspace or process allocation with a message that the option requires a plan-backed review target.

**`tim description`**: Uses `gatherPlanContext()` for DB-first plan resolution and hierarchy loading. Derives `gitRoot` from the returned `PlanContext` rather than re-computing from CWD, ensuring correct behavior under `--config` for cross-repo scenarios.

**`tim finish`**: Resolves the plan from DB via `resolvePlanByNumericId()`. Determines what finalization work is needed based on `docsUpdatedAt`/`lessonsAppliedAt` fields and config. If executor work is needed (docs or lessons), sets up workspace and headless adapter, runs the applicable steps, and sets the respective timestamp fields on success. If no executor work is needed, skips workspace/headless setup entirely. Always sets plan status to `done` at the end. DB-only plans are materialized lazily inside the headless callback (after workspace setup) to avoid stale files.

**`tim update-docs` / `tim update-lessons`**: Both commands accept `configPath` in their options and use `resolveRepoRoot()` with it to derive the correct repo root. The resolved `repoRoot` is used as the executor's `baseDir`, ensuring cross-repo invocations (via `--config`) run the LLM against the correct working tree. The exported helper functions (`runUpdateDocs()`, `runUpdateLessons()`) also accept `configPath` in their options so direct callers (e.g., review autofix) can thread `--config` through correctly.

**`tim validate`**: Loads all plans from DB via `loadPlansFromDb()` with a file overlay for YAML-specific validation (schema compliance, formatting). DB-only plans are schema-validated and participate in all fix passes. File-based validation concerns previously handled by the command (missing UUIDs, missing parent references) are now enforced by the DB schema and sync layer. Circular dependency detection remains as a graph-level check. When `--fix` auto-fixers operate on plans with backing files, they use `readPlanFile()`/`writePlanFile()`. For DB-only plans, fixers route through `writePlanToDb()` directly — no synthetic task files are created. The `references` YAML-only field is skipped for DB-only plans since it is not persisted in the DB. Fix functions in `references.ts` (`detectMissingUuids`, `detectReferenceIssues`, `fixReferenceMismatches`) handle DB-only plans: parent/dependency ID mismatches are fixed, but `references` map updates are skipped. DB-only validate fixes preserve existing DB `filename` metadata. The `--dir` flag validates plans within a specific repository context.

**Plan discovery** (`src/tim/plans/plan_discovery.ts`): DB-backed plan discovery functions. `findNextReadyDependencyFromDb()` finds the next ready dependency for a plan. `findLatestPlanFromDb()` finds the most recently updated plan. `findNextPlanFromDb()` finds the next plan after a given plan ID. All use `loadPlansFromDb()` and DB queries. Shared in-memory collection helpers `findNextPlanFromCollection()` and `findNextReadyDependencyFromCollection()` are exported for callers that already have loaded plans (e.g., `show.ts`), avoiding redundant DB queries. All discovery functions use a unified priority scale: `{ urgent: 5, high: 4, medium: 3, low: 2, maybe: 1 }`. BFS traversal includes both dependency and child plan edges. `getDirectDependencies()` in `dependency_traversal.ts` provides the shared dependency edge lookup used by plan discovery.

**Repo root resolution** (`src/tim/plan_repo_root.ts`): `resolveRepoRoot(configPath?, fallbackDir?)` derives the correct repository root. When `configPath` is provided, the repo root is derived from the config file's directory. Falls back to `getGitRoot()` or `fallbackDir` or `process.cwd()` when neither is provided.

**Legacy field stripping**: Legacy YAML-only fields (`rmfilter`, `generatedBy`, `promptsGeneratedAt`, `compactedAt`, `statusDescription`, `references`, `project`, `not_tim`) are stripped by `cleanPlanForYaml()` when writing materialized plan files. The `project`, `not_tim`, and `LegacyPlanPassthroughFields` type have been removed from the plan schema entirely. A `LegacyPlanFileMetadata` interface is preserved for backward compatibility when reading old plan files via `readPlanFile()`. The remaining legacy fields are not in the DB schema and are not preserved during plan writes.

### Adding a UUID-Backed Plan Reference Column

For a plain scalar field (a timestamp or flag that references nothing),
use the shorter checklist in `docs/plan-operations-guide.md` ("Add A New Plan
Scalar") instead. The checklist below is for reference columns only.

Plan schema fields that reference another plan by UUID (e.g. `parent_uuid`, `base_plan_uuid`) require updates at **every** point that touches the plan shape. Missing one surface produces dangling references that the round-trip happy-path tests will not catch. `discovered_from` is different: it contains the numeric plan ID, has no foreign key, and can refer to a plan that is not in the database. Checklist:

1. `PlanSchema` in `src/tim/planSchema.ts` (add the numeric `<field>` and keep it optional).
2. Public JSON schema (`schema/tim-plan-schema.json`).
3. DB schema + migration: new `<field>_uuid TEXT` column on `plan`. Match the `*_uuid` naming convention used by `parent_uuid`.
4. `PlanRow`, `UpsertPlanInput`, `planWriteValues()`, `upsertPlanInTransaction()`, and `writePlanStateInTransaction()` in `src/tim/db/plan.ts`. **Verify the placeholder count in the `INSERT INTO plan` statement matches the column list** — column/placeholder mismatches in `db/plan.ts` only surface under new fixtures and reviewers will not always catch them. Test against real DB inserts, not just upserts.
5. `planRowToSchemaInput` in `src/tim/plans_db.ts` — invert `<field>_uuid` back to the numeric ID via the `uuidToPlanId` map.
6. `setSyncedPlanScalar` helper + write_router operation key in `src/tim/sync/write_router.ts`.
7. `validateAdapterPlanOperation` in `src/tim/sync/operation_fold.ts` (`plan.set_scalar` branch).
8. `onPlanDeleted()` in `src/tim/sync/db_plan_adapter.ts` — clear the reference when the referenced plan is deleted.
9. `toPlanRow()`, `findReferringPlanUuids()`, and `deletePlanAndReferences()` in `src/tim/sync/snapshots.ts` — do not write a reference to a deleted plan, and clear the reference when the referenced plan is deleted.
10. `import_helpers.planToPendingRow` — derive the new `<field>_uuid` from `idToUuid`.
11. `EditablePlanField` list in `src/tim/plan_materialize.ts` and the `diffPlanFields()` comparison set, so file edits round-trip through shadow-diff. Missing this silently drops edits made in the materialized YAML.
12. `getReferencedPlanIds` and `fixReferenceMismatches` in `src/tim/utils/references.ts` — required for the `tim validate` auto-fix to handle the reference.
13. `PLAN_API_VERSION` in `src/tim/plan_server/api_schema.ts` — increase it, because the new field changes the plan snapshot (see [Plan data](runner.md#plan-data)).

For _soft_ references (changes to the referenced plan should take effect immediately, like `basePlan`), **do not** persist resolved values back into a sibling field (e.g. don't copy the resolved branch into `baseBranch`). Resolve fresh at every consumer; otherwise the reference quietly becomes a stale hard-coded value. This is the inverse of how `parent` works, where the parent's child-list is mutated as a cascade.

### GitHub App Authentication

GitHub App authentication state is stored in SQLite (migration v42). The private key contents are not stored; only the configured key path is persisted. Installation access tokens are short-lived and cached per installation with their expiry. Tokens for [managed machines](runner.md#github-access) have access to one repository. They are only in memory, not in this cache, because a cached token has access to all repositories of the installation.

**Tables**:

- `github_app_config`: Single-row app configuration (`app_id`, `private_key_path`).
- `github_app_installation`: Installation rows keyed by `(app_id, installation_id)`, with optional `account_login`, cached `token`, and `token_expires_at`. `account_login` is used to map GitHub repository owners/orgs to the right installation.
- `github_app_project_installation`: Project-to-installation mapping keyed by `project_id`. This is populated from the current repository owner or by scanning known projects after listing installations.

**Auth boundary**:

- Personal-token GitHub flows use `resolveGitHubToken()` only (`GITHUB_TOKEN`, then `gh auth token`). They never read app installation tokens.
- On a managed machine, `src/common/github/token_provider.ts` supplies app tokens to `getOctokit()`, and `resolveGitHubToken()` always returns `null`. Thus, to check if tim has GitHub access, use `hasGitHubCredentials()`. To start the `gh` program, use `ghExecutable()`.
- App-authenticated flows use `src/common/github/app_auth.ts` and pass installation tokens directly to Octokit. They never fall back to `GITHUB_TOKEN` or `gh auth token`.
- `tim github-app status`, `token`, `refresh`, and `tim pr review-guide-comment` auto-detect the current repository owner, discover installations if needed, and use the matching installation token.

### PR Status Cache

PR status data from GitHub is cached in SQLite for display in the web UI and CLI. The schema (migration v8) separates the PR data from plan linkage so the same PR can be linked to multiple plans.

**Tables**:

- `pr_status`: Core PR record keyed by `pr_url` (UNIQUE). Stores state (open/closed/merged), draft flag, mergeable status, review decision, head/base branches, SHA, diff statistics (`additions`, `deletions`, `changed_files` — nullable INTEGER, added in migration v19), and `last_fetched_at` for cache freshness. `merge_queue_enqueued_at` is set while the PR is in the merge queue. `merge_queue_dequeued_at` and `merge_queue_dequeue_reason` (migration v74) record the last removal from the queue; only the `pull_request` `dequeued` webhook sets them (for an open PR, through `setPrMergeQueueDequeue`), and the `enqueued` webhook clears them. The shepherd bot uses them only while the PR is open and not queued. `auto_merge_enabled_at` and `auto_merge_method` (migration v75) store the auto-merge request; `auto_merge_enabled_at` is NULL when auto-merge is off. A full GraphQL refresh sets them from `autoMergeRequest` (through `toStoredAutoMerge` in `src/common/github/auto_merge_state.ts`). The `pull_request` webhook sets them from the payload's `auto_merge` field when the field is present, keeps the first enable time while auto-merge stays on, and clears them on `auto_merge_disabled` and when the PR closes or merges. Upsert input `autoMerge: undefined` keeps the stored values. The refresh query does not use the `includeStack` argument, so a lower PR in a native stack that is covered only by a stack-wide request on a higher PR may not show as auto-merge on.
- `pr_check_run`: Individual CI check runs per PR (name, status, conclusion, details URL). `source` column distinguishes `check_run` vs `status_context` (GitHub's two check APIs). UNIQUE constraint on `(pr_status_id, name, source)` so both check sources can coexist with the same display name (migration v15).
- `pr_review`: Individual reviews per PR (author, state, submitted_at). UNIQUE constraint on `(pr_status_id, author)` for upsert support (migration v13).
- `pr_review_thread`: Review comment threads per PR (thread_id, path, line, original_line, start_line, original_start_line, diff_side, start_diff_side, is_resolved, is_outdated, subject_type). UNIQUE constraint on `(pr_status_id, thread_id)`. CASCADE delete from `pr_status`.
- `pr_review_thread_comment`: Individual comments within review threads (comment_id, database_id, author, body, diff_hunk, state, created_at). UNIQUE constraint on `(review_thread_id, comment_id)`. CASCADE delete from `pr_review_thread`.
- `pr_status_content` (migration v64): Large PR text for the PR detail view, one row per PR (`pr_status_id` PK, CASCADE delete from `pr_status`). It holds the PR description (`body`) and the review guide comment that tim posts (`review_guide_comment_id`, `_body`, `_url`, `_updated_at`). It is a separate table so that the PR list queries, which read `pr_status`, do not load this text. Helpers are in `src/tim/db/pr_status_content.ts`. `upsertPrStatus` and `upsertPrStatusMetadata` write `body` when the input has it; `upsertPrStatusMetadata` writes it only when the metadata update is not stale. The guide comment is found by its `<!-- tim:pr-review-guide -->` marker. `upsertPrReviewGuideComment` ignores an update that is older than the stored `review_guide_comment_updated_at`. Writers: the `pull_request` webhook (body), the `issue_comment` webhook (`created`/`edited`/`deleted` guide comments; an edit that removes the marker clears the stored comment), and `refreshPrStatus` (body, plus the guide comment from all PR issue comments; when the comment fetch succeeds and no guide comment exists, the stored one is cleared). Bulk project refresh writes only the body.
- `pr_label`: Labels per PR (name, color).
- `pr_viewed_file` (migration v77): Files marked as viewed on the Diff tab of the PR detail page. Primary key `(pr_status_id, path)`, CASCADE delete from `pr_status`. `patch_hash` is the hash of the patch that the user saw; a mark applies only while the file has the same patch. Helpers are in `src/tim/db/pr_viewed_file.ts`.
- `pr_review_guide_run` (migration v81): One row for each run of `tim pr review-guide-comment`, keyed by the canonical `pr_url`. `guide_status` and `review_status` are `queued`, `running`, `posted`, `failed`, or NULL when the run does not do that part. For a draft review on a runner host, `host_id` and `launch_request_id` (migration v109) name the run, and `pid` stays NULL. `pid` is the process that does the work; it is NULL until the process that the web server started takes over the row (`--run-id`). `error` (migration v83) says why a part failed; the error of the review has priority over the error of the guide. Dry runs write no row. Helpers are in `src/tim/db/pr_review_guide_run.ts`: `getExistingReviewParts()` says if the guide comment and the review exist, from these rows, the cached guide comment in `pr_status_content`, and successful `pr_review_submission` rows that contain `AUTO_REVIEW_MARKER`. A queued or running part counts only while its process is alive. A row without a pid counts for two minutes.
- `pr_fix_item` (migration v82): One row for each piece of review feedback that a `tim pr fix` session handled. Unique on `(pr_url, source_key, item_number)`, with the canonical `pr_url`. `source_key` is `thread:<thread ID>`, `comment:<databaseId>`, or `review:<author>:<submitted_at>`; always make it with `formatPrFixSourceKey()`. `outcome` is `fixed`, `declined`, `needs_decision`, or `duplicate`. `duplicate_of` is `<source_key>#<item_number>` of the first item, only for `duplicate`. `source_updated_at` is the version of the source that the session saw. `fix_branch` is the branch where the change must go, which can be the branch of a different PR in the stack. There is no "open" column, because the state of the thread can change on GitHub: a decision is open while its outcome is `needs_decision` and its thread (if it has one) is stored as unresolved. The server owns these rows. A host sends checked items before saving them locally, and copies the server items before PR commands read them. It keeps the local `job_id` only for an item with the same key. Helpers are in `src/tim/db/pr_fix_item.ts`: `listPrFixItems()`, `listOpenPrDecisions()`, `listOpenRepoDecisions()` (all open decisions of a repository, each with its unresolved duplicate sources), `getHeldThreadIds()` (unresolved threads that wait for a decision and have no newer comment, except "AI Response:" comments), and `getRecordedPrFeedback()` with `isPrFeedbackHandled()` for comments and review summaries. `src/tim/shepherd_bot/decisions.ts` puts the open decisions on the open stacks. `loadOpenStackDecisions()` puts each decision under the PR whose head branch is `fix_branch`, or under the feedback PR when no open PR has that branch. `loadDecisionPath()` gives the decisions of a PR and of the PRs below it. `tim pr decide` and the Decisions section both use these functions, so their counts are the same. Agents write the rows with the hidden command `tim pr record-fix-items`, which validates them in `src/tim/commands/pr_fix_items.ts`.
- `pr_draft_preparation` (migration v83): The automatic review and fix session of one draft PR after an agent run. The primary key is `pr_status_id`, so each PR gets at most one preparation. `batch_id` is the same for all PRs of one agent run. `state` is `requested`, `reviewing`, `fixing`, `proving`, `prepared`, `failed`, or `ended`. In `fixing`, `fix_started_at` is NULL while the PR waits for its turn. Migration v86 rebuilds the table to add `proving` to the CHECK constraint and the nullable `proof_started_at` column. It copies the columns that the old table has and keeps the `batch_id` index. Only the tip PR of a batch goes to `proving`, when the plan has a stored proof result and proof is configured. `proof_started_at` is NULL while the proof step waits, and is set when it starts its run (or fails before the run). A `failed` row with `proof_started_at` failed in the proof step, so `retryDraftPreparation()` starts the proof step again and not the review. `review_attempts` counts the reviews that the preparation started (maximum 2). The web server controls the preparation. Each step runs on the server or on a runner host (see [Background work](runner.md#background-work)). Migration v109 added `host_id` (the host of the agent run), `step_host_id` and `launch_request_id` (the current step), `step_confirmed_at`, and `wait_reason`. Helpers are in `src/tim/db/pr_draft_preparation.ts`. `addDraftPreparation()` in `src/tim/draft_preparation/request.ts` is the only writer of new rows. `tim agent` calls `requestDraftPreparation()` after the PR split, which checks the `draftPreparation` project setting. `tim pr prepare` and the web interface make manual requests. A remote host sends the request to the server. `DraftPreparationRunner` in `src/lib/server/draft_preparation.ts` (started from `hooks.server.ts`) checks the rows every 15 seconds. It adds the PR to the shepherd list without the bot, starts the missing review parts, and then runs the `tim pr fix --unattended` sessions of a batch one at a time, from the PR nearest to the trunk to the tip. It follows the session through the `job` table and only reads that table. After the fix sessions, the tip PR can run proof again. See [Proof Generation](proof-generation.md#draft-preparation). CI has no effect. `retryDraftPreparation()` continues a failed preparation. The change to `prepared` or `failed` and its `pr_draft_prepared` inbox item are one transaction. `recordPrDraftPreparationTimes()` copies `ready_at` and `merged_at` from `pr_status` on each check, also after the state is `ended`, and keeps the first value of each. A merged PR without a known ready time keeps NULL. `getDraftPreparationStats()` in `src/tim/draft_preparation/stats.ts` calculates the medians for `tim pr draft-prep-stats`.
- `plan_pr`: Server-owned junction table linking `plan.uuid` to `pr_status.id` with a `source` column (`'explicit'` or `'auto'`). Composite PK on `(plan_uuid, pr_status_id, source)` allows both explicit (user-specified) and auto (webhook branch-matched) links to coexist for the same plan/PR pair. Both sides have CASCADE deletes. A host sends link changes to the server first and copies links for requested PRs before PR commands read them. PR status IDs stay local.

**CRUD module** (`src/tim/db/pr_status.ts`):

- `upsertPrStatus(db, data)`: INSERT ON CONFLICT(pr_url) DO UPDATE, replaces child rows (check runs, reviews, labels, and optionally review threads) in the same transaction. Used by full API refreshes. Review threads use undefined-preserves/[]-clears semantics: when `reviewThreads` is `undefined` in the input, existing cached threads are preserved; when `[]`, they are cleared. This prevents lightweight refresh paths (webhook handlers, check updates) from erasing valid cached thread data.
- `upsertPrStatusMetadata(db, data)`: Metadata-only upsert that updates PR fields and labels without destroying existing checks/reviews. Uses `pr_updated_at` monotonic guard (SQL WHERE clause rejects older timestamps) to prevent out-of-order webhook events from rolling back metadata. Uses `COALESCE` for `mergeable`/`review_decision`/`check_rollup_state`/`additions`/`deletions`/`changed_files` to prevent race conditions with concurrent targeted API calls and to preserve existing diff stats when webhook payloads omit them. Returns `{ detail, changed }` so callers can gate side-effects (e.g., check clearing on `synchronize`) on whether the update actually applied. Full API refreshes preserve `pr_updated_at` via COALESCE to maintain webhook out-of-order protection.
- `replaceReviewThreads(db, prStatusId, threads)`: DELETE all existing threads for the PR (CASCADE handles comments), INSERT each thread and its nested comments. Two-level insert: thread → get auto-generated ID → insert comments. Called from `upsertPrStatus()` only when `reviewThreads !== undefined`.
- `getPrStatusByUrl(db, prUrl, options?)`: Returns `PrStatusDetail` (status + checks + reviews + labels + optionally review threads). Accepts `includeReviewThreads` option (default false).
- `getPrStatusForPlan(db, planUuid, prUrls?, options?)`: All PR statuses linked to a plan. When `prUrls` are provided, queries `pr_status` directly by canonicalized URL and also includes auto-linked PRs from `plan_pr` (source `'auto'`), returning the union. Falls back to `plan_pr` join only when `prUrls` is not provided. Uses `tryCanonicalizePrUrl()` to safely skip malformed URLs without crashing. Accepts `includeReviewThreads` option.
- `getPrStatusesForRepo(db, owner, repo, options?)`: All open `pr_status` rows matching owner/repo, with joined checks/reviews/labels as `PrStatusDetail[]`. Used by the project-wide PR view. Accepts `includeReviewThreads` option.
- `getLinkedPlansByPrUrl(db, prUrls)`: Returns `Map<string, { planUuid, planId, title }[]>` — for each PR URL, the plans linked via `plan_pr` junction. Used to enrich the project PR list with linked plan info.
- `linkPlanToPr(db, planUuid, prStatusId, source?)` / `unlinkPlanFromPr`: Manage plan-PR junction. `linkPlanToPr` accepts optional `source` param (`'explicit'` default, `'auto'` for webhook branch matches). `unlinkPlanFromPr` only removes `source = 'explicit'` rows; auto-linked rows persist independently.
- `getPlansWithPrs(db, projectId?)`: Plans with linked PRs in active statuses (pending, in_progress, needs_review, reviewed). Canonicalizes plan `pull_request` URLs in TypeScript before matching against `pr_status.pr_url`. Filters stale `plan_pr` junction rows against the current plan's `pull_request` contents — if a plan's `pull_request` field is NULL or empty, any existing `plan_pr` junctions for that plan are excluded from results rather than treated as authoritative.
- `cleanOrphanedPrStatus(db)`: Removes orphaned `pr_status` records — those not referenced by any plan's `pull_request` URLs or `plan_pr` links — but only when their `state != 'open'` (closed or merged). Open orphans are retained, so the `pr_review`/`pr_review_request` rows that CASCADE from them survive too. This keeps the DB a durable source of webhook-ingested PR data (including PRs others opened purely for review) for up to ~24h, which a downstream daily digest depends on; the short-lived review-request notifier tolerated aggressive cleanup because it fires within ~30s of ingest. Closed orphans are still deleted (cascading away their review data). Merged orphans are kept until `MERGED_PR_RETENTION_MS` (7 days) after `merged_at`, so the web UI can show recently merged PRs; merged orphans without a valid `merged_at` are deleted at once. There is no dedicated sweep: deletion happens on the next `cleanOrphanedPrStatus` call after the retention period ends. `getRecentlyMergedPrStatusesForRepo(db, owner, repo)` returns merged PRs inside that window, newest first. Plan-linked rows are never treated as orphans regardless of state. Canonicalizes plan URLs in TypeScript before comparison.

**Granular upsert helpers** (added in migration v13 for webhook-based incremental updates):

- `getPrStatusByRepoAndNumber(db, owner, repo, prNumber)`: Look up a PR by repo + number (used by webhook event handlers to find existing PR records).
- `upsertPrCheckRunByName(db, prStatusId, input)`: INSERT OR REPLACE by `(pr_status_id, name, source)` — updates individual check runs without replacing all runs for the PR. Monotonic: completed checks can't be reverted by pending events; older completed events can't overwrite newer ones (compared by `completed_at`). Re-triggered checks (`started_at > completed_at`) can overwrite completed state.
- `upsertPrReviewByAuthor(db, prStatusId, input)`: INSERT OR REPLACE by `(pr_status_id, author)` — updates individual reviews, keeping latest per author. Monotonic: older reviews can't overwrite newer ones (compared by `submitted_at`). Returns boolean indicating whether the update applied.
- `recomputeCheckRollupState(db, prStatusId)`: Queries all `pr_check_run` rows for a PR and computes rollup state. Logic: any `failure`/`error`/`timed_out`/`startup_failure` → `'failure'`; any `pending`/`in_progress`/`queued`/`waiting`/`requested` → `'pending'`; all `success` → `'success'`; `neutral`/`skipped`/`cancelled` are non-blocking; empty → `null`. Completed checks with unrecognized conclusions are treated as pending (safe default).
- `getKnownRepoFullNames(db)`: Queries all projects and parses `repository_id` using `parseOwnerRepoFromRepositoryId()` to return `Set<string>` of `owner/repo` names. Used to filter webhook events to known repos.

**GraphQL enum normalization** (`src/common/github/pr_status.ts`): All normalizers (`normalizePrState`, `normalizeCheckStatus`, `normalizeCheckConclusion`, `normalizeReviewDecision`, `normalizeReviewState`, `normalizeMergeableState`, etc.) gracefully degrade with `console.warn` + sensible fallback for unknown values instead of throwing. GraphQL response types are widened to `string` so TypeScript recognizes default branches as reachable. This prevents the entire status fetch from failing if GitHub adds a new enum value. **Casing convention**: check-related normalizers (`normalizePrState`, `normalizeCheckStatus`, `normalizeCheckConclusion`, `normalizeCheckRollupState`) return lowercase values; review/merge-related normalizers (`normalizeReviewDecision`, `normalizeReviewState`, `normalizeMergeableState`) return UPPERCASE values to match GitHub's GraphQL schema conventions for those fields.

**Cache service** (`src/common/github/pr_status_service.ts`):

- `refreshPrStatus(db, prUrl)`: Canonicalizes the URL, fetches full status and review threads via GraphQL (in parallel), upserts to DB. Review thread fetch is best-effort — failure preserves cached thread data.
- `refreshPrCheckStatus(db, prUrl)`: Lightweight checks-only refresh. Validates the identifier via `canonicalizePrUrl()` before any cache lookup or API call.
- `ensurePrStatusFresh(db, prUrl, maxAgeMs)`: Stale-while-revalidate — returns cached if fresh, refreshes otherwise
- `syncPlanPrLinks(db, planUuid, prUrls)`: Atomic sync of plan-PR junction for `source = 'explicit'` rows only. Auto-linked rows are independently managed by webhook event handlers. All GitHub fetches complete before any DB writes; all upserts + link changes happen in one transaction. Orphan cleanup is the caller's responsibility.

**URL canonicalization** (`src/common/github/identifiers.ts`):

- `canonicalizePrUrl(identifier)`: Normalizes any PR URL to `https://github.com/{owner}/{repo}/pull/{number}` — handles `/pulls/` → `/pull/`, strips query params/fragments, rejects issue URLs and non-numeric PR numbers. Throws on invalid input. Used at all write/persistence entry points.
- `tryCanonicalizePrUrl(identifier)`: Non-throwing variant that returns `null` for invalid URLs. Used in read paths (e.g., `getPrStatusForPlan`, `getPrSummaryStatusByPlanUuid`) to avoid crashing page loads on malformed plan data.
- `validatePrIdentifier(identifier)`: Enforces GitHub host + `/pull/` path + numeric PR number for URL-form identifiers. Rejects issue URLs and other non-PR GitHub URLs.
- `deduplicatePrUrls(urls, options?)`: Canonicalizes and deduplicates a list of PR URLs. Optionally warns on invalid entries via `onInvalid` callback. Used by CLI commands and API endpoints to normalize input before processing.

### Standalone Reviews (PR and Plan)

Standalone reviews are stored in SQLite (migration v23, generalized in v37). A review row is keyed to either a PR (`pr_url` set) or a plan (`plan_uuid` set) — the v37 CHECK enforces that at least one is non-NULL. Multiple reviews per subject are supported for review history. The review guide is stored as TEXT directly on the `review` row. Results from multiple executors (Claude, Codex) are combined and individual issues are stored with source attribution. Review-guide annotations are stored as local-only `review_issue` rows with severity `note`.

Generation paths:

- `tim pr review-guide <prUrlOrNumber>` — PR-linked review (sets `pr_url`/`branch`/`pr_status_id`).
- `tim review-guide generate <planId>` — plan-only review (sets `plan_uuid`, leaves `pr_url`/`branch` NULL).
- `tim review-guide list-issues <planId|branch|prUrl>` — resolves a plan, PR, or branch to the latest stored guide and lists actionable issues. Plan resolution includes linked PR review rows; PR resolution includes linked plan review rows.
- `tim review-guide resolve-issue <issueId> [planId|branch|prUrl]` — marks an actionable issue resolved, optionally validating it belongs to the latest guide for the target.

On a [remote host](runner.md#results-of-a-remote-host), the integer IDs of `review` and `review_issue` are valid only in the local database. The commands that read or resolve a stored guide (`list-issues`, `resolve-issue`, `diffview`, and `tim pr review-guide materialize`) use the server there, and show and accept the IDs of the server. They never look for these IDs in the local tables. `src/tim/review_guides/lookup.ts` has the lookup for the server and for a machine without a plan server.

**Tables**:

- `review`: Linked to a project and either a `pr_status` row or a `plan` row. Columns: `id`, `uuid` (unique, migration v104; the identity of the review on all machines, because the integer `id` is different on each machine), `project_id` (FK CASCADE), `pr_status_id` (FK SET NULL, NULL for plan-only), `pr_url` (canonicalized, **NULLABLE** after v37), `branch` (**NULLABLE** after v37), `base_branch`, `reviewed_sha`, `plan_uuid` (FK to `plan(uuid)` ON DELETE SET NULL, added in v37), `review_guide` (TEXT), `status` (pending/in_progress/complete/error), `error_message`, `created_at`, `updated_at`. CHECK constraint: `pr_url IS NOT NULL OR plan_uuid IS NOT NULL`. No unique constraint on `(project_id, pr_url)` — use `ORDER BY created_at DESC, id DESC LIMIT 1` for latest. Indexes on `project_id`, `pr_url`, and `plan_uuid`. `kind` (`generated` default, or `manual`; migration v78) marks the reviews that hold comments from the PR Diff tab. There is one `manual` review for each `(pr_url, reviewed_sha)`, from `getOrCreateManualReview()`. Functions that list or find the latest review return only `generated` reviews; use `getManualReviews()` for the others.
- `review_issue`: Individual issues per review. Columns: `id`, `review_id` (FK CASCADE), `severity` (critical/major/minor/info/note), `category` (security/performance/bug/style/compliance/testing/other), `content`, `file`, `line`, `start_line`, `suggestion`, `source` (claude-code/codex-cli/combined), `resolved` (INTEGER default 0), `created_at`, `updated_at`. `note` rows come from review-guide annotations, are non-actionable/local-only, are not submitted to GitHub, and can be deleted locally. `annotation_kind` (added in v57, nullable, validated on write: `why`/`behavior-change`/`verify`/`question`/`note`) records the annotation type of a note. A `question` note can be converted to an `info` issue so it can be submitted. Index on `review_id`.
- `review_file` (v57): The files stored with a review so the viewer can show full-file context. Columns: `review_id` (FK CASCADE), `path`, `old_path` (renames), `kind` (`changed`/`context`), `change_type` (`added`/`deleted`/`modified`/`renamed`), `patch` (full per-file diff for changed files), `old_blob_hash`, `new_blob_hash`. UNIQUE `(review_id, path)`. `context` rows are unchanged files that the guide shows in excerpts or mentions in prose.
- `review_blob` (v57): File contents keyed by SHA-256 (`hash`, `content`, `byte_size`), shared between reviews. `replaceReviewFiles` deletes blobs that no `review_file` row references after each write. Reviews deleted by cascade leave their blobs until the next write removes them.
- `review_viewed_item` (v57): Per-review "viewed" marks from the guide viewer. Primary key `(review_id, item_kind, item_key)`; `item_kind` is `section` (heading slug) or `file` (path).

**Plan-delete trigger** (added in v37): A `BEFORE DELETE ON plan` trigger runs `DELETE FROM review WHERE plan_uuid = OLD.uuid AND pr_url IS NULL` so plan-only reviews are removed when their plan is deleted. PR-linked reviews that also reference the plan get `plan_uuid` set to NULL via the FK's `ON DELETE SET NULL` (BEFORE-DELETE triggers run before cascading FK actions in SQLite).

**CRUD module** (`src/tim/db/review.ts`):

- `createReview(db, input)`: Always inserts a new review record (never upserts). Canonicalizes `prUrl` on insert. Accepts either `prUrl`/`branch` (PR review) or `planUuid` (plan-only review). Empty-string `prUrl` is rejected before canonicalization. On a remote host, this function and `updateReview()` also call `queueResult()` for the review, but never for a `manual` review.
- `updateReview(db, id, updates)`: Conditional field-building pattern (like workspace.ts) for nullable fields — supports explicit null clearing. Fields: `status`, `branch`, `baseBranch`, `reviewedSha`, `reviewGuide`, `errorMessage`.
- `getLatestReviewByPrUrl(db, prUrl)`: Canonicalizes URL, returns most recent PR review.
- `getLatestReviewByPlanUuid(db, planUuid, options?)` / `getReviewsByPlanUuid(db, planUuid)` / `getLatestReviewGuideByPlanUuid(db, planUuid, options?)`: Plan-keyed equivalents of the PR lookups.
- `getReviewById(db, id)` / `getReviewByUuid(db, uuid)`: Look up by ID or by UUID.
- `insertReviewIssues(db, reviewId, issues)`: Bulk insert in a single transaction.
- `getReviewIssues(db, reviewId)`: All issues for a review.
- `updateReviewIssue(db, id, updates)`: Update a single issue (e.g., mark resolved).
- `getReviewsForProject(db, projectId, options?)`: List reviews for a project. With `latestPerPr: true`, dedupes both PR rows by `pr_url` and plan-only rows (those with `pr_url IS NULL`) by `plan_uuid`.

**Review files module** (`src/tim/db/review_file.ts`): `replaceReviewFiles(db, reviewId, files)`, `getReviewFiles(db, reviewId)` (joins the blob contents), `getReviewChangedPaths(db, reviewId)` (only the paths of the changed files), `deleteOrphanReviewBlobs(db)`, `getReviewViewedItems(db, reviewId)`, and `setReviewItemViewed(db, { reviewId, kind, key, viewed })`.

### Webhook Log

Webhook events from the GitHub webhook ingestion server are stored locally for processing and audit. The schema (migration v13) provides cursor-based tracking for incremental event consumption.

**Tables**:

- `webhook_log`: Local copy of ingested webhook events. Columns: `id` (auto-increment), `delivery_id` (TEXT NOT NULL UNIQUE), `event_type`, `action`, `repository_full_name`, `payload_json`, `received_at` (from webhook server), `ingested_at` (local timestamp). Index on `(repository_full_name, id)`. Events for unknown repos are stored but not applied to PR status.
- `webhook_cursor`: Single-row table tracking ingestion position. Columns: `id` (CHECK id=1), `last_event_id` (INTEGER NOT NULL DEFAULT 0), `updated_at`. Initialized with default row `(1, 0, <now>)` in migration.

**CRUD module** (`src/tim/db/webhook_log.ts`):

- `insertWebhookLogEntry(db, entry)`: INSERT OR IGNORE by `delivery_id` — skips duplicates. Returns `{ inserted: boolean }`.
- `getWebhookCursor(db)`: Returns `last_event_id` from the single cursor row.
- `updateWebhookCursor(db, lastEventId)`: Updates the cursor row with a new event ID and timestamp.
- `pruneOldWebhookLogs(db, maxAgeDays?, { batchSize?, now? })`: Deletes entries where `ingested_at` is older than `maxAgeDays` (default 7). Rows hold large payloads, so it deletes in batches of 500 rows. Each batch is a separate statement, so other processes can take the write lock between batches. `idx_webhook_log_ingested_at` (migration v62) prevents a full table scan. The slowest batch goes to the slow-transaction log when it passes the threshold (`logSlowSqliteOperation()`). `ingestWebhookEvents` calls it at most once an hour for each connection.

**Webhook client** (`src/common/github/webhook_client.ts`): Fetches events from the webhook server's `/internal/events` endpoint. Uses `TIM_WEBHOOK_SERVER_URL` and `WEBHOOK_INTERNAL_API_TOKEN` env vars. Connection errors return empty array with warning; HTTP errors are thrown. Defines a local `WebhookEvent` interface (decoupled from `src/webhooks/`).

**Event handlers** (`src/common/github/webhook_event_handlers.ts`): Handlers that parse webhook payloads and apply incremental updates to PR status tables:

- `handlePullRequestEvent(db, payload, knownRepos)`: Filters by known repos, upserts `pr_status` metadata and labels (via `upsertPrStatusMetadata()`) including diff statistics (`additions`, `deletions`, `changedFiles`), updates `requested_reviewers`, detects merged state (`closed` + `merged_at`), auto-links to plans by branch name (inside the main transaction boundary for atomicity), and uses `constructGitHubRepositoryId()` for consistent repository ID construction. Detects draft↔ready transitions by comparing the previously cached `draft` flag to the incoming payload and reports them via `prDraftTransition` (`'became_ready'` | `'became_draft'` | `null`) so the ingest loop can drive linked-plan status changes (see the orchestrator's plan-status side effects below). Returns deferred `Promise` for targeted `mergeable`/`review_decision` API fetch.
- `handlePullRequestReviewEvent(db, payload, knownRepos)`: Looks up existing `pr_status` by repo+number, upserts review by author. Returns deferred `Promise` for targeted `review_decision` API fetch only for states that affect `review_decision` (APPROVED, CHANGES_REQUESTED, DISMISSED — COMMENTED reviews skip the API call). Skips if PR not in DB.
- `handleCheckRunEvent(db, payload, knownRepos)`: For each PR in `check_run.pull_requests[]`, looks up `pr_status`, upserts check run by name and recomputes `check_rollup_state` within a single transaction (preventing stale rollup from concurrent events). Skips unknown PRs.
- `handlePullRequestReviewThreadEvent(db, payload, options)`: Handles both `pull_request_review_thread` and `pull_request_review_comment` deliveries. Applies thread resolution state and queues API refresh targets for the thread.
- `handleIssueCommentEvent(db, payload, options)`: Conversation (non-inline) comments on pull requests. It makes **no DB writes** and always returns `updated: false`; its only output is an inbox signal. It returns nothing for unparsable payloads, unknown repos, any `action` other than `created`, and plain issue comments (payloads with no `issue.pull_request` marker). Unlike the review and check-run handlers, it does **not** require an existing `pr_status` row — everything it needs comes from the payload, so comments on brand-new PRs are not lost.

- `handlePushEvent(db, payload, options)`: Branch pushes (`refs/heads/*`, not deletions). It makes no DB writes. It queues a `mergeable` refresh target for each open, shepherded PR whose base or head branch is the pushed branch (see [PR Shepherd](#pr-shepherd)). GitHub sends no `pull_request` event when only the base branch moves, so this is how a quiet PR learns about new conflicts. Only shepherded PRs are refreshed, to keep the API cost low.

All handlers return `HandlerResult` with `prUrls` (affected), `updated` flag, and `deferredApiCalls` (promises for async API fetches).

**Inbox signals**: handlers also return `inboxSignals?: InboxSignal[]` — raw, side-effect-free facts that the inbox producer turns into `inbox_item` rows. An `InboxSignal` is `{ kind, repo, prNumber, prUrl, prTitle?, prAuthor?, actor, actorType?, summary?, eventAt }`, plus `requestedReviewer` on the `review_requested` variant. A `pr_comment` for a reply in a review thread also has `reviewThreadRootCommentId`, the database ID of the first comment of the thread. `summary` holds a comment excerpt (first 200 characters, newlines collapsed — shared `getCommentExcerpt()`), a failing check name, or a dequeue reason. `webhook_log` payloads are pruned after 7 days, so each signal must carry every fact the inbox needs; nothing can be re-read from the payload later.

`InboxSignalKind` is the `inbox_item` kind list **minus** `review_thread_reply`: at signal level every comment shape emits one `pr_comment` kind, and the producer reclassifies using `prAuthor` and the review thread. Which handler emits what:

| Signal                | Emitted by                           | Condition                                                                                                                           |
| --------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `pr_comment`          | `handleIssueCommentEvent`            | `action: created` on a PR conversation comment                                                                                      |
| `pr_comment`          | `handlePullRequestReviewThreadEvent` | comment `created` with a body and an author                                                                                         |
| `pr_comment`          | `handlePullRequestReviewEvent`       | submitted review with state `COMMENTED` or `CHANGES_REQUESTED` **and** a non-empty body                                             |
| `pr_approved`         | `handlePullRequestReviewEvent`       | submitted review with state `APPROVED`                                                                                              |
| `review_requested`    | `handlePullRequestEvent`             | `action: review_requested`; `actor` is the sender (display), `requestedReviewer` is the relevance target                            |
| `pr_merged`           | `handlePullRequestEvent`             | `action: closed` with `merged_at` set                                                                                               |
| `merge_queue_removed` | `handlePullRequestEvent`             | `action: dequeued`; `summary` is the payload `reason`                                                                               |
| `ci_failure`          | `handleCheckRunEvent`                | `status: completed`, `classifyCheckRun()` is `failing`, and the check name is in `getRequiredCheckNames()` for the PR's base branch |

Notes on the edges: changes-requested is not its own kind, it is a comment. `ci_failure` is filtered to required checks **in the handler** — when a branch has no merge requirements, nothing is emitted and the producer does not re-filter. `merge_queue_removed` and `pr_merged` are both emitted faithfully when a dequeue is followed by a merge; suppressing the dequeue in that case is the producer's job. The review and check-run handlers still drop events when the `pr_status` row does not exist yet, so signals derived from them inherit that limitation.

`eventAt` is best-effort: the handler uses the payload timestamp (comment `created_at`, review `submitted_at`, `merged_at`, check-run `completed_at`, PR `updated_at`), falling back to the delivery's `receivedAt` passed in `WebhookHandlerOptions.receivedAt`, then to now.

**Targeted API fetch** (`src/common/github/pr_status_service.ts`): `fetchAndUpdatePrMergeableStatus(db, prUrl, owner, repo, prNumber)` calls `fetchPrMergeableAndReviewDecision()` (lightweight GraphQL query for just `mergeable` and `reviewDecision`) and updates the `pr_status` row. Used by webhook event handlers to backfill fields not available in webhook payloads.

**Ingestion orchestrator** (`src/common/github/webhook_ingest.ts`): `ingestWebhookEvents(db)` is the main entry point for webhook-based PR status updates. Flow: read cursor → fetch events from webhook server → insert into `webhook_log` (dedup by `delivery_id`) → dispatch to event handlers by `eventType` → collect and run deferred API calls via `Promise.allSettled` → advance cursor → prune old log entries (at most once an hour). Dispatch uses the `WEBHOOK_EVENT_HANDLERS` map (`pull_request`, `issue_comment`, `pull_request_review`, `pull_request_review_thread`, `pull_request_review_comment`, `check_run`, `push`); an event type with no entry is skipped. Because duplicate deliveries never reach a handler, signals and side effects are produced only for freshly inserted rows. Returns `IngestResult` with `eventsIngested` (newly processed only), `prsUpdated`, `prsReadyForReview`, `reviewsSubmitted`, `reviewCommands` (`/tim review` PR comments from `OWNER`/`MEMBER`/`COLLABORATOR` authors and `tim-review` labels added to open PRs by non-bot users, parsed by `src/common/github/review_command.ts`; label requests are deduplicated per PR within one ingest run; `ingestWebhookEventsWithInbox` starts them on every ingest path, because every path advances the shared cursor), `inboxSignals`, and `errors` (including missing `WEBHOOK_INTERNAL_API_TOKEN`, per-event parse/handler failures, and deferred API call failures with `owner/repo#number` context for debugging). Returns early with empty result if `TIM_WEBHOOK_SERVER_URL` is not set. All callers (web remote commands, CLI) inspect `IngestResult.errors` and surface non-empty errors as warnings via `formatWebhookIngestErrors()` shared helper.

**Inbox-aware wrapper** (`src/lib/server/webhook_ingest_orchestrator.ts`): `ingestWebhookEventsWithInbox(db, options)` calls `ingestWebhookEvents(db)` and then feeds `inboxSignals` to the inbox producer. **Every production caller uses this wrapper, not `ingestWebhookEvents` directly** — the poller, both web PR refresh paths, and the CLI. Signals are ephemeral: a caller that advances the cursor without processing them consumes them permanently, so a direct `ingestWebhookEvents` call in a new refresh path is a silent data-loss bug. Ingestion errors still reject, but inbox processing runs inside its own try/catch after the cursor has advanced — a producer or session-manager failure is logged and cannot turn a completed ingest into a refresh failure. `options.sessionManager` (or the lazy `options.getSessionManager`) supplies the SSE emitter; the CLI passes neither.

`inboxSignals` collects the `InboxSignal[]` returned by the handlers into a per-run map keyed by `kind:prUrl:actor:eventAt`, so duplicate deliveries collapse while distinct comments from the same actor survive. A signal with no timestamp is backfilled with the delivery's `receivedAt`. Unlike `reviewsSubmitted`, inbox signals do **not** apply `isWebhookSideEffectAllowed()` at collection time: signals are side-effect-free raw facts, and the replay cutoff plus relevance and user filtering happen in the inbox producer that consumes them.

Webhook ingestion can replay older events after the web server has been stopped for a while. Set `githubWebhooks.ignoreSideEffectsBefore` in the machine-local global config to an ISO timestamp to catch up cache state without outbound spam. Events before that timestamp still update local PR status, but webhook-derived Slack review-request notifications are marked as already notified and automatic review-guide comments are not spawned.

Beyond updating `pr_status`, the dispatch loop applies plan-status side effects to plans linked via `plan_pr`. These side effects are enabled by default and can be disabled in the machine-local global config with `githubWebhooks.planStatusUpdates: false`:

- `autoCompleteMergedLinkedPlans(...)`: when a PR is merged, linked plans currently in `needs_review`, `review_deferred`, or `reviewed` that have no open follow-up items are promoted to `done` (a plan with no follow-up items at all is also promoted), and `checkAndMarkParentDone` cascades to the parent. When a draft PR becomes ready and linked plans move from `needs_review` to `reviewed`, the same cascade runs for their parents.
- `applyDraftReadyStatusToLinkedPlans(...)`: when a PR's draft flag transitions (computed by comparing the incoming payload's `draft` to the previously cached `pr_status.draft`), linked plans move between `needs_review` and `reviewed`. `ready_for_review` (became ready) and `review_requested` (reported by the handler as `prReviewRequested`) promote plans in `needs_review → reviewed` when every linked PR record is non-draft and every open linked PR has a review request (an active `pr_review_request` row or a `requested_reviewers` entry; bot reviewers — `[bot]`-suffixed logins and `Copilot` — do not count); closed or merged linked PRs do not block this promotion. Marking a PR ready without requesting a reviewer does not promote the plan. `converted_to_draft` (became draft) reverts plans in `reviewed → needs_review`. Each direction guards on the expected source status so the webhook never clobbers `in_progress`, `done`, or manual states.

**Refresh paths**: All PR refresh entry points use a webhook-first approach when `TIM_WEBHOOK_SERVER_URL` is set:

- **Web — project PRs** (`src/lib/remote/project_prs.remote.ts`): `refreshProjectPrs` calls `ingestWebhookEventsWithInbox(db, { getSessionManager })` then returns cached data without running `refreshProjectPrsService()` (which handles marking stale PRs as closed). This means PRs that never received a webhook close event won't be detected as stale — the "Full Refresh from GitHub API" button addresses this. `fullRefreshProjectPrs` always calls `refreshProjectPrsService()` (direct GitHub API) as an escape hatch.
- **Web — plan PR status** (`src/lib/remote/pr_status.remote.ts`): `refreshPrStatus` calls `ingestWebhookEventsWithInbox(db, { getSessionManager })` first, then pre-filters explicit PR URLs to only those already cached in the DB before calling `syncPlanPrLinks` — this prevents webhook mode from triggering GitHub API fetches for uncached URLs. PRs not yet seen via webhooks are reported as warnings. Falls back to direct GitHub API refresh when webhooks are not configured. When a plan has no PR URLs, always syncs junction links to prune stale rows (even in webhook mode). `fullRefreshPrStatus` bypasses webhooks entirely and uses `refreshPrStatus()` (unconditional API call) rather than `ensurePrStatusFresh()`, ensuring a true full refresh from GitHub regardless of `last_fetched_at` — the plan-level equivalent of `fullRefreshProjectPrs`.
- **CLI — `tim pr status`** (`src/tim/commands/pr.ts`): Calls `ingestWebhookEventsWithInbox(db)` (no session manager — there is no SSE client in the CLI) before displaying PR data when configured. On a machine that is not a remote host, in webhook mode, it calls `syncPlanPrLinks` with only already-cached explicit URLs (never triggers a GitHub API fetch). In direct-API mode, it refreshes PR data and replaces the full explicit link set. On a remote host, it first gets the server's PR links and then sends only explicit links missing locally. The command never processes webhook events on a remote host, and it gets PR data from GitHub.

### Inbox

The `inbox_item` table (migration v51) stores the aggregated notification feed for the inbox feature. Most rows come from GitHub webhooks. The rows are derived from webhook events and carry the read state of this machine.

**Table**:

- `inbox_item`: One row per kind and canonical PR (for `correct_report`, one row per project; for `scheduled_task_result`, one row per run), aggregated by the unique `dedupe_key`. Columns: `id`, `project_id` (FK to `project(id)` ON DELETE CASCADE, nullable), `kind`, `pr_url`, `pr_number`, `repo`, `pr_title`, `actor`, `event_count` (DEFAULT 1), `summary`, `dedupe_key` (UNIQUE), `first_event_at`, `last_event_at`, `created_at`, `updated_at`, `read_at`, `dismissed_at`. Indexes on `(project_id, last_event_at)` and `read_at`. `pr_url` is null only for `correct_report` and `scheduled_task_result`. Migrations v85 and v89 rebuilt the table for this, with `CHECK(pr_url IS NOT NULL OR kind IN ('correct_report', 'scheduled_task_result'))`. To add a kind without a PR, call `rebuildInboxItemTable()` in a new migration.

Rows are self-contained on purpose. `webhook_log` payloads are pruned after 7 days and orphaned `pr_status` rows are cleaned up after about a day, so everything the inbox displays (title, repo, actor, URL) is denormalized onto the row instead of joined at read time. That also keeps the unread count a single indexed `COUNT(*)`.

**Source**: rows come from the `inboxSignals` array on `IngestResult`, which webhook event handlers fill in during ingestion. See [Inbox signals](#webhook-log) above for the signal shape and for which handler emits which kind.

**Kinds** (`INBOX_ITEM_KINDS`): `review_requested`, `pr_comment`, `review_thread_reply`, `pr_merged`, `pr_approved`, `ci_failure`, `merge_queue_removed`, `pr_conflicts`, `pr_ready_to_merge`, `shepherd_bot`, `pr_draft_prepared`, `correct_report`, `scheduled_task_result`. `pr_conflicts` and `pr_ready_to_merge` come from the [PR shepherd](#pr-shepherd), `shepherd_bot` from the [shepherd bot](#pr-shepherd-bot), and `pr_draft_prepared` from `DraftPreparationRunner`, not from webhook signals. `correct_report` comes from a scheduled `tim correct` run. `completeCorrectRun()` writes it in the transaction that stores the report (see [Repeated review findings](#repeated-review-findings)). `scheduled_task_result` comes from the run of a [scheduled task](#scheduled-tasks), and is written in the transaction that ends the run or its result command. There is no `CHECK` constraint on the `kind` values — the accessor validates at the write path, so the kind list can grow without a migration. Only a new kind without a PR URL needs one, for the `pr_url` check.

The web inbox includes `pr_comment`, `review_thread_reply`, `correct_report`, and `scheduled_task_result` rows (`VISIBLE_INBOX_ITEM_KINDS`). `getInboxItems` in `inbox.remote.ts` passes the same `kinds` option to the list and count helpers. Rows with the old kind `reviewed_pr_comment` (all comments on reviewed PRs) can remain in storage until the 30-day prune.

**Aggregation and re-surface**: `dedupe_key` defaults to `<kind>:<canonical pr_url>` (`correct_report:<projectId>` for `correct_report`, `scheduled_task_result:<runId>` for `scheduled_task_result`), so repeated events for the same PR and kind upsert into the one row. Each repeated event increments `event_count` and updates `last_event_at`. The upsert also clears `read_at` and `dismissed_at`, which re-surfaces a row the user already handled. All read paths order by `last_event_at DESC`, so a re-surfaced row returns to the top.

**CRUD module** (`src/tim/db/inbox_item.ts`):

- `upsertInboxItem(db, input)`: Validates `kind`, canonicalizes `prUrl`, throws when a kind that needs a PR has none (`correct_report` needs a project, and its default dedupe key is `correct_report:<projectId>`; `scheduled_task_result` needs a project and a dedupe key), and runs the `ON CONFLICT(dedupe_key) DO UPDATE` described above. `summary`, `actor`, and `pr_title` use `COALESCE(excluded.col, col)` so a sparse event does not erase existing values. `first_event_at` is set on insert only; both timestamps default to now when `eventAt` is absent. Returns the row.
- `listRecentInboxItems(db, { projectId, limit, includeRead })`: `projectId` is a project ID or `'all'`. Always excludes dismissed rows; excludes read rows unless `includeRead`. Ordered by `last_event_at DESC, id DESC`, default `limit` 50.
- `countUnreadInboxItems(db, { projectId })`: Counts rows with `read_at IS NULL AND dismissed_at IS NULL`, with the same `'all'` handling.
- `countTotalInboxItems(db, { projectId })`: Counts all undismissed rows, read or not. The inbox page shows "N unread · M total", and both counts must cover the whole scope rather than the truncated page `listRecentInboxItems()` returns.
- `markInboxItemsRead(db, ids)`: Sets `read_at` only on rows that are still unread, so `read_at` stays the first-read time.
- `markAllReadBefore(db, { cutoff, projectId })`: Marks unread, undismissed rows with `last_event_at <= cutoff`. The cutoff keeps a "mark all read" click from swallowing events that arrive during the round trip.
- `dismissInboxItem(db, id)`: Sets `dismissed_at`, and `read_at` too if it was null.

  The three mutation helpers use `RETURNING project_id` and return the sorted, distinct, non-null project IDs of the rows they actually changed. Callers therefore know the affected scopes without a separate `SELECT`, and a no-op mutation (already-read rows, an unknown id) returns an empty array instead of a false refresh. Rows with a null `project_id` contribute nothing to the returned list.

- `pruneOldInboxItems(db, maxAgeDays = 30)`: Deletes rows older than the cutoff and returns the deleted count. Intended to be called on a throttle from the webhook poller tick.

**Producer** (`src/lib/server/inbox_producer.ts`): `processInboxSignals(db, signals, options)` turns signals into rows and returns the sorted affected project IDs. It runs from `ingestWebhookEventsWithInbox()`, so every ingest path feeds it. Each signal is wrapped in its own try/catch — one bad signal cannot stop the batch. Per signal:

1. `owner/repo` → `getProject(db, constructGitHubRepositoryId(...))`; unknown repos are skipped.
2. Per-project context, resolved once per batch and cached by project ID: `getPrimaryWorkspacePath()` → `loadEffectiveConfig(undefined, { cwd })` → `getGitHubUsername({ githubUsername })`. Missing workspace, `inbox.prs.enabled === false`, or an unresolvable username skips every signal for that project.
3. `isWebhookSideEffectAllowed(config, signal.eventAt)` — the replay guard. Without it, a restart after downtime floods the inbox with old events. Row-level `dedupe_key` protection is not a substitute: the two guards cover different failure modes.
4. `tryCanonicalizePrUrl(signal.prUrl)`; a signal whose URL does not canonicalize is skipped rather than given a guessed key.
5. `merge_queue_removed` is dropped when a `pr_merged` signal for the same canonical URL is in the same batch, or when the `pr_status` row is already merged. A dequeue followed by a merge is not something to notify about.
6. Relevance, using `getPrStatusByProjectAndNumber()` (loaded once and reused for both author and reviewer checks) and falling back to `signal.prAuthor`: `review_requested` needs `requestedReviewer` to be the user; `pr_approved` / `pr_merged` / `ci_failure` / `merge_queue_removed` need the user to be the PR author; a `pr_comment` becomes `pr_comment` when the user authored the PR, or `review_thread_reply` when someone else authored the PR and the comment is a reply in a review thread where the user wrote a comment (`getReviewThreadCommentAuthors()`; `PENDING` comments do not count). The ingest refreshes the stored threads before the producer runs, and a reply in a thread that is not stored is dropped. Everything else is dropped.
7. Actor filters on comment and approval kinds: `isBotLogin(actor)`, `actorType === 'Bot'`, or a normalized match in `inbox.prs.ignoreUsers`. Self-actions are skipped for every kind except `review_requested` (where `actor` is the sender, not the relevance target) and `pr_merged` (where the state change is still useful when the user performed the merge).
8. `upsertInboxItem()` with `dedupe_key = <kind>:<canonical url>` and self-contained display fields.

**Reviewer predicate** (`src/common/github/pr_relevance.ts`): `getReviewerPredicate(requestedReviewers, reviewRequests, reviews, username)` is pure and returns `{ isRequestedReviewer, hasSubmittedReview }` separately, so callers can use either signal. A `pr_review_request` row counts only when `removed_at IS NULL`, a review counts only when its state is not `PENDING`, and **every comparison normalizes both sides** with `normalizeGitHubUsername` — an un-normalized reviewer comparison was the latent case-sensitivity bug this helper was extracted to fix. `parseRequestedReviewers()` parses the `pr_status.requested_reviewers` JSON column, and `getReviewerPredicateForPr()` is the DB-reading wrapper. `partitionCachedProjectPrs` in `src/lib/remote/project_prs.remote.ts` uses the same helper.

**Live updates**: when the batch wrote at least one row and a session manager was supplied, the producer emits one `inbox:updated` SSE event carrying the affected project IDs — guarded by `hasInboxUpdateListeners()`. See [Push-Based Inbox Updates via SSE](web-interface.md#push-based-inbox-updates-via-sse).

**Pruning**: the producer calls `pruneOldInboxItems(db, 30)` at most once per 24 hours from the tick that processed signals, throttled by a module-level `lastPrunedAt` (the pattern from `shouldPruneOldEvents()` in `src/webhooks/db.ts`). `resetInboxPruneThrottle()` exists for test isolation and HMR. Prune failures are logged and do not fail the batch.

**Configuration**: the repo-settable `inbox.prs` config block (`enabled`, `ignoreUsers`) controls which events become inbox items. See [PR inbox](../README.md#pr-inbox) in the README. Neither field has a zod default: `enabled` is treated as true when GitHub webhooks are configured and `ignoreUsers` as `[]` at the read sites. `ignoreUsers` merges by concatenation across the global, repo, and local config layers (`mergeInboxConfig` in `src/tim/configLoader.ts`), deduped with `normalizeGitHubUsername`. Actors whose login ends in `[bot]` are always ignored; that check is the shared `isBotLogin` helper in `src/common/github/username.ts`, which `src/lib/server/slack_review_reactions.ts` also uses.

### PR Shepherd

The PR shepherd watches the user's own open PRs until they merge (migration v58).

**Schema**:

- `pr_shepherd`: One row per watched PR. `pr_status_id` is the primary key and an FK to `pr_status(id)` ON DELETE CASCADE. `source` is `'auto'` or `'manual'` (CHECK). `enrolled_at`, `updated_at`. `removed_at` is set when the user removes the PR; the row stays so that auto-enroll does not add the PR again. `notified_flags` is a JSON array of the notification flags that were true at the last notification pass.
- `pr_status.behind_by` (INTEGER, nullable): commits on the base branch that the head branch does not have. It is filled only for open, shepherded PRs, because each value costs one extra GraphQL call (`fetchBranchBehindBy`, a `Ref.compare` query).

**CRUD module** (`src/tim/db/pr_shepherd.ts`):

- `enrollPrShepherd(db, prStatusId, source)`: `'manual'` always makes the row active again (also after a removal, which also clears `notified_flags`). `'auto'` is `ON CONFLICT DO NOTHING`, so it never adds back a removed PR. Returns whether the PR is active after the call.
- `removePrShepherd`, `getPrShepherd`, `isPrShepherded`, `getActivePrShepherdsByPrStatusIds`.
- `listOpenShepherdedPrs(db)` and `findOpenShepherdedPrsByBranch(db, { owner, repo, branch })` return `{ shepherd, status }` pairs for active rows on open PRs.
- `setPrShepherdNotifiedFlags` / `parseNotifiedFlags`.

**Refresh paths**: `refreshShepherdedPrBehindBy()` in `pr_status_service.ts` updates `behind_by` and runs after `refreshPrStatus()` and `fetchAndUpdatePrMergeableStatus()`. It does nothing for PRs that are not shepherded, and a failure is logged without failing the refresh.

**Server logic** (`src/lib/server/pr_shepherd.ts`):

- `processPrShepherdAfterIngest()` runs from `ingestWebhookEventsWithInbox()`, so every ingest path does it. It auto-enrolls `prsReadyForReview` entries that the user authored and adds them to the shepherd bot with `addStackPathToShepherdBot(..., { source: 'auto' })` (`src/tim/shepherd_bot/membership.ts`). The `auto` source skips PRs in the stack path that the user removed from the list. The `markPrReadyForReview` remote command calls `autoEnrollReadyPrs()` too, so the Tim button works without webhooks. Then it calls `updatePrShepherdNotifications()` for the enrolled and updated PRs.
- `updatePrShepherdNotifications()` evaluates each PR with the pure `evaluatePrShepherd()` (`src/lib/utils/pr_shepherd.ts`, shared with the UI) after `withRequiredCheckRollupState()`. It compares the current flags (`conflicts`, `ready`) with `notified_flags` and writes a `pr_conflicts` or `pr_ready_to_merge` inbox item for each flag that became true. A flag that clears and later comes back notifies again.
- `PrShepherdMonitor` is a fallback loop started from `hooks.server.ts`. In webhook mode it runs every 10 minutes and uses the cheap mergeable query; it does a full `refreshPrStatus()` only when that query shows a change. Without webhooks it does a full refresh every 2 minutes. It emits `pr:updated` for changed PRs.

### PR Shepherd Bot

The shepherd bot is an LLM agent that starts fix sessions for watched PR stacks (migration v60). All its state is in the DB, so the web server can restart at any time.

**Tables**:

- `pr_shepherd.bot_enabled_at`: set while the bot watches the PR. Enabling the bot also enrolls the PR in the shepherd list (`manual` by default; an `auto` enable does not bring back a removed PR and then leaves the bot off). `removePrShepherd()` clears it. `pr_shepherd.bot_snapshot` is the JSON `ShepherdBotPrSnapshot` that the trigger logic saw last.
- `shepherd_bot_project`: the start/stop flag (`running`) for each project.
- `shepherd_bot_trigger`: the event queue. `kind` is `pr_changed`, `session_ended`, `recheck`, `bot_started`, or `prs_added`. `details` is kind-specific JSON. `due_at` is the earliest time the trigger can start a run. `run_id` is set when a run takes the trigger. `attempts` counts runs that took the trigger and did not complete.
- `shepherd_bot_run`: one row for each bot run. `status` is `running`, `completed`, `failed`, or `interrupted`. The bot process writes `pid` and `heartbeat_at`.
- `shepherd_bot_action`: the action log. A run writes fix actions (`ci_fix`, `pr_fix`, `pr_rebase`) as `requested`. The web server changes them to `launched`, `rejected`, or `failed`. `notify` and `recheck` actions are `done` when the run writes them. `head_sha` and `dedupe_key` (the sorted unresolved thread IDs for `pr_fix`) back the retry limits.

**CRUD module** (`src/tim/db/shepherd_bot.ts`): `startShepherdBotRun()` creates the run and claims its triggers in one `IMMEDIATE` transaction, and returns null when the project already has a running run. `finishShepherdBotRun()` releases the triggers of a run that did not complete, with a delay, until a trigger has used `SHEPHERD_BOT_MAX_TRIGGER_ATTEMPTS`.

**Triggers** (`src/tim/shepherd_bot/triggers.ts`, shared by the CLI and the web server):

- `updateShepherdBotSnapshots()` runs after `updatePrShepherdNotifications()` in `processPrShepherdAfterIngest()` and in `PrShepherdMonitor.tick()`. It compares a new snapshot (`src/tim/shepherd_bot/snapshot.ts`) with `bot_snapshot` and adds a `pr_changed` trigger, debounced by 60 seconds, when `describeShepherdBotSnapshotChanges()` returns changes. It stores snapshots also while the bot is stopped, so a start does not replay old changes. `behind_by` is not in the snapshot.
- `markJobFinishedSafely()` in `src/tim/headless.ts` calls `enqueueShepherdBotTriggerForJob()` after it marks a job as finished. This adds a `session_ended` trigger for the jobs in `SHEPHERD_BOT_FIX_COMMANDS` (`src/tim/shepherd_bot/fix_commands.ts`: `pr-fix`, `pr-decide`, `ci-fix`, `pr-rebase`, `autoreview`, and `proof`) on watched PRs, also when the web server is not running. The web server also listens for `session:disconnect` and adds a trigger with outcome `unknown` when no `session_ended` trigger came for that PR in the last 2 minutes, for sessions that crashed.
- On a remote host, `markJobFinishedSafely()` adds no trigger. The server adds it in the transaction that stores the end of the job: `writeJob()` in `src/lib/server/runner_result_api.ts` calls `enqueueShepherdBotTriggerForRemoteJob()` only when the job just ended. This function adds nothing when a pending `session_ended` trigger of the last 2 minutes exists for the PR, for example from the `session:disconnect` backup. The next run reads the outcome from the job table. A trigger that a run already took does not count, because that run possibly saw the job as running. An error is logged and does not reject the job.

**Bot run** (`tim shepherd-bot run <runId>`, `src/tim/commands/shepherd_bot.ts`): loads the context (`loadShepherdBotContext()`: the open stacks with at least one watched PR, the run's triggers, the recent actions, and the recent jobs for those PRs), reads the state files (`src/tim/shepherd_bot/settings.ts`, under `getTimDataDir()/shepherd-bot/project-<id>/`), and runs the configured executor in bare mode. The model returns one JSON object (`shepherdBotOutputSchema`). The command writes the state files itself, so the model needs no write access outside the workspace. Then `applyShepherdBotOutput()` records the actions, writes `notify` inbox items, adds at most one `recheck` trigger, and marks the run `completed`. These writes are one `IMMEDIATE` transaction that is retried on `SQLITE_BUSY`, so a run never records its actions and then fails. When the run already finished (for example, the runner marked it `interrupted`), nothing is recorded. When the run fails, the command marks it `failed` with a retry and keeps the original error if that write also fails.

**Runner** (`ShepherdBotRunner` in `src/lib/server/shepherd_bot.ts`, started from `hooks.server.ts`): every 15 seconds it

1. Marks running runs as `interrupted` when the heartbeat is older than 3 minutes, the process is gone, or the run is older than 30 minutes (it also sends `SIGTERM`).
2. Executes `requested` actions with guardrails: the bot runs for the project, the PR is open and watched, no fix session or launch lock exists for any PR in the stack (`src/lib/server/stack_sessions.ts`, also used by the **Decide** button), fewer than 2 launches of the same kind for the current head SHA, kind-specific eligibility, and for `pr_fix` no earlier launch for the same thread set and at least one unresolved thread that does not wait for a decision. The `pr_fix` session is unattended. When it ends with new open decisions, it refreshes the PR status, so that the Decisions section of the Shepherd page is correct. It writes no inbox item.
3. For each running project without a running run, starts a run when a trigger is due. Triggers for a stack with an active fix session are held. A run waits while a non-recheck trigger is still inside its debounce window, but not when the oldest due trigger waited 10 minutes. `shepherdBot.maxRunsPerHour` (default 60) limits runs. Future rechecks stay in the queue.

**User operations**: `setShepherdBotRunningForProject()` adds a `bot_started` trigger when the bot starts. `addStackPathToShepherdBot()` enables the PR and its ancestors (`getStackPathToPr()`), stores their baseline snapshots, and adds a `prs_added` trigger. `removeStackFromShepherdBot()` disables every PR in the stack.

### Triage Bot

The triage bot ranks open work items (tim plans, GitHub issues, Linear issues) for a project (migration v66). Its per-project settings are in the `project_setting` table under the `triageBot` key (`triageBotSettingSchema` in `src/tim/triage_bot/settings.ts`: `sources`, `guidance`, `refreshIntervalHours`, `linearTeamKeys`). The executor and model are in the `triageBot` config section.

**Tables** (`src/tim/db/triage_bot.ts`):

- `triage_bot_run`: one row for each run, like `shepherd_bot_run`, plus `reason` (`manual` or `interval`).
- `triage_candidate`: the ranked list from the last completed run of each project. A completed run replaces the whole list. `(source, item_key)` identifies an item: the plan UUID for `tim`, the issue number for `github`, and the identifier (such as `ENG-12`) for `linear`. `details` is display JSON.
- `triage_ignored_item`: items that the user told the bot to ignore, with an optional `note`. This does not change the issue or plan. `listTriageCandidates()` leaves out ignored items, and the item collection leaves them out of the prompt.
- `triage_deferred_item`: items that the user wants to come back to later (migration v67). Each row keeps a copy of the candidate's `url`, `title`, `reason`, and `details`, so the page can show it after later runs replace the candidates. Deferred items are left out of the candidates and the prompt like ignored items. `deferTriageItem()` removes an ignore of the item, and `ignoreTriageItem()` removes a deferral, so an item is never both. `prepareTriageWork()` removes the deferral when the user starts work on the item. Bot runs never remove deferred items, because an item that a run does not fetch can still be open (for example, outside the query limit).

**Bot run** (`tim triage-bot run <runId>`, `src/tim/commands/triage_bot.ts`): `collectTriageItems()` (`src/tim/triage_bot/sources.ts`) loads the items of each enabled source, at most 100 for each source, assigned-to-the-user first and then newest first. For GitHub and Linear it runs two queries each (`buildGitHubTriageQueries()`, `buildLinearTriageFilters()`): open issues assigned to the user, and open issues that the user created and that have no assignee. It leaves out ignored items and issues whose URL is already in a plan's `issue` list. A failed source does not stop the others; its error goes into the prompt and the run summary. When no items exist, no agent runs. Else the command runs the executor in bare mode with `buildTriageBotPrompt()`, which includes the project guidance, the ignored items with their notes, and the previous recommendations. The model returns `{ summary, recommendations: [{ id: "source:key", reason }] }`. `applyTriageBotOutput()` drops unknown and repeated IDs, keeps at most 15, and replaces the candidates and completes the run in one `IMMEDIATE` transaction that is retried on `SQLITE_BUSY`.

`prepareTriageBotPrompt()` collects the items and builds the prompt for both the run and the debug command `tim triage-bot prompt [--project <id>]`, which prints the prompt and changes nothing.

**Runner** (`TriageBotRunner` in `src/lib/server/triage_bot.ts`, started from `hooks.server.ts`): every 60 seconds it marks runs as `interrupted` like the shepherd bot runner (no heartbeat for 3 minutes, process gone, or older than 20 minutes), and starts a run for each project whose `refreshIntervalHours` has passed since its last run.

**Starting work**: `getTriageItemDetail()` fetches the issue (with `fetchIssueForImport()` and a tracker override, so one project can use both GitHub and Linear) or reads the plan. `prepareTriageWork()` imports an issue with `createPlansFromIssue()` (mode `single`, all comments, `simple` from the user's choice), or uses the tim plan as it is. It then writes the user's title, content, and additional context with `updatePlanMetadataFromWeb()`, which goes through the sync write router. It removes the item from the candidate list and returns `nextStep`: `agent` for simple mode or a planned plan (`isPlanRowPlanned`), else `generate`. The web page then calls `startGenerate` or `startAgent`.

### Repeated Review Findings

`tim correct` groups the review findings of a project into mistake classes (migration v84). The interval of the automatic runs is in the `project_setting` table under the `correct` key (`correctSettingSchema` in `src/tim/correct/settings.ts`). The authors, the executor, and the model are in the `correct` config section. See [`correct.md`](correct.md) for the rules.

**Tables** (`src/tim/db/correct.ts`):

- `correct_run`: one row for each run, with `reason` (`manual` or `interval`), the time range (`since`, `until`), the process ID, the heartbeat, and the report (`report` as Markdown, `report_data` as JSON). A partial unique index allows one `running` row for each project.
- `correct_finding`: a copy of each collected finding, unique on `(project_id, finding_key)`. It has no foreign key to `pr_status`, `review`, or `plan`, so it stays when the PR cache cleanup deletes the source. `content_hash` covers the input of the label step. When it changes, the label is removed, and the next run labels the finding again.
- `correct_class`: one row for each mistake class, with its kind, its state, the latest proposal (JSON), the decision of the user, and the plan. `reserved_plan_uuid` makes it safe to repeat an `accept` that failed. `first_run_id` is the first run that reported the class, so a class without it is new.
- `correct_class_finding`: the class of a finding, and the finding that it repeats. A finding is in at most one class.

**End of a run**: `completeCorrectRun()` stores the report, the kind and `first_run_id` of the reported classes, and the inbox item in one immediate transaction. It changes nothing when the run had already ended, for example as `interrupted`.

### Scheduled Tasks

Migration v89 added three tables for [scheduled tasks](scheduled-tasks.md). `src/tim/db/scheduled_task.ts` is the only module that writes to them.

- `scheduled_task`: the settings. `output_schema` and `proposal_types` are JSON. `next_run_at` is null when the scheduled task is off, or when tim could not calculate the next time.
- `scheduled_task_run`: one row for each run, with a copy of the settings, the process ID, the heartbeat, the result (`summary`, `nothing_to_report`, `data`), and the error. A partial unique index on `project_id` allows one `running` row for each project. The `command_*` columns have the last execution of the result command. `getResultCommandState()` calculates its state from them. `host_id` (migration v100) is the runner host of the run, or null for the server. It has no foreign key, so a run stays when the user removes its host. The process ID (`pid`) is always null for a run on a runner host. But `command_pid` is then the web server process that waits for the result command, not a process on the host.
- `scheduled_task_proposal`: one row for each proposal, with `original_payload`, `edited_payload` (null when it is the same), `state`, the `result` (label and link), and the `error`. `open_request` has the idempotency key of a Boardflow request whose answer is not known. `type` has no `CHECK`, so a new type needs no migration.

A foreign key with `ON DELETE CASCADE` deletes the runs and the proposals of a scheduled task. `deleteScheduledTask()` also deletes the inbox items, which have no foreign key. Runs that ended more than 90 days ago are deleted, unless they have an undecided proposal.

### Proof Runs

The `proof_run` table (migration v86) stores the structured result of each proof run. The generated `report.md` and `results.json` are plan artifacts. Migration v105 adds a unique index on `run_id`, which identifies the run across machines.

- One row for each run. `run_id` is unique. The newest row of a plan (by `created_at`, then `id`) is the result of the plan.
- `plan_uuid` has no foreign key, because the results must stay when the plan is deleted. `project_id` has a foreign key with CASCADE delete.
- `overall` is `failed`, `not_verified`, `passed_with_gaps`, or `passed`. tim calculates it from the checks.
- `result_json` is a `StoredProofResult` (`src/tim/proof/results_schema.ts`). `run_error` is the error that ended the executor, or NULL.
- `checked_commit` is the last commit when the run started, and `base_commit` is its merge base with the effective base of the plan. Both can be NULL.
- `patch_files_json` is a map of file path to patch hash from `base_commit` to `checked_commit`, without Markdown and test files. It is NULL when tim could not make it. See [Proof Generation](proof-generation.md#currency).

Helpers are in `src/tim/db/proof_run.ts`: `insertProofRun()`, `updateProofRunResult()`, `storeRemoteProofRun()`, `storeServerProofRun()`, `getLatestProofRun()`, and `getPreviousProofRun()`. `runProofGeneration()` is the only local writer. The server stores a remote run with `storeRemoteProofRun()`. A remote host gets the server state before each proof reader. It stores fetched runs with `storeServerProofRun()`, which keeps the local integer ID and does not add the run to `pending_result`. It also copies server `created_at` values to local sent runs. A local run that is still pending keeps its local row and time. The fix loop changes the result of the newest row to add the fix agent's reasons, the number of fix sessions, and the stop reason. Before it saves a new run, it joins the result with the newest row, so that an earlier failure is not lost. See [Proof Generation](proof-generation.md#earlier-failures).

A [remote host](#results-of-a-remote-host) writes the row locally first, and then sends it. `run_id` names the same run on both machines, but `id` is different. Thus use `run_id` to find a run that can come from a different machine.

### Proof Manual Checks

The `proof_manual_check` table (migration v87) stores the gaps that the user checked by hand and the failures that the user accepted. The plan note gets the result through the normal web write path. The server owns these rows. A remote host replaces its local copy before proof readers, with the server's row order and `created_at` values. The copy does not enter `pending_result`.

- One row for each `(plan_uuid, scenario_id, check_title)` (UNIQUE). A new manual check replaces the row. Removal deletes the row.
- `plan_uuid` has no foreign key, for the same reason as `proof_run`. `project_id` has a foreign key with CASCADE delete.
- `kind` is `checked` (a gap) or `accepted` (a failure). `note` is NOT NULL, and a CHECK constraint rejects a note that is empty after trim.
- `run_id` is the proof run of the result that the user saw. `scenario_checked_by_run_id` is the `checkedByRunId` of the scenario at that time, or NULL.
- `head_commit`, `base_commit`, and `patch_files_json` are the code that the user checked: the head of the comparison target, its merge base, and the patch map. They are NULL when tim could not compute them.

Helpers are in `src/tim/db/proof_manual_check.ts`: `upsertProofManualCheck()`, `deleteProofManualCheck()`, `listProofManualChecks()`, and `replaceProofManualChecks()`. The validity rules are in [Proof Generation](proof-generation.md#manual-checks).

### Project Metadata

Migration 97 adds these `project` columns. There are no SQL `CHECK` constraints; the write functions check the values.

- `name`: The display name. It is unique without regard to case (`idx_project_name` on `name COLLATE NOCASE`). NULL is allowed, and more than one project can have NULL.
- `description`: Optional text.
- `kind`: `repository` or `directory`.
- `origin`: `created` (the user wants this project) or `discovered` (tim made the row as a side effect of a command).
- `archived_at`: When the project was archived, or NULL.

Rules:

- The migration sets `origin = 'created'` for each project that has a plan, a primary workspace (`workspace_type = 1`), or a `project_setting` row, and `discovered` for all others. Each `created` project gets the name that the web interface showed before. Discovered projects keep `name = NULL`.
- `getOrCreateProject(db, repositoryId, { origin })` needs an origin; there is no default. A new row gets that origin, and `kind` is `repository` when no kind is given. `origin: 'created'` changes a `discovered` row to `created`. A `discovered` origin never changes a `created` row back. A new or promoted `created` row with no name gets the derived name.
- Plan writes (`resolveProjectForPlanWrite`, `reserveNextPlanId`), `tim init`, `tim workspace register`, and the legacy JSON import pass `created`. Other write callers (workspace locks and records, permission saves, review creation, `github_app`) pass `discovered`.
- When the database is a copy of the server data (`getPlanServer(db)` returns a client), only the server promotes a project. Plan writes then need a project that is on the server and never create a row, and `tim init` and `tim workspace register` pass `discovered`. See [Plan IDs and projects](runner.md#plan-ids-and-projects).
- Read-only paths never create a project. Config loading (`RepositoryConfigResolver`), the plan resolvers in `src/tim/plans.ts`, `resolveProjectContext()`, `loadSharedPermissions()`, `cleanup-temp`, review guide reads, and the `tim project` management commands use `getProject()` or `resolveProjectReference()` and treat a missing project as empty. `resolveProjectContext()` then returns `projectId: null` with no plans; flows that change an existing plan use `requireExistingProjectContext()`.
- The derived name comes from `deriveProjectNameFromRepositoryId()` in `src/common/project_display.ts`: `owner/repo`, or only `repo` when the owner is the OS user (`getProjectNameUsername()`: `$USER`, else `os.userInfo().username`). An ID with no `__` is used as it is. Use `getProjectDisplayName(project)` to show a project name: it gives the stored name, or the derived name when there is none.
- When a name is taken, `pickUniqueProjectName()` adds ` 2`, ` 3`, and so on. The migration and the promotion both use it.
- Metadata writes go through the `project.upsert` operation (`writeProjectUpdate()` in `src/tim/sync/write_router.ts`). For `name`, `description`, `kind`, `origin`, and `archivedAt`, an absent field keeps the current value and `null` clears it (`kind` and `origin` cannot be cleared). A new row from an upsert without these fields is `discovered` and `repository`. A name that another project uses is refused with `SyncWriteRejectedError` before any write. An operation with a repository ID that belongs to a project with a different UUID is also refused with `SyncWriteRejectedError`, so an operation cannot replace the UUID of a project. Project snapshots carry the metadata, so a snapshot merge keeps it. A merge can replace the UUID of the local project that has the same repository ID.

### Project Management Services

`src/tim/projects/project_management.ts` has the services that the CLI (`tim project show/edit/archive/unarchive/adopt/delete`) and the web use. They take `db` and `config`, return data, and never print or prompt. Validation runs before any write.

- `resolveProjectReference(db, ref)`: numeric ID, then UUID, then repository ID, then name (`COLLATE NOCASE`). It never creates a project.
- `updateProjectMetadata(db, config, project, { name?, description? })`: trims the name, refuses an empty name or a name that another project uses (`validateNewProjectName()`), and clears an empty description. Writes only the changed fields with `writeProjectUpdate()`.
- `setProjectArchived(db, config, project, archived)`: sets or clears `archived_at`. A second archive keeps the first time.
- `adoptProject(db, config, project, { name? })`: sets `origin = 'created'`. A given name is checked for uniqueness. A project with no name and no given name gets the derived name (the folder name of the primary workspace for `local__` IDs) through `pickUniqueProjectName()`. A `created` project is not changed.
- `deleteProject(db, config, project)`: calls `writeProjectDelete()` and returns the summary from before the delete. It never touches files.

`getProjectDeleteSummary()` in `src/tim/sync/project_delete.ts` counts one table at a time: plans, tasks, workspaces, permissions, reviews, settings, scheduled tasks, jobs, inbox items (tim and Boardflow), proof runs, correction runs, and `otherRecords` (scheduled task runs and proposals, Boardflow threads and KB runs, correction findings and classes, proof manual checks, triage and shepherd bot rows, GitHub App installation, PR draft preparations, agent conversations). `prStatuses` counts the `pr_status` rows of the project's plans that no plan or review of another project uses; this is the same rule as `deleteOrphanedPrStatuses()`. `formatProjectDeleteSummary()` gives the text lines, and the last line says that files on disk are not removed.

### Project Identity (`repository_id`)

`getRepositoryIdentity({ cwd })` in `src/tim/assignments/workspace_identifier.ts` finds the identity of a location. It only reads. The result has a `source`:

- `remote`: the Git root has an origin remote. The ID is `host__owner__repo`, as before. There is no database query, and a project row may not exist yet (use `getProject()`).
- `local`: the location belongs to an existing project with the ID `local__<project uuid>`, and `projectId` is set. A Git root without an origin remote matches a `local__` project that has a workspace row (any type) at exactly that path (`findLocalProjectByWorkspacePath()`). A location outside any Git/jj repository matches the `kind = 'directory'` project whose workspace path is the location or its deepest ancestor (`findDirectoryProjectForPath()`, one `IN` query). Both helpers are in `src/tim/db/project_location.ts`. A directory inside a Git repository always uses the repository identity.
- `unregistered`: no remote and no project. `repositoryId` is the provisional `unregistered__<16 hex chars of sha256(path)>`. No row ever has this ID, so readers find no project.

A filesystem-path origin remote (for example a workspace clone of a checkout without a remote) first tries the `local__` workspace-path lookup, then falls back to the remote-based ID. Paths are compared after `realpathWorkspacePath()` (`src/tim/assignments/workspace_path.ts`), the same normalization as stored workspace rows. `isGitRepository` tells a Git/jj root (`.git` or `.jj` at the root) from a plain directory.

Callers that create plans use `resolveProjectForPlanWrite(db, identity)` and `reservePlanIds(db, identity, ...)` in `src/tim/plan_server/project.ts`. Other write callers use `getOrCreateProjectForIdentity(db, identity, { origin })` in `src/tim/db/project.ts`, never `getOrCreateProject(db, identity.repositoryId)`. For an `unregistered` identity, one transaction makes a project with `repository_id = 'local__' || uuid`, `kind` `repository` (Git root) or `directory` (plain directory), a unique name from the folder name, and a primary workspace row at the location. It looks up the location again first, so a stale identity finds a project that was made in the meantime. It refuses a path that is a workspace of another project. `reserveNextPlanId(db, identity, ...)` takes an identity; `reserveNextPlanIdForProject()` is for callers that already have the project.

Other rules:

- `RepositoryConfigResolver` uses the identity for the external storage directory: `~/.config/tim/repositories/<repositoryId>/`. An unregistered location uses its provisional directory; config written there before the project exists is not used after the create.
- Plan files of a `directory` project go to `~/.config/tim/repositories/local__<uuid>/.tim/plans` (`getPlanStorageDir()` in `src/tim/path_resolver.ts`), not into the user's directory. This is looked up on each call, so it works right after a command creates the project. Repository projects keep `<gitRoot>/.tim/plans`.
- Migration 98 converts projects with `remote_url IS NULL` whose ID is a folder name (no `__`) or a `workspace:<path>` fallback ID to `local__<uuid>`. IDs with `__` are remote-based IDs (some rows never stored `remote_url`) and do not change. The known location (`last_git_root`, or the path of a `workspace:` ID) becomes the primary workspace when the project has none and no other project uses the path. A project with no name gets its old derived name. `<storage>/<old id>` is renamed to `<storage>/local__<uuid>` when the target does not exist, and the external config paths follow it; file errors are logged and do not fail the migration.
- `tim project relocate` (`src/tim/projects/relocate_project.ts`) replaces the primary workspace path and `last_git_root` after a folder moves. It never creates a project. When a `local__` project moves to a Git root that has an origin remote, relocate calls `convertLocalProjectToRemote()` (see below).
- `src/tim/projects/create_project.ts` is the create service for `tim project create` and the web interface. `detectProjectSource(db, input)` only reads; it returns the detected values, the existing project, the action (`create`, `adopt`, `convert`, `refuse`), and the problems. `createProject(db, config, input)` runs detection again and validates the name before any clone, `mkdir`, or database write. New rows come from `getOrCreateProject()` (remote ID) or `getOrCreateProjectForIdentity()` (`local__` ID). The name, description, kind, and origin go through `writeProjectUpdate()`. The target becomes the only primary workspace of the project: an existing row at the path changes to primary, and other primary rows of the project change to standard.
- A project that was created on a runner host has no `workspace` row, and its `last_git_root` is null. Its path is only in `project_host_location`. Never write a runner path to `workspace` or `last_git_root`: server code uses these paths on the server file system. The runner create (see [Project create](runner.md#project-create)) shares the project row write with the server create through `writeCreatedProjectRecord()`, which writes no path.
- `convertLocalProjectToRemote()` gives a `local__` project the remote-based ID and `remote_url` through `writeProjectUpsert()` (the upsert finds the row by UUID). The UUID, plans, settings, and name stay. It refuses when another project already has the remote-based ID.
- `tim init` and `tim workspace register` use `ensureProjectForWorkspace()` in `src/tim/plan_server/project.ts`. Without a plan server, the origin is `created`. With a plan server, it is `discovered`, and no project write goes to the server. In the two cases, a repository without an origin remote also gets a project (`local__<uuid>`, kind `repository`) and a primary workspace.
- Session info carries `repositoryId` (only for a non-`unregistered` identity). `SessionManager.resolveProjectId()` matches it first, then the Git remote, so sessions of projects without a remote link to their project.

### Project Settings

Per-project key-value settings stored in the database (migration v16). Used by the web UI for project-level configuration that doesn't belong in YAML config files.

**Table**:

- `project_setting`: Composite PK `(project_id, setting)`. Columns: `project_id` (INTEGER NOT NULL, FK to `project(id)` ON DELETE CASCADE), `setting` (TEXT NOT NULL), `value` (TEXT NOT NULL, JSON-encoded).

**CRUD module** (`src/tim/db/project_settings.ts`):

- `getProjectSetting(db, projectId, setting)`: Returns parsed JSON value or `null` if not set.
- `getProjectSettings(db, projectId)`: Returns `Record<string, unknown>` of all settings for a project.
- `setProjectSetting(db, projectId, setting, value)`: INSERT OR REPLACE with `JSON.stringify(value)`.
- `deleteProjectSetting(db, projectId, setting)`: Returns boolean indicating whether the setting existed.

Per-repo Slack settings are stored here under the `slack` setting key (JSON `{ enabled, workspace, channel }`), written by the `tim slack` CLI. Review-request messages also require the target global Slack workspace to opt in with `reviewNotifier.enabled: true`. See [`slack-integration.md`](slack-integration.md).

### Slack User Mappings

Workspace-scoped GitHub-to-Slack user mappings for review-request notifications (migration v39). Keyed by Slack workspace name + GitHub login because Slack user IDs are workspace-scoped, so a mapping is shared by every repo targeting that workspace. The `workspace` is a config-defined string (from `slack.workspaces` in machine-local config), so there is **no** `project_id` FK. See [`slack-integration.md`](slack-integration.md) for the surrounding feature.

**Table**:

- `slack_user_map`: Composite PK `(workspace, github_login)`. Columns: `workspace` (TEXT NOT NULL), `github_login` (TEXT NOT NULL), `slack_user_id` (TEXT NOT NULL), `slack_display` (TEXT, nullable), `created_at`/`updated_at` (TEXT NOT NULL, defaulted with `SQL_NOW_ISO_UTC`). Created with `IF NOT EXISTS`.

**Migration v39 also adds** `pr_review_request.notified_at` (TEXT, nullable, no `CHECK`) via a guarded `afterUp` `ALTER TABLE ADD COLUMN` (no table rebuild). The Slack notifier sets it transactionally after a confirmed Slack send so the pending query is restart-safe.

**Migration v40 adds** `pr_review_request.request_version` (INTEGER NOT NULL DEFAULT 0) via the same guarded `afterUp` pattern. `upsertPrReviewRequestByReviewer` increments it on every applied lifecycle change to a row (request, removal, re-request) and resets `notified_at` to NULL whenever a row is (re-)requested by a newer event. The notifier reads `request_version` alongside each pending row and `markReviewRequestsNotified` only sets `notified_at` where the version still matches, so a remove + re-request that lands during an in-flight Slack send does not mark the new request as already notified. See [`slack-integration.md`](slack-integration.md).

**CRUD module** (`src/tim/db/slack_user_map.ts`):

- `upsertUserMapping(db, { workspace, githubLogin, slackUserId, slackDisplay? })`: INSERT ON CONFLICT(workspace, github_login) DO UPDATE. Uses `slack_display = COALESCE(excluded.slack_display, slack_display)` so re-mapping without a display preserves an existing one; `created_at` stays stable while `updated_at` is refreshed.
- `deleteUserMapping(db, workspace, githubLogin)`: Returns boolean indicating whether a row was removed.
- `getUserMapping(db, workspace, githubLogin)`: Returns the row or `undefined`.
- `listUserMappings(db, workspace?)`: All mappings, optionally filtered to one workspace, ordered by `(workspace, github_login)`.

All mutations are synchronous and wrapped in `db.transaction().immediate()`.

### Slack Daily Digest Messages

Daily digest Slack message coordinates are stored in SQLite (migration v45) so same-day digest refreshes can update the existing per-repo Slack post with `chat.update`.

**Table**:

- `slack_daily_digest_message`: Composite PK `(workspace, channel, repo_full_name, digest_date)`. Columns: `workspace` (configured Slack workspace name), `channel` (configured project Slack channel), `repo_full_name` (`owner/repo`), `digest_date` (workspace-local `YYYY-MM-DD` digest date), `slack_channel` (Slack API channel ID), `slack_ts` (Slack message timestamp), `created_at`/`updated_at` (TEXT NOT NULL, defaulted with `SQL_NOW_ISO_UTC`). Indexed by `(workspace, digest_date)`.

**CRUD module** (`src/tim/db/slack_daily_digest_message.ts`):

- `getSlackDailyDigestMessage(db, workspace, channel, repoFullName, digestDate)`: Returns the stored Slack coordinates or `undefined`.
- `upsertSlackDailyDigestMessage(db, input)`: Inserts or updates Slack coordinates while preserving `created_at`.

### Web Query Helpers

`src/lib/server/db_queries.ts` provides enriched read-only queries for the SvelteKit web interface, layered on top of the CRUD functions in `src/tim/db/plan.ts`:

- **`getProjectsWithMetadata(db)`**: Lists projects with plan counts by status using a single aggregate SQL query (avoids N+1). Includes `featured` boolean from `project_setting` (defaults to `true`), the [project metadata](#project-metadata), and `displayName`. Includes all projects regardless of plan count, origin, or archive state; the sidebar filter is in the web layer
- **`getPlansForProject(db, projectId?)`**: Returns enriched plan objects with tasks, tags, dependency UUIDs, computed display status, task completion counts (the web interface shows them as an open follow-up count), `pullRequests`/`issues` (parsed from JSON string columns), and `prSummaryStatus` (`'passing' | 'failing' | 'pending' | 'none'`). The `prSummaryStatus` is computed by canonicalizing each plan's `pull_request` URLs and matching them directly against `pr_status.pr_url` — not via `plan_pr` junctions — so cached status is shown even before junction links are populated. Neutral/cancelled/skipped check states map to `'passing'`; plans with PRs but no check data at all get `'none'`. When `projectId` is omitted, queries all projects with unfiltered SQL.
- **`getPlanDetail(db, planUuid)`**: Single plan with full dependency details (titles, statuses, resolved flag), parent info, `activeWorkspaces`, and `prStatuses: PrStatusDetail[]` (full PR data with nested check runs, reviews, labels). PR statuses are loaded by canonicalizing the plan's `pull_request` URLs and querying `pr_status` directly, falling back to `plan_pr` join only when URLs aren't available. Uses targeted single-plan queries (not full project bundle) and loads transitive dependency plans for accurate display status computation. `activeWorkspaces` comes from `getActiveWorkspacesForPlan()` (see [Plans and workspaces](#plans-and-workspaces)).

**Display status computation**: A derived status layered on top of raw plan status:

- `blocked`: Plan is pending/in_progress but has dependencies not all done. Missing/unknown dependency UUIDs are treated as blocking (unresolved) to match tim's CLI readiness semantics.
- `recently_done`: Plan is done and `updated_at` is within 7 days
- Otherwise: raw status unchanged

The enrichment pipeline (`enrichPlansWithContext`) builds internal lookup maps (`planByUuid`, `dependenciesByPlanUuid`) and exposes them so callers like `getPlanDetail` can reuse them for dependency resolution without duplicate work. It also backfills missing cross-project dependency plans from the DB so that project-scoped queries can still resolve dependencies on plans in other projects.

### Job / Activity Log

The `job` table records every non-tunneled session that starts an embedded server — the "Activity" tab in the web UI reads from it. CRUD lives in `src/tim/db/job.ts`:

- **`recordJobStart(db, input)`**: Inserts a `running` row and returns its id. Called from `src/tim/headless.ts` for standalone activity commands that create a session (`runWithHeadlessAdapterIfEnabled` and `createHeadlessAdapterForCommand`). It makes the `uuid` of the job, but returns the integer ID. It intentionally skips `agent-multi`, `review`, `chat`, `run-prompt`, `shell`, `review-guide-comment`, and any command run with `TIM_NO_SERVER=1` (no discoverable session). Job recording is best-effort and never throws into the command path.
- **`markJobFinished(db, jobId, status)`**: Stamps `finished_at` and sets the terminal status. `runWithHeadlessAdapterIfEnabled` records `completed`/`failed` based on the callback outcome; the manual `createHeadlessAdapterForCommand` path marks `completed` via the adapter's `onDestroy` hook (no success/failure signal available there).
- **`reconcileDeadJobs(db, { isProcessAlive, now })`**: Marks `running` jobs as `failed` when their process is gone. `recordJobStart` stores the process `pid` (migration v65), because a process that crashes or is killed cannot record its own outcome. A `running` row without a `pid` comes from an older tim version, so it is marked as failed only when it is older than 24 hours. The shepherd bot runner calls this on each web server tick and queues a `session_ended` trigger for each changed job that has a `pid`. The `tim shepherd-bot run` command also calls it before it reads the jobs for the bot prompt, so that a crashed session does not block a stack. On a remote host, `tim runner` calls it for the local database. It never changes a job with a `host_id`, because only that host can check the process.
- **`storeRemoteJob(db, hostId, record)`**: Stores a job of a remote host on the server (see [Results of a remote host](#results-of-a-remote-host)).
- **`failRunningJobsOfHost(db, hostId)`**: Marks the running jobs of a remote host as `failed` and sets `finished_at`. `deleteHost()` calls it in its transaction, and the [managed machine lifecycle](runner.md#comparison-with-the-provider) calls it for a lost resource, because no process can report these jobs after that. It adds no shepherd bot trigger.
- **`listRecentJobs(db, { projectId, limit })`**: Returns recent jobs most-recent-first, left-joining `plan` and `pr_status` to backfill `plan_id`/`plan_title`/`pr_number`. The activity route (`src/routes/projects/[projectId]/activity/+page.server.ts`) resolves each job's primary output link (latest review guide, plan artifacts page, PR, or plan) at display time. For a job with a `host_id`, it also adds the name of the host (the ID when the host was removed), and `hostOffline` when the job is `running` and its host is not connected to the runner hub. The page shows a note for `hostOffline`. The status of the job does not change.

Migration v106 added `launch_request_id`, and v107 added its index. It is the [launch ID](runner.md#launch-id-and-reservations) of the launch that started the process, or null.

Migration v103 added three columns:

- `uuid` (unique): The identity of the job on all machines. The integer `id` is different on each machine. Use it only on one machine, for example for `--job-id`.
- `host_id`: The remote host that runs the job. Null means this machine. It has no foreign key, so the jobs stay when the host is removed.
- `send_to_server`: 1 when the job started on this machine while it was a remote host. `recordJobStart()` sets it. The other functions queue only these jobs. It is 0 for the remote jobs on the server. It is not in `JobRow`.

A remote job on the server has a null `pid`. Code that follows a session that the server started must use only jobs with a null `host_id`. `followProof()` and `findFixJob()` in `src/lib/server/draft_preparation.ts` do this.

### Results of a remote host

A **result record** has one writer: the process that made it. It has a kind and a UUID. The kinds are `job`, `review` (a generated review guide with its issues and files), `proof-run`, and `draft-review` (see `draft_review_result`; the server does not store it as a record). A [remote host](runner.md#results-of-a-remote-host) writes the record to its own database first, and then sends it to the server.

Migration v103 added the table `pending_result`. It names each record that the server does not have in its newest state. `src/tim/results/pending.ts` is the only module that writes to it. On the server, and on a machine without a plan server, it is empty.

- Columns: `kind` and `record_uuid` (together the primary key), `version`, `created_at`, and `last_error`. An entry does not contain the record. A send reads the newest local row, so the order of the sends is not important.
- `queueResult(db, kind, uuid)` adds the entry, or increases its `version` and clears `last_error`. Without a plan server, it does nothing. Call it in the transaction that writes the record. The functions of `src/tim/db/job.ts` that change a local job, `createReview()` and `updateReview()`, and `insertProofRun()` and `updateProofRunResult()`, do this, so their callers do not have to. The functions for the issues and the files of a review do not queue it. The `complete` update comes after them.
- After a send, `deletePendingResult()` deletes the entry only when `version` and `created_at` are still the same. Thus a change during the send stays pending. The version alone is not sufficient, because a new entry starts at 1 again.
- Jobs from before the migration, and jobs from before the machine became a remote host, are never sent. Their `send_to_server` is 0. When `tim runner` finds such a job with a dead process, it marks the job as `failed` only in the local database.
- Migration v104 gave a UUID to the existing reviews, but no entry. Thus reviews from before the migration are not sent.
- When the record does not exist at the time of the send, the entry is deleted. This occurs when a refresh deleted the plan of a review.

`storeRemoteJob()` has these rules:

- The first record inserts the job. A later one replaces all its data, except `started_at` and `created_at`.
- After a job ended, no record changes it. A repeated or late request is thus harmless.
- `justEnded` is true only for the first request with an ended state. `writeJob()` in `src/lib/server/runner_result_api.ts` then adds the [shepherd bot trigger](#pr-shepherd-bot).
- When the UUID belongs to the server or to a different host, it returns null and changes nothing.
- It finds the project by UUID. If the server does not have the project, the job has no project and shows only in the list of all projects.

`writeReview()` in `src/lib/server/runner_result_api.ts` has these rules for a review:

- It finds the project and the plan by UUID, and the `pr_status` row by the PR URL. It does not request data from GitHub. A missing project is refused. A missing plan is refused only for a review without a PR. In all other cases, the reference is null.
- **After the review ended (`complete` or `error`), the server owns it.** The user can resolve, edit, and delete its issues there. The guide text, the issues, and the files are thus stored only one time: with the first request in which the review ended. A later request changes only the status, the error, and `updated_at`, and only when it also has an ended status.
- A review can be `complete` with issues and without a guide text, when only the guide failed. Its issues are sent too.
- The first `created_at` stays.
- A `manual` review is only on the server. The host never sends one, and the server refuses its UUID.

To add a kind, add its schema to `resultRecordSchema` (`src/tim/plan_server/api_schema.ts`), its function to `src/lib/server/runner_result_api.ts`, and its read function to `RESULT_SENDERS` (`src/tim/results/send.ts`). Also add its name to `ResultKind`, and call `queueResult()` in its DB helpers.

### Hosts

Migration v95 added the `host` table for `tim runner` (see plan 446). `src/tim/db/host.ts` is the only module that writes to it.

- One row for each host. `kind` is `server` (this web server, with its `nodeId` as the host ID) or `runner` (a remote machine). The helper layer validates `kind`; the column has no `CHECK`.
- `createRunnerHost()` accepts an optional host ID (a slug: lowercase letters, digits, `-`, `_`, `.`, at most 64 characters) or generates a UUID. It rejects an ID that is in use, also the ID of the server host. It returns the token (`timh_` + 32 random bytes in base64url) once. Only `hashToken(token)` is stored in `token_hash` (UNIQUE), and the runner hub finds the host with `findHostByTokenHash()`.
- `revokeHost()` sets `revoked_at` and keeps `token_hash`, so that a later connection with the same token gets a clear "revoked" error. `deleteHost()` deletes the row and marks the running jobs of the host as `failed` (`failRunningJobsOfHost()`); then the same host ID can be registered again. The server host cannot be revoked or deleted.
- `rotateHostToken()` replaces the token of a runner host and keeps the host ID. Use it when the token is lost, because the server has only the hash. It replaces `token_hash`, so the server does not know the old token, and a later connection with it gets the "unknown token" error. It does not close an open connection. It rejects a revoked host.
- `recordHostConnected()` sets the platform, version, protocol version, and contact times, and clears `last_error`: the error of an earlier attempt no longer describes the host. `recordHostError()` stores a rejected attempt or another error.
- `report_json` holds the latest project and workspace report of the host (`RunnerReport` from `src/tim/runner/protocol.ts`). `recordHostReport()` replaces it. This is host state for display. Never write it into the `project` or `workspace` tables.
- A report may add a missing remote-based project location to `project_host_location`. This is the only write based on report data. It does not change `project` or `workspace` rows, and it never changes an existing location.
- Online state is not stored. The runner hub keeps it in memory, so a host is not online after a server restart. `last_seen_at` is the last contact.
- `ephemeral` hosts are removed automatically after 24 hours without contact. `listEphemeralHostsToRemove(db, cutoffIso)` compares `COALESCE(last_seen_at, created_at)` with the cutoff. The caller must skip hosts that are online now.
- The host of a managed machine that is not `destroyed` is protected. `deleteHost()` throws `ManagedHostError` and changes nothing, and `listEphemeralHostsToRemove()` does not list the host. See [Managed Machines](#managed-machines).

### Managed Machines

Migration v110 added the registry of [managed machines](runner.md#managed-machines). `src/tim/db/managed_machine.ts` is the only module that writes to these tables. The helper layer validates the enum values; the columns have no `CHECK`.

- `managed_machine`: One row for each provider resource that the server creates. `resource_name` is stored before the provider call, and `(provider, resource_name)` is unique. `owner_id` is the `nodeId` of the server. `provider_id` and `host_id` are set when they become known. A partial unique index permits a `host_id` on only one machine that is not `destroyed`.
- `managed_launch`: One row for each launch request. The integer `id` is the order of the queue, and `request_id` is unique. `state` is the outcome, and `delivery_status` (`pending`, `delivered`, `failed`, `not_required`) is the delivery of the code and results. Migration v111 added its two parts, `publication_status` and `results_status`, with `publication_error`, `results_error`, and `delivery_reported_at`. Migration v112 added `last_step`, the last successful [step](runner.md#status-cancel-and-retry) of the launch (null before the first). A partial unique index permits one active launch (`assigned`, `running`, or `unknown`) for each machine.

**History**: The rows stay after a machine is destroyed and after its project, plan, job, or host is removed. `project_id` uses `ON DELETE SET NULL`. `host_id`, `plan_uuid`, `job_uuid`, and `session_id` have no foreign key. Nothing cascades to these tables, and a project delete does not count their rows.

**Secrets**: `target_json` and `request_json` have strict schemas, so an unknown key (for example `token`) is rejected. A `project_chat` target can have the data of a pull request (`pullRequest`: number, head branch, URL, and optional title and issue URLs). Without it, the chat runs on trunk. Do not store environment variables or tokens. `last_error` of both tables is a safe message that the caller prepared. Do not store provider text before you remove secrets from it.

**Rules**:

- `setup_script_path` and `setup_script_hash` are the script of the last successful setup of a machine. `recordManagedMachineSetup()` sets them, and `clearManagedMachineSetup()` removes them, so that the next [preparation](runner.md#project-preparation) runs the script again.
- `enqueueManagedLaunch()` is idempotent by `request_id`. The same content returns the first row (also a cancelled one, which does not enter the queue again). Other content throws.
- `claimNextManagedLaunch()` examines only the oldest queued launch of a provider, in one transaction. It refuses the launch, assigns a machine, or reports that it must wait. It does not select a `hibernated` machine that has a `last_error`. See the [launch queue](runner.md#launch-queue).
- `listOpenManagedPlanLaunches()` gives the plan launches that are `queued` or active. The [conflict check](runner.md#managed-plan-actions) of all launches uses it.
- `refuseManagedLaunch()` is the only way to make a launch without a machine `failed`. It sets the delivery status to `not_required`.
- `recordManagedDelivery()` stores a [delivery report](runner.md#delivery) of a `completed` launch and derives `delivery_status` from the two parts, in one transaction. A confirmed part and a confirmed delivery do not change. `listUndeliveredManagedLaunches()` gives the completed launches that are `pending` or `failed`, without those of `destroyed` machines.
- `recordLostManagedLaunches()` is for a machine whose resource no longer exists: `running` and `unknown` launches fail, and each delivery that is not confirmed becomes `failed`.
- `countActiveManagedMachines()` counts the machines that use a slot: all that are not `hibernated` or `destroyed`, and each sleeping machine with an active launch.
- Only a `queued` launch can be cancelled with `cancelManagedLaunch()`. A finished launch (`completed`, `failed`, `cancelled`) keeps its state, but its delivery status and links can change.
- `assignManagedLaunch()` needs a `queued` launch and a machine with the same provider and project, without an active launch or undelivered work, and not `destroying`, `destroyed`, or `needs_attention`. It clears both deadlines of the machine. The phase does not change.
- A machine cannot become `idle`, or get a deletion deadline as `hibernated`, when one of its launches is active or has undelivered work (`pending` or `failed`).
- The end of a launch does not change its delivery status, which starts as `pending`. Thus a `completed`, `failed`, or `cancelled` launch still blocks its machine until you set `delivered` or `not_required`.
- `setManagedMachinePhase()` replaces both deadlines. `idle` needs an idle deadline. A `hibernated` machine without a deletion deadline has no time limit, which is correct for a machine with pending work. `destroying` keeps the deletion deadline, and is refused while a launch is active or has undelivered work.
- `destroyed` is terminal. Other phase changes are permitted, because recovery needs them. See [Machine phases](runner.md#machine-phases) for the meaning of each phase.

### Recent Directories

Migration v96 added the `recent_directory` table (`host_id`, `path`, `last_used_at`; primary key `(host_id, path)`). It holds the directories of the last directory chats that the web interface started on each host. The New Chat dialog shows them when the directory field is empty. `src/tim/db/recent_directory.ts` is the only module that writes to it.

- `launchChat()` (`src/lib/server/chat_launch.ts`) calls `recordRecentDirectory(db, hostId, path)` only after a successful start. The path is the resolved directory that the host used (`~` is expanded), not the text that the user typed. A failed launch adds no row. Directory chats that a user starts in a terminal are not recorded.
- Recording a known path again moves it to the top: the function deletes the row and inserts it again with a new `last_used_at`. Each host keeps at most 20 rows (`MAX_RECENT_DIRECTORIES_PER_HOST`); the oldest rows are deleted on insert.
- `listRecentDirectories(db, hostId, limit = 10)` returns the newest first.
- `deleteHost()` also deletes the rows of the host (`deleteRecentDirectoriesForHost()`).

### Project Host Locations

Migration v99 added `project_host_location`. It stores project paths on runner hosts. The server path stays in the primary `workspace` row, so the server must not have a row here.

**Table**:

- `project_host_location`: Primary key `(project_id, host_id)`. Columns: `project_id` (FK to `project(id)` with `ON DELETE CASCADE`), `host_id` (FK to `host(host_id)` with `ON DELETE CASCADE`), `path`, `state` (`ready`, `setting_up`, or `failed`), optional `error`, `created_at`, and `updated_at`. The schema has no `CHECK`; the write helper validates `state`. `path` is empty when a `setting_up` or `failed` location has no known path. A `ready` location always has an absolute path.
- `deleteHost()` deletes the host's location rows explicitly before it deletes the host row. This also cleans them up when SQLite foreign keys are disabled on that connection.
- The CRUD helpers are in `src/tim/db/project_host_location.ts`. They write with direct SQL. The table is server host data and is not part of the project sync operation engine.
- `addLocationsFromReport()` adds a `ready` row for a reported primary workspace when its remote-based repository ID matches a server project and that host has no location row yet. It ignores `local__` IDs and never overwrites `ready`, `setting_up`, or `failed` rows.

The `hostPolicy` project setting is JSON `{ mode: 'any' }`, or `{ mode: 'default' | 'required', hostId }`, or `{ mode: 'default' | 'required', provider }`, where `provider` is a [managed machine provider](runner.md#choose-a-managed-machine) (`sprites`). A missing setting means `any`. A stored value that tim cannot read is `invalid`: launches are refused until the policy is set again. Saving `any` deletes the setting. Writes reject a host ID that is not registered, and accept a provider that is not enabled. The setting is written through the sync operation engine; it is not part of `project_host_location`.

The `tagHostRules` project setting is an ordered JSON array of `{ tag, hostId }` (see [Tag rules](runner.md#tag-rules)). Unlike an invalid `hostPolicy`, a stored value that tim cannot read does not refuse launches: it counts as no rules.

Automatic plan execution uses `plan.host_id`, then the tag rules, then the host policy (see [Project locations and host policy](runner.md#project-locations-and-host-policy)). The `autoRun` project setting is `{ enabled, maxConcurrent }` and has no `runnerNodeId`. tim ignores a `runnerNodeId` in an old stored value, and removes it at the next save of the setting.

### Launch Reservations and Runs

- `launch_reservation` (migration v107): One row for each unfinished launch on a runner host: `request_id`, `host_id`, `host_name`, `command`, `plan_uuids` and `pr_urls` (JSON arrays), `hold_until_session_ends`, and `created_at`. After a restart of the server, these reservations are `unknown`. Reservations of the server host are only in memory. `src/tim/db/launch_reservation.ts` is the only module that writes to it. See [Launch ID and reservations](runner.md#launch-id-and-reservations).
- `auto_run_launch` (migration v108): One row for each agent run that the auto-run scheduler started and that did not end: `request_id`, `plan_uuid` (unique), `project_id`, `host_id` (null for the server), `started_at`, `last_evidence_at`, and `job_uuid`. It keeps the slot of the run across a restart. `src/tim/db/auto_run_launch.ts`.
- `draft_review_result` (migration v109): On a remote host, the result of `tim pr draft-review` (`launch_request_id` and the JSON `payload`) until the server accepts it. It is a `pending_result` of kind `draft-review`. On the server, it is empty.

### Launched Chats

Migration v101 added the `launched_chat` table. It has one row for each chat of a project that `launchChat()` or a managed launch started, for each chat that the agent of another session started, and for each chat that has permission to use the session tools. `src/tim/db/launched_chat.ts` is the only module that writes to it. A normal directory chat has no row. The row of a normal project chat has no parent and no permission: it only records the project of the chat.

- `chat_id` (primary key) is the `projectChatId` of the session. `parent_chat_id` is the chat ID of the session that started it, or null. `host_id` is the host where the chat runs; null means the server when it is not registered. It has no foreign key, so `deleteHost()` keeps the rows. `project_id` becomes null when the project is deleted.
- `session_access` is null, `children`, or `all`. The insert helper validates it. A session process cannot give itself permission.
- `agent_id` (migration v118) is the agent identity of an [agent chat](session-tools.md#agent-grants), or null. Such a row has no `session_access` and no parent, and a row of a project agent has the project of the identity. It has no foreign key: the ID of a deleted identity stays, so that the row never becomes an ordinary grant. `resolveAgentScope()` (`src/tim/db/agent_scope.ts`) reads the permission.
- `parent_conversation_id` and `prompt` (migration v123) are for the [related work list](agent-conversations.md#related-work), and are null for a chat without a parent. `parent_conversation_id` is the agent conversation that started the chat. Unlike `parent_chat_id`, it does not change when the conversation gets a new process. It gives no permission and has no foreign key. `prompt` has the first 2,000 characters of the prompt. It is null in rows from before the migration.
- `launchChat()` inserts the row before the start, for a project chat and for a chat with the session tools. It deletes the row when the start fails. It keeps the row when a host does not answer in time, because the chat can still appear. `ChatLaunchError.unconfirmedChatId` tells the caller about this case.
- `last_result` and `last_result_seq` hold the last assistant text of the last completed turn and its output sequence number. Only the last 50,000 characters are stored. `last_result_characters` is the length of the complete text.
- `notified_seq`, `notified_prompts`, and `end_notified` record the notices that the parent session got. `notified_prompts` is a JSON array of the last 50 prompt request IDs. `claimTurnNotice()`, `claimPromptNotice()`, and `claimEndNotice()` return `true` only when they changed the row. Thus each notice is sent one time, also after a reconnect or a server restart. When a send fails, `restoreTurnNotice()`, `restorePromptNotice()`, and `restoreEndNotice()` undo the claim.
- `markLaunchedChatEnded()` sets `ended_at`. `clearLaunchedChatEnded()` removes it and the end notice claim when the session connects again.
- Each insert deletes the rows that ended more than 30 days ago.

### Agent Conversations

Migration v113 added the tables for long-lived agent conversations. `src/tim/db/agent_conversation.ts` is the only module that writes to them. These rows are the permanent record of the messages that the user saw: live session output is only in memory and has a size limit, and `launched_chat` keeps only the last result. tim does not prune these rows.

`AgentConversationService` writes these tables for the conversations that the server owns (see [agent-conversations.md](agent-conversations.md)). Other chats are not recorded in them.

- `agent_identity`: One row for the global agent, and at most one row for each project. `project_uuid` is null only for the global agent. It follows a change of the project UUID. A delete of the project deletes the identity, its conversations, and their messages.
- `agent_conversation`: Each agent has at most one `main` conversation that is not archived, and any number of `task` conversations (`createTaskConversation()`). `provider` (`codex` or `claude`), `model`, `working_directory`, and `title` come from the call that creates the row. Later get-or-create calls do not change them. `setAgentDefaults()` changes the provider and model of a main conversation that did not start, and `recordAgentConversationNativeId()` can set the model that the provider reported. `setAgentConversationTitle()` changes a title.
- `agent_identity.default_provider` and `default_model` (migration v117) are the provider and model of new conversations. A null provider means `codex`. A null model means the default model of the provider. Use `getAgentDefaults()` and `setAgentDefaults()`. For a project agent, these columns are a copy of the project setting `projectAgent` (see [agent conversations](agent-conversations.md#setting)).
- `replaces_id` (migration v116) is the ID of the archived conversation that this one replaced, or null.
- `native_id` is the thread or session ID of the provider. It is null until the provider starts. You can set it one time. A different value is an error. Thus a lost provider thread does not erase the history.
- `chat_id` is the `projectChatId` of the current tim session, or null. You can replace or clear it without a change to the history. One chat ID can be bound to only one conversation.
- `turn_in_progress` (migration v114) is 1 from the delivery of a message until the turn ends. It shows interrupted work when the process is gone.
- `last_error` (migration v115) is the text of the last failure. `appendAgentMessage()` sets it for a message with the `failure` flag, and clears it for every other message.
- `archived_at` (migration v115) marks a read-only conversation. An archived `main` conversation permits a new one. The messages of an archived conversation stay.
- `last_read_seq`, `report_from_seq`, `turn_escalated`, and `agent_message.is_report` (migration v127) are the state of [unread reports](agent-conversations.md#unread-reports). `last_read_seq` only increases. `appendAgentMessage()` sets `is_report`, and an escalation in the same turn clears it.
- `agent_message`: The messages of a conversation, with the complete text. `seq` gives the order. Do not order by time. `source` is `user`, `agent`, `delegated`, `event`, or `approval`. `source_ref` is the ID of the session, agent, or event that sent the message.
- `agent_request` (migration v119): The requests of the overseer to project agents (see [delegation](agent-conversations.md#delegation)). Only `src/tim/db/agent_request.ts` writes to it. `origin_conversation_id` gets the reply, and a delete of it deletes the request. `project_uuid` has no foreign key. `target_conversation_id` is the task of the project agent, and a delete of it sets null, so that the request fails. `content` is the text of the request. `from_event` (migration v126) is set when the overseer sent the request in a turn that tim started for an event, so the project agent turn has the [limits of such a turn](session-tools.md#turns-that-an-event-started). `state` is `open`, `answered`, or `failed`, and it changes only one time. `reply` is the message for the origin, and `delivered_at` is set when that conversation has it.
- `agent_event_delivery` (migration v124): The reports about sessions that tim owes to agent conversations (see [events](agent-conversations.md#events)). Only `src/tim/db/agent_event.ts` writes to it. `event_key` is unique and is the identity of one transition. `delivered_at` is set when the conversation has the message. A delete of the conversation deletes the row. The migration stores a delivered row for each `agent_launch` row that ended earlier, so that tim does not report it. Migration v124 also added `agent_conversation.event_turn` (0: no event started the last turn; 1: an event started it, and it can start one action; 2: an event started it, and it can start no work) and `agent_message.attribution` (the links of a report, as JSON).
- `project_event` (migration v125): The changes of project objects that agents can report (see [project events](agent-conversations.md#project-events)). Only `src/tim/db/project_event.ts` writes to it. `event_key` is the identity of the transition. `routed_at` is null until the server selects the agent. `delivery_id` is the report in `agent_event_delivery`, and is null when the agent does not select the category. Do not delete the CI rows of a PR: the latest one is the known CI state, and their number is part of the next key. A delete of the project deletes its rows. Migration v125 also added `agent_identity.event_settings`, the event selection of the overseer as JSON. The selection of a project agent is in its project setting.
- `project_agent_status` (migration v129): The [current status](agent-conversations.md#current-status) of each project agent. There is no row when the status is empty.
- `plan_start_event` (migration v129): The plans that changed to `in_progress` and that the web server did not handle yet (see [plan action notices](agent-conversations.md#plan-action-notices)). Two triggers on `plan` write it, so each process and sync are included. The server deletes a row when it handles it, also when the project has no enabled agent. A database that no web server uses keeps the rows. A migration that builds the `plan` table again must create these triggers again.
- `agent_approval` (migration v120): The protected actions that agents proposed (see [approvals](agent-conversations.md#approvals)). Only `src/tim/db/agent_approval.ts` writes to it. `conversation_id` shows the card, and `agent_id` is its agent. A delete of either deletes the row. `payload` is the exact action and `targets` is what the card shows, both as JSON. `state` is `pending`, then `rejected`, `expired`, or `approved`, and an `approved` row becomes `completed`, `failed`, or `stale`. Each change checks the earlier state, so a decision is used one time. `result` is the outcome for the agent, and `delivered_at` is set when the conversation has it. An `expired` row has no message, and `delivered_at` is set at once.
- `agent_launch` (migrations v121 and v122): The plan and PR actions that a conversation started (see [tracking](session-tools.md#tracking)). Only `src/tim/db/agent_launch.ts` writes to it. A row has either `plan_uuid`, or `pr_number` and `pr_url`. `request_id` is the ID of the `launch_reservation` or `managed_launch` row, without a foreign key, because this row stays after a reservation ends. `caller_request_id` is the ID that the agent gave. `state`, `session_id`, `job_uuid`, and `result` are a copy that tim refreshes from the launch records, jobs, and sessions. A delete of the conversation or the project deletes the row.

Each write to a conversation, and each message list, takes the ID of the agent and the ID of the conversation. The store gives an error if the conversation does not belong to that agent. The store validates `provider` and `source`. The table has no `CHECK` constraint for these two columns.

### Data Owners

This table shows which machine has the correct data of each table, and what a [remote host](runner.md#plan-data-on-a-remote-host) does with its own table. On a machine that is not a remote host, all data is local. When you add a table, add it here.

| Data                                                                                                                                                                                                                 | Owner                     | Use on a remote host                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plan data: `project`, `plan`, `plan_task`, `plan_dependency`, `plan_tag`, `plan_artifact`, `project_setting`                                                                                                         | Server                    | A copy. Each command refreshes it, and each write goes to the server. Some columns are machine-local (see [Plan Data Copy](#plan-data-copy))                                                                                                                                        |
| `sync_operation`                                                                                                                                                                                                     | Server                    | Not used. The server records the operation of each write                                                                                                                                                                                                                            |
| `sync_tombstone`                                                                                                                                                                                                     | Server                    | A refresh stores the tombstones of artifacts, and removes the tombstones of plans that the server has                                                                                                                                                                               |
| `job`                                                                                                                                                                                                                | Server                    | Written to the local database first, and then sent to the server. The host does not get the jobs of the server                                                                                                                                                                      |
| Reviews: `review`, `review_issue`, `review_file`, `review_blob`                                                                                                                                                      | Server                    | Written to the local database first, and then sent to the server. After a review ended, its changes on the host are not sent. The host stores no reviews of the server: the review guide commands request them (see [Results of a remote host](runner.md#results-of-a-remote-host)) |
| Review state from the web interface: `pr_review_submission`, `review_viewed_item`, `pr_viewed_file`                                                                                                                  | Server                    | Not sent and not copied                                                                                                                                                                                                                                                             |
| `proof_run`                                                                                                                                                                                                          | Server                    | Written locally first, then sent to the server. See [Results of a remote host](#results-of-a-remote-host)                                                                                                                                                                           |
| `proof_manual_check`                                                                                                                                                                                                 | Server                    | Written by the web interface. A host fetches a local copy before proof readers.                                                                                                                                                                                                     |
| `plan_pr`, `pr_fix_item`                                                                                                                                                                                             | Server                    | Written to the server first. A host copies the rows of the requested PRs and their open stacks before a PR command reads them. See [PR links and fix items](runner.md#pr-links-and-fix-items)                                                                                       |
| `pr_draft_preparation`                                                                                                                                                                                               | Server                    | Not written. The host sends a request, and the server adds the rows. See [Draft preparation from a remote host](runner.md#draft-preparation-from-a-remote-host)                                                                                                                     |
| PR shepherd: `pr_shepherd`, `shepherd_bot_project`, `shepherd_bot_run`, `shepherd_bot_trigger`, `shepherd_bot_action`                                                                                                | Server                    | Not sent and not copied. `tim shepherd-bot` is refused                                                                                                                                                                                                                              |
| `pr_review_guide_run`                                                                                                                                                                                                | Server                    | Not used. `tim pr review-guide-comment` is refused                                                                                                                                                                                                                                  |
| Triage bot: `triage_bot_run`, `triage_candidate`, `triage_deferred_item`, `triage_ignored_item`                                                                                                                      | Server                    | Not used. `tim triage-bot` is refused                                                                                                                                                                                                                                               |
| Repeated review findings: `correct_run`, `correct_finding`, `correct_class`, `correct_class_finding`                                                                                                                 | Server                    | Not used. `tim correct` is refused                                                                                                                                                                                                                                                  |
| Scheduled tasks: `scheduled_task`, `scheduled_task_run`, `scheduled_task_proposal`                                                                                                                                   | Server                    | Not used. `tim scheduled-task` uses the data of the server (see [runner.md](runner.md#scheduled-tasks-of-a-remote-host))                                                                                                                                                            |
| Boardflow: `boardflow_delegation`, `boardflow_inbox_item`, `boardflow_inbox_thread`, `boardflow_kb_run`                                                                                                              | Server                    | Not used. `tim boardflow-inbox` and `tim boardflow-kb` are refused                                                                                                                                                                                                                  |
| Slack: `slack_user_map`, `slack_review_request_message`, `slack_daily_digest_message`                                                                                                                                | Server                    | Not used. The `tim slack` commands for this data are refused                                                                                                                                                                                                                        |
| Launches: `launch_reservation`, `auto_run_launch`                                                                                                                                                                    | Server                    | Not used                                                                                                                                                                                                                                                                            |
| Managed machines: `managed_machine`, `managed_launch`                                                                                                                                                                | Server                    | Not used                                                                                                                                                                                                                                                                            |
| `draft_review_result`                                                                                                                                                                                                | Each remote host          | Its own data. This table is empty on the server                                                                                                                                                                                                                                     |
| `inbox_item`                                                                                                                                                                                                         | Server                    | Not used                                                                                                                                                                                                                                                                            |
| Hosts and chats: `host`, `project_host_location`, `recent_directory`, `launched_chat`                                                                                                                                | Server                    | Not copied. `tim host` is refused. `tim project show` reads the local rows, so it does not show the hosts and locations of the server. `tim project location add` sends a request, and a refresh makes a local workspace for each `ready` location                                  |
| Agent conversations: `agent_identity`, `agent_conversation`, `agent_message`, `agent_request`, `agent_approval`, `agent_launch`, `agent_event_delivery`, `project_event`, `project_agent_status`, `plan_start_event` | Server                    | Not used                                                                                                                                                                                                                                                                            |
| Webhooks: `webhook_cursor`, `webhook_log`                                                                                                                                                                            | Server                    | Not used. `tim pr status` does not process webhook events                                                                                                                                                                                                                           |
| PR cache: `pr_status`, `pr_status_content`, `pr_check_run`, `pr_label`, `pr_review`, `pr_review_request`, `pr_review_thread`, `pr_review_thread_comment`                                                             | Each machine, from GitHub | Its own cache. The notification state in `pr_review_request` is used only on the server                                                                                                                                                                                             |
| Merge requirements: `branch_merge_requirements`, `branch_merge_requirement_source`, `branch_merge_requirement_check`                                                                                                 | Each machine, from GitHub | Its own cache                                                                                                                                                                                                                                                                       |
| GitHub App: `github_app_config`, `github_app_installation`, `github_app_project_installation`                                                                                                                        | Each machine, from GitHub | Its own data                                                                                                                                                                                                                                                                        |
| Workspaces: `workspace`, `workspace_issue`, `workspace_lock`                                                                                                                                                         | Each machine              | Its own data. Not sent as plan data, but `tim runner` reports the workspaces to the Hosts page                                                                                                                                                                                      |
| `permission` ("always allow" rules)                                                                                                                                                                                  | Each machine              | Its own data. Not sent                                                                                                                                                                                                                                                              |
| State of the copy: `plan_copy_project`, `plan_copy_plan`                                                                                                                                                             | Each remote host          | Its own data. These tables are empty on the server                                                                                                                                                                                                                                  |
| Results to send: `pending_result`                                                                                                                                                                                    | Each remote host          | Its own data. This table is empty on the server                                                                                                                                                                                                                                     |
| Internal: `schema_version`, `sqlite_sequence`                                                                                                                                                                        | Each machine              | Its own data                                                                                                                                                                                                                                                                        |

### Plan Data Copy

On a remote host, the plan data is a copy of the data of the server. Each `tim` command refreshes it (see [Plan data on a remote host](runner.md#plan-data-on-a-remote-host)). Migration v102 added the state of this copy. `src/tim/db/plan_copy.ts` is the only module that writes to these tables. On the server, they are empty.

- `plan_copy_project`: One row for each project that this host copied, or started to copy. Columns: `project_uuid` (primary key), `version` (the project version of the last complete refresh), `generation`, and `last_refreshed_at`. The row is made with the first answer of the server that has the project. `last_refreshed_at` is null until the first refresh ends without an error. Thus a command can find that a first copy is not complete. A refresh that other processes disturbed too often sets `last_refreshed_at`, but clears `version`, so that the next refresh gets the plan list again. A plan write that goes to the server also clears `version`. Thus a time without a version means that the copy is possibly not complete. There is no foreign key, because the merge of a project snapshot can change the UUID of a project.
- `plan_copy_plan`: The version token of each stored plan. Columns: `plan_uuid` (primary key, FK to `plan(uuid)` with `ON DELETE CASCADE`), `project_uuid`, and `version_token`. When a plan row is deleted, its token goes too, so a refresh gets the plan again if the server still has it.

Compare versions and tokens only for equality.

**Generation.** Each transaction that merges plan data of a project must call `increasePlanCopyGeneration()`. A refresh reads the generation before it requests the plan list, and merges the list only when the generation is still the same. Otherwise a refresh with an older list could delete a plan that a different process just stored. The merge of a write response also compares the generation: when it changed during the request, a newer plan of the copy stays. The functions of the module do not open a transaction. Call them in the transaction that writes the data.

**Server data and machine-local data.** On a remote host, a refresh replaces the server data and keeps the machine-local data:

| Server data (replaced)                                                                              | Machine-local data (kept)                                                           |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `project`: UUID, repository ID, remote URL and label, name, description, kind, origin, archive time | `project`: `last_git_root`, `external_config_path`, `external_tasks_dir`            |
| `plan` with `plan_task`, `plan_dependency`, and `plan_tag`                                          | `plan`: `base_commit`, `base_change_id`, and the review issues with severity `note` |
| `plan_artifact` rows (not the files)                                                                | `workspace`, `workspace_lock`, and all other tables                                 |
| `project_setting`                                                                                   |                                                                                     |

Code that updates a `project` row directly, for example on config load, must leave out the server columns when `getPlanServer(db)` returns a client. Leave them out of the comparison before the write too. If not, a repository with a different remote URL causes a write at each config load. See [Permitted Direct SQL](plan-operations-guide.md#permitted-direct-sql) for the same rule for plan rows.

`project.highest_plan_id` becomes the higher one of the two values. A delete of a plan also deletes the rows that refer to it, for example its plan reviews.

### Testing

- Use `openDatabase(':memory:')` for isolated test databases
- Call `db.close(false)` in `afterEach` to clean up — the `false` parameter skips throwing on pending transactions
- The singleton `closeDatabaseForTesting()` is for tests that exercise code calling `getDatabase()`
- Tests using module mocking that touch DB-dependent code paths need `closeDatabaseForTesting()` and `XDG_CONFIG_HOME` isolation even when the test itself doesn't directly use the DB — transitive calls (e.g., `loadSharedPermissions` via an executor) can initialize the singleton and leak state to subsequent test files
