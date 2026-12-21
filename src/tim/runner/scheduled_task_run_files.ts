// The files of a scheduled task run on a runner host. `tim runner` and the process of the run
// (`tim scheduled-task agent-run`) exchange data only through these files.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as z from 'zod/v4';

/** The files in the directory of a run. */
export const RUN_FILES = {
  /** The launch spec from the server. */
  spec: 'spec.json',
  /** The time when the runner started the run, so that the limits also apply after a restart. */
  startedAt: 'started-at',
  /** The process ID of the run. The process updates the time of this file as its heartbeat. */
  pid: 'pid',
  /** How the agent ended. The process of the run writes it. */
  output: 'output.json',
  /** The message for the server. The runner keeps it until the server confirms it. */
  result: 'result.json',
} as const;

export const scheduledTaskRunOutcomeSchema = z.discriminatedUnion('ok', [
  /** `output` has the form of the result file. The server checks it. */
  z.object({ ok: z.literal(true), output: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
    /** The agent itself said that it failed. */
    reportedFailure: z.boolean().optional(),
  }),
]);

export type ScheduledTaskRunOutcome = z.infer<typeof scheduledTaskRunOutcomeSchema>;

/** Write the complete file or nothing, because another process reads it at any time. */
export function writeFileAtomically(filePath: string, text: string): void {
  const temporaryPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.tmp`
  );
  fs.writeFileSync(temporaryPath, text, { mode: 0o600 });
  fs.renameSync(temporaryPath, filePath);
}

/** Null when the file does not exist. */
export function readFileIfExists(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}
