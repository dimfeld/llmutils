// The work of a plan on a runner host, with a real server, runner process, and `tim` processes.
// See `RemoteExecutionFixture` for the real and the fake boundaries.

import { $ } from 'bun';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { launchAction, type ActionLaunchResult } from '#lib/server/action_launch.js';
import { DraftPreparationRunner } from '#lib/server/draft_preparation.js';
import { RemoteExecutionFixture, type TestHost } from '#lib/test-utils/remote_execution/fixture.js';
import { waitUntil } from '#lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { listJobsForPlan } from '$tim/db/job.js';
import { upsertPrStatus } from '$tim/db/pr_status.js';
import { REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY } from '$common/github/review_guide_comment_setting.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { listActivePrDraftPreparations } from '$tim/db/pr_draft_preparation.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { readLatestProofRun } from '$tim/db/proof_run.js';
import { getLatestReviewRun } from '$tim/db/pr_review_guide_run.js';
import { DRAFT_PREPARATION_SETTING_KEY } from '$tim/draft_preparation/settings.js';
import type { PlanAction } from '$tim/launch/action_spec.js';
import { writePlanCreate, writePlanSetScalar } from '$tim/sync/write_router.js';

// The main flow runs by default. The other cases run with SLOW_TESTS=true.
const slowTest = test.skipIf(!process.env.SLOW_TESTS);

/** The steps of the fake executor. */
const BEHAVIOR = `
import * as fs from 'node:fs';

export default async function ({ prompt, say, run, gate }) {
  if (prompt.startsWith('You are generating a tim implementation plan')) {
    const planFile = prompt.match(/The plan file is at (\\S+\\.plan\\.md)\\./)[1];
    fs.appendFileSync(planFile, '\\n## Research\\n\\nNone.\\n\\n## Implementation Guide\\n\\nWrite feature.txt.\\n');
  } else if (prompt.includes('# Multi-Agent Orchestration Instructions')) {
    say('Delegating the feature.');
    run(['tim', 'subagent', 'implementer', '1', '-x', 'claude-code', '--input', 'FAKE-ASSIGNMENT']);
    await gate('agent');
    say('Completing the plan.');
    await gate('complete');
    run(['tim', 'mark-complete', '1']);
  } else if (prompt.startsWith('# Proof Generation Task')) {
    const results = prompt.match(/write (\\S+results\\.json)/)[1];
    fs.mkdirSync(results.slice(0, results.lastIndexOf('/')), { recursive: true });
    fs.writeFileSync(results, JSON.stringify({ scenarios: [{ id: 'ADD-1', source: 'added',
      title: 'Feature file', expected: 'The file exists.',
      checks: [{ title: 'The file exists', state: 'pass' }] }] }));
  } else if (prompt.includes('review-guide comment') || prompt.includes('pr-review-guide-comment')) {
    const output = prompt.match(/\\x60([^\\x60]+pr-review-guide-comment-1\\.md)\\x60/)[1];
    fs.writeFileSync(output, '## Review guide\\n\\nRead feature.txt.\\n');
  } else if (prompt.includes('gh pr create')) {
    run(['gh', 'pr', 'create', '--draft', '--head', '1-feature']);
  } else if (prompt.includes('FAKE-ASSIGNMENT')) {
    fs.writeFileSync('feature.txt', 'The feature.\\n');
    say('Wrote feature.txt.');
  }
}
`;

const PROJECT_CONFIG = `
proofGeneration:
  instructions: Check the feature file.
smallTasks:
  executor: claude-code
reviewGuideComments:
  executor: claude-code
prCreation:
  draft: true
  autoCreatePr: always
`;

const SERVER_CONFIG = { nodeId: 'server-node' } as TimConfig;

const PR_URL = 'https://github.com/acme/app/pull/1';

const github = vi.hoisted(() => ({
  submitPrReview: vi.fn(),
  postPullRequestComment: vi.fn(),
}));

vi.mock('$common/github/app_auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$common/github/app_auth.js')>()),
  getGitHubAppInstallationTokenForOwner: vi.fn(async () => 'app-token'),
}));
vi.mock('$common/github/pr_reviews.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$common/github/pr_reviews.js')>()),
  submitPrReview: github.submitPrReview,
  fetchPullRequestCompareDiff: vi.fn(async () => ''),
}));
vi.mock('$common/github/pull_requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$common/github/pull_requests.js')>()),
  findPullRequestCommentByMarker: vi.fn(async () => null),
  postPullRequestComment: github.postPullRequestComment,
}));

// The server has no network: GitHub gives the pull request that the agent run created.
vi.mock('$common/github/pr_status_service.js', async (importOriginal) => {
  const { upsertPrStatus } = await import('$tim/db/pr_status.js');
  return {
    ...(await importOriginal<typeof import('$common/github/pr_status_service.js')>()),
    refreshPrStatus: vi.fn(async (db: Database, prUrl: string) =>
      upsertPrStatus(db, {
        prUrl,
        owner: 'acme',
        repo: 'app',
        prNumber: 1,
        title: 'Feature',
        state: 'open',
        draft: true,
        headBranch: '1-feature',
        baseBranch: 'main',
        lastFetchedAt: new Date().toISOString(),
      })
    ),
  };
});

describe('remote execution with real runner and CLI processes', () => {
  let fixture: RemoteExecutionFixture;
  let planUuid: string;

  beforeEach(async () => {
    github.submitPrReview.mockReset().mockResolvedValue({
      id: 1,
      html_url: 'https://github.com/review/1',
      user_login: 'tim[bot]',
    });
    github.postPullRequestComment.mockReset().mockResolvedValue({ id: 2 });
    fixture = new RemoteExecutionFixture();
  });

  afterEach(async () => {
    await fixture.tearDown();
  });

  async function setUp(...hostIds: string[]): Promise<void> {
    await fixture.setUp(hostIds, BEHAVIOR, PROJECT_CONFIG);
    setProjectSetting(fixture.db, fixture.project.id, DRAFT_PREPARATION_SETTING_KEY, {
      enabled: true,
    });
    planUuid = crypto.randomUUID();
    await writePlanCreate(fixture.db, SERVER_CONFIG, {
      projectUuid: fixture.project.uuid,
      planUuid,
      numericPlanId: 1,
      title: 'Feature',
      details: 'Add the feature.',
      tasks: [],
    });
    for (const host of fixture.hosts) await host.startRunner();
  }

  async function launch(type: PlanAction['type'], hostId?: string): Promise<ActionLaunchResult> {
    return await launchAction({
      db: fixture.db,
      commandName: type,
      projectId: fixture.project.id,
      hostId,
      targets: () => ({ planUuids: [planUuid] }),
      buildSpec: (identity) => ({
        ...identity,
        kind: 'plan-action',
        planId: 1,
        planUuid,
        action: { type } as PlanAction,
      }),
    });
  }

  /** Launches again while the session of the last step sends results and closes. */
  async function launchWhenFree(type: PlanAction['type']): Promise<ActionLaunchResult> {
    let result = await launch(type);
    for (let i = 0; i < 600 && result.status === 'already_running'; i++) {
      await Bun.sleep(100);
      result = await launch(type);
    }
    return result;
  }

  /** Waits for the server to have the end of the job of a launch. Returns its status. */
  async function jobEnd(host: TestHost, jobType: string): Promise<string> {
    const find = () =>
      listJobsForPlan(fixture.db, planUuid, jobType, '').find(
        (job) => job.host_id === host.hostId && job.status !== 'running'
      );
    try {
      await waitUntil(() => find() !== undefined, 45_000);
    } catch {
      throw new Error(`No end of the ${jobType} job.\n${await host.logs()}`);
    }
    return find()!.status;
  }

  function plan() {
    return getPlanByUuid(fixture.db, planUuid)!;
  }

  /** `tim generate` does not mark a plan as planned, and `agent` needs this. */
  async function markPlanned(): Promise<void> {
    await writePlanSetScalar(fixture.db, SERVER_CONFIG, fixture.project.uuid, {
      planUuid,
      field: 'plan_generated_at',
      value: new Date().toISOString(),
    });
  }

  async function originFile(branch: string, file: string): Promise<string> {
    return await $`git show ${`${branch}:${file}`}`.cwd(fixture.origin).text();
  }

  /** Gives the host the GitHub data of the pull request, which it would get with its own token. */
  async function cachePullRequestOnHost(host: TestHost): Promise<void> {
    const sha = async (ref: string): Promise<string> =>
      (await $`git rev-parse ${ref}`.cwd(fixture.origin).text()).trim();
    const [file] = await Array.fromAsync(
      new Bun.Glob('**/tim.db').scan({ cwd: host.home, absolute: true, dot: true })
    );
    const db = openDatabase(file);
    upsertPrStatus(db, {
      prUrl: PR_URL,
      owner: 'acme',
      repo: 'app',
      prNumber: 1,
      title: 'Feature',
      state: 'open',
      draft: true,
      headBranch: '1-feature',
      headSha: await sha('1-feature'),
      baseBranch: 'main',
      baseSha: await sha('main'),
      lastFetchedAt: new Date().toISOString(),
    });
    db.close(false);
  }

  /** Plans and implements the plan on the host. */
  async function runAgent(host: TestHost): Promise<void> {
    expect(await launch('generate')).toMatchObject({ status: 'started' });
    expect(await jobEnd(host, 'generate')).toBe('completed');
    await markPlanned();
    expect(await launchWhenFree('agent')).toMatchObject({ status: 'started' });
    expect(await jobEnd(host, 'agent'), await host.logs()).toBe('completed');
  }

  test('generate, agent, PR, draft request, review, and proof on a runner-only project', async () => {
    await setUp('laptop');
    const host = fixture.hosts[0];

    expect(await launch('generate')).toMatchObject({ status: 'started', hostId: 'laptop' });
    expect(await jobEnd(host, 'generate')).toBe('completed');
    expect(plan().details).toContain('## Implementation Guide');
    await markPlanned();

    await host.hold('agent');
    expect(await launchWhenFree('agent')).toMatchObject({ status: 'started' });
    for (let i = 0; i < 600 && !(await host.hasReached('agent')); i++) await Bun.sleep(100);
    // The server has the progress while the agent process runs.
    expect(await host.hasReached('agent'), await host.logs()).toBe(true);
    await waitUntil(() => plan().status === 'in_progress', 10_000);
    expect(listJobsForPlan(fixture.db, planUuid, 'agent', '')).toMatchObject([
      { status: 'running', host_id: 'laptop' },
    ]);
    // The running work blocks a second launch.
    expect(await launch('agent')).toMatchObject({ status: 'already_running' });

    await host.release('agent');
    expect(await jobEnd(host, 'agent'), await host.logs()).toBe('completed');
    await waitUntil(() => ['done', 'needs_review'].includes(plan().status), 10_000);
    expect(await originFile(plan().branch!, 'feature.txt')).toBe('The feature.\n');

    expect(await launchWhenFree('review')).toMatchObject({ status: 'started' });
    await waitUntil(
      () => JSON.stringify(plan().review_issues).includes('The fake review found this.'),
      45_000
    );

    // The agent run created the pull request and requested its draft preparation.
    expect(plan().pull_request).toContain(PR_URL);
    expect(listActivePrDraftPreparations(fixture.db), await host.logs()).toMatchObject([
      { pr_url: PR_URL, plan_uuid: planUuid, host_id: 'laptop', state: 'requested' },
    ]);

    expect(await launchWhenFree('proof')).toMatchObject({ status: 'started' });
    await waitUntil(() => readLatestProofRun(fixture.db, planUuid) !== null, 45_000);
    expect(readLatestProofRun(fixture.db, planUuid)).toMatchObject({
      run: { result: { scenarios: [{ id: 'ADD-1' }] } },
    });
  }, 180_000);

  slowTest(
    'a draft preparation reviews on the runner, and the server posts one time',
    async () => {
      await setUp('laptop');
      const host = fixture.hosts[0];
      await runAgent(host);
      expect(listActivePrDraftPreparations(fixture.db)).toHaveLength(1);
      setProjectSetting(fixture.db, fixture.project.id, REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY, {
        enabled: true,
        postReview: true,
      });
      await cachePullRequestOnHost(host);
      const runner = new DraftPreparationRunner(fixture.db, {
        getSessionManager: () => fixture.server.manager,
      });

      for (let i = 0; i < 600 && github.submitPrReview.mock.calls.length === 0; i++) {
        await runner.tick();
        await Bun.sleep(100);
      }
      expect(github.submitPrReview, await host.logs()).toHaveBeenCalledTimes(1);
      await waitUntil(() => github.postPullRequestComment.mock.calls.length === 1, 20_000);
      expect(github.postPullRequestComment.mock.calls[0][3]).toContain('Read feature.txt.');
      expect(getLatestReviewRun(fixture.db, PR_URL)).toMatchObject({
        host_id: 'laptop',
        review_status: 'posted',
        guide_status: 'posted',
      });
      runner.stop();
    },
    180_000
  );

  /** Launches an agent that waits before `tim mark-complete`, until the test releases it. */
  async function startHeldAgent(host: TestHost): Promise<void> {
    await host.hold('agent');
    expect(await launch('agent', host.hostId)).toMatchObject({ status: 'started' });
    await reached(host, 'agent');
  }

  async function reached(host: TestHost, step: string): Promise<void> {
    for (let i = 0; i < 600 && !(await host.hasReached(step)); i++) await Bun.sleep(100);
    expect(await host.hasReached(step), await host.logs()).toBe(true);
  }

  /** How often the executor of a host started the work of the plan. */
  async function orchestratorRuns(host: TestHost): Promise<number> {
    return (await host.executorLog()).filter(({ prompt }) =>
      prompt?.includes('# Multi-Agent Orchestration Instructions')
    ).length;
  }

  /** The text of the session history of the server, for the sessions of a host. */
  function sessionHistory(hostId: string): string {
    return JSON.stringify(
      fixture.server.manager
        .getSessionSnapshot()
        .sessions.filter((session) => session.hostId === hostId)
        .map((session) => session.messages)
    );
  }

  slowTest(
    'a second host gets the published branch with the same commit',
    async () => {
      await setUp('laptop', 'desktop');
      const [laptop, desktop] = fixture.hosts;
      await runAgent(laptop);
      const published = (
        await $`git rev-parse ${plan().branch!}`.cwd(fixture.origin).text()
      ).trim();

      let result = await launch('review', 'desktop');
      for (let i = 0; i < 100 && result.status === 'already_running'; i++) {
        await Bun.sleep(100);
        result = await launch('review', 'desktop');
      }
      expect(result).toMatchObject({ status: 'started', hostId: 'desktop' });
      await waitUntil(
        () => JSON.stringify(plan().review_issues).includes('The fake review found this.'),
        45_000
      );
      const [review] = (await desktop.executorLog()).filter(({ prompt }) => prompt !== undefined);
      expect(review.head).toBe(published);
    },
    180_000
  );

  slowTest(
    'a failed push keeps the changes on the host and gives a clear error',
    async () => {
      await setUp('laptop');
      const host = fixture.hosts[0];
      await fs.writeFile(
        path.join(fixture.origin, 'hooks', 'pre-receive'),
        '#!/bin/sh\necho "The origin refuses this push." >&2\nexit 1\n',
        { mode: 0o755 }
      );

      expect(await launch('agent')).toMatchObject({ status: 'started' });
      expect(await jobEnd(host, 'agent'), await host.logs()).toBe('failed');

      expect(await host.logs()).toContain('The origin refuses this push.');
      await expect(originFile('1-feature', 'feature.txt')).rejects.toThrow();
      const [workspace] = await fs.readdir(path.join(host.home, 'workspaces'));
      const kept = await $`git log --all --format=%H -- feature.txt`
        .cwd(path.join(host.home, 'workspaces', workspace))
        .text();
      expect(kept.trim()).not.toBe('');
    },
    180_000
  );

  slowTest(
    'AS-8: a relay interruption keeps one process, ordered history, and one result',
    async () => {
      await setUp('laptop');
      const host = fixture.hosts[0];
      await startHeldAgent(host);
      await waitUntil(() => sessionHistory('laptop').includes('Delegating the feature.'), 10_000);

      await host.hold('complete');

      host.proxy.cut('websocket');
      await waitUntil(() => !fixture.server.hub.isOnline('laptop'), 10_000);
      expect(await launch('agent')).toMatchObject({ status: 'already_running' });
      // The agent continues and writes output while the relay is down.
      await host.release('agent');
      await reached(host, 'complete');
      expect(sessionHistory('laptop')).not.toContain('Completing the plan.');
      host.proxy.restore();

      await waitUntil(() => sessionHistory('laptop').includes('Completing the plan.'), 45_000);
      const history = sessionHistory('laptop');
      expect(history.split('Delegating the feature.')).toHaveLength(2);
      expect(history.split('Completing the plan.')).toHaveLength(2);
      expect(history.indexOf('Delegating the feature.')).toBeLessThan(
        history.indexOf('Completing the plan.')
      );
      await host.release('complete');
      expect(await jobEnd(host, 'agent'), await host.logs()).toBe('completed');
      expect(await orchestratorRuns(host)).toBe(1);
      expect(listJobsForPlan(fixture.db, planUuid, 'agent', '')).toHaveLength(1);
      const completions = (await host.executorLog()).filter(
        ({ command }) => command?.[1] === 'mark-complete'
      );
      expect(completions).toHaveLength(1);
    },
    180_000
  );

  slowTest(
    'AS-9: a plan write that fails for a time is applied one time',
    async () => {
      await setUp('laptop');
      const host = fixture.hosts[0];
      await startHeldAgent(host);
      await waitUntil(() => plan().status === 'in_progress', 10_000);

      host.proxy.cut('http');
      await host.release('agent');
      await Bun.sleep(3000);
      expect(plan().status).toBe('in_progress');
      host.proxy.restore();

      expect(await jobEnd(host, 'agent'), await host.logs()).toBe('completed');
      await waitUntil(() => ['done', 'needs_review'].includes(plan().status), 45_000);
      const completions = (await host.executorLog()).filter(
        ({ command }) => command?.[1] === 'mark-complete'
      );
      expect(completions).toMatchObject([{ exitCode: 0 }]);
      expect(await orchestratorRuns(host)).toBe(1);
    },
    180_000
  );

  slowTest(
    'AS-20: a lost launch confirmation blocks a second launch on another host',
    async () => {
      await setUp('laptop', 'desktop');
      const [laptop, desktop] = fixture.hosts;
      await laptop.hold('agent');

      const first = launch('agent', 'laptop');
      // Cut the connection after the runner got the request, and before it confirms the start.
      await waitUntil(() => laptop.runnerOutput.includes('Starting tim agent'), 20_000);
      laptop.proxy.cut('websocket');
      expect(await first).toMatchObject({ status: 'unknown', hostName: 'laptop' });

      expect(await launch('agent', 'desktop')).toMatchObject({ status: 'already_running' });
      laptop.proxy.restore();
      await reached(laptop, 'agent');
      await waitUntil(() => fixture.server.hub.isOnline('laptop'), 45_000);
      expect(await launch('agent', 'desktop')).toMatchObject({ status: 'already_running' });

      await laptop.release('agent');
      expect(await jobEnd(laptop, 'agent'), await laptop.logs()).toBe('completed');
      expect(await orchestratorRuns(laptop)).toBe(1);
      expect(await desktop.executorLog()).toEqual([]);
    },
    180_000
  );
});
