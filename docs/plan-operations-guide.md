# Plan Operations Guide

This guide tells how `tim` changes plans, tasks (the follow-up items of a plan), project settings, projects, and artifacts in its database, and how to add or change such a write. These changes go through the operation engine. Do not add direct SQL for them in a command handler.

The code is in `src/tim/sync/`, and many names contain `sync`. The names are older than the removal of the sync between machines. `tim sync` saves the edits of materialized plan files. It also uses this engine.

## Operation Flow

1. CLI, web, or MCP code calls a `write*` function or a batch from `beginSyncBatch()` in `src/tim/sync/write_router.ts`.
2. The router builds the operations and applies them at once with `applyOperation()` or `applyBatch()` in `src/tim/sync/apply.ts`. If the database is a copy of the data of a server, the router sends them to the server instead (see [Remote Mode](#remote-mode)). An old `sync:` config section has no effect.
3. The engine writes the tables of the entity (`plan`, `plan_task`, `plan_dependency`, `plan_tag`, `plan_artifact`, or `project_setting`), the tombstones, and the operation log. Each entity has one table. No other table has a copy of it.

### Remote Mode

A database handle is in the remote mode when `getPlanServer(db)` in `src/tim/plan_server/mode.ts` returns a client. The mode belongs to the handle, not to the process and not to the config. For plan operations, only `routeSyncOperation()` and the `commit()` of a batch look at it. The project lookup and the ID reservation in `src/tim/plan_server/project.ts` also look at it (see [Plan IDs](#plan-ids)), so creators do not need their own check. The places with [direct SQL](#permitted-direct-sql) and the artifact service look at it too. At the start of a command on a remote host, `activatePlanServer()` attaches a client to the database of the command (see [Plan data on a remote host](runner.md#plan-data-on-a-remote-host)).

`sendPlanWrite()` in `src/tim/plan_server/write.ts` does these steps:

1. It sends the operations as one batch with the action [`plan-write`](runner.md#plan-writes). The router builds the envelope one time, so each new attempt has the same operation UUIDs.
2. The server applies the batch with `applyBatch()`, and returns the new state from the same transaction.
3. `mergePlanWriteResponse()` puts this state in the copy. The write function returns only after this step, so a caller can read the new data, for example the numeric ID of a new plan.

The response contains these plans:

- Each plan with a different version token than before the write. This finds the side effects, for example on the parent of a new plan. A new operation needs no special code for this.
- Each plan that an operation names (`planUuid`, `sourcePlanUuid`, `newPlanUuid`), also when the write did not change it. The copy can be old, and a write without an effect on the server must still correct the copy. If a new operation names its target plan in a different field, add the field to `getNamedPlanUuids()` in `src/lib/server/runner_plan_api.ts`.

Rules for the remote mode:

- A `precondition` is a function and cannot go to the server. `commit()` refuses it before the first request.
- The apply options (`skipUpdatedAt`, `sourceCreatedAt`, `sourceUpdatedAt`) are not in the envelope. The request contains them. Add a new option to `planWriteRequestSchema`.
- The operations use the base text and the base revisions of the copy. The server compares them with its own data, so the conflict rules are the same.
- The server refuses `project.delete`, and each write to a project that it does not have.
- The server refuses a new `plan_artifact.attach` when it does not have a file of the same size. The artifact service uploads the file before the write. See [Artifact files](runner.md#artifact-files).
- Machine-local data, such as `base_commit`, does not go to the server.
- Each merge of a response clears the stored project version of the copy. See `clearPlanCopyVersion()`.

### Reads And Writes After A Long Operation

Code that works for minutes, for example with a coding agent, has old plan data at its end. The plan can change in the web interface or in a different process.

- Before you read a plan after a long operation, call `refreshBeforeRead()` in `src/tim/plan_server/activation.ts`. It does nothing when the machine is not a remote host, and it never throws. It changes only the database. To get the changes into a plan file, call `syncMaterializedPlan()` after it. Never write only the shadow file.
- Before you write, read the plan again, or write only the fields that change, for example with `setPlanFieldAfterRun()` in `withPlanAutoSync()`. Do not write a plan object from before the operation, because this reverts the newer changes.

### Each Write Is Atomic

A write is one operation or one batch. The engine does all its work in one immediate transaction. An immediate transaction takes the write lock at its start, so writes of different processes run one after the other. The order in which the operations were built has no effect.

The steps in the transaction are:

1. Check for a replay (see below).
2. Run the `precondition` of the batch, if there is one. It can check state, and it can also change rows.
3. Read the base revisions of the plans and tasks. All operations of the write compare their `baseRevision` with these values, because each operation increases the stored revision.
4. Apply the operations, and add each one to the operation log.

On any failure, all changes roll back, also the changes of the precondition and of `highest_plan_id`. Nothing about the failed write is stored. The caller can correct the cause and send the same write again.

The engine can run in an open transaction of the caller. The write is then a savepoint. If it fails, only its own changes roll back. If the caller rolls back, the applied write also rolls back.

### Errors

The classes are in `src/tim/sync/errors.ts`.

| Error                    | Cause                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `SyncWriteConflictError` | The data changed after the caller read it. `reason` is `text_merge_failed`, `stale_revision`, or `deleted`. `fieldPath` names the field.   |
| `SyncWriteRejectedError` | The write is not valid: the target never existed, a dependency cycle, or a batch of which only some operations were applied before.        |
| `SyncValidationError`    | A `SyncWriteRejectedError` for an operation or a batch that does not agree with its schema, or that has the same operation UUID two times. |

In the remote mode, the host throws the same class with the same fields, but without `cause`. For a new field, change `syncWriteErrorDataSchema`, `toSyncWriteErrorData()`, and `fromSyncWriteErrorData()` in `errors.ts`. After a conflict, the copy gets the current server data before the error goes to the caller. These errors are only for the remote mode:

- `PlanServerUnavailableError`: the server was not available during all attempts of the write, which take up to 5 minutes (see [Plan writes](runner.md#plan-writes)). The copy did not change. `mayHaveBeenSaved` and the message tell if the server can have saved the change.
- `PlanServerRefusedError`: the server refused the request, for example because the token was revoked.
- An `Error` that names `tim runner refresh`: the server saved the change, but the merge into the copy failed. Do not do the change again.

The messages are for the user, so write them in normal words. The web shows a conflict as status 409. `plan_metadata_errors.ts` does this for plan metadata, and `project_settings.remote.ts` for project settings.

### Replay

Each operation has a UUID, and `sync_operation.operation_uuid` is the primary key of the operation log. A caller that does not know if a write was applied can send the same write again:

- If all operations of the write are in the log, the engine returns the recorded result, with `resolvedNumericPlanId`. It does not run the operations or the precondition.
- If only some of them are in the log, the engine rejects the write.

The log keeps operations for seven days, so a replay is only possible in this time.

The remote mode depends on this. If the answer of the server is lost, the router sends the same batch again. A replay changes no version token, so its response has only the named plans. After a write with more than one attempt, the router thus also refreshes the project.

### Plan IDs

1. A creator gets the ID from `reservePlanIds()` in `src/tim/plan_server/project.ts`. In the remote mode, the [server reserves the ID](runner.md#plan-ids-and-projects). Otherwise the function calls `reserveNextPlanId()`. The two ways increase `project.highest_plan_id` at once, so two processes or two hosts get different IDs. An error of the reservation must stop the creator. Do not use the local maximum plus one.
2. The engine keeps the requested ID. If a different plan already has this ID, the engine uses `max(MAX(plan_id), highest_plan_id) + 1`.
3. Because of step 2, a creator must report the ID from the database, not the ID that it reserved. Use `getCreatedPlanId()`, the plan that `writePlanFile()` returns, or the writes that `writeImportedPlansToDbTransactionally()` returns.

A creator gets its project from `resolveProjectForPlanWrite()` or `resolveOrCreateProjectContext()`, not from `getOrCreateProjectForIdentity()`. In the remote mode, these functions can refresh the copy. The refresh can add plans and give the location a different project, so read plans and project IDs after the call. A command that reads plans before it reserves an ID must first call `ensureProjectCopied()`, as `tim promote` and `tim import` do.

### Permitted Direct SQL

These places change plan state without an operation. Do not add more. The comment at the top of `src/tim/sync/write_router.ts` has the same list.

A direct SQL change of data that is in a plan snapshot must also change `plan.revision` or `plan.updated_at`. The version tokens of the [plan API](runner.md#plan-data) depend on these two columns. Without a new value, a remote host does not find the change.

| Code                                                                                                        | Change                                                                     | Reason                                      | On a remote host                                          |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------- | --------------------------------------------------------- |
| `setPlanBaseTracking()`, `clearPlanBaseTracking()`, and `updatePlanBaseTrackingLocalOnly()` in `db/plan.ts` | `base_commit`, `base_change_id`. The last function also sets `updated_at`. | Operations do not carry these columns.      | The two columns stay local. `updated_at` does not change. |
| `alignTaskOrderWithMaterializedFileLocalOnly()` in `plan_materialize.ts`                                    | Task order, plan revision, and a preserved `updated_at`                    | No operation moves a task.                  | Skipped                                                   |
| `removeUuidlessLegacyPlanRows()` in `commands/import/import_helpers.ts`                                     | Deletes old rows that have an empty UUID                                   | It is the precondition of the import batch. | Skipped                                                   |
| `tim sync backfill-uuids` in `commands/backfill-uuids.ts`                                                   | Missing UUIDs                                                              | An operation needs a UUID.                  | Refused                                                   |
| `refreshPlanData()` and `mergePlanWriteResponse()` in `plan_server/refresh.ts`                              | The copy of the server data on a remote host                               | The server is the authority.                | Changes the copy                                          |

On a remote host, only the last entry changes server data in the copy: the refresh, and the merge of a write response. A different local change of server data never gets to the server, and a normal refresh does not find it. To refuse a command, call `refuseOnRemoteHost()` as its first statement. To check for a remote host, use `getPlanServer(db)` with the database handle that the code writes to, and not the runner config.

The two functions of the last entry use `mergeSnapshot()`. They use direct SQL only for the name, repository ID, and origin of a project, and to remove old plan tombstones.

## Add A New Operation

Add the payload shape in `src/tim/sync/types.ts`:

- Define a `Sync...PayloadSchema` and exported type.
- Add it to `SyncOperationPayloadSchema`.
- Add the operation string to `SyncOperationTypeSchema`.
- Update `deriveTargetKey()`. Use the narrowest target type that represents the mutation: `project`, `plan`, `task`, or `project_setting`.
- If the payload carries `projectUuid`, add envelope consistency validation.

Add a constructor in `src/tim/sync/operations.ts`:

- Use `buildEnvelope()` so operation UUIDs, origin node IDs, target keys, and schema validation stay consistent.
- Generate entity UUIDs in the constructor when the operation creates entities.

Route writes through `src/tim/sync/write_router.ts`:

- Prefer `defineProjectOperationRoutes()` for plan-scoped operations that fit the existing shape.
- Use a custom `write*` wrapper only when the payload does not have the standard `(projectUuid, input)` signature.
- Commands should call router helpers, not `applyOperation()` or DB helpers directly.

Update metadata in `src/tim/sync/operation_metadata.ts`:

- Add the base-revision target to `BASE_REVISION_TARGETS`.

Check the [remote mode](#remote-mode):

- If the payload names its target plan in a field other than `planUuid`, add the field to `getNamedPlanUuids()`. Without this, an old copy can stay wrong after a write that changes nothing on the server.
- If a remote host must not send the operation, add it to `REFUSED_OPERATIONS` in `src/lib/server/runner_plan_api.ts`.

## Add A New Plan Scalar

Most new plan state is a new field on `plan.set_scalar`, not a new operation.
`structuralReviewAt` (migration v50) and `lessonsAppliedAt` are the worked
examples — follow either end to end. The touch points:

1. `PlanSchema` in `src/tim/planSchema.ts`, plus the regenerated public JSON
   schema (`schema/tim-plan-schema.json`, via `scripts/update-json-schemas.ts`).
2. Migration adding the column to `plan`, using the guarded `afterUp`
   `ALTER TABLE` pattern. A stable host identifier is nullable text without a
   foreign key, so the plan keeps its value when a host is removed and the user
   can clear the link.
3. `PlanRow`, `writePlanStateInTransaction()` (the engine uses it),
   `upsertPlanInTransaction()`, and `planWriteValues()` in `src/tim/db/plan.ts`;
   `planRowToSchemaInput` in `src/tim/plans_db.ts`; `toPlanUpsertInput()` in
   `src/tim/db/plan_sync.ts`; and plan create and scalar routing in
   `src/tim/plans.ts`. Import paths that build a `PlanRow` also need the field.
4. `EDITABLE_PLAN_FIELDS` and `diffPlanFields()` in `src/tim/plan_materialize.ts`.
   A field missing here is **silently dropped** from plan-file edits, so cover it
   with a materialize round-trip test for both a set value and null.
5. The `plan.set_scalar` field enum and `validatePlanSetScalarFieldValue()` in
   `src/tim/sync/types.ts`, the snapshot type, schema, `toPlanRow()`, and
   `loadPlanSnapshot()` in `src/tim/sync/snapshots.ts`,
   `operation_metadata.ts`, and `apply_operation.ts` / `operation_fold.ts`. The
   exhaustive `never` switch in the validator surfaces the enum sites at compile
   time — use `bun run check` as the completeness check for those, and this list
   for the rest.

**Validate operations with the same schema that plan validation uses.** For
timestamps that means `planTimestampSchema` from `src/tim/planSchema.ts`, not the
looser `SyncIsoTimestampSchema`, which also accepts a UTC offset. Every write
path for a column — the `plan.set_scalar` validator, the plan payload schema, and
the snapshot schema — must enforce the same contract. If an
operation accepts a value that plan validation later rejects, every later write
to that plan fails.

**Make a new snapshot field required.** Use `null` for an empty value. The merge
replaces the local value, so an optional field that is absent would silently
clear it. `structuralReviewAt` is optional in the snapshot for historical
reasons; do not copy that part of the example.

**Increase `PLAN_API_VERSION`** in `src/tim/plan_server/api_schema.ts` for a new
snapshot field. Remote hosts then get all their tracked plans again, with the
new field.

## Apply

The apply code lives in `src/tim/sync/apply_operation.ts` and shared plan semantics live in `src/tim/sync/operation_fold.ts`.

- Plan and task mutations should usually be implemented in `operation_fold.ts` against the adapter interface.
- Project or project-setting mutations may be implemented directly in `apply_operation.ts` when they are outside plan state.
- `operation_fold.ts` reports a problem with `applyOperationToPrecondition()` and a code. `toWriteError()` in `apply_operation.ts` changes the code into a conflict or a rejection. Add the text for a new conflict in `describeConflict()`.
- `project.upsert` is rejected when the repository ID belongs to a project with a different UUID. The UUID of a project must not change, because artifact paths, tombstones, and the operation log contain it. An operation with the UUID of the project can change its repository ID to an ID that no other project has.
- An operation on a deleted plan, task, or artifact is a conflict with the reason `deleted`. `findDeletedTarget()` finds it with the tombstones. Deletion of a plan or a task that is already deleted succeeds and changes nothing.
- A hard-deleted artifact UUID cannot be attached again. Its tombstone stays.

`DbPlanAdapter` in `src/tim/sync/db_plan_adapter.ts` reads and writes the plan rows.

- `flush()` writes each plan that the operation changed. It loads and writes all columns, so a column that operations do not carry, such as `base_commit`, keeps its value.
- `flush()` updates the rows of the plan and its tasks. It does not delete and insert them, because other tables refer to these rows with `ON DELETE CASCADE`: artifacts, PR links, and more. `db_plan_adapter.test.ts` does each operation on a plan with such rows.
- Each operation increases the revision of a changed plan or task one time.
- `onPlanDeleted()` removes the references of other plans to the deleted plan: dependencies, parent, and base plan. Add a new reference column there.
- `applyProjectSetting()` writes project settings, and `applyArtifactOperationToDb()` writes artifacts.

### Conflict Semantics

Do not treat every revision mismatch as a conflict. A plan revision advances for
changes to any field, list, or task, so the revision alone does not prove that
two operations overlap.

- `plan.set_scalar` uses last-writer-wins ordering. The order of the operation
  log is the deterministic order.
- `plan.patch_text` and `plan.update_task_text` use their `base` and `new`
  values for a three-way merge. A stale revision is allowed when the patch
  applies cleanly to the current value. Create a conflict only when the text
  changes overlap and the patch cannot apply.
  - If the exact merge fails, `mergeText()` tries the merge again without
    trailing whitespace. Plan file parsers remove trailing whitespace, so the
    base from a materialized file can differ from an older stored value only at
    the end.
  - Store new plan details without trailing whitespace. The operation
    constructors use `normalizePlanDetails()` on the new value. Do not normalize
    `base`, and do not normalize received operations during apply.
- `plan.set_parent` may proceed across an unrelated revision change when the
  current parent still matches `previousParentUuid`.
- Destructive or identity-sensitive operations, such as task removal and plan
  deletion, keep strict revision checks where the payload has no semantic
  pre-state that can prove the operation is safe.

- A project setting write compares `baseRevision` with the revision of the setting.
  A write of the value that the setting already has is not a conflict.

### Conflicts In Plan Files

`syncMaterializedPlan()` compares the plan file with its shadow file, and sends
all edits of the file in one batch. If one edit conflicts, no edit is applied.
The plan file and the shadow file do not change, and the error names the plan,
the field, and the two files. A command that syncs the file first, such as
`tim set`, stops before its own change and before it writes the file again.

The user has three options:

- Put the shadow text back at the place that conflicts, and sync again. The
  other edits are then applied, and the file gets the text of the database.
- Run `tim sync <planId> --force` to replace the plan in the database with the
  file.
- Run `tim materialize <planId>` to discard the edits of the file.

#### Conflicts At The End Of A Run

`tim agent`, `tim chat`, `tim generate`, `tim autoreview`, `tim pr fix` (for a plan),
and `tim review --autofix` save the plan file after the coding agent stops. They use
`savePlanFileAfterRun()` in `src/tim/plan_run_save.ts`. If the save fails, for a
conflict or for a different reason, no edit is applied and the command fails. The code changes are not
affected: commands that commit and push at the end of a run still do so.

When the coding agent itself fails, all of these commands except review autofix
still save the plan file. The command then fails with the error of the coding
agent, and prints the save error if there is one. Review autofix saves the file
only after a successful run. After Ctrl-C, `tim agent` does not save or copy the
file.

The workspace cleanup deletes the plan file, so tim first copies two files to
`unsaved-plans/<planId>-<timestamp>/` in the tim data directory
(`~/.local/share/tim` by default):

- `<planId>.plan.md`: the plan file with the edits.
- `<planId>.before-edits.plan.md`: the text before the edits. The difference
  between the two files is the edits that were not saved.

To apply the edits:

1. Run `tim materialize <planId>`.
2. Make the edits from the copy in the materialized file.
3. Run `tim sync <planId>`.

tim does not delete the copies automatically. A [managed machine](runner.md#delivery) is
different: the delivery check merges the copies into the plan on the server, and
deletes each copy that it saved.

## Operation Log Retention

The table `sync_operation` has one row for each applied operation. The log is for replay and for diagnosis. It is not the source of the plan data.

The web server deletes the rows that are older than seven days (`OPERATION_LOG_RETENTION_MS`) when it starts and then each hour. `startOperationLogPruner()` in `src/tim/sync/retention.ts` does this work. It finds the rows with the index on `applied_at`. Each run deletes at most 20 batches of 500 rows, each in its own transaction. When more rows are left, the next run starts after 1 second.

`sync_tombstone` rows have no age limit.

## Snapshots

`src/tim/sync/snapshots.ts` loads the full state of a project, plan, task, or project setting, and merges such a state into a database.

- `loadSnapshot()` must return a snapshot for each target key of an operation.
- `EntitySnapshotSchema` must validate the new snapshot type.
- `mergeSnapshot()` must write the snapshot to the tables, with the revisions of the snapshot.
- A reference to a plan that has a tombstone is not written. Thus a merge of a deleted plan removes the references of other plans to it.
- The merge keeps the local-only fields, which are not in a snapshot: `base_commit`, `base_change_id`, and review issues with severity `note`. All other plan values come from the snapshot. A null value in the snapshot clears the local value.
- A plan snapshot has the timestamps of the source, also `created_at` and `updated_at`. The merge does not set `updated_at` to the current time. To find the changed plans, use the UUIDs that `mergeSnapshot()` returns.
- `discoveredFromPlanId` is the numeric plan ID. The merge writes it also when the database does not have that plan yet, so the order of the merges has no effect. For the same reason, the rule for tombstones does not apply to it: `discovered_from` can refer to a plan that is deleted or absent.
- The merge of a project snapshot replaces the UUID of a local project that has the same repository ID. The local paths of the project stay. An operation cannot do this (see "Apply").
- The merge does not refresh materialized plan files. It returns the UUIDs of the plans that can have changes, so that the caller can do this.
- Deletion operations need a deleted/never-existed snapshot path.
- The [plan API](runner.md#plan-data) sends project, plan, and project setting snapshots to remote hosts. For each change of these snapshots, increase `PLAN_API_VERSION` in `src/tim/plan_server/api_schema.ts`. The server then refuses a host with a different version, and each host gets all its tracked plans again after the update.

## Tests To Add

At minimum, add focused tests in:

- `src/tim/sync/types.test.ts` for schema and target-key behavior.
- `src/tim/sync/operations.test.ts` for constructor round trips.
- `src/tim/sync/apply.test.ts` for the result of the operation and its conflicts.
- `src/tim/sync/apply_atomicity.test.ts` for rollback and replay, if the operation changes a new table.
- `src/tim/sync/snapshots.test.ts` for snapshot load and merge.
- Command tests when adding CLI or web entry points.

A failed write must leave no row behind, also not in `sync_operation`. To make a write fail after its first operations changed rows, use `failOperationAtIndex()` in `src/tim/sync/failing_write.test-helpers.ts`.

Run targeted tests first, then `bun run check` and the relevant broader test suite.
