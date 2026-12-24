// The files of a launch on a managed machine. `tim runner` writes the facts before the start, and
// the launched `tim` process writes what it learns. The delivery check reads them after the launch.
// See "Delivery" in `docs/runner.md`. This module must use relative imports only.

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as z from 'zod/v4';

import { getTimDataDir } from '../../common/config_paths.js';
import { isProcessAlive } from '../db/workspace_lock.js';
import { consumeLaunchRequestId, TIM_LAUNCH_REQUEST_ID_ENV } from '../session_environment.js';
import type { CheckoutBaseline } from '../workspace/publication_check.js';
import { readFileIfExists, writeFileAtomically } from './scheduled_task_run_files.js';

/** It must be one path component. */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** Old heads stop to matter: their branches get the newer ones. */
const MAX_CONFIRMED_HEADS = 2000;

const FILES = {
  facts: 'facts.json',
  process: 'process.json',
  workspace: 'workspace.json',
  knownHeads: 'known-heads.json',
  end: 'end.json',
  report: 'report.json',
} as const;

export interface LaunchFacts {
  requestId: string;
  /** The `tim` subcommand, for example `agent` or `chat`. */
  command: string;
  planId: number | null;
  projectPath: string;
  createdAt: string;
  /** The checkouts of the project before the start. */
  checkouts: CheckoutBaseline[];
}

/** The branch that the launch publishes, when it has one. */
export interface LaunchWorkspace {
  workspacePath: string;
  refName: string;
  commitMessage: string;
}

const deliveryOutcomeSchema = z.object({
  status: z.enum(['pending', 'delivered', 'failed', 'not_required']),
  error: z.string().optional(),
});
export type DeliveryOutcome = z.infer<typeof deliveryOutcomeSchema>;

const deliveryReportSchema = z.object({
  publication: deliveryOutcomeSchema,
  results: deliveryOutcomeSchema,
});
export type DeliveryReport = z.infer<typeof deliveryReportSchema>;

function runnerDataDir(): string {
  return path.join(getTimDataDir(), 'runner');
}

function launchesDir(): string {
  return path.join(runnerDataDir(), 'launches');
}

export function isValidLaunchRequestId(requestId: string): boolean {
  return REQUEST_ID_PATTERN.test(requestId);
}

function launchDir(requestId: string): string {
  if (!isValidLaunchRequestId(requestId)) {
    throw new Error(`Invalid launch request ID: ${requestId}`);
  }
  return path.join(launchesDir(), requestId);
}

function readJson<T>(filePath: string): T | null {
  const text = readFileIfExists(filePath);
  return text === null ? null : (JSON.parse(text) as T);
}

function writeJson(filePath: string, value: unknown): void {
  writeFileAtomically(filePath, JSON.stringify(value));
}

export function writeLaunchFacts(facts: LaunchFacts): void {
  const directory = launchDir(facts.requestId);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeJson(path.join(directory, FILES.facts), facts);
}

/** Removes the record of a launch that did not start. */
export function removeLaunchRecord(requestId: string): void {
  fs.rmSync(launchDir(requestId), { recursive: true, force: true });
}

export interface LaunchRecord {
  facts: LaunchFacts;
  pid: number | null;
  workspace: LaunchWorkspace | null;
  /** Commits that the launch got from origin in a different way than a branch. */
  knownHeads: string[];
  /** Null when the process did not record its end, for example after SIGKILL. */
  end: { finishedAt: string; exitCode: number } | null;
}

/** Null when this machine has no record of the launch. */
export function readLaunchRecord(requestId: string): LaunchRecord | null {
  if (!isValidLaunchRequestId(requestId)) return null;
  const directory = launchDir(requestId);
  const facts = readJson<LaunchFacts>(path.join(directory, FILES.facts));
  if (!facts) return null;
  return {
    facts,
    pid: readJson<{ pid: number }>(path.join(directory, FILES.process))?.pid ?? null,
    workspace: readJson<LaunchWorkspace>(path.join(directory, FILES.workspace)),
    knownHeads: readJson<string[]>(path.join(directory, FILES.knownHeads)) ?? [],
    end: readJson<LaunchRecord['end']>(path.join(directory, FILES.end)),
  };
}

/**
 * Whether the process of a launch runs. The process ID can belong to a different process later, so
 * on Linux the environment of the process must also name the launch.
 */
export function isLaunchProcessRunning(record: LaunchRecord): boolean {
  if (record.end || record.pid === null || !isProcessAlive(record.pid)) return false;
  let environment: string;
  try {
    environment = fs.readFileSync(`/proc/${record.pid}/environ`, 'utf8');
  } catch {
    return true;
  }
  return environment.split('\0').includes(`${TIM_LAUNCH_REQUEST_ID_ENV}=${record.facts.requestId}`);
}

/** The ID of a different launch whose process runs, or null. */
export function findRunningLaunch(exceptRequestId: string): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(launchesDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  for (const name of names) {
    if (name === exceptRequestId) continue;
    const record = readLaunchRecord(name);
    if (record && isLaunchProcessRunning(record)) return name;
  }
  return null;
}

/** The directory of the launch of this process, when it has a record. */
function ownLaunchDir(): string | null {
  const requestId = consumeLaunchRequestId();
  if (!requestId || !isValidLaunchRequestId(requestId)) return null;
  const directory = launchDir(requestId);
  return fs.existsSync(path.join(directory, FILES.facts)) ? directory : null;
}

/**
 * Called at the start of a `tim` process. On a managed machine, it records the process ID, and
 * later the end of the process. SIGKILL leaves no end record.
 */
export function recordLaunchProcessStart(): void {
  const directory = ownLaunchDir();
  if (!directory) return;
  writeJson(path.join(directory, FILES.process), { pid: process.pid });
  process.once('exit', (exitCode) => {
    writeJson(path.join(directory, FILES.end), {
      finishedAt: new Date().toISOString(),
      exitCode,
    });
  });
}

/** Records the branch that the launch of this process publishes. */
export function recordLaunchWorkspace(workspace: LaunchWorkspace): void {
  const directory = ownLaunchDir();
  if (directory) writeJson(path.join(directory, FILES.workspace), workspace);
}

/** Records a commit that origin has, for example the head of a pull request from a fork. */
export function recordLaunchKnownHead(commit: string): void {
  const directory = ownLaunchDir();
  if (!directory) return;
  const file = path.join(directory, FILES.knownHeads);
  writeJson(file, [...(readJson<string[]>(file) ?? []), commit]);
}

/** The report of a launch whose delivery is confirmed. It does not change after that. */
export function readConfirmedReport(requestId: string): DeliveryReport | null {
  if (!isValidLaunchRequestId(requestId)) return null;
  const report = readJson<unknown>(path.join(launchDir(requestId), FILES.report));
  return report === null ? null : deliveryReportSchema.parse(report);
}

export function writeConfirmedReport(requestId: string, report: DeliveryReport): void {
  writeJson(path.join(launchDir(requestId), FILES.report), report);
}

/**
 * The heads that an earlier delivery confirmed. A branch can later be merged with a squash and
 * deleted on origin, and this must not block a machine that is used again.
 */
export function readConfirmedHeads(): string[] {
  return readJson<string[]>(path.join(runnerDataDir(), 'confirmed-heads.json')) ?? [];
}

export function addConfirmedHeads(heads: readonly string[]): void {
  const all = [...new Set([...readConfirmedHeads(), ...heads])].slice(-MAX_CONFIRMED_HEADS);
  writeJson(path.join(runnerDataDir(), 'confirmed-heads.json'), all);
}
