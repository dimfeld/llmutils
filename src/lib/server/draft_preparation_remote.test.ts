// Draft preparation on runner hosts, for a project that has no checkout on the server. It uses a
// real database, hub, runner connections, and runner HTTP API. Only GitHub and the processes of the
// hosts are fake.

import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { constructGitHubRepositoryId } from '$common/github/pull_requests.js';
import { RunnerTestServer, waitUntil } from '#lib/test-utils/runner_connection.js';
import { clearConfigCache } from '$tim/configLoader.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { listRecentInboxItems } from '$tim/db/inbox_item.js';
import { storeRemoteJob } from '$tim/db/job.js';
import { upsertPlanInTransaction } from '$tim/db/plan.js';
import {
  getPrDraftPreparation,
  requestPrDraftPreparations,
  type PrDraftPreparationRow,
} from '$tim/db/pr_draft_preparation.js';
import { getLatestReviewRun } from '$tim/db/pr_review_guide_run.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { insertProofRun } from '$tim/db/proof_run.js';
import { createReview, insertReviewIssues } from '$tim/db/review.js';
import { toActionConfig } from '$tim/launch/action_config.js';
import type { DraftReviewResult } from '$tim/plan_server/api_schema.js';
import { RUNNER_CAPABILITIES, type ServerToRunnerMessage } from '$tim/runner/protocol.js';
import {
  addFixturePr,
  FIXTURE_OWNER,
  FIXTURE_REPO,
  fixturePrUrl,
  unresolvedThread,
} from '$tim/shepherd_bot/test_fixtures.js';

import { DraftPreparationRunner } from './draft_preparation.js';
import { clearUncertainLaunch, releaseLaunch, resetLaunchLockState } from './launch_lock.js';
import { setRemoteLaunchClient, setRunnerHub } from './session_context.js';

const github = vi.hoisted(() => ({
  submitPrReview: vi.fn(),
  fetchPullRequestCompareDiff: vi.fn(),
  findPullRequestCommentByMarker: vi.fn(),
  postPullRequestComment: vi.fn(),
}));

vi.mock('$common/github/app_auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$common/github/app_auth.js')>()),
  getGitHubAppInstallationTokenForOwner: vi.fn(async () => 'app-token'),
}));
vi.mock('$common/github/pr_reviews.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$common/github/pr_reviews.js')>()),
  submitPrReview: github.submitPrReview,
  fetchPullRequestCompareDiff: github.fetchPullRequestCompareDiff,
}));
vi.mock('$common/github/pull_requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$common/github/pull_requests.js')>()),
  findPullRequestCommentByMarker: github.findPullRequestCommentByMarker,
  postPullRequestComment: github.postPullRequestComment,
}));

type LaunchRequest = Extract<ServerToRunnerMessage, { type: 'launch_request' }>;
type Launched = LaunchRequest & { hostId: string };

const PR_URL = fixturePrUrl(1);
const HOSTS = { laptop: 'Laptop', desktop: 'Desktop' } as const;
type HostId = keyof typeof HOSTS;

describe('draft preparation on runner hosts', () => {
  let tempDir: string;
  let db: Database;
  let server: RunnerTestServer;
  let projectId: number;
  let prStatusId: number;
  let now: Date;
  let requests: Launched[];
  /** False for a host that receives a launch and does not answer. */
  let answerLaunches: boolean;
  let feedbackOnRefresh: boolean;
  const runners: DraftPreparationRunner[] = [];
  let runner: DraftPreparationRunner;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-draft-remote-test-'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_CACHE_HOME', path.join(tempDir, 'cache'));
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', undefined);
    clearConfigCache();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetLaunchLockState();
    now = new Date();
    requests = [];
    answerLaunches = true;
    feedbackOnRefresh = false;
    github.submitPrReview.mockReset().mockResolvedValue({
      id: 1,
      html_url: 'https://github.com/review/1',
      user_login: 'tim[bot]',
    });
    github.fetchPullRequestCompareDiff.mockReset().mockResolvedValue('');
    github.findPullRequestCommentByMarker.mockReset().mockResolvedValue(null);
    github.postPullRequestComment.mockReset().mockResolvedValue({ id: 2 });

    db = openDatabase(path.join(tempDir, 'tim.db'));
    projectId = getOrCreateProject(db, constructGitHubRepositoryId(FIXTURE_OWNER, FIXTURE_REPO), {
      origin: 'created',
    }).id;
    prStatusId = addFixturePr(db, 1, { draft: true });
    server = new RunnerTestServer(db, { launchTimeoutMs: 200 });
    for (const [hostId, name] of Object.entries(HOSTS)) {
      server.addHost(hostId, name);
      setProjectHostLocation(db, {
        projectId,
        hostId,
        path: `/home/${hostId}/repo`,
        state: 'ready',
      });
    }
    setPolicy('default', 'desktop');
    setRunnerHub(server.hub);
    setRemoteLaunchClient(server.client);
    runner = createRunner();
  });

  afterEach(async () => {
    for (const created of runners.splice(0)) created.stop();
    setRunnerHub(null);
    setRemoteLaunchClient(null);
    server.stop();
    resetLaunchLockState();
    db.close(false);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearConfigCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function createRunner(): DraftPreparationRunner {
    const created = new DraftPreparationRunner(db, {
      getSessionManager: () => server.manager,
      refreshPr: async () => {
        if (!feedbackOnRefresh) return;
        feedbackOnRefresh = false;
        addFixturePr(db, 1, { draft: true, reviewThreads: [unresolvedThread('t1')] });
      },
      now: () => now,
    });
    runners.push(created);
    return created;
  }

  function setPolicy(mode: 'default' | 'required', hostId: HostId): void {
    setProjectSetting(db, projectId, 'hostPolicy', { mode, hostId });
  }

  async function connect(hostId: HostId, capabilities = RUNNER_CAPABILITIES) {
    return await server.connect(
      hostId,
      (message, connection) => {
        if (message.type === 'get_action_config') {
          connection.send({
            type: 'action_config',
            requestId: message.requestId,
            ok: true,
            config: { ...toActionConfig({} as TimConfig), proofConfigured: true },
          });
        }
        if (message.type !== 'launch_request') return;
        requests.push({ ...message, hostId });
        if (answerLaunches) {
          connection.send({ type: 'launch_result', requestId: message.requestId, ok: true });
        }
      },
      capabilities
    );
  }

  function request(originHostId: HostId | null): void {
    requestPrDraftPreparations(db, {
      prStatusIds: [prStatusId],
      projectId,
      planUuid: 'plan',
      batchId: 'batch',
      agentEndedAt: now.toISOString(),
      hostId: originHostId,
    });
  }

  function preparation(): PrDraftPreparationRow {
    return getPrDraftPreparation(db, prStatusId)!;
  }

  function addPlanWithProof(): void {
    upsertPlanInTransaction(db, projectId, {
      uuid: 'plan',
      planId: 1,
      title: 'Plan',
      branch: 'feature-1',
      pullRequest: [PR_URL],
    });
    insertProofRun(db, {
      runId: 'run-1',
      planUuid: 'plan',
      projectId,
      overall: 'pass',
      result: {
        scenarios: [
          {
            id: 'AS-1',
            source: 'acceptance',
            title: 'Widget',
            checks: [{ title: 'Widget shows', state: 'pass' }],
          },
        ],
      },
      checkedCommit: null,
      baseCommit: null,
    });
  }

  /** Stores the review that the host sends with `result-write`, and returns its result message. */
  function reviewResult(error: string | null = null): DraftReviewResult {
    const review = createReview(db, {
      projectId,
      prStatusId,
      prUrl: PR_URL,
      branch: 'feature-1',
      baseBranch: 'main',
      status: error === null ? 'complete' : 'in_progress',
    });
    insertReviewIssues(db, {
      reviewId: review.id,
      issues: [{ severity: 'major', category: 'bug', content: 'Broken.' }],
    });
    return {
      launchRequestId: preparation().launch_request_id!,
      prUrl: PR_URL,
      reviewUuid: error === null ? review.uuid : null,
      reviewedSha: 'sha-1',
      baseSha: 'base',
      guide: null,
      errors: { guide: null, review: error },
    };
  }

  async function sendReview(hostId: HostId, result: DraftReviewResult): Promise<void> {
    await server.createPlanClient(hostId).sendDraftReviewResult(result);
    endSession();
  }

  function jobRecord(
    jobType: 'pr-fix' | 'proof' | 'draft-review',
    launchRequestId: string
  ): Parameters<typeof storeRemoteJob>[2] {
    return {
      uuid: `${jobType}-${launchRequestId}`,
      projectUuid: getOrCreateProject(
        db,
        constructGitHubRepositoryId(FIXTURE_OWNER, FIXTURE_REPO),
        { origin: 'created' }
      ).uuid,
      jobType,
      planId: jobType === 'proof' ? 1 : null,
      planUuid: jobType === 'proof' ? 'plan' : null,
      planTitle: null,
      prUrl: jobType === 'proof' ? null : PR_URL,
      prNumber: jobType === 'proof' ? null : 1,
      workspacePath: null,
      gitRemote: null,
      buildSha: null,
      buildTime: null,
      binaryPath: null,
      launchRequestId,
      status: 'running',
      startedAt: now.toISOString(),
      finishedAt: null,
    };
  }

  function reportJob(
    jobType: 'pr-fix' | 'proof',
    hostId: HostId,
    status: 'running' | 'completed' | 'failed',
    launchRequestId: string = preparation().launch_request_id!
  ): void {
    storeRemoteJob(db, hostId, {
      ...jobRecord(jobType, launchRequestId),
      status,
      finishedAt: status === 'running' ? null : now.toISOString(),
    });
  }

  /** The session of the step ended, which frees the reservation of its launch. */
  function endSession(): void {
    releaseLaunch(preparation().launch_request_id!);
  }

  /** Ticks until the host has the given number of launches, and lets the answer arrive. */
  async function tickToLaunch(count: number, current = runner): Promise<Launched> {
    await current.tick();
    await waitUntil(() => requests.length === count);
    return requests[count - 1];
  }

  test('runs the review, the fix, and the proof on the origin host, each one time', async () => {
    addPlanWithProof();
    await connect('laptop');
    await connect('desktop');
    request('laptop');

    const review = await tickToLaunch(1);
    expect(review).toMatchObject({
      hostId: 'laptop',
      launch: {
        kind: 'pr-action',
        prUrl: PR_URL,
        action: { type: 'draft-review', guide: false, review: true },
        target: { path: '/home/laptop/repo' },
      },
    });
    await runner.tick();
    expect(preparation()).toMatchObject({ state: 'reviewing', review_attempts: 1 });

    const result = reviewResult();
    feedbackOnRefresh = true;
    await expect(sendReview('desktop', result)).rejects.toThrow('no draft review run');
    expect(github.submitPrReview).not.toHaveBeenCalled();
    await sendReview('laptop', result);
    await sendReview('laptop', result);
    expect(github.submitPrReview).toHaveBeenCalledTimes(1);
    expect(getLatestReviewRun(db, PR_URL)).toMatchObject({
      review_status: 'posted',
      host_id: 'laptop',
    });

    await runner.tick();
    expect(preparation().state).toBe('fixing');
    const fix = await tickToLaunch(2);
    expect(fix).toMatchObject({
      hostId: 'laptop',
      launch: { action: { type: 'pr-fix', unattended: true } },
    });

    // A job of the same PR from a different launch has no effect.
    reportJob('pr-fix', 'laptop', 'failed', 'other-launch');
    await runner.tick();
    expect(preparation().state).toBe('fixing');
    reportJob('pr-fix', 'laptop', 'running');

    // A restart of the server during the run starts nothing again.
    resetLaunchLockState();
    const restarted = createRunner();
    now = new Date(now.getTime() + 60 * 60 * 1000);
    await restarted.tick();
    expect(preparation().state).toBe('fixing');
    reportJob('pr-fix', 'laptop', 'completed');
    endSession();
    await restarted.tick();
    expect(preparation().state).toBe('proving');

    // The server has no checkout, so the currency is unknown and proof runs one time.
    const proof = await tickToLaunch(3, restarted);
    expect(proof).toMatchObject({
      hostId: 'laptop',
      launch: { kind: 'plan-action', action: { type: 'draft-preparation-proof' } },
    });
    reportJob('proof', 'laptop', 'running');
    await restarted.tick();
    expect(preparation().state).toBe('proving');
    reportJob('proof', 'laptop', 'completed');
    endSession();
    await restarted.tick();
    await restarted.tick();
    expect(preparation().state).toBe('prepared');
    expect(requests).toHaveLength(3);
    expect(listRecentInboxItems(db, { projectId })).toHaveLength(1);
  });

  test('waits for an offline origin host, and starts there one time', async () => {
    await connect('desktop');
    request('laptop');
    await runner.tick();
    now = new Date(now.getTime() + 60 * 60 * 1000);
    await runner.tick();
    expect(preparation()).toMatchObject({
      state: 'requested',
      review_attempts: 0,
      wait_reason: 'Waits: Host Laptop is offline.',
    });
    expect(requests).toEqual([]);

    await connect('laptop');
    expect((await tickToLaunch(1)).hostId).toBe('laptop');
    await runner.tick();
    expect(requests).toHaveLength(1);
    expect(preparation().wait_reason).toBeNull();
  });

  test('keeps a running review through a disconnect', async () => {
    const connection = await connect('laptop');
    request('laptop');
    await tickToLaunch(1);
    await connection.close();
    resetLaunchLockState();
    now = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    await runner.tick();
    expect(preparation()).toMatchObject({
      state: 'reviewing',
      wait_reason: 'Waits: Host Laptop is offline.',
    });
    expect(requests).toHaveLength(1);
  });

  test('waits for the result of a review that ended offline long ago', async () => {
    const connection = await connect('laptop');
    request('laptop');
    await tickToLaunch(1);
    const result = reviewResult();
    await connection.close();
    endSession();
    await connect('laptop');

    // The host reports the end of the job first, with the time of that end.
    const launchRequestId = preparation().launch_request_id!;
    const finishedAt = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    storeRemoteJob(db, 'laptop', {
      ...jobRecord('draft-review', launchRequestId),
      status: 'completed',
      startedAt: finishedAt,
      finishedAt,
    });
    now = new Date();
    await runner.tick();
    expect(requests).toHaveLength(1);

    feedbackOnRefresh = true;
    await sendReview('laptop', result);
    await runner.tick();
    expect(preparation()).toMatchObject({ state: 'fixing', review_attempts: 1 });
    expect(requests.filter(({ launch }) => launch.kind === 'pr-action')).toHaveLength(1);
  });

  test('uses the new required host for the step after a policy change', async () => {
    await connect('laptop');
    await connect('desktop');
    request('laptop');
    await tickToLaunch(1);

    setPolicy('required', 'desktop');
    // The running review stays on its host.
    await runner.tick();
    expect(requests).toHaveLength(1);
    feedbackOnRefresh = true;
    await sendReview('laptop', reviewResult());
    await runner.tick();
    expect((await tickToLaunch(2)).hostId).toBe('desktop');
  });

  test('tries a review without a result one more time, and then fails', async () => {
    await connect('laptop');
    request('laptop');
    await tickToLaunch(1);
    await sendReview('laptop', reviewResult('The model stopped.'));
    await tickToLaunch(2);
    expect(preparation()).toMatchObject({ state: 'reviewing', review_attempts: 2 });
    await sendReview('laptop', reviewResult('The model stopped again.'));
    await runner.tick();
    expect(preparation()).toMatchObject({ state: 'failed', error: 'The model stopped again.' });
    expect(requests).toHaveLength(2);
    expect(github.submitPrReview).not.toHaveBeenCalled();
  });

  test('starts an unknown launch again only after the user cleared it', async () => {
    answerLaunches = false;
    const connection = await connect('laptop');
    request('laptop');
    // The host does not answer, so the launch times out.
    await runner.tick();
    await connection.close();
    const requestId = preparation().launch_request_id!;
    await runner.tick();
    expect(preparation().state).toBe('reviewing');

    answerLaunches = true;
    await connect('laptop');
    await runner.tick();
    expect(requests).toHaveLength(1);

    clearUncertainLaunch(db, requestId);
    await tickToLaunch(2);
    expect(preparation()).toMatchObject({ state: 'reviewing', review_attempts: 1 });
  });

  test('asks for an update of a runner that cannot run a draft review', async () => {
    await connect(
      'laptop',
      RUNNER_CAPABILITIES.filter((capability) => capability !== 'draft-review')
    );
    request('laptop');
    await runner.tick();
    expect(preparation()).toMatchObject({
      state: 'requested',
      wait_reason: 'Waits: Update tim on host Laptop.',
    });
    expect(requests).toEqual([]);
  });
});
