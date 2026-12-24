// Plan and PR actions on the server and on a runner host, through the real remote functions, hub,
// launch client, and reservations. Only the process start of the server is replaced. The runner is a
// real connection that answers the launch and config requests.

import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { RunnerTestServer, type TestRunner } from '#lib/test-utils/runner_connection.js';
import { invokeCommand } from '#lib/test-utils/invoke_command.js';
import { openDatabase } from '$tim/db/database.js';
import { storePrFixItems } from '$tim/db/pr_fix_item.js';
import { fixtureDecision } from '$tim/shepherd_bot/test_fixtures.js';
import { deleteHost, recordHostReport, revokeHost } from '$tim/db/host.js';
import { getPlanByUuid, nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { linkPlanToPr, upsertPrStatus } from '$tim/db/pr_status.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { toActionConfig, type ActionConfig } from '$tim/launch/action_config.js';
import type { ActionLaunchSpec } from '$tim/launch/action_spec.js';
import { spawnDetachedTimProcess } from '$tim/launch/spawn_process.js';
import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';
import type { RunnerReport, ServerToRunnerMessage } from '$tim/runner/protocol.js';
import { listLaunchReservationsFor, resetLaunchLockState } from '#lib/server/launch_lock.js';

import {
  startAgent,
  startAgentMulti,
  startAutoreview,
  startChat,
  startCreatePr,
  startGenerate,
  startMerge,
  startPlanReviewGuide,
  startProof,
  startPrStack,
  startRebase,
  startReview,
  startShell,
  startUpdateDocs,
  startUploadArtifacts,
} from './plan_actions.remote.js';
import { startPrDecide } from './pr_decisions.remote.js';
import { updateShepherdedPrBranch } from './pr_shepherd.remote.js';
import {
  startFixPrThreads,
  startFixThreads,
  startPrAutoreview,
  startPrChat,
  startPrRebase,
  startPrReviewGuide,
  startPrShell,
} from './review_thread_actions.remote.js';

let db: Database;
let server: RunnerTestServer;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ db, config: { githubUsername: 'me' } }),
}));
vi.mock('#lib/server/session_context.js', () => ({
  getSessionManager: () => server.manager,
  getRunnerHub: () => server.hub,
  getRemoteLaunchClient: () => server.client,
}));
vi.mock('$tim/launch/spawn_process.js', () => ({
  spawnDetachedTimProcess: vi.fn(async () => ({ success: true })),
}));

const spawn = vi.mocked(spawnDetachedTimProcess);
const LAUNCH_TIMEOUT_MS = 150;
const LAPTOP_PATH = '/home/laptop/repo';
const PR_URL = 'https://github.com/owner/repo/pull/42';

const PLAN = 'aaaaaaaa-0000-4000-8000-000000000001';
const EPIC = 'aaaaaaaa-0000-4000-8000-000000000002';
const CHILD_A = 'aaaaaaaa-0000-4000-8000-000000000003';
const CHILD_B = 'aaaaaaaa-0000-4000-8000-000000000004';
const OTHER_PLAN = 'aaaaaaaa-0000-4000-8000-000000000005';

type Reply = 'ok' | 'fail' | 'silent';

describe('plan and PR actions on two hosts', () => {
  let tempDir: string;
  let checkout: string;
  let projectId: number;
  let reply: Reply;
  let runnerConfig: ActionConfig;
  let beforeConfigAnswer: (() => void) | null;
  let launches: ActionLaunchSpec[];
  /** The workspaces that the runner reports when the server asks for a new report. */
  let reportedWorkspaces: RunnerReport['workspaces'];
  let runner: TestRunner;

  beforeAll(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-host-launch-')));
    checkout = path.join(tempDir, 'repo');
    await fs.mkdir(path.join(checkout, '.tim', 'config'), { recursive: true });
    await fs.writeFile(
      path.join(checkout, '.tim', 'config', 'tim.yml'),
      [
        'developmentWorkflow: trunk-based',
        'proofGeneration:',
        '  instructions: Take screenshots.',
        'updateDocs:',
        '  mode: after-completion',
        '',
      ].join('\n')
    );
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    vi.stubEnv('HOME', tempDir);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    spawn.mockReset();
    spawn.mockResolvedValue({ success: true });
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', {
      origin: 'created',
      name: 'Repo',
    }).id;
    recordWorkspace(db, { projectId, workspacePath: checkout, workspaceType: 'primary' });
    server = new RunnerTestServer(db, { launchTimeoutMs: LAUNCH_TIMEOUT_MS });
    server.addHost('laptop', 'Laptop');
    setProjectHostLocation(db, { projectId, hostId: 'laptop', path: LAPTOP_PATH, state: 'ready' });
    reply = 'ok';
    launches = [];
    reportedWorkspaces = [];
    beforeConfigAnswer = null;
    runnerConfig = toActionConfig({
      developmentWorkflow: 'trunk-based',
      proofGeneration: { instructions: 'Take screenshots.' },
      updateDocs: { mode: 'after-completion' },
    });
    runner = await server.connect('laptop', answer);
  });

  afterEach(async () => {
    resetLaunchLockState();
    server.stop();
    db.close(false);
    vi.unstubAllEnvs();
  });

  function answer(message: ServerToRunnerMessage, target: TestRunner): void {
    if (message.type === 'get_action_config') {
      beforeConfigAnswer?.();
      target.send({
        type: 'action_config',
        requestId: message.requestId,
        ok: true,
        config: runnerConfig,
      });
    }
    if (message.type === 'request_report') {
      target.send({ type: 'report', projects: [], workspaces: reportedWorkspaces });
    }
    if (message.type !== 'launch_request') return;
    launches.push(message.launch as ActionLaunchSpec);
    if (reply === 'silent') return;
    target.send({
      type: 'launch_result',
      requestId: message.requestId,
      ...(reply === 'ok' ? { ok: true } : { ok: false, error: 'No space left' }),
    });
  }

  function addPlan(
    uuid: string,
    planId: number,
    extra: Partial<Parameters<typeof nonSyncedUpsertPlan>[2]> = {}
  ): void {
    nonSyncedUpsertPlan(db, projectId, {
      uuid,
      planId,
      title: `Plan ${planId}`,
      status: 'pending',
      tasks: [{ title: 'Task', description: 'Do it', done: false }],
      ...extra,
    });
  }

  function addPr(plan?: string): void {
    const pr = upsertPrStatus(db, {
      prUrl: PR_URL,
      owner: 'owner',
      repo: 'repo',
      prNumber: 42,
      title: 'A change',
      author: 'me',
      state: 'open',
      draft: false,
      mergeable: 'CONFLICTING',
      headBranch: 'feature',
      baseBranch: 'main',
      lastFetchedAt: new Date().toISOString(),
      reviewThreads: [
        {
          threadId: 'thread-1',
          path: 'a.ts',
          line: 1,
          isResolved: false,
          isOutdated: false,
          comments: [{ commentId: 'comment-1', body: 'Fix it', state: 'SUBMITTED' }],
        },
      ],
    });
    if (plan) linkPlanToPr(db, plan, pr.status.id);
  }

  function setPolicy(mode: 'default' | 'required'): void {
    setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, { mode, hostId: 'laptop' });
  }

  /** Connects and ends the session of a launch, which releases its reservation. */
  function endLaunch(requestId: string, planUuid: string): void {
    server.manager.handleWebSocketConnect(requestId, () => {});
    server.manager.handleWebSocketMessage(requestId, {
      type: 'session_info',
      command: 'agent',
      interactive: false,
      planUuid,
      launchRequestId: requestId,
    });
    server.manager.handleWebSocketDisconnect(requestId);
  }

  const reservationCount = (planUuids: string[] = [PLAN]): number =>
    listLaunchReservationsFor(db, { planUuids, prUrls: [PR_URL] }).length;

  interface Case {
    name: string;
    setup: () => void;
    start: (hostId: string | undefined) => Promise<unknown>;
    action: ActionLaunchSpec['action'];
  }

  function planCase<T extends { planUuid: string; hostId?: string }>(
    name: string,
    remote: (input: T) => Promise<unknown>,
    action: ActionLaunchSpec['action'],
    plan: Parameters<typeof addPlan>[2] = {},
    options: { pr?: boolean; input?: Omit<T, 'planUuid' | 'hostId'> } = {}
  ): Case {
    return {
      name,
      setup: () => {
        addPlan(PLAN, 1, plan);
        if (options.pr) addPr(PLAN);
      },
      start: (hostId) =>
        invokeCommand(remote as never, { planUuid: PLAN, hostId, ...options.input } as never),
      action,
    };
  }

  function prCase(
    name: string,
    remote: unknown,
    action: ActionLaunchSpec['action'],
    input: object = {}
  ): Case {
    return {
      name,
      setup: () => addPr(),
      start: (hostId) =>
        invokeCommand(remote as never, { projectId, prNumber: 42, hostId, ...input } as never),
      action,
    };
  }

  const cases: Case[] = [
    planCase('generate', startGenerate, { type: 'generate' }),
    planCase('agent', startAgent, { type: 'agent' }),
    planCase(
      'chat',
      startChat,
      { type: 'chat', executor: 'codex', model: 'm', initialPrompt: 'Why?' },
      {},
      { input: { executor: 'codex', model: 'm', initialPrompt: 'Why?' } as never }
    ),
    planCase('review', startReview, { type: 'review' }, { status: 'needs_review' }),
    planCase('autoreview', startAutoreview, { type: 'autoreview' }),
    planCase('shell', startShell, { type: 'shell' }),
    planCase('rebase', startRebase, { type: 'rebase' }, { status: 'in_progress' }),
    planCase('merge', startMerge, { type: 'merge' }, { status: 'needs_review' }),
    planCase(
      'update docs',
      startUpdateDocs,
      { type: 'update-docs' },
      { status: 'needs_review', tasks: [{ title: 'Task', description: 'Done', done: true }] }
    ),
    planCase('proof', startProof, { type: 'proof' }, { status: 'needs_review' }),
    planCase('PR create', startCreatePr, { type: 'pr-create' }, { status: 'in_progress' }),
    planCase(
      'stack split',
      startPrStack,
      { type: 'pr-split' },
      { status: 'in_progress', branch: 'feature', pullRequest: [PR_URL] },
      { pr: true }
    ),
    planCase(
      'plan PR fix',
      startFixThreads,
      { type: 'pr-fix', unattended: true },
      {},
      { pr: true }
    ),
    {
      name: 'plan review guide',
      setup: () => addPlan(PLAN, 1),
      start: (hostId) =>
        invokeCommand(startPlanReviewGuide, { projectId, planId: 1, guideOnly: true, hostId }),
      action: { type: 'review-guide', guideOnly: true },
    },
    prCase('PR fix', startFixPrThreads, { type: 'pr-fix', unattended: true }),
    prCase(
      'PR stack fix',
      startFixPrThreads,
      { type: 'pr-fix', unattended: true, stack: true },
      {
        stack: true,
      }
    ),
    prCase('PR rebase', startPrRebase, { type: 'rebase' }),
    prCase('PR shell', startPrShell, { type: 'shell' }),
    prCase('PR autoreview', startPrAutoreview, { type: 'autoreview' }),
    prCase('PR review guide', startPrReviewGuide, { type: 'review-guide' }),
    prCase(
      'PR chat',
      startPrChat,
      { type: 'chat', executor: 'claude', headBranch: 'feature', prTitle: 'A change' },
      { executor: 'claude' }
    ),
  ];

  test.each(cases)('$name on the runner host', async ({ setup, start, action }) => {
    setup();

    await expect(start('laptop')).resolves.toMatchObject({
      status: 'started',
      hostId: 'laptop',
      hostName: 'Laptop',
    });

    expect(spawn).not.toHaveBeenCalled();
    expect(launches).toHaveLength(1);
    expect(launches[0].action).toEqual(action);
    expect(launches[0].repositoryId).toBe('github.com__owner__repo');
    expect(launches[0].target).toEqual({ path: LAPTOP_PATH, projectKind: 'repository' });
  });

  test.each(cases)('$name on the server host', async ({ setup, start }) => {
    setup();

    const result = (await start(undefined)) as { status: string; requestId: string };

    expect(result).toMatchObject({ status: 'started', hostName: 'server' });
    expect(launches).toHaveLength(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][0]).toMatchObject({
      cwd: checkout,
      envOverrides: {
        TIM_PROJECT_REPOSITORY_ID: 'github.com__owner__repo',
        TIM_LAUNCH_REQUEST_ID: result.requestId,
      },
    });
  });

  test('upload artifacts uses the media config of the selected host', async () => {
    addPlan(PLAN, 1, { status: 'needs_review' });
    addPr(PLAN);
    await expect(
      invokeCommand(startUploadArtifacts, { planUuid: PLAN, hostId: 'laptop' })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: 'Media host is not configured for this project' },
    });
    expect(reservationCount()).toBe(0);
  });

  test('each host applies its own config', async () => {
    addPlan(PLAN, 1, { status: 'needs_review' });
    runnerConfig = toActionConfig({});

    for (const [remote, message] of [
      [startMerge, 'Merge to main is available only for trunk-based projects'],
      [startProof, 'Proof generation is not configured for this project'],
    ] as const) {
      await expect(
        invokeCommand(remote, { planUuid: PLAN, hostId: 'laptop' })
      ).rejects.toMatchObject({ status: 400, body: { message } });
    }
    expect(launches).toHaveLength(0);
    expect(reservationCount()).toBe(0);

    await expect(invokeCommand(startMerge, { planUuid: PLAN })).resolves.toMatchObject({
      status: 'started',
      hostName: 'server',
    });
  });

  describe('epic runs', () => {
    beforeEach(() => {
      addPlan(EPIC, 2, { epic: true, tasks: [] });
      addPlan(CHILD_A, 3, { parentUuid: EPIC, simple: true });
      addPlan(CHILD_B, 4, { parentUuid: EPIC, simple: true });
    });

    const startGroup = (hostId?: string): Promise<unknown> =>
      invokeCommand(startAgentMulti, {
        epicPlanUuid: EPIC,
        childUuids: [CHILD_A, CHILD_B],
        hostId,
      });

    test('sends the epic and children to the runner, and reserves all of them', async () => {
      await expect(startGroup('laptop')).resolves.toMatchObject({
        status: 'started',
        planId: 2,
        planIds: [3, 4],
      });
      expect(launches[0]).toMatchObject({
        planId: 2,
        planUuid: EPIC,
        action: {
          type: 'agent-multi',
          children: [
            { planId: 3, planUuid: CHILD_A },
            { planId: 4, planUuid: CHILD_B },
          ],
        },
      });
      for (const planUuid of [CHILD_A, CHILD_B]) {
        await expect(invokeCommand(startAgent, { planUuid })).resolves.toMatchObject({
          status: 'already_running',
        });
      }
    });

    test('one busy child blocks the group and reserves nothing else', async () => {
      await invokeCommand(startAgent, { planUuid: CHILD_B, hostId: 'laptop' });
      const childRequestId = launches[0].requestId;
      launches.length = 0;

      await expect(startGroup()).resolves.toMatchObject({ status: 'already_running' });
      expect(launches).toHaveLength(0);
      expect(spawn).not.toHaveBeenCalled();
      expect(reservationCount([EPIC, CHILD_A])).toBe(0);

      endLaunch(childRequestId, CHILD_B);
      await expect(startGroup('laptop')).resolves.toMatchObject({ status: 'started' });
      expect(launches).toMatchObject([{ action: { type: 'agent-multi' } }]);
    });

    test('an ineligible child stops the group on each host', async () => {
      db.prepare("UPDATE plan SET status = 'done' WHERE uuid = ?").run(CHILD_B);
      await expect(startGroup('laptop')).rejects.toMatchObject({ status: 400 });
      expect(launches).toHaveLength(0);
      expect(reservationCount([EPIC, CHILD_A, CHILD_B])).toBe(0);
    });
  });

  describe('refused hosts', () => {
    beforeEach(() => {
      addPlan(PLAN, 1);
      addPr();
    });

    async function expectRefused(hostId: string | undefined, message: string): Promise<void> {
      const planBefore = getPlanByUuid(db, PLAN);
      for (const start of [
        () => invokeCommand(startAgent, { planUuid: PLAN, hostId }),
        () => invokeCommand(startPrShell, { projectId, prNumber: 42, hostId }),
      ]) {
        await expect(start()).rejects.toMatchObject({ status: 400, body: { message } });
      }
      expect(spawn).not.toHaveBeenCalled();
      expect(launches).toHaveLength(0);
      expect(reservationCount()).toBe(0);
      expect(db.prepare('SELECT * FROM job').all()).toEqual([]);
      expect(db.prepare('SELECT * FROM workspace_lock').all()).toEqual([]);
      expect(getPlanByUuid(db, PLAN)).toEqual(planBefore);
    }

    test('the server, when the project requires a different host', async () => {
      setPolicy('required');
      await expectRefused('server-node', 'Project Repo must run on host Laptop.');
    });

    test('an offline host', async () => {
      await runner.close();
      await expectRefused('laptop', 'Host Laptop is offline.');
    });

    test('the same request starts after the offline host is online again', async () => {
      await runner.close();
      await expectRefused('laptop', 'Host Laptop is offline.');

      runner = await server.connect('laptop', answer);

      await expect(
        invokeCommand(startAgent, { planUuid: PLAN, hostId: 'laptop' })
      ).resolves.toMatchObject({ status: 'started', hostId: 'laptop' });
      expect(launches).toHaveLength(1);
    });

    test('a revoked host', async () => {
      revokeHost(db, 'laptop');
      await expectRefused('laptop', 'The token of host Laptop was revoked.');
    });

    test('a removed host', async () => {
      await runner.close();
      deleteHost(db, 'laptop');
      await expectRefused('laptop', 'Host laptop does not exist.');
    });

    test('a host where the project is not ready', async () => {
      db.prepare('DELETE FROM project_host_location').run();
      await expectRefused('laptop', 'Project Repo is not on host Laptop.');
    });
  });

  test('a server launch is accepted after a new report without the workspace lock', async () => {
    addPlan(PLAN, 1);
    reportedWorkspaces = [
      {
        repositoryId: 'github.com__owner__repo',
        path: checkout,
        name: null,
        branch: null,
        workspaceType: 2,
        locked: true,
        disabled: false,
        activePlan: {
          planUuid: PLAN,
          planId: 1,
          command: 'agent',
          since: '2026-01-01T00:00:00Z',
        },
      },
    ];
    recordHostReport(db, 'laptop', { projects: [], workspaces: reportedWorkspaces });
    const startOnServer = (): Promise<unknown> =>
      invokeCommand(startAgent, { planUuid: PLAN, hostId: 'server-node' });

    await expect(startOnServer()).resolves.toMatchObject({ status: 'already_running' });
    expect(spawn).not.toHaveBeenCalled();

    reportedWorkspaces = [];
    await expect(startOnServer()).resolves.toMatchObject({ status: 'started' });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('a busy plan reports the run, but a forbidden host gives the policy error', async () => {
    addPlan(PLAN, 1);
    setPolicy('required');
    await invokeCommand(startAgent, { planUuid: PLAN });

    await expect(
      invokeCommand(startShell, { planUuid: PLAN, hostId: 'server-node' })
    ).rejects.toMatchObject({ status: 400 });
    await runner.close();
    await expect(invokeCommand(startShell, { planUuid: PLAN })).resolves.toMatchObject({
      status: 'already_running',
    });
  });

  test('a policy change during the config request starts nothing', async () => {
    addPlan(PLAN, 1, { status: 'needs_review' });
    setPolicy('default');
    beforeConfigAnswer = () =>
      setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, { mode: 'any' });

    await expect(invokeCommand(startMerge, { planUuid: PLAN })).rejects.toMatchObject({
      status: 409,
    });
    expect(launches).toHaveLength(0);
    expect(spawn).not.toHaveBeenCalled();
    expect(reservationCount()).toBe(0);
  });

  test('no answer gives unknown, and blocks a launch on the other host', async () => {
    addPlan(PLAN, 1);
    reply = 'silent';

    const result = await invokeCommand(startAgent, { planUuid: PLAN, hostId: 'laptop' });
    expect(result).toMatchObject({
      status: 'unknown',
      hostName: 'Laptop',
      requestId: launches[0].requestId,
      message: expect.stringContaining('Host Laptop: '),
    });

    await expect(invokeCommand(startAgent, { planUuid: PLAN })).resolves.toMatchObject({
      status: 'already_running',
      message: expect.stringContaining('Laptop'),
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  test.each(['laptop', undefined])(
    'a startup failure on host %s releases the reservation',
    async (hostId) => {
      addPlan(PLAN, 1);
      reply = 'fail';
      spawn.mockResolvedValueOnce({ success: false, error: 'No space left' });

      await expect(invokeCommand(startAgent, { planUuid: PLAN, hostId })).rejects.toMatchObject({
        status: 500,
        body: { message: hostId ? 'Host Laptop: No space left' : 'No space left' },
      });
      expect(reservationCount()).toBe(0);

      reply = 'ok';
      await expect(invokeCommand(startAgent, { planUuid: PLAN, hostId })).resolves.toMatchObject({
        status: 'started',
      });
    }
  );

  test('a PR of a different repository is not found', async () => {
    const other = getOrCreateProject(db, 'github.com__owner__other', { origin: 'created' }).id;
    addPr();
    await expect(
      invokeCommand(startPrShell, { projectId: other, prNumber: 42, hostId: 'laptop' })
    ).rejects.toMatchObject({ status: 404, body: { message: 'PR not found' } });
    expect(launches).toHaveLength(0);
  });

  test('a chat or shell on the other host finds the agent session on the runner', async () => {
    addPlan(PLAN, 1);
    await invokeCommand(startAgent, { planUuid: PLAN, hostId: 'laptop' });
    server.manager.handleWebSocketConnect('laptop-agent', () => {});
    server.manager.handleWebSocketMessage('laptop-agent', {
      type: 'session_info',
      command: 'agent',
      interactive: false,
      planUuid: PLAN,
      launchRequestId: launches[0].requestId,
    });
    launches.length = 0;

    for (const start of [
      () => invokeCommand(startShell, { planUuid: PLAN }),
      () => invokeCommand(startChat, { planUuid: PLAN, executor: 'claude' }),
    ]) {
      await expect(start()).resolves.toMatchObject({
        status: 'already_running',
        connectionId: 'laptop-agent',
      });
    }
    expect(spawn).not.toHaveBeenCalled();
    expect(launches).toHaveLength(0);
  });

  test('plan work and PR work of a linked PR block each other across hosts', async () => {
    addPlan(PLAN, 1);
    addPlan(OTHER_PLAN, 9);
    addPr(PLAN);

    await invokeCommand(startAgent, { planUuid: PLAN, hostId: 'laptop' });
    await expect(invokeCommand(startPrShell, { projectId, prNumber: 42 })).resolves.toMatchObject({
      status: 'already_running',
    });
    await expect(invokeCommand(startAgent, { planUuid: OTHER_PLAN })).resolves.toMatchObject({
      status: 'started',
    });

    resetLaunchLockState();
    db.prepare('DELETE FROM launch_reservation').run();
    await invokeCommand(startPrShell, { projectId, prNumber: 42, hostId: 'laptop' });
    await expect(invokeCommand(startAgent, { planUuid: PLAN })).resolves.toMatchObject({
      status: 'already_running',
    });
  });

  test('decide names the items for the runner, and gives the server their database IDs', async () => {
    addPr();
    storePrFixItems(db, PR_URL, [fixtureDecision('thread-1', { fixBranch: 'feature' })]);
    const item = db.prepare('SELECT id, source_key, item_number FROM pr_fix_item').get() as {
      id: number;
      source_key: string;
      item_number: number;
    };
    const input = { projectId, prNumber: 42, message: '-1. yes', itemIds: [item.id] };

    await invokeCommand(startPrDecide, { ...input, hostId: 'laptop' });
    expect(launches[0].action).toEqual({
      type: 'decide',
      message: '-1. yes',
      items: [{ prNumber: 42, sourceKey: item.source_key, itemNumber: item.item_number }],
    });

    resetLaunchLockState();
    db.prepare('DELETE FROM launch_reservation').run();
    await invokeCommand(startPrDecide, input);
    expect(spawn.mock.calls[0][0].args).toContain(`--item-ids=${item.id}`);
  });

  test('a stacked branch update runs tim pr rebase on the selected host', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    addPr();
    upsertPrStatus(db, {
      prUrl: 'https://github.com/owner/repo/pull/43',
      owner: 'owner',
      repo: 'repo',
      prNumber: 43,
      author: 'me',
      state: 'open',
      draft: false,
      headBranch: 'feature-2',
      baseBranch: 'feature',
      lastFetchedAt: new Date().toISOString(),
    });

    await expect(
      invokeCommand(updateShepherdedPrBranch, {
        projectId,
        prNumber: 42,
        method: 'rebase',
        hostId: 'laptop',
      })
    ).resolves.toMatchObject({ status: 'started', stackRebase: true, hostName: 'Laptop' });
    expect(launches[0].action).toEqual({ type: 'rebase' });
  });
});
