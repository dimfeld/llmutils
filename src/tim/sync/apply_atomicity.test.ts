import { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { getArtifactByUuid } from '../db/artifact.js';
import { runMigrations } from '../db/migrations.js';
import { getPlanByUuid, getPlanTagsByUuid, getPlanTasksByUuid } from '../db/plan.js';
import { getOrCreateProject, getProjectByUuid } from '../db/project.js';
import { applyBatch, applyOperation } from './apply.js';
import { SyncValidationError, SyncWriteConflictError, SyncWriteRejectedError } from './errors.js';
import { failOperationAtIndex } from './failing_write.test-helpers.js';
import {
  addPlanTagOperation,
  addPlanTaskOperation,
  buildArtifactAttachOperation,
  buildArtifactHardDeleteOperation,
  createPlanOperation,
  deletePlanOperation,
  markPlanTaskDoneOperation,
  promotePlanTaskOperation,
  removePlanTaskOperation,
  setPlanParentOperation,
  setPlanScalarOperation,
} from './operations.js';
import { createBatchEnvelope, type SyncOperationEnvelope } from './types.js';

const PROJECT_UUID = '11111111-1111-4111-8111-111111111111';
const PLAN_UUID = '22222222-2222-4222-8222-222222222222';
const NEW_PLAN_UUID = '33333333-3333-4333-8333-333333333333';
const UNKNOWN_UUID = '44444444-4444-4444-8444-444444444444';
const TASK_UUID = '55555555-5555-4555-8555-555555555555';
const ARTIFACT_UUID = '66666666-6666-4666-8666-666666666666';
const OPTIONS = { originNodeId: 'node' };

let db: Database;

beforeEach(async () => {
  db = new Database(':memory:');
  runMigrations(db);
  getOrCreateProject(db, 'github.com__example__repo', {
    origin: 'created',
    uuid: PROJECT_UUID,
    highestPlanId: 1,
  });
  applyOperation(db, await createPlan(PLAN_UUID, 1));
});

function createPlan(planUuid: string, numericPlanId: number): Promise<SyncOperationEnvelope> {
  return createPlanOperation(
    {
      projectUuid: PROJECT_UUID,
      planUuid,
      numericPlanId,
      title: `Plan ${numericPlanId}`,
      tasks: planUuid === PLAN_UUID ? [{ taskUuid: TASK_UUID, title: 'Task one' }] : [],
    },
    OPTIONS
  );
}

function addTag(tag: string, planUuid = PLAN_UUID): Promise<SyncOperationEnvelope> {
  return addPlanTagOperation(PROJECT_UUID, { planUuid, tag }, OPTIONS);
}

function setStatus(value: string): Promise<SyncOperationEnvelope> {
  return setPlanScalarOperation(
    PROJECT_UUID,
    { planUuid: PLAN_UUID, field: 'status', value },
    OPTIONS
  );
}

function deletePlan(baseRevision?: number): Promise<SyncOperationEnvelope> {
  return deletePlanOperation(PROJECT_UUID, { planUuid: PLAN_UUID, baseRevision }, OPTIONS);
}

function attachArtifact(): Promise<SyncOperationEnvelope> {
  return buildArtifactAttachOperation(
    {
      projectUuid: PROJECT_UUID,
      planUuid: PLAN_UUID,
      artifactUuid: ARTIFACT_UUID,
      filename: 'log.txt',
      mimeType: 'text/plain',
      size: 3,
      sha256: 'hash',
    },
    OPTIONS
  );
}

function hardDeleteArtifact(): Promise<SyncOperationEnvelope> {
  return buildArtifactHardDeleteOperation(
    { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
    OPTIONS
  );
}

async function writeArtifactFile(): Promise<string> {
  const { storagePath } = getArtifactByUuid(db, ARTIFACT_UUID)!;
  await fs.mkdir(path.dirname(storagePath), { recursive: true });
  await fs.writeFile(storagePath, 'log');
  return storagePath;
}

function batchOf(...operations: SyncOperationEnvelope[]) {
  return createBatchEnvelope({ originNodeId: 'node', operations });
}

function tags(): string[] {
  return getPlanTagsByUuid(db, PLAN_UUID).map((row) => row.tag);
}

/** Runs a write that must fail, and expects that no byte of the database changes. */
function expectFailureWithoutChange(write: () => unknown): unknown {
  const before = db.serialize();
  let error: unknown;
  try {
    write();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect(db.serialize().equals(before)).toBe(true);
  return error;
}

describe('a failed batch changes nothing', () => {
  // These operations change the plan tables, the tombstones, the log, and highest_plan_id.
  async function validOperations(): Promise<SyncOperationEnvelope[]> {
    return [
      await createPlan(NEW_PLAN_UUID, 50),
      await setStatus('in_progress'),
      await removePlanTaskOperation(
        PROJECT_UUID,
        { planUuid: PLAN_UUID, taskUuid: TASK_UUID },
        OPTIONS
      ),
    ];
  }

  function renameProject(): void {
    db.run("UPDATE project SET remote_label = 'from the precondition'");
  }

  test('the operations of the failure tests change each kind of table when they apply', async () => {
    applyBatch(db, batchOf(...(await validOperations())), { precondition: renameProject });

    expect(getProjectByUuid(db, PROJECT_UUID)).toMatchObject({
      highest_plan_id: 50,
      remote_label: 'from the precondition',
    });
    expect(getPlanByUuid(db, NEW_PLAN_UUID)).not.toBeNull();
    expect(getPlanTasksByUuid(db, PLAN_UUID)).toEqual([]);
    expect(db.prepare('SELECT entity_key FROM sync_tombstone').all()).toEqual([
      { entity_key: `task:${TASK_UUID}` },
    ]);
  });

  test('when an operation is rejected', async () => {
    const batch = batchOf(...(await validOperations()), await addTag('x', UNKNOWN_UUID));

    const error = expectFailureWithoutChange(() =>
      applyBatch(db, batch, { precondition: renameProject })
    );
    expect(error).toBeInstanceOf(SyncWriteRejectedError);
    expect(error).toMatchObject({ message: `Unknown plan ${UNKNOWN_UUID}` });
  });

  test('when an operation conflicts', async () => {
    const batch = batchOf(...(await validOperations()), await deletePlan(0));

    const error = expectFailureWithoutChange(() =>
      applyBatch(db, batch, { precondition: renameProject })
    );
    expect(error).toBeInstanceOf(SyncWriteConflictError);
    expect(error).toMatchObject({ reason: 'stale_revision' });
  });

  test('when SQLite refuses a row', async () => {
    const batch = batchOf(...(await validOperations()));
    failOperationAtIndex(db, 2, 'disk problem');

    const error = expectFailureWithoutChange(() =>
      applyBatch(db, batch, { precondition: renameProject })
    );
    expect(error).toMatchObject({ message: 'disk problem' });
  });

  test('when the precondition throws', async () => {
    const batch = batchOf(...(await validOperations()));

    const error = expectFailureWithoutChange(() =>
      applyBatch(db, batch, {
        precondition: () => {
          renameProject();
          throw new Error('the plan is not ready');
        },
      })
    );
    expect(error).toMatchObject({ message: 'the plan is not ready' });
  });

  test('and the same batch can apply after the cause is corrected', async () => {
    const batch = batchOf(await setStatus('in_progress'), await addTag('x', NEW_PLAN_UUID));
    expectFailureWithoutChange(() => applyBatch(db, batch));

    applyOperation(db, await createPlan(NEW_PLAN_UUID, 2));
    applyBatch(db, batch);

    expect(getPlanByUuid(db, PLAN_UUID)?.status).toBe('in_progress');
    expect(getPlanTagsByUuid(db, NEW_PLAN_UUID).map((row) => row.tag)).toEqual(['x']);
  });
});

describe('strict revision checks', () => {
  test.each([
    ['plan.delete', /^Plan 1 changed after it was read, so it was not deleted/],
    ['plan.remove_task', /^Task "Task one" of plan 1 changed after it was read/],
    ['plan.promote_task', /^Plan 1 changed after it was read, so its task was not promoted/],
    ['plan.set_parent', /^The parent of plan 1 changed after it was read/],
  ])('a stale %s is a conflict', async (type, message) => {
    applyOperation(db, await createPlan(NEW_PLAN_UUID, 2));
    applyOperation(db, await setStatus('in_progress'));
    applyOperation(
      db,
      await markPlanTaskDoneOperation(
        PROJECT_UUID,
        { planUuid: PLAN_UUID, taskUuid: TASK_UUID, done: true },
        OPTIONS
      )
    );
    const task = { taskUuid: TASK_UUID, baseRevision: 1 };
    const operations: Record<string, () => Promise<SyncOperationEnvelope>> = {
      'plan.delete': () => deletePlan(1),
      'plan.remove_task': () =>
        removePlanTaskOperation(PROJECT_UUID, { planUuid: PLAN_UUID, ...task }, OPTIONS),
      'plan.promote_task': () =>
        promotePlanTaskOperation(
          PROJECT_UUID,
          {
            sourcePlanUuid: PLAN_UUID,
            ...task,
            newPlanUuid: UNKNOWN_UUID,
            numericPlanId: 3,
            title: 'Promoted',
            description: '',
            tags: [],
            dependencies: [],
          },
          OPTIONS
        ),
      'plan.set_parent': () =>
        setPlanParentOperation(
          PROJECT_UUID,
          {
            planUuid: PLAN_UUID,
            newParentUuid: NEW_PLAN_UUID,
            previousParentUuid: UNKNOWN_UUID,
            baseRevision: 1,
          },
          OPTIONS
        ),
    };
    const operation = await operations[type]();

    const error = expectFailureWithoutChange(() => applyOperation(db, operation));
    expect(error).toBeInstanceOf(SyncWriteConflictError);
    expect(error).toMatchObject({
      reason: 'stale_revision',
      operationType: type,
      message: expect.stringMatching(message),
    });
  });

  test('the revisions are read after the precondition', async () => {
    const batch = batchOf(await deletePlan(1));

    const error = expectFailureWithoutChange(() =>
      applyBatch(db, batch, {
        precondition: () => {
          db.run('UPDATE plan SET revision = 2');
        },
      })
    );
    expect(error).toBeInstanceOf(SyncWriteConflictError);
  });

  test('operations before it in the same batch do not make a delete stale', async () => {
    applyBatch(db, batchOf(await setStatus('cancelled'), await addTag('x'), await deletePlan(1)));
    expect(getPlanByUuid(db, PLAN_UUID)).toBeNull();
  });
});

describe('a deleted target and an unknown target', () => {
  test('an edit of a deleted task is a conflict', async () => {
    const markDone = (): Promise<SyncOperationEnvelope> =>
      markPlanTaskDoneOperation(
        PROJECT_UUID,
        { planUuid: PLAN_UUID, taskUuid: TASK_UUID, done: true },
        OPTIONS
      );
    applyOperation(
      db,
      await removePlanTaskOperation(
        PROJECT_UUID,
        { planUuid: PLAN_UUID, taskUuid: TASK_UUID },
        OPTIONS
      )
    );

    const operation = await markDone();
    const error = expectFailureWithoutChange(() => applyOperation(db, operation));
    expect(error).toBeInstanceOf(SyncWriteConflictError);
    expect(error).toMatchObject({
      reason: 'deleted',
      message: `The task ${TASK_UUID} was deleted, so this change was not applied.`,
    });
  });

  test('a dependency on a deleted plan is a conflict', async () => {
    applyOperation(db, await createPlan(NEW_PLAN_UUID, 2));
    applyOperation(db, await deletePlan());
    const operation = await setPlanParentOperation(
      PROJECT_UUID,
      { planUuid: NEW_PLAN_UUID, newParentUuid: PLAN_UUID },
      OPTIONS
    );

    const error = expectFailureWithoutChange(() => applyOperation(db, operation));
    expect(error).toBeInstanceOf(SyncWriteConflictError);
    expect(error).toMatchObject({ reason: 'deleted' });
  });

  test('a task that never existed is rejected', async () => {
    const operation = await markPlanTaskDoneOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, taskUuid: UNKNOWN_UUID, done: true },
      OPTIONS
    );

    const error = expectFailureWithoutChange(() => applyOperation(db, operation));
    expect(error).toBeInstanceOf(SyncWriteRejectedError);
  });
});

describe('replay', () => {
  test('a batch that was applied returns its result and runs nothing', async () => {
    const batch = batchOf(await createPlan(NEW_PLAN_UUID, 1), await addTag('x'));
    const first = applyBatch(db, batch);
    // Plan 1 exists, so the new plan got another ID.
    expect(first.results.map((result) => result.resolvedNumericPlanId)).toEqual([2, undefined]);
    const before = db.serialize();
    const precondition = vi.fn();

    expect(applyBatch(db, batch, { precondition })).toEqual(first);

    expect(precondition).not.toHaveBeenCalled();
    expect(db.serialize().equals(before)).toBe(true);
  });

  test('a replay does not undo a later change', async () => {
    const operation = await setStatus('in_progress');
    applyOperation(db, operation);
    applyOperation(db, await setStatus('done'));

    applyOperation(db, operation);

    expect(getPlanByUuid(db, PLAN_UUID)?.status).toBe('done');
  });

  test('a batch with applied and new operations is rejected', async () => {
    const applied = await addTag('applied');
    applyOperation(db, applied);
    const batch = batchOf(await addTag('new'), applied);

    const error = expectFailureWithoutChange(() => applyBatch(db, batch));
    expect(error).toBeInstanceOf(SyncWriteRejectedError);
    expect(error).toMatchObject({
      message: expect.stringMatching(/^Only 1 of the 2 operations.*Nothing was applied\.$/),
    });
    expect(tags()).toEqual(['applied']);
  });

  test('a batch that has an operation UUID twice is rejected', async () => {
    const operation = await addTag('one');
    const batch = {
      ...batchOf(operation),
      operations: [operation, { ...(await addTag('two')), operationUuid: operation.operationUuid }],
    };

    const error = expectFailureWithoutChange(() => applyBatch(db, batch));
    expect(error).toBeInstanceOf(SyncValidationError);
  });

  test('a repeated artifact attach after a hard delete does not bring the artifact back', async () => {
    const attach = await attachArtifact();
    applyOperation(db, attach);
    const storagePath = await writeArtifactFile();
    applyOperation(db, await hardDeleteArtifact());
    await vi.waitFor(async () => {
      await expect(fs.stat(storagePath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    applyOperation(db, attach);
    expect(getArtifactByUuid(db, ARTIFACT_UUID)).toBeUndefined();
    await expect(fs.stat(storagePath)).rejects.toMatchObject({ code: 'ENOENT' });

    // A new operation with the same artifact UUID is not a replay. The tombstone refuses it.
    const newAttach = await attachArtifact();
    const error = expectFailureWithoutChange(() => applyOperation(db, newAttach));
    expect(error).toBeInstanceOf(SyncWriteConflictError);
    expect(error).toMatchObject({ reason: 'deleted' });
  });
});

describe('order of writes', () => {
  test('two batches that were prepared in one order apply in the other order', async () => {
    const first = batchOf(await setStatus('in_progress'), await addTag('first'));
    const second = batchOf(await setStatus('done'), await addTag('second'));

    applyBatch(db, second);
    applyBatch(db, first);

    expect(tags()).toEqual(['first', 'second']);
    expect(getPlanByUuid(db, PLAN_UUID)?.status).toBe('in_progress');
  });
});

describe('in the transaction of the caller', () => {
  test('a rollback of the caller removes the batch, and the batch can apply again', async () => {
    const batch = batchOf(await createPlan(NEW_PLAN_UUID, 50), await addTag('x'));

    expectFailureWithoutChange(() =>
      db
        .transaction(() => {
          applyBatch(db, batch);
          throw new Error('the caller stops');
        })
        .immediate()
    );

    expect(applyBatch(db, batch).results[0].resolvedNumericPlanId).toBe(50);
    expect(tags()).toEqual(['x']);
  });

  test('a failed batch keeps the other changes of the caller', async () => {
    const good = await addTag('good');
    const bad = batchOf(await addTag('bad'), await addTag('x', UNKNOWN_UUID));

    db.transaction(() => {
      applyOperation(db, good);
      expect(() => applyBatch(db, bad)).toThrow(SyncWriteRejectedError);
    }).immediate();

    expect(tags()).toEqual(['good']);
  });

  test('an artifact file stays when the hard delete is rolled back', async () => {
    applyOperation(db, await attachArtifact());
    const storagePath = await writeArtifactFile();

    const batch = batchOf(await hardDeleteArtifact(), await addTag('x', UNKNOWN_UUID));
    expectFailureWithoutChange(() => applyBatch(db, batch));
    await new Promise((resolve) => setTimeout(resolve, 10));

    await expect(fs.readFile(storagePath, 'utf8')).resolves.toBe('log');
    expect(getArtifactByUuid(db, ARTIFACT_UUID)).toBeDefined();
  });
});

test('the log rows of a batch have its batch ID and the order of its operations', async () => {
  const batch = batchOf(
    await addPlanTaskOperation(PROJECT_UUID, { planUuid: PLAN_UUID, title: 'New' }, OPTIONS),
    await addTag('x')
  );
  applyBatch(db, batch);

  expect(
    db
      .prepare(
        'SELECT operation_uuid, operation_type FROM sync_operation WHERE batch_id = ? ORDER BY rowid'
      )
      .all(batch.batchId)
  ).toEqual(
    batch.operations.map((operation) => ({
      operation_uuid: operation.operationUuid,
      operation_type: operation.op.type,
    }))
  );
});
