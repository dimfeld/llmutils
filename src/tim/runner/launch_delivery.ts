// The delivery check of a launch on a managed machine: is the repository work on origin, and does
// the server have all results? It never starts the job or the agent again. See "Delivery" in
// `docs/runner.md`. `tim runner` uses this module, so it must use relative imports only.

import { $ } from 'bun';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { hasUncommittedChanges, getUsingJj } from '../../common/git.js';
import { redactSecrets } from '../../common/redact_secrets.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { getArtifactByUuid, listArtifactsForPlan } from '../db/artifact.js';
import { listJobsForLaunch, reconcileDeadJobs } from '../db/job.js';
import { getPlanByUuid } from '../db/plan.js';
import { getProject, getProjectById } from '../db/project.js';
import { findWorkspacesByProjectId } from '../db/workspace.js';
import { isProcessAlive } from '../db/workspace_lock.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { SpawnDetachedTimProcess } from '../launch/spawn_process.js';
import {
  diffPlanFields,
  getPlanSchemaFromRow,
  readShadowPlanFile,
  resolveProjectContext,
  syncMaterializedPlan,
  type ProjectContext,
} from '../plan_materialize.js';
import { preserveUnsavedPlanEdits, getUnsavedPlansDir } from '../plan_run_save.js';
import { getPlanServer } from '../plan_server/mode.js';
import { refreshPlanData } from '../plan_server/refresh.js';
import { readPlanFile } from '../plans.js';
import type { PlanSchema } from '../planSchema.js';
import {
  listOutboxEntries,
  getOutboxContentPath,
  removeOutboxEntry,
  type ArtifactOutboxEntry,
  type ReviewOutboxEntry,
} from '../results/outbox.js';
import { listPendingResults } from '../results/pending.js';
import { sendPendingResults } from '../results/send.js';
import { isProofArtifact } from '../artifacts/proof.js';
import {
  removeArtifactFile,
  storeArtifactFile,
  getArtifactExtension,
} from '../artifacts/storage.js';
import { persistReviewIssueDisposition, type ReviewIssueDisposition } from '../commands/review.js';
import {
  TIM_LAUNCH_REQUEST_ID_ENV,
  TIM_PROJECT_REPOSITORY_ID_ENV,
} from '../session_environment.js';
import { writePlanArtifactAttach } from '../sync/write_router.js';
import {
  captureCheckoutBaseline,
  checkCheckoutPublished,
  fetchOrigin,
  hasUnpublishedCommits,
  listLocalHeads,
  type CheckoutBaseline,
  type PublicationCheckResult,
} from '../workspace/publication_check.js';
import { verifyWorkspaceStillOnRef } from '../workspace/workspace_roundtrip.js';
import {
  addConfirmedHeads,
  findRunningLaunch,
  isLaunchProcessRunning,
  isValidLaunchRequestId,
  readConfirmedHeads,
  readConfirmedReport,
  readLaunchRecord,
  removeLaunchRecord,
  writeConfirmedReport,
  writeLaunchFacts,
  type DeliveryOutcome,
  type DeliveryReport,
  type LaunchRecord,
  type LaunchWorkspace,
} from './launch_records.js';
import type {
  LaunchDeliveryReportMessage,
  LaunchDeliveryRequestMessage,
  RunnerToServerMessage,
} from './protocol.js';
import { managedSecretValues, readManagedSessionEnv } from './managed_session_env.js';

const MAX_ERROR_LENGTH = 2000;
/** These commands record a job, which is their final record. */
const JOB_COMMANDS: readonly string[] = ['generate', 'agent', 'proof'];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCheckout(directory: string): boolean {
  return fs.existsSync(path.join(directory, '.git')) || fs.existsSync(path.join(directory, '.jj'));
}

/** The checkouts of the project on this machine: the launch directory and all workspaces. */
async function listProjectCheckouts(
  db: Database,
  projectPath: string,
  repositoryIds: readonly string[] = []
): Promise<string[]> {
  const ids = new Set(repositoryIds);
  if (fs.existsSync(projectPath)) {
    ids.add((await getRepositoryIdentity({ cwd: projectPath })).repositoryId);
  }
  const paths = [projectPath];
  for (const repositoryId of ids) {
    const project = getProject(db, repositoryId);
    if (!project) continue;
    paths.push(...findWorkspacesByProjectId(db, project.id).map((row) => row.workspace_path));
  }
  return [...new Set(paths.filter(isCheckout).map((checkout) => fs.realpathSync(checkout)))];
}

/**
 * Records the facts of each managed launch before its process starts. A process without a launch
 * request ID, for example a scheduled task run, has no record.
 *
 * A launch with a record does not start again: the server sends a request again when it got no
 * answer, also after a restart of the runner.
 */
export function withLaunchRecord(
  db: Database,
  spawn: SpawnDetachedTimProcess
): SpawnDetachedTimProcess {
  return async (options) => {
    const requestId = options.envOverrides?.[TIM_LAUNCH_REQUEST_ID_ENV];
    if (!requestId || !isValidLaunchRequestId(requestId)) return spawn(options);
    if (readLaunchRecord(requestId)) {
      return { success: true, ...(options.planId == null ? {} : { planId: options.planId }) };
    }

    try {
      const repositoryId = options.envOverrides?.[TIM_PROJECT_REPOSITORY_ID_ENV];
      const checkouts = await listProjectCheckouts(
        db,
        options.cwd,
        repositoryId ? [repositoryId] : []
      );
      const baselines: CheckoutBaseline[] = [];
      for (const checkout of checkouts) {
        baselines.push(await captureCheckoutBaseline(checkout));
      }
      writeLaunchFacts({
        requestId,
        command: options.args[0],
        planId: options.planId ?? null,
        projectPath: options.cwd,
        createdAt: new Date().toISOString(),
        checkouts: baselines,
      });
      const result = await spawn(options);
      if (!result.success) removeLaunchRecord(requestId);
      return result;
    } catch (error) {
      removeLaunchRecord(requestId);
      throw error;
    }
  };
}

/** The checkouts that exist now, and those that the launch used and that must still exist. */
async function deliveryCheckouts(
  db: Database,
  record: LaunchRecord
): Promise<{ present: string[]; missing: string[] }> {
  const used = [
    ...record.facts.checkouts.map((checkout) => checkout.path),
    ...(record.workspace ? [record.workspace.workspacePath] : []),
  ];
  const missing = [...new Set(used.filter((checkout) => !isCheckout(checkout)))];
  const present = new Set(await listProjectCheckouts(db, record.facts.projectPath));
  for (const checkout of used) {
    if (isCheckout(checkout)) present.add(fs.realpathSync(checkout));
  }
  return { present: [...present], missing };
}

/*
 * Publication
 */

/**
 * Commits and pushes the branch of the launch, as its round trip does, but never with force.
 *
 * The commands get the `managedMachines.environment` variables, which can give the Git identity.
 * Only a session gets them otherwise. They do not go into the environment of the runner, and the
 * credentials of the agents are not used.
 */
async function publishLaunchBranch(workspace: LaunchWorkspace): Promise<void> {
  const { workspacePath, refName } = workspace;
  await verifyWorkspaceStillOnRef({ executionWorkspacePath: workspacePath, refName });
  const env = { ...process.env, ...(await readManagedSessionEnv()).environment };

  const run = async (...command: string[]): Promise<string> => {
    const result = await $`${command}`.cwd(workspacePath).env(env).quiet().nothrow();
    if (result.exitCode !== 0) {
      throw new Error(
        `\`${command.slice(0, 3).join(' ')}\` failed in ${workspacePath}: ${result.stderr.toString().trim()}`
      );
    }
    return result.stdout.toString();
  };
  const jjCommits = async (revset: string): Promise<string[]> =>
    (await run('jj', 'log', '-r', revset, '--no-graph', '-T', 'commit_id ++ "\n"'))
      .split('\n')
      .filter(Boolean);

  const usingJj = await getUsingJj(workspacePath);
  // Only when there are changes, so that a repeated retry makes no empty commit.
  if (await hasUncommittedChanges(workspacePath)) {
    if (usingJj) {
      await run('jj', 'commit', '-m', workspace.commitMessage);
    } else {
      await run('git', 'add', '-A');
      await run('git', 'commit', '-m', workspace.commitMessage);
    }
  }
  if (usingJj) {
    // A push refuses a commit without a description.
    for (const commit of await jjCommits('(remote_bookmarks()..@-) & description(exact:"")')) {
      await run('jj', 'describe', '-r', commit, '-m', workspace.commitMessage);
    }
    // Never an empty commit, such as the working copy after a commit.
    const bookmark = `bookmarks(exact:${JSON.stringify(refName)})`;
    const heads = await jjCommits(`heads((${bookmark}::@) ~ empty())`);
    if (heads.length === 1) {
      await run('jj', 'bookmark', 'set', refName, '--revision', heads[0]);
    }
  }
  if (!(await hasUnpublishedCommits(workspacePath, refName))) return;
  if (usingJj) {
    await run('jj', 'bookmark', 'track', refName, '--remote', 'origin');
    await run('jj', 'git', 'push', '--remote', 'origin', '--bookmark', refName);
  } else {
    await run('git', 'push', 'origin', `${refName}:${refName}`);
  }
}

async function checkPublication(db: Database, record: LaunchRecord): Promise<DeliveryOutcome> {
  const { present, missing } = await deliveryCheckouts(db, record);
  const baselines = new Map(
    record.facts.checkouts.map((baseline) => [baseline.path, baseline] as const)
  );
  const knownCommits = record.facts.checkouts.flatMap((baseline) => baseline.knownCommits);
  const knownHeads = [...readConfirmedHeads(), ...record.knownHeads];

  const check = async (checkout: string): Promise<PublicationCheckResult> => {
    try {
      await fetchOrigin(checkout);
      const baseline = baselines.get(checkout);
      return await checkCheckoutPublished(checkout, {
        baseline,
        knownHeads,
        knownCommits: baseline || knownCommits.length === 0 ? undefined : knownCommits,
      });
    } catch (error) {
      return { problem: `Could not check ${checkout}: ${messageOf(error)}`, hasNewWork: true };
    }
  };

  const results = new Map<string, PublicationCheckResult>();
  for (const checkout of present) results.set(checkout, await check(checkout));

  // Only the branch of the launch is published. A trunk chat has none.
  let publishError: string | null = null;
  const { workspace } = record;
  if (workspace && isCheckout(workspace.workspacePath)) {
    const checkout = fs.realpathSync(workspace.workspacePath);
    if (results.get(checkout)?.problem) {
      try {
        await publishLaunchBranch(workspace);
      } catch (error) {
        publishError = messageOf(error);
      }
      results.set(checkout, await check(checkout));
    }
  }

  const problems = [
    ...missing.map((checkout) => `The checkout ${checkout} of the launch does not exist.`),
    ...[...results.values()].flatMap((result) => result.problem ?? []),
  ];
  if (problems.length > 0) {
    return { status: 'failed', error: [publishError, ...problems].filter(Boolean).join('\n') };
  }
  const hasNewWork = [...results.values()].some((result) => result.hasNewWork);
  return { status: hasNewWork ? 'delivered' : 'not_required' };
}

/*
 * Results
 */

async function deliverArtifact(db: Database, entry: ArtifactOutboxEntry): Promise<void> {
  const server = getPlanServer(db);
  if (!server) throw new Error('This machine has no tim server');
  // The message of a proof artifact names its run. Equal files of other runs do not count.
  const sameName = listArtifactsForPlan(db, entry.planUuid).filter(
    (artifact) =>
      artifact.filename === entry.filename && (artifact.message ?? undefined) === entry.message
  );
  // An earlier try or the agent itself can have attached the same file. A proof run can also have
  // attached a newer document with this name.
  const attached =
    Boolean(getArtifactByUuid(db, entry.id)) ||
    sameName.some(
      (artifact) =>
        artifact.sha256 === entry.sha256 ||
        (isProofArtifact(entry.message) && artifact.createdAt > entry.queuedAt)
    );
  if (!attached) {
    const stored = await storeArtifactFile(
      getOutboxContentPath(entry.id),
      entry.projectUuid,
      entry.planUuid,
      entry.id,
      entry.filename,
      db
    );
    try {
      await server.uploadArtifact({
        projectUuid: entry.projectUuid,
        planUuid: entry.planUuid,
        uuid: entry.id,
        extension: getArtifactExtension(entry.filename),
        size: stored.size,
        sha256: stored.sha256,
        storagePath: stored.storagePath,
      });
      await writePlanArtifactAttach(db, await loadEffectiveConfig(), entry.projectUuid, {
        planUuid: entry.planUuid,
        artifactUuid: entry.id,
        filename: entry.filename,
        mimeType: entry.mimeType,
        size: stored.size,
        sha256: stored.sha256,
        message: entry.message,
      });
    } catch (error) {
      await removeArtifactFile(stored.storagePath).catch(() => undefined);
      throw error;
    }
  }
  removeOutboxEntry(entry.id);
}

async function deliverReview(db: Database, entry: ReviewOutboxEntry): Promise<void> {
  const plan = getPlanByUuid(db, entry.planUuid);
  if (!plan) throw new Error(`Plan ${entry.planUuid} was not found`);
  let disposition = entry.disposition as ReviewIssueDisposition;
  // A save replaces the list of issues. Later, this would remove issues that are newer than the
  // findings, so add them to the list.
  if (disposition.kind === 'save') {
    disposition = {
      kind: 'append',
      tasksToAppend: [],
      issuesToSave: disposition.issuesToSave,
      issuesToResolve: [],
    };
  }
  await persistReviewIssueDisposition(plan.plan_id, disposition, entry.repoRoot);
  removeOutboxEntry(entry.id);
}

async function deliverOutbox(db: Database): Promise<string[]> {
  const problems: string[] = [];
  for (const entry of listOutboxEntries()) {
    try {
      await (entry.type === 'artifact' ? deliverArtifact(db, entry) : deliverReview(db, entry));
    } catch (error) {
      const what =
        entry.type === 'artifact' ? `the artifact ${entry.filename}` : 'the review findings';
      problems.push(`Could not send ${what}: ${messageOf(error)}`);
    }
  }
  return problems;
}

/** The text of the fields of a plan file that a save writes, without IDs of new tasks. */
function comparable(plan: PlanSchema, field: keyof PlanSchema): unknown {
  if (field !== 'tasks') return plan[field] ?? null;
  return plan.tasks.map((task) => [task.title, task.description ?? '', task.done ?? false]);
}

/**
 * Saves one copy of unsaved plan edits with a three-way merge against the newest plan of the server.
 * The first save can have succeeded while its answer was lost: then the plan has the edits already.
 */
async function saveUnsavedPlanCopy(db: Database, directory: string, planId: number): Promise<void> {
  const fileText = Bun.file(path.join(directory, `${planId}.plan.md`));
  const shadowText = Bun.file(path.join(directory, `${planId}.before-edits.plan.md`));
  if (!(await shadowText.exists())) {
    throw new Error('the text before the edits is missing, so tim cannot merge the edits');
  }
  const file = await readPlanFile(fileText.name!);
  const shadow = await readShadowPlanFile(shadowText.name!);
  const planRow = file.uuid ? getPlanByUuid(db, file.uuid) : null;
  const project = planRow ? getProjectById(db, planRow.project_id) : null;
  if (!planRow || !project) throw new Error('the plan of the file was not found');

  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tim-unsaved-plan-'));
  try {
    const context: ProjectContext = await resolveProjectContext(root, {
      repositoryId: project.repository_id,
      remoteUrl: project.remote_url,
      gitRoot: root,
      isGitRepository: true,
    } as Parameters<typeof resolveProjectContext>[1]);
    const current = getPlanSchemaFromRow(planRow, context.uuidToPlanId, db);
    const edited = [...diffPlanFields(shadow, file).changedFields];
    const isSaved = edited.every((field) =>
      Bun.deepEquals(comparable(current, field), comparable(file, field))
    );
    if (isSaved) return;

    const storage = path.join(root, '.tim', 'plans');
    await fs.promises.mkdir(storage, { recursive: true });
    await Bun.write(path.join(storage, `${planId}.plan.md`), fileText);
    await Bun.write(path.join(storage, `.${planId}.plan.md.shadow`), shadowText);
    await syncMaterializedPlan(planId, root, { context, skipRematerialize: true });
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true });
  }
}

async function saveUnsavedPlans(db: Database): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(getUnsavedPlansDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const problems: string[] = [];
  for (const name of names.sort()) {
    const planId = Number(/^(\d+)-/.exec(name)?.[1]);
    const directory = path.join(getUnsavedPlansDir(), name);
    if (!planId || !fs.existsSync(path.join(directory, `${planId}.plan.md`))) continue;
    try {
      await saveUnsavedPlanCopy(db, directory, planId);
      await fs.promises.rm(directory, { recursive: true, force: true });
    } catch (error) {
      problems.push(
        `The edits of plan ${planId} are not saved: ${messageOf(error)} The copies are in ${directory}.`
      );
    }
  }
  return problems;
}

function checkFinalRecord(db: Database, record: LaunchRecord): string | null {
  const { command, requestId } = record.facts;
  if (JOB_COMMANDS.includes(command)) {
    const jobs = listJobsForLaunch(db, requestId);
    if (jobs.length === 0) return `The launch has no final job record.`;
    if (jobs.some((job) => job.status === 'running')) {
      return 'The job of the launch is still running.';
    }
  } else if (command === 'review' && !record.end) {
    return 'The review did not record its end, so its findings can be incomplete.';
  }
  return null;
}

async function checkResults(db: Database, record: LaunchRecord): Promise<DeliveryOutcome> {
  const problems: string[] = [];
  const { present } = await deliveryCheckouts(db, record);
  // A killed process leaves its edits in the plan files.
  for (const checkout of present) await preserveUnsavedPlanEdits(checkout);

  if (getPlanServer(db)) {
    try {
      await refreshPlanData(db, { cwd: record.facts.projectPath });
    } catch (error) {
      problems.push(`Could not get the plans from the server: ${messageOf(error)}`);
    }
  }
  problems.push(...(await saveUnsavedPlans(db)));
  problems.push(...(await deliverOutbox(db)));
  const finalRecord = checkFinalRecord(db, record);
  if (finalRecord) problems.push(finalRecord);

  await sendPendingResults(db);
  const pending = listPendingResults(db);
  if (pending.length > 0) {
    const reason = pending.find((entry) => entry.last_error)?.last_error;
    problems.push(
      `The server does not have ${pending.length} result(s) of this machine: ${reason ?? 'it was not available.'}`
    );
  }
  return problems.length > 0
    ? { status: 'failed', error: problems.join('\n') }
    : { status: 'delivered' };
}

/*
 * The check
 */

/** Removes secrets from an error text that the server shows, and limits its length. */
async function toSafeOutcome(outcome: DeliveryOutcome): Promise<DeliveryOutcome> {
  if (outcome.error === undefined) return outcome;
  let secrets: string[] = [];
  try {
    secrets = managedSecretValues(await readManagedSessionEnv());
  } catch {
    // The text cannot be made safe without the list of secrets.
    return { status: outcome.status, error: 'See the runner log of the machine.' };
  }
  const error = redactSecrets(outcome.error, secrets)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .slice(0, MAX_ERROR_LENGTH);
  return { status: outcome.status, error };
}

function bothOutcomes(status: DeliveryOutcome['status'], error: string): DeliveryReport {
  return { publication: { status, error }, results: { status, error } };
}

const isConfirmed = ({ status }: DeliveryOutcome): boolean =>
  status === 'delivered' || status === 'not_required';

/**
 * Checks the delivery of a launch, and tries again to deliver what is missing. A confirmed report
 * is returned without a check, because a newer launch can use the machine then.
 */
export async function checkLaunchDelivery(
  db: Database,
  requestId: string
): Promise<DeliveryReport> {
  const confirmed = readConfirmedReport(requestId);
  if (confirmed) return confirmed;
  const record = readLaunchRecord(requestId);
  if (!record) {
    return bothOutcomes(
      'failed',
      'This machine has no record of the launch, so tim cannot check its work.'
    );
  }
  if (findRunningLaunch(requestId)) {
    return bothOutcomes('pending', 'A different launch runs on this machine.');
  }
  if (isLaunchProcessRunning(record)) {
    return bothOutcomes('pending', 'The process of the launch still runs.');
  }
  // A killed process could not record the end of its job.
  reconcileDeadJobs(db, { isProcessAlive });

  const attempt = async (check: () => Promise<DeliveryOutcome>): Promise<DeliveryOutcome> => {
    try {
      return await toSafeOutcome(await check());
    } catch (error) {
      console.warn(`[runner] The delivery check of launch ${requestId} failed`, error);
      return toSafeOutcome({ status: 'failed', error: messageOf(error) });
    }
  };
  // The results come first: they save plan edits before anything changes a checkout.
  const results = await attempt(() => checkResults(db, record));
  const publication = await attempt(() => checkPublication(db, record));
  const report = { publication, results };

  if (isConfirmed(publication) && isConfirmed(results)) {
    const { present } = await deliveryCheckouts(db, record);
    for (const checkout of present) addConfirmedHeads(await listLocalHeads(checkout));
    writeConfirmedReport(requestId, report);
  }
  return report;
}

/** Answers `launch_delivery_request` on the runner host. It runs one check at a time. */
export class RunnerDeliveryHandler {
  private readonly checks = new Map<string, Promise<DeliveryReport>>();
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly options: {
      db: Database;
      /** Sends a message to the server. Returns false when the connection is not ready. */
      send: (message: RunnerToServerMessage) => boolean;
    }
  ) {}

  async handleRequest({ requestId }: LaunchDeliveryRequestMessage): Promise<void> {
    let check = this.checks.get(requestId);
    if (!check) {
      check = this.tail
        .then(() => checkLaunchDelivery(this.options.db, requestId))
        .catch((error: unknown) => {
          console.warn(`[runner] The delivery check of launch ${requestId} failed`, error);
          return bothOutcomes('failed', 'The delivery check failed. See the runner log.');
        })
        .finally(() => this.checks.delete(requestId));
      this.checks.set(requestId, check);
      this.tail = check;
    }
    const message: LaunchDeliveryReportMessage = {
      type: 'launch_delivery_report',
      requestId,
      ...(await check),
    };
    // A lost report is not a problem: the server asks again.
    this.options.send(message);
  }
}
