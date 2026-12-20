import type { Database } from 'bun:sqlite';

/**
 * Makes SQLite refuse the log row of an operation, so that the write fails after the operation
 * and the operations before it changed rows. `index` counts from the next operation that this
 * connection applies.
 */
export function failOperationAtIndex(db: Database, index: number, message: string): void {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM sync_operation').get() as {
    count: number;
  };
  db.run(`
    CREATE TEMP TRIGGER fail_operation BEFORE INSERT ON main.sync_operation
    WHEN (SELECT COUNT(*) FROM main.sync_operation) >= ${count + index}
    BEGIN
      SELECT RAISE(ABORT, '${message}');
    END
  `);
}
