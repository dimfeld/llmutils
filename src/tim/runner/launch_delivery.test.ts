// The delivery check of a runner host with real Git and jj checkouts, real bare remotes, and a
// real tim server.
import { $ } from 'bun';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { createBareRepository } from '../../lib/test-utils/git_remote.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import {
  addArtifactByPlanUuid,
  keepArtifactForDelivery,
  softDeleteArtifact,
} from '../artifacts/service.js';
import { setArtifactsRootForTesting } from '../artifacts/storage.js';
import { getDefaultConfig } from '../configSchema.js';
import { listArtifactsForPlan } from '../db/artifact.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { markJobFinished, recordJobStart } from '../db/job.js';
import { getPlanByUuid } from '../db/plan.js';
import { getOrCreateProject } from '../db/project.js';
import { recordWorkspace } from '../db/workspace.js';
import { materializePlan } from '../plan_materialize.js';
import { refreshPlanData } from '../plan_server/refresh.js';
import { savePlanFileAfterRun } from '../plan_run_save.js';
import { listOutboxEntries, queueOutboxReview } from '../results/outbox.js';
import { resetLaunchRequestIdForTests } from '../session_environment.js';
import { checkLaunchDelivery, RunnerDeliveryHandler, withLaunchRecord } from './launch_delivery.js';
import { recordLaunchKnownHead, recordLaunchWorkspace } from './launch_records.js';
import { setManagedMachineMode } from './managed_machine_mode.js';
import type { RunnerToServerMessage } from './protocol.js';

const PLAN_DETAILS = 'First paragraph.\n\nSecond paragraph.';

let root: string;
let server: PlanServerFixture;
let db: Database;
let bare: string;
let projectUuid: string;
let planUuid: string;
let projectId: number;

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await $`git ${args}`.cwd(cwd).quiet().text()).trim();
const jj = async (cwd: string, ...args: string[]): Promise<string> =>
  (await $`jj ${args}`.cwd(cwd).quiet().text()).trim();

/** The branches of origin with their commits. */
const originBranches = async (): Promise<string> =>
  git(bare, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads');

async function createClone(name: string, vcs: 'git' | 'jj' = 'git'): Promise<string> {
  const directory = path.join(root, name);
  if (vcs === 'jj') {
    await $`jj git clone --colocate ${bare} ${directory}`.quiet();
  } else {
    await $`git clone ${bare} ${directory}`.quiet();
  }
  recordWorkspace(db, { projectId, workspacePath: directory, workspaceType: 'auto' });
  return directory;
}

const launchDir = (requestId: string): string =>
  path.join(root, 'data/tim/runner/launches', requestId);

/** Records the launch, as `tim runner` does before the start of its process. */
async function startLaunch(cwd: string, command = 'chat'): Promise<string> {
  const requestId = crypto.randomUUID();
  const spawn = withLaunchRecord(db, async () => ({ success: true as const }));
  await spawn({
    targetLabel: 'test',
    args: [command],
    cwd,
    envOverrides: { TIM_LAUNCH_REQUEST_ID: requestId },
  });
  // The launched process has the ID in its environment.
  resetLaunchRequestIdForTests();
  process.env.TIM_LAUNCH_REQUEST_ID = requestId;
  return requestId;
}

async function endProcess(requestId: string): Promise<void> {
  await fs.writeFile(
    path.join(launchDir(requestId), 'end.json'),
    JSON.stringify({ finishedAt: new Date().toISOString(), exitCode: 0 })
  );
}

function publishes(workspacePath: string, refName = 'work'): void {
  recordLaunchWorkspace({ workspacePath, refName, commitMessage: 'Work of the launch' });
}

async function writeFile(directory: string, name: string, content = `${name}\n`): Promise<void> {
  await fs.writeFile(path.join(directory, name), content);
}

async function rejectPushes(): Promise<() => Promise<void>> {
  const hook = path.join(bare, 'hooks/pre-receive');
  await fs.writeFile(hook, '#!/bin/sh\necho "the branch is protected" >&2\nexit 1\n', {
    mode: 0o755,
  });
  return () => fs.rm(hook);
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-delivery-')));
  vi.stubEnv('XDG_CONFIG_HOME', path.join(root, 'config'));
  vi.stubEnv('XDG_DATA_HOME', path.join(root, 'data'));
  vi.stubEnv('HOME', path.join(root, 'home'));
  vi.stubEnv('GIT_AUTHOR_NAME', 'Test');
  vi.stubEnv('GIT_AUTHOR_EMAIL', 'test@example.test');
  vi.stubEnv('GIT_COMMITTER_NAME', 'Test');
  vi.stubEnv('GIT_COMMITTER_EMAIL', 'test@example.test');
  vi.stubEnv('JJ_USER', 'Test');
  vi.stubEnv('JJ_EMAIL', 'test@example.test');
  closeDatabaseForTesting();
  db = getDatabase();
  setArtifactsRootForTesting(db, path.join(root, 'artifacts'));
  bare = await createBareRepository(root, 'project');
  setManagedMachineMode(true);

  server = new PlanServerFixture();
  setArtifactsRootForTesting(server.db, path.join(root, 'server-artifacts'));
  const seed = path.join(root, 'seed-project');
  await git(seed, 'remote', 'add', 'origin', bare);
  const { repositoryId } = await getRepositoryIdentity({ cwd: seed });
  const serverProject = server.addProject(repositoryId, 'Project');
  projectUuid = serverProject.uuid;
  projectId = getOrCreateProject(db, repositoryId, {
    origin: 'created',
    uuid: projectUuid,
  }).id;
  planUuid = await server.addPlan(serverProject, 1, { details: PLAN_DETAILS });
  server.attach(db);
});

afterEach(async () => {
  setManagedMachineMode(false);
  resetLaunchRequestIdForTests();
  closeDatabaseForTesting();
  server.db.close(false);
  server.close();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe.each(['git', 'jj'] as const)('publication of a %s checkout', (vcs) => {
  /** A checkout on the branch `work`, as the workspace setup makes it. */
  async function createWorkCheckout(): Promise<string> {
    const checkout = await createClone('workspace', vcs);
    if (vcs === 'git') {
      await git(checkout, 'checkout', '-b', 'work');
    } else {
      await jj(checkout, 'new', 'main');
      await jj(checkout, 'bookmark', 'create', 'work', '-r', '@');
    }
    return checkout;
  }

  async function commit(checkout: string, name: string): Promise<void> {
    await writeFile(checkout, name);
    if (vcs === 'git') {
      await git(checkout, 'add', '-A');
      await git(checkout, 'commit', '-m', name);
    } else {
      await jj(checkout, 'commit', '-m', name);
    }
  }

  test('a checkout without changes needs no delivery and pushes no branch', async () => {
    const checkout = await createWorkCheckout();
    const requestId = await startLaunch(checkout);
    publishes(checkout);
    const before = await originBranches();

    const report = await checkLaunchDelivery(db, requestId);
    expect(report).toEqual({
      publication: { status: 'not_required' },
      results: { status: 'delivered' },
    });
    expect(await originBranches()).toBe(before);
  });

  test('a retry commits with the Git identity of the managed environment', async () => {
    // The runner process has no identity. Only the managed sessions get one.
    for (const name of [
      'GIT_AUTHOR_NAME',
      'GIT_AUTHOR_EMAIL',
      'GIT_COMMITTER_NAME',
      'GIT_COMMITTER_EMAIL',
      'JJ_USER',
      'JJ_EMAIL',
    ]) {
      vi.stubEnv(name, undefined);
    }
    const identity = 'Managed Identity';
    const email = 'managed@example.test';
    await fs.mkdir(path.join(root, 'home/.config/tim'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'home/.config/tim/managed_session_env.json'),
      JSON.stringify({
        agent: { AGENT_CREDENTIAL: 'agent-secret-value' },
        environment: {
          GIT_AUTHOR_NAME: identity,
          GIT_AUTHOR_EMAIL: email,
          GIT_COMMITTER_NAME: identity,
          GIT_COMMITTER_EMAIL: email,
          JJ_USER: identity,
          JJ_EMAIL: email,
        },
      })
    );
    const checkout = await createWorkCheckout();
    // The process is killed, so it commits nothing.
    const requestId = await startLaunch(checkout);
    publishes(checkout);
    await writeFile(checkout, 'left.txt');

    const report = await checkLaunchDelivery(db, requestId);
    expect(report.publication).toEqual({ status: 'delivered' });
    expect(await git(bare, 'log', '-1', '--format=%an <%ae> %cn <%ce> %s', 'work')).toBe(
      `${identity} <${email}> ${identity} <${email}> Work of the launch`
    );
    expect(process.env.GIT_AUTHOR_NAME).toBeUndefined();
    expect(process.env.AGENT_CREDENTIAL).toBeUndefined();
  });

  test('a rejected push keeps the work, and a retry pushes the same commit', async () => {
    const checkout = await createWorkCheckout();
    const requestId = await startLaunch(checkout);
    publishes(checkout);
    await writeFile(checkout, 'feature.txt');
    const allow = await rejectPushes();

    const first = await checkLaunchDelivery(db, requestId);
    expect(first.publication.status).toBe('failed');
    expect(first.publication.error).toContain('the branch is protected');
    expect(first.publication.error).toContain(checkout);
    const commitId = async (): Promise<string> =>
      vcs === 'git'
        ? git(checkout, 'rev-parse', 'work')
        : jj(checkout, 'log', '-r', 'work', '--no-graph', '-T', 'commit_id');
    const committed = await commitId();
    expect((await checkLaunchDelivery(db, requestId)).publication.status).toBe('failed');
    expect(await commitId()).toBe(committed);

    await allow();
    expect((await checkLaunchDelivery(db, requestId)).publication).toEqual({
      status: 'delivered',
    });
    expect(await originBranches()).toContain(`work ${committed}`);
    expect(await git(bare, 'log', '--format=%s', 'main..work')).toBe('Work of the launch');

    // A confirmed delivery is not checked again: a later launch can use the machine.
    await writeFile(checkout, 'later.txt');
    expect((await checkLaunchDelivery(db, requestId)).publication).toEqual({
      status: 'delivered',
    });
  });

  test('a branch of origin that moved is not overwritten', async () => {
    const checkout = await createWorkCheckout();
    const requestId = await startLaunch(checkout);
    publishes(checkout);
    await commit(checkout, 'mine.txt');
    const other = path.join(root, 'other');
    await $`git clone ${bare} ${other}`.quiet();
    await git(other, 'checkout', '-b', 'work');
    await writeFile(other, 'theirs.txt');
    await git(other, 'add', '-A');
    await git(other, 'commit', '-m', 'theirs');
    await git(other, 'push', 'origin', 'work');
    const theirs = await originBranches();

    const report = await checkLaunchDelivery(db, requestId);
    expect(report.publication.status).toBe('failed');
    expect(await originBranches()).toBe(theirs);
  });

  test('a trunk chat with edits is never committed or pushed', async () => {
    const checkout = await createClone('workspace', vcs);
    const requestId = await startLaunch(checkout);
    // The chat moved to a different branch and left edits there.
    if (vcs === 'git') await git(checkout, 'checkout', '-b', 'side');
    else await jj(checkout, 'bookmark', 'create', 'side', '-r', '@');
    await writeFile(checkout, 'edit.txt');
    const before = await originBranches();

    const report = await checkLaunchDelivery(db, requestId);
    expect(report.publication.status).toBe('failed');
    expect(report.publication.error).toContain(checkout);
    expect(await originBranches()).toBe(before);
    expect(
      vcs === 'git'
        ? await git(checkout, 'status', '--porcelain')
        : await jj(checkout, 'diff', '--name-only')
    ).toContain('edit.txt');
  });

  test('changes that the setup script made do not count', async () => {
    const checkout = await createClone('workspace', vcs);
    await writeFile(checkout, 'generated-by-setup.txt');
    const requestId = await startLaunch(checkout);
    expect((await checkLaunchDelivery(db, requestId)).publication).toEqual({
      status: 'not_required',
    });
  });

  test('a delivered branch that origin deletes later does not block the next launch', async () => {
    const checkout = await createWorkCheckout();
    const first = await startLaunch(checkout);
    publishes(checkout);
    await commit(checkout, 'feature.txt');
    expect((await checkLaunchDelivery(db, first)).publication).toEqual({ status: 'delivered' });
    await git(bare, 'update-ref', '-d', 'refs/heads/work');

    const second = await startLaunch(checkout);
    expect((await checkLaunchDelivery(db, second)).publication).toEqual({
      status: 'not_required',
    });
  });
});

describe('publication of other local work', () => {
  test('a detached commit and a stash block, and a fork head does not', async () => {
    const checkout = await createClone('workspace');
    const requestId = await startLaunch(checkout);
    await git(checkout, 'checkout', '--detach');
    await writeFile(checkout, 'fork.txt');
    await git(checkout, 'add', '-A');
    await git(checkout, 'commit', '-m', 'the head of a fork');
    recordLaunchKnownHead(await git(checkout, 'rev-parse', 'HEAD'));
    await writeFile(checkout, 'stashed.txt');
    await git(checkout, 'stash', 'push', '--include-untracked');

    const stashed = await checkLaunchDelivery(db, requestId);
    expect(stashed.publication.status).toBe('failed');
    expect(stashed.publication.error).toContain('WIP');
    await git(checkout, 'stash', 'drop');
    expect((await checkLaunchDelivery(db, requestId)).publication.status).toBe('not_required');

    const next = await startLaunch(checkout);
    await git(checkout, 'commit', '--allow-empty', '-m', 'empty');
    await writeFile(checkout, 'detached.txt');
    await git(checkout, 'add', '-A');
    await git(checkout, 'commit', '-m', 'detached work');
    const report = await checkLaunchDelivery(db, next);
    expect(report.publication.status).toBe('failed');
    expect(report.publication.error).toContain('detached work');
  });

  test('a fetch failure and a removed checkout are failures', async () => {
    const checkout = await createClone('workspace');
    const requestId = await startLaunch(checkout);
    await fs.rename(bare, `${bare}.gone`);
    const offline = await checkLaunchDelivery(db, requestId);
    expect(offline.publication.status).toBe('failed');
    expect(offline.publication.error).toContain('Could not check');

    await fs.rename(`${bare}.gone`, bare);
    await fs.rm(checkout, { recursive: true });
    const removed = await checkLaunchDelivery(db, requestId);
    expect(removed.publication.error).toContain('does not exist');
  });
});

describe('results', { timeout: 60_000 }, () => {
  let checkout: string;

  beforeEach(async () => {
    checkout = await createClone('workspace');
  });

  /** Makes `db` a copy of the server with the materialized plan file. */
  async function copyPlan(): Promise<string> {
    await refreshPlanData(db, { projects: [{ projectUuid }] });
    await fs.writeFile(path.join(root, 'ignore'), '.tim/\n');
    await git(checkout, 'config', 'core.excludesFile', path.join(root, 'ignore'));
    await fs.mkdir(path.join(checkout, '.tim/plans'), { recursive: true });
    return materializePlan(1, checkout);
  }

  async function editPlan(file: string): Promise<void> {
    const text = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, text.replace('Second paragraph.', 'Second paragraph, edited.'));
  }

  const serverDetails = (): string => getPlanByUuid(server.db, planUuid)!.details!;

  test('an unknown launch is never delivered, and a running process is pending', async () => {
    const unknown = await checkLaunchDelivery(db, crypto.randomUUID());
    expect(unknown.publication.status).toBe('failed');
    expect(unknown.results.status).toBe('failed');

    const requestId = await startLaunch(checkout);
    const child = Bun.spawn(['sleep', '30'], {
      env: { ...process.env, TIM_LAUNCH_REQUEST_ID: requestId },
    });
    try {
      await fs.writeFile(
        path.join(launchDir(requestId), 'process.json'),
        JSON.stringify({ pid: child.pid })
      );
      expect((await checkLaunchDelivery(db, requestId)).results.status).toBe('pending');
      const other = await startLaunch(checkout);
      expect((await checkLaunchDelivery(db, other)).publication.error).toContain(
        'different launch'
      );
    } finally {
      child.kill();
      await child.exited;
    }
    expect((await checkLaunchDelivery(db, requestId)).results.status).toBe('delivered');
  });

  test('a repeated launch request starts no second process', async () => {
    const requestId = crypto.randomUUID();
    let starts = 0;
    let result: { success: true } | { success: false; error: string } = {
      success: false,
      error: 'no start',
    };
    const options = {
      targetLabel: 'test',
      args: ['agent'],
      cwd: checkout,
      envOverrides: { TIM_LAUNCH_REQUEST_ID: requestId },
    };
    const launch = async () => {
      // A new wrapper, as after a restart of the runner.
      const spawn = withLaunchRecord(db, async () => {
        starts += 1;
        return result;
      });
      return spawn(options);
    };
    const facts = path.join(launchDir(requestId), 'facts.json');

    // A failed start leaves no record.
    await expect(launch()).resolves.toMatchObject({ success: false });
    await expect(fs.stat(facts)).rejects.toThrow('ENOENT');
    const failing = withLaunchRecord(db, async () => {
      throw new Error('spawn failed');
    });
    await expect(failing(options)).rejects.toThrow('spawn failed');
    await expect(fs.stat(facts)).rejects.toThrow('ENOENT');

    result = { success: true };
    await expect(launch()).resolves.toMatchObject({ success: true });
    const recorded = await fs.readFile(facts, 'utf8');
    await writeFile(checkout, 'work-of-the-job.txt');
    await expect(launch()).resolves.toMatchObject({ success: true });
    expect(starts).toBe(2);
    expect(await fs.readFile(facts, 'utf8')).toBe(recorded);
  });

  test('duplicate requests are answered, and a confirmed report needs no new check', async () => {
    const requestId = await startLaunch(checkout);
    await endProcess(requestId);
    const sent: RunnerToServerMessage[] = [];
    const handler = new RunnerDeliveryHandler({ db, send: (message) => sent.push(message) > 0 });
    const request = { type: 'launch_delivery_request' as const, requestId };
    await Promise.all([handler.handleRequest(request), handler.handleRequest(request)]);

    // A later launch leaves work. The report of the earlier launch does not change.
    await writeFile(checkout, 'later.txt');
    await handler.handleRequest(request);

    expect(sent).toHaveLength(3);
    for (const message of sent) {
      expect(message).toEqual({
        type: 'launch_delivery_report',
        requestId,
        publication: { status: 'not_required' },
        results: { status: 'delivered' },
      });
    }
  });

  test('a command needs its final record, also when nothing is pending', async () => {
    const agent = await startLaunch(checkout, 'agent');
    const missing = await checkLaunchDelivery(db, agent);
    expect(missing.results).toEqual({
      status: 'failed',
      error: 'The launch has no final job record.',
    });

    // A failed command with all results delivered is complete.
    const job = recordJobStart(db, { jobType: 'agent', pid: process.pid, launchRequestId: agent });
    markJobFinished(db, job, 'failed');
    expect((await checkLaunchDelivery(db, agent)).results).toEqual({ status: 'delivered' });

    const review = await startLaunch(checkout, 'review');
    expect((await checkLaunchDelivery(db, review)).results.status).toBe('failed');
    await endProcess(review);
    expect((await checkLaunchDelivery(db, review)).results).toEqual({ status: 'delivered' });
  });

  test('the job of a killed process becomes failed and is delivered', async () => {
    const requestId = await startLaunch(checkout, 'agent');
    const dead = Bun.spawn(['true']);
    await dead.exited;
    recordJobStart(db, { jobType: 'agent', pid: dead.pid, launchRequestId: requestId });

    server.mode = 'down';
    const offline = await checkLaunchDelivery(db, requestId);
    expect(offline.results.status).toBe('failed');
    expect(offline.results.error).toContain('server');
    server.mode = 'normal';
    expect((await checkLaunchDelivery(db, requestId)).results).toEqual({ status: 'delivered' });
    expect(
      server.db.prepare('SELECT status FROM job WHERE launch_request_id = ?').all(requestId)
    ).toEqual([{ status: 'failed' }]);
  });

  test('an interrupted artifact upload is kept and sent once', async () => {
    const file = path.join(root, 'evidence.txt');
    await fs.writeFile(file, 'evidence');
    await copyPlan();
    const requestId = await startLaunch(checkout);
    server.mode = 'down';
    await expect(
      addArtifactByPlanUuid({
        db,
        planUuid,
        sourcePath: file,
        config: getDefaultConfig(),
      })
    ).rejects.toThrow();
    expect(listOutboxEntries()).toHaveLength(1);
    expect((await checkLaunchDelivery(db, requestId)).results.status).toBe('failed');
    expect(listOutboxEntries()).toHaveLength(1);

    server.mode = 'normal';
    expect((await checkLaunchDelivery(db, requestId)).results).toEqual({ status: 'delivered' });
    expect(listOutboxEntries()).toEqual([]);
    expect(listArtifactsForPlan(server.db, planUuid)).toMatchObject([
      { filename: 'evidence.txt', size: 8 },
    ]);
  });

  async function sourceFile(name: string, content: string): Promise<string> {
    const file = path.join(root, 'sources', content, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    return file;
  }

  const attach = async (name: string, content: string, message?: string): Promise<string> =>
    (
      await addArtifactByPlanUuid({
        db,
        planUuid,
        sourcePath: await sourceFile(name, content),
        message,
        config: getDefaultConfig(),
      })
    ).uuid;

  const keep = async (name: string, content: string, message?: string): Promise<void> =>
    keepArtifactForDelivery({
      db,
      planUuid,
      sourcePath: await sourceFile(name, content),
      message,
      config: getDefaultConfig(),
    });

  const serverArtifacts = (): Array<[string, string | null, number]> =>
    listArtifactsForPlan(server.db, planUuid)
      .map(({ filename, message, size }): [string, string | null, number] => [
        filename,
        message,
        size,
      ])
      .sort((a, b) => String(a).localeCompare(String(b)));

  test('equal evidence of an earlier or a deleted proof does not count as sent', async () => {
    await copyPlan();
    const requestId = await startLaunch(checkout);
    await attach('evidence.txt', 'same', 'tim-proof:first');
    await softDeleteArtifact(await attach('evidence.txt', 'same', 'tim-proof:second'), {
      db,
      config: getDefaultConfig(),
    });
    await keep('evidence.txt', 'same', 'tim-proof:second');

    expect((await checkLaunchDelivery(db, requestId)).results).toEqual({ status: 'delivered' });
    expect(serverArtifacts()).toEqual([
      ['evidence.txt', 'tim-proof:first', 4],
      ['evidence.txt', 'tim-proof:second', 4],
    ]);
    expect(listOutboxEntries()).toEqual([]);
  });

  test('an old proof document does not replace a newer one', async () => {
    await copyPlan();
    const requestId = await startLaunch(checkout);
    // Kept twice: only the newest one stays.
    await keep('report.md', 'one', 'tim-proof:run');
    await keep('report.md', 'second', 'tim-proof:run');
    expect(listOutboxEntries()).toMatchObject([{ filename: 'report.md', size: 6 }]);
    // Kept, and then a newer one was attached.
    await keep('results.json', 'old', 'tim-proof:run');
    await Bun.sleep(5);
    await attach('results.json', 'newest', 'tim-proof:run');
    // Normal artifacts with one name can be different files.
    await keep('log.txt', 'a');
    await Bun.sleep(5);
    await keep('log.txt', 'bb');
    await Bun.sleep(5);
    await attach('log.txt', 'ccc');
    expect(listOutboxEntries().map(({ queuedAt }) => queuedAt)).toEqual(
      listOutboxEntries()
        .map(({ queuedAt }) => queuedAt)
        .sort()
    );

    expect((await checkLaunchDelivery(db, requestId)).results).toEqual({ status: 'delivered' });
    expect(serverArtifacts()).toEqual([
      ['log.txt', null, 1],
      ['log.txt', null, 2],
      ['log.txt', null, 3],
      ['report.md', 'tim-proof:run', 6],
      ['results.json', 'tim-proof:run', 6],
    ]);
  });

  test('a failed plan save is retried against the newest plan', async () => {
    const planFile = await copyPlan();
    const requestId = await startLaunch(checkout);
    await editPlan(planFile);
    server.mode = 'down';
    await expect(savePlanFileAfterRun(1, checkout, { config: getDefaultConfig() })).rejects.toThrow(
      'were not saved'
    );
    await server.setText(planUuid, 'title', 'Changed on the server');
    server.mode = 'normal';

    expect((await checkLaunchDelivery(db, requestId)).results).toEqual({ status: 'delivered' });
    expect(serverDetails()).toContain('Second paragraph, edited.');
    expect(getPlanByUuid(server.db, planUuid)!.title).toBe('Changed on the server');
    expect(await fs.readdir(path.join(root, 'data/tim/unsaved-plans'))).toEqual([]);
  });

  test('a save whose answer was lost is not applied again', async () => {
    const planFile = await copyPlan();
    const requestId = await startLaunch(checkout);
    await editPlan(planFile);
    const directory = path.join(root, 'data/tim/unsaved-plans/1-lost');
    await fs.mkdir(directory, { recursive: true });
    await fs.copyFile(planFile, path.join(directory, '1.plan.md'));
    await fs.copyFile(
      path.join(path.dirname(planFile), '.1.plan.md.shadow'),
      path.join(directory, '1.before-edits.plan.md')
    );
    await savePlanFileAfterRun(1, checkout, { config: getDefaultConfig() });
    const saved = getPlanByUuid(server.db, planUuid)!.revision;

    expect((await checkLaunchDelivery(db, requestId)).results).toEqual({ status: 'delivered' });
    expect(getPlanByUuid(server.db, planUuid)!.revision).toBe(saved);
  });

  test('the edits of a killed process are saved, and a conflict keeps them', async () => {
    const planFile = await copyPlan();
    const requestId = await startLaunch(checkout);
    await editPlan(planFile);
    await server.setText(planUuid, 'details', 'First paragraph.\n\nA different second paragraph.');

    const conflict = await checkLaunchDelivery(db, requestId);
    expect(conflict.results.status).toBe('failed');
    expect(conflict.results.error).toContain('unsaved-plans');
    const [directory] = await fs.readdir(path.join(root, 'data/tim/unsaved-plans'));
    expect(
      await fs.readFile(path.join(root, 'data/tim/unsaved-plans', directory, '1.plan.md'), 'utf8')
    ).toContain('Second paragraph, edited.');

    // The user puts the server back, so the edits apply.
    await server.setText(planUuid, 'details', PLAN_DETAILS);
    expect((await checkLaunchDelivery(db, requestId)).results).toEqual({ status: 'delivered' });
    expect(serverDetails()).toContain('Second paragraph, edited.');
  });

  test('review findings that were not saved are applied', async () => {
    await copyPlan();
    const requestId = await startLaunch(checkout);
    queueOutboxReview({
      repoRoot: checkout,
      planUuid,
      disposition: {
        kind: 'save',
        issuesToSave: [{ severity: 'major', category: 'bug', content: 'Found by the review' }],
      },
    });
    server.mode = 'down';
    expect((await checkLaunchDelivery(db, requestId)).results.status).toBe('failed');
    expect(listOutboxEntries()).toHaveLength(1);
    server.mode = 'normal';
    expect((await checkLaunchDelivery(db, requestId)).results).toEqual({ status: 'delivered' });
    expect(getPlanByUuid(server.db, planUuid)!.review_issues).toContain('Found by the review');

    // The server has this newer issue when findings of an older review arrive.
    const next = await startLaunch(checkout);
    queueOutboxReview({
      repoRoot: checkout,
      planUuid,
      disposition: {
        kind: 'save',
        issuesToSave: [{ severity: 'major', category: 'bug', content: 'Found much earlier' }],
      },
    });
    expect((await checkLaunchDelivery(db, next)).results).toEqual({ status: 'delivered' });
    const issues = getPlanByUuid(server.db, planUuid)!.review_issues;
    expect(issues).toContain('Found by the review');
    expect(issues).toContain('Found much earlier');
  });
});
