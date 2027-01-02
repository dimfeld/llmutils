/**
 * Plan actions on a managed machine from the request to their results, with the fake provider, a
 * fake machine and executor, and real preparation steps, `tim runner`, and `tim` commands.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { waitUntil } from '#lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { listArtifactsForPlan } from '$tim/db/artifact.js';
import { listJobsForLaunch, listJobsForPlan } from '$tim/db/job.js';
import {
  getManagedLaunch,
  getManagedMachine,
  listManagedMachines,
  updateManagedLaunch,
  type ManagedPlanAction,
} from '$tim/db/managed_machine.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getProjectById } from '$tim/db/project.js';
import { readLatestProofRun } from '$tim/db/proof_run.js';
import { writePlanCreate, writePlanSetScalar } from '$tim/sync/write_router.js';

import { resetLaunchLockState } from '../launch_lock.js';
import { launchStandardAction } from '../plan_launch.js';
import { setManagedLaunchService, setRunnerHub, setSessionManager } from '../session_context.js';
import { getManagedPlanLaunchStatus } from './managed_launch_service.js';
import { writeExecutable } from './managed_guest.test-helpers.js';
import { getManagedOverview } from '../managed_status.js';
import {
  createManagedServiceFixture,
  listGuestPids,
  type ManagedServiceFixture,
} from './managed_service_fixture.test-helpers.js';

const FAKE_CLAUDE = path.resolve('src/lib/test-utils/remote_execution/fake_claude.ts');
/** It does not start while the file `hold` exists. */
const CLAUDE_COMMAND = `sh -c 'while [ "$1" != --version ] && [ -e "$TIM_FAKE_DIR/hold" ]; do sleep 0.1; done; exec bun ${FAKE_CLAUDE} "$@"' claude`;
const SERVER_CONFIG = { nodeId: 'server-node' } as TimConfig;

/** The steps of the fake executor. */
const BEHAVIOR = `
import * as fs from 'node:fs';

export default async function ({ prompt, say, run }) {
  if (prompt.startsWith('You are generating a tim implementation plan')) {
    const planFile = prompt.match(/The plan file is at (\\S+\\.plan\\.md)\\./)[1];
    fs.appendFileSync(planFile, '\\n## Implementation Guide\\n\\nWrite feature.txt.\\n');
  } else if (prompt.includes('# Multi-Agent Orchestration Instructions')) {
    say('Writing the feature.');
    fs.writeFileSync('feature.txt', 'The feature.\\n');
    run(['tim', 'mark-complete', '1']);
  } else if (prompt.startsWith('# Proof Generation Task')) {
    const results = prompt.match(/write (\\S+results\\.json)/)[1];
    const directory = results.slice(0, results.lastIndexOf('/'));
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(directory + '/evidence.txt', 'The feature file exists.');
    fs.writeFileSync(results, JSON.stringify({ scenarios: [{ id: 'ADD-1', source: 'added',
      title: 'Feature file', expected: 'The file exists.',
      checks: [{ title: 'The file exists', state: 'pass', evidence: ['evidence.txt'] }] }] }));
  }
}
`;

let fixture: ManagedServiceFixture;
let planUuid: string;

vi.mock('../init.js', () => ({
  getServerContext: async () => ({ db: fixture.guest.db, config: fixture.config }),
}));

const plan = () => getPlanByUuid(fixture.guest.db, planUuid)!;

/** `tim generate` does not mark a plan as planned, and `agent` needs this. */
async function markPlanned(): Promise<void> {
  const { db, projectId } = fixture.guest;
  await writePlanSetScalar(db, SERVER_CONFIG, getProjectById(db, projectId)!.uuid, {
    planUuid,
    field: 'plan_generated_at',
    value: new Date().toISOString(),
  });
}
const status = (requestId: string) => getManagedPlanLaunchStatus(fixture.guest.db, requestId)!;

/** The output of the `tim` processes on the machine, for a failed test. */
async function guestLogs(): Promise<string> {
  const files = await Array.fromAsync(
    new Bun.Glob('**/*.{log,jsonl}').scan({
      cwd: fixture.guest.directory,
      absolute: true,
      dot: true,
    })
  );
  const texts = await Promise.all(files.map((file) => fs.readFile(file, 'utf8').catch(() => '')));
  return files.map((file, index) => `--- ${file}\n${texts[index].slice(-6000)}`).join('\n');
}

async function start(action: ManagedPlanAction): Promise<string> {
  const result = await launchStandardAction(action, planUuid, { managed: { provider: 'sprites' } });
  if (result.status !== 'queued') throw new Error(JSON.stringify(result));
  return result.requestId;
}

async function waitForState(requestId: string, state: string): Promise<void> {
  for (let i = 0; i < 900 && status(requestId).state !== state; i++) {
    await fixture.service.tick();
    if (state !== 'failed' && status(requestId).state === 'failed') break;
    await Bun.sleep(100);
  }
  if (status(requestId).state !== state) {
    throw new Error(
      `Expected ${state}: ${JSON.stringify(status(requestId))}\n${await guestLogs()}`
    );
  }
}

/** Runs an action until its exit, and checks its session and job. */
async function run(action: ManagedPlanAction): Promise<string> {
  const { db } = fixture.guest;
  // The executor waits, because a session of a very short process is not relayed.
  const hold = path.join(fixture.guest.fakeDir, 'hold');
  await fs.writeFile(hold, '');
  const requestId = await start(action);
  await waitForState(requestId, 'running');
  await waitUntil(() => status(requestId).sessionId !== null, 30_000);
  await fs.rm(hold);
  await waitForState(requestId, 'completed');
  const jobs = listJobsForLaunch(db, requestId);
  const { host_id: hostId } = getManagedMachine(db, getManagedLaunch(db, requestId)!.machine_id!)!;
  // `tim review` records no job, so its launch ends with its process.
  expect(jobs, await guestLogs()).toMatchObject(
    action === 'review'
      ? []
      : [{ job_type: action, plan_uuid: planUuid, host_id: hostId, status: 'completed' }]
  );
  expect(status(requestId)).toMatchObject({
    action,
    planUuid,
    jobUuid: jobs[0]?.uuid ?? null,
    sessionId: expect.stringMatching(new RegExp(`^${hostId}:`)),
    // A check can confirm the delivery and release the machine before this.
    machinePhase: expect.stringMatching(/^(finishing|idle)$/),
    lastError: null,
  });
  const session = fixture.server.manager.getStoredSession(status(requestId).sessionId!)!;
  expect(session.sessionInfo).toMatchObject({ launchRequestId: requestId, planUuid });

  // The process can still send its results after the end of its job.
  for (let i = 0; i < 300; i++) {
    const pids = await listGuestPids(fixture.guest, `TIM_LAUNCH_REQUEST_ID=${requestId}`);
    if (pids.length === 0) break;
    await Bun.sleep(100);
  }
  return requestId;
}

/** The branches of origin. */
const originBranches = async (): Promise<string[]> =>
  (
    await $`git for-each-ref ${'--format=%(refname:short)'} refs/heads`
      .cwd(path.join(fixture.guest.directory, 'remotes/owner/repo.git'))
      .text()
  )
    .split('\n')
    .filter(Boolean);

/** Waits for the confirmed delivery of a completed launch, which releases its machine. */
async function waitForRelease(requestId: string): Promise<void> {
  const confirmed = (): boolean =>
    ['delivered', 'not_required'].includes(status(requestId).deliveryStatus);
  for (let i = 0; i < 600 && !confirmed(); i++) {
    await fixture.service.tick();
    await Bun.sleep(200);
  }
  if (!confirmed()) {
    throw new Error(`Not delivered: ${JSON.stringify(status(requestId))}\n${await guestLogs()}`);
  }
  await waitUntil(() => status(requestId).machinePhase === 'idle', 10_000);
}

describe.skipIf(process.platform !== 'linux')('managed plan actions', { timeout: 300_000 }, () => {
  beforeEach(async () => {
    resetLaunchLockState();
    fixture = await createManagedServiceFixture({
      claude: CLAUDE_COMMAND,
      environment: {
        GIT_AUTHOR_NAME: 'Test Author',
        GIT_AUTHOR_EMAIL: 'test@example.test',
        GIT_COMMITTER_NAME: 'Test Author',
        GIT_COMMITTER_EMAIL: 'test@example.test',
        TIM_NOTIFY_SUPPRESS: '1',
      },
    });
    const { guest, server, origin, service } = fixture;
    vi.stubEnv('XDG_CONFIG_HOME', path.join(guest.directory, 'server/config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(guest.directory, 'server/data'));
    guest.sprites.defaultEnv!.TIM_FAKE_DIR = guest.fakeDir;
    await fs.writeFile(path.join(guest.fakeDir, 'behavior.ts'), BEHAVIOR);
    await origin.push({
      '.gitignore': '.tim/plans/\n.tim/tmp/\n',
      '.tim/config/tim.yml': 'proofGeneration:\n  instructions: Check the feature file.\n',
    });
    setRunnerHub(server.hub);
    setSessionManager(server.manager);
    setManagedLaunchService(service);

    planUuid = crypto.randomUUID();
    await writePlanCreate(guest.db, SERVER_CONFIG, {
      projectUuid: getProjectById(guest.db, guest.projectId)!.uuid,
      planUuid,
      numericPlanId: 1,
      title: 'Feature',
      details: 'Add the feature.',
      tasks: [],
    });
  });

  afterEach(async () => {
    setRunnerHub(null);
    setSessionManager(null);
    setManagedLaunchService(null);
    await fixture.stop();
    resetLaunchLockState();
  });

  test('generate, agent, review, and proof give their results to the server', async () => {
    const { db } = fixture.guest;
    const generate = await run('generate');
    expect(plan().details).toContain('## Implementation Guide');
    await waitForRelease(generate);
    await markPlanned();

    const agent = await run('agent');
    expect(plan().status).toBe('needs_review');
    const branch = plan().branch!;
    expect(
      await $`git show ${`${branch}:feature.txt`}`
        .cwd(path.join(fixture.guest.directory, 'remotes/owner/repo.git'))
        .text()
    ).toBe('The feature.\n');
    await waitForRelease(agent);
    expect(status(agent)).toMatchObject({
      publication: { status: 'delivered' },
      results: { status: 'delivered' },
    });

    const branches = await originBranches();
    const review = await run('review');
    await waitUntil(
      () => JSON.stringify(plan().review_issues).includes('The fake review found this.'),
      10_000
    );
    await waitForRelease(review);
    expect(status(review)).toMatchObject({
      publication: { status: 'not_required' },
      results: { status: 'delivered' },
    });
    expect(await originBranches()).toEqual(branches);

    const proof = await run('proof');
    await waitUntil(() => readLatestProofRun(db, planUuid) !== null, 10_000);
    expect(readLatestProofRun(db, planUuid)).toMatchObject({
      run: { result: { scenarios: [{ id: 'ADD-1' }] } },
    });
    await waitUntil(
      () =>
        listArtifactsForPlan(db, planUuid).some(({ filename }) =>
          filename.endsWith('evidence.txt')
        ),
      10_000
    );
    await waitForRelease(proof);
    expect(status(proof)).toMatchObject({
      publication: { status: 'not_required' },
      results: { status: 'delivered' },
    });
    // One new machine did all the work.
    expect(listManagedMachines(db)).toHaveLength(2);
  });

  test('AS-9: a rejected push is not normal sleep, and a retry delivers without a new run', async () => {
    const { db, directory } = fixture.guest;
    const origin = path.join(directory, 'remotes/owner/repo.git');
    const hook = path.join(origin, 'hooks/pre-receive');
    await waitForRelease(await run('generate'));
    await markPlanned();
    await writeExecutable(hook, '#!/bin/sh\necho "push is not permitted" >&2\nexit 1\n');
    const overview = () =>
      getManagedOverview({
        db,
        config: fixture.config,
        service: fixture.service,
        isOnline: (hostId) => fixture.server.hub.isOnline(hostId),
      }).machines.at(-1)!;

    const hold = path.join(fixture.guest.fakeDir, 'hold');
    await fs.writeFile(hold, '');
    const requestId = await start('agent');
    await waitForState(requestId, 'running');
    await waitUntil(() => status(requestId).sessionId !== null, 30_000);
    await fs.rm(hold);
    await waitForState(requestId, 'completed');
    for (let i = 0; i < 600 && status(requestId).deliveryStatus === 'pending'; i++) {
      await fixture.service.tick();
      await Bun.sleep(200);
    }
    expect(status(requestId), await guestLogs()).toMatchObject({
      deliveryStatus: 'failed',
      publication: { status: 'failed' },
    });
    expect(overview()).toMatchObject({
      situation: 'delivery_failed',
      severity: 'error',
      latestLaunch: { canRetryDelivery: true },
    });
    const jobs = listJobsForLaunch(db, requestId).map((job) => job.uuid);
    expect(jobs).toHaveLength(1);

    await fs.rm(hook);
    fixture.service.retryDelivery(requestId);
    await waitForRelease(requestId);
    expect(status(requestId)).toMatchObject({
      publication: { status: 'delivered' },
      results: { status: 'delivered' },
    });
    expect(await originBranches()).toContain(plan().branch!);
    expect(listJobsForLaunch(db, requestId).map((job) => job.uuid)).toEqual(jobs);
    expect(listManagedMachines(db)).toHaveLength(2);

    // After the confirmed delivery, sleep is normal.
    fixture.clock.offset += 6 * 60_000;
    for (let i = 0; i < 300 && overview().phase !== 'hibernated'; i++) {
      await fixture.service.tick();
      await Bun.sleep(100);
    }
    expect(overview()).toMatchObject({ situation: 'asleep', severity: 'normal', advice: null });
  });

  test('a base branch that is not on origin starts nothing and removes the machine', async () => {
    const { db } = fixture.guest;
    db.prepare("UPDATE plan SET base_branch = 'not-pushed', simple = 1 WHERE uuid = ?").run(
      planUuid
    );
    const before = plan();
    const requestId = await start('agent');
    await waitForState(requestId, 'failed');
    expect(status(requestId).lastError).toContain(
      'The base branch "not-pushed" is not on origin. Push it'
    );
    await waitUntil(() => status(requestId).machinePhase === 'destroyed', 30_000);
    expect(listJobsForPlan(db, planUuid, 'agent', '')).toEqual([]);
    expect(plan()).toEqual(before);
    expect(updateManagedLaunch(db, requestId, {}).delivery_status).toBe('not_required');
  });
});
