// The PR merge tool of the agents, through the real session tools, approvals, and DB. Only the
// GitHub calls and the process start are replaced.

import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { StackMergeInfo, StackMergePrInfo } from '$common/github/stack_merge.js';
import { getAgentApproval } from '$tim/db/agent_approval.js';
import { openDatabase } from '$tim/db/database.js';
import { upsertPrStatus } from '$tim/db/pr_status.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import type { SpawnDetachedTimProcessOptions } from '$tim/launch/spawn_process.js';

import { RunnerTestServer, waitUntil } from '../test-utils/runner_connection.js';
import { TestSession } from '../test-utils/test_session.js';
import { AgentConversationService, type AgentOwner } from './agent_conversations.js';
import { createPrMergeApprovalActions } from './agent_pr_merge.js';
import { setSessionManager } from './session_context.js';
import { SessionToolService } from './session_tools.js';

const github = vi.hoisted(() => ({
  fetchStackMergeInfo: vi.fn(),
  isBranchHeadOfOpenPr: vi.fn(),
  startAsyncMerge: vi.fn(),
  getAsyncMergeResult: vi.fn(),
  enableAutoMerge: vi.fn(),
  refreshPrStatus: vi.fn(),
}));

vi.mock('$common/github/stack_merge.js', () => github);
vi.mock('$common/github/pr_status_service.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  refreshPrStatus: github.refreshPrStatus,
}));

const head = (number: number, revision = 'a'): string => `${number}${revision}`.repeat(20);

function githubPr(number: number, overrides: Partial<StackMergePrInfo> = {}): StackMergePrInfo {
  return {
    id: `PR_${number}`,
    number,
    title: `Change ${number}`,
    url: `https://github.com/acme/app/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    headRefName: `branch-${number}`,
    baseRefName: number === 1 ? 'main' : `branch-${number - 1}`,
    headRefOid: head(number),
    mergeStateStatus: 'BLOCKED',
    mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED',
    checkState: 'PENDING',
    isInMergeQueue: false,
    isMergeQueueEnabled: false,
    autoMerge: null,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: false,
    nativeStack: null,
    ...overrides,
  };
}

describe('PR merges of agents', () => {
  let db: Database;
  let server: RunnerTestServer;
  let service: AgentConversationService;
  let app: Project;
  let other: Project;
  let agents: Map<string, TestSession>;
  /** The open PRs on GitHub, from the bottom up, and if they are in a native stack. */
  let pulls: StackMergePrInfo[];
  let native: boolean;
  const stoppers: Array<() => void> = [];

  beforeEach(() => {
    vi.resetAllMocks();
    db = openDatabase(':memory:');
    app = addProject('app');
    other = addProject('other');
    setProjectSetting(db, app.id, 'projectAgent', { enabled: true });
    agents = new Map();
    pulls = [githubPr(1)];
    native = false;

    github.fetchStackMergeInfo.mockImplementation(
      async (_owner: string, _repo: string, [number]: number[]): Promise<StackMergeInfo> => ({
        allowedMergeMethods: ['MERGE', 'SQUASH'],
        defaultMergeMethod: 'SQUASH',
        prs: pulls.filter((pr) => pr.number === number),
        nativeStack: native
          ? {
              number: 9,
              size: pulls.length,
              baseRefName: 'main',
              entries: pulls.map((pr, index) => ({ position: index + 1, pr })),
            }
          : null,
      })
    );
    github.isBranchHeadOfOpenPr.mockResolvedValue(false);
    github.startAsyncMerge.mockResolvedValue(mergeResult('merged'));

    server = new RunnerTestServer(db);
    const { manager } = server;
    setSessionManager(manager);
    let connectionCount = 0;
    service = new AgentConversationService({
      db,
      config: {} as never,
      manager,
      hub: null,
      spawn: async (options: SpawnDetachedTimProcessOptions) => {
        const chatId = options.args[options.args.indexOf('--project-chat-id') + 1];
        const agent = new TestSession(manager, `agent-${++connectionCount}`, { chatId });
        agent.structured({ type: 'user_terminal_input', content: options.args.at(-1)! });
        agent.structured({ type: 'agent_session_start', executor: 'codex', threadId: chatId });
        agents.set(chatId, agent);
        return { success: true as const };
      },
      approvalActions: createPrMergeApprovalActions(db, { attempts: 2, delayMs: 0 }),
      pollMs: 5,
      recheckMs: 20,
    });
    const tools = new SessionToolService({ db, manager, agentConversations: service });
    stoppers.push(
      () => service.stop(),
      () => tools.stop()
    );
    service.start();
    tools.start();
    service.localDiscoveryComplete();
  });

  afterEach(() => {
    for (const stop of stoppers.splice(0).reverse()) stop();
    setSessionManager(null);
    server.stop();
    db.close(false);
  });

  function addProject(name: string): Project {
    return getOrCreateProject(db, `github.com__acme__${name}`, {
      origin: 'created',
      remoteUrl: `git@github.com:acme/${name}.git`,
    });
  }

  function mergeResult(status: string, message: string | null = null): object {
    return { status, uuid: 'merge-1', message, sha: null };
  }

  async function working(role: AgentOwner['role'] = 'project') {
    const owner: AgentOwner = role === 'overseer' ? { role } : { role, projectUuid: app.uuid };
    const conversation = service.createTask(owner);
    await service.sendMessage(conversation.id, 'Merge the PR');
    const chatId = [...agents.keys()].at(-1)!;
    const agent = agents.get(chatId)!;

    const propose = async (args: Record<string, unknown> = {}) => {
      const result = await agent.request('MergeTimPr', { mode: 'merge', prNumber: 1, ...args });
      return { ...result, cards: service.listApprovals(conversation.id) };
    };
    /** Returns the stored approval when its outcome is known. */
    const decide = async (id: string, decision: 'approve' | 'reject' = 'approve') => {
      await service.decideApproval(conversation.id, id, decision);
      await waitUntil(() => getAgentApproval(db, id)!.result !== null);
      return getAgentApproval(db, id)!;
    };
    return { agent, propose, decide };
  }

  const detail = (target: { details: Array<{ label: string; value: string }> }, label: string) =>
    target.details.find((entry) => entry.label === label)?.value;

  test('refuses a project agent for the PR of another project', async () => {
    const { propose } = await working();

    for (const reference of [
      { prUrl: 'https://github.com/acme/other/pull/1', prNumber: undefined },
      { project: String(other.id) },
    ]) {
      const result = await propose(reference);
      expect(result.ok).toBe(false);
      expect(result.text).toContain('only use the PRs of its own project');
      expect(result.cards).toEqual([]);
    }
    expect(github.fetchStackMergeInfo).not.toHaveBeenCalled();
  });

  test('merges the approved PR, and reports that it is complete', async () => {
    const prUrl = 'https://github.com/acme/app/pull/1';
    upsertPrStatus(db, {
      prUrl,
      owner: 'acme',
      repo: 'app',
      prNumber: 1,
      title: 'Change 1',
      state: 'open',
      draft: false,
      lastFetchedAt: new Date().toISOString(),
    });
    const { propose, decide } = await working();

    const proposal = await propose();
    const [card] = proposal.cards;
    expect(proposal.text).toContain(`Approval ID: ${card.id}`);
    expect(card.operation).toBe('merge_pr');
    expect(card.targets).toEqual([
      {
        projectId: app.id,
        title: 'PR #1 Change 1',
        details: [
          { label: 'Project', value: expect.stringContaining('app') },
          { label: 'Operation', value: 'Merge now' },
          { label: 'Method', value: 'squash' },
          { label: 'Head', value: head(1) },
          { label: 'Role', value: 'The requested PR' },
          { label: 'URL', value: prUrl },
        ],
      },
    ]);
    expect(github.startAsyncMerge).not.toHaveBeenCalled();

    const outcome = await decide(card.id);
    expect(outcome.state).toBe('completed');
    expect(outcome.result).toContain('Merge completed. GitHub merged: PR #1.');
    expect(github.startAsyncMerge).toHaveBeenCalledExactlyOnceWith('acme', 'app', 1, {
      mergeMethod: 'SQUASH',
      expectedHeadSha: head(1),
    });
    expect(github.refreshPrStatus).toHaveBeenCalledWith(db, prUrl);
  });

  test('merges the middle PR of a native stack with the PR below it', async () => {
    pulls = [githubPr(1), githubPr(2), githubPr(3)];
    native = true;
    const { propose, decide } = await working('overseer');

    const [card] = (await propose({ project: String(app.id), prNumber: 2, method: 'merge' })).cards;
    expect(card.targets.map((target) => target.title)).toEqual([
      'PR #1 Change 1',
      'PR #2 Change 2',
    ]);
    expect(detail(card.targets[0], 'Head')).toBe(head(1));
    expect(detail(card.targets[0], 'Role')).toBe('Below PR #2 in GitHub stack #9, merged together');

    // A change above the requested PR does not change the targets.
    pulls = [pulls[0], pulls[1], githubPr(3, { headRefOid: head(3, 'b') })];
    const outcome = await decide(card.id);

    expect(outcome.state).toBe('completed');
    expect(outcome.result).toContain('PR #1, PR #2.');
    expect(github.startAsyncMerge).toHaveBeenCalledExactlyOnceWith('acme', 'app', 2, {
      mergeMethod: 'MERGE',
      expectedHeadSha: head(2),
    });
  });

  test('refuses a PR stacked on another open PR outside a native stack', async () => {
    pulls = [githubPr(2)];
    github.isBranchHeadOfOpenPr.mockResolvedValue(true);
    const { propose } = await working();

    const result = await propose({ prNumber: 2 });

    expect(result.ok).toBe(false);
    expect(result.text).toContain('not in a GitHub stack');
    expect(result.cards).toEqual([]);
  });

  test('refuses a method that the repository does not allow', async () => {
    const { propose } = await working();

    const result = await propose({ method: 'rebase' });

    expect(result.ok).toBe(false);
    expect(result.text).toContain('does not allow the merge method rebase');
    expect(result.cards).toEqual([]);
  });

  test('a rejection does not call GitHub to change anything', async () => {
    const { propose, decide } = await working();
    const [card] = (await propose({ mode: 'auto-merge' })).cards;

    expect((await decide(card.id, 'reject')).state).toBe('rejected');

    expect(github.startAsyncMerge).not.toHaveBeenCalled();
    expect(github.enableAutoMerge).not.toHaveBeenCalled();
  });

  test('a new head makes the approval stale, and a new proposal shows it', async () => {
    const { propose, decide } = await working();
    const [card] = (await propose()).cards;
    pulls = [githubPr(1, { headRefOid: head(1, 'b') })];

    const outcome = await decide(card.id);

    expect(outcome.state).toBe('stale');
    expect(outcome.result).toContain(`changed from ${head(1)} to ${head(1, 'b')}`);
    expect(github.startAsyncMerge).not.toHaveBeenCalled();

    const [next] = (await propose()).cards;
    expect(next.id).not.toBe(card.id);
    expect(detail(next.targets[0], 'Head')).toBe(head(1, 'b'));
  });

  test('a change of the stack makes an auto-merge approval stale', async () => {
    pulls = [githubPr(1), githubPr(3)];
    native = true;
    const { propose, decide } = await working();
    const [card] = (await propose({ mode: 'auto-merge', prNumber: 3 })).cards;
    pulls = [githubPr(1), githubPr(2), githubPr(3)];

    const outcome = await decide(card.id);

    expect(outcome.state).toBe('stale');
    expect(github.enableAutoMerge).not.toHaveBeenCalled();
    const [next] = (await propose({ mode: 'auto-merge', prNumber: 3 })).cards;
    expect(next.targets).toHaveLength(3);
  });

  test('enables auto-merge for the stack, and reports that the merge is pending', async () => {
    pulls = [githubPr(1), githubPr(2)];
    native = true;
    const { propose, decide } = await working();
    const [card] = (await propose({ mode: 'auto-merge', prNumber: 2 })).cards;
    expect(card.operation).toBe('enable_auto_merge');
    expect(detail(card.targets[0], 'Operation')).toBe('Enable auto-merge');

    const outcome = await decide(card.id);

    expect(outcome.state).toBe('completed');
    expect(outcome.result).toContain('Auto-merge is on for PR #1, PR #2.');
    expect(outcome.result).toContain('The merge is still pending');
    expect(github.enableAutoMerge).toHaveBeenCalledExactlyOnceWith('PR_2', {
      mergeMethod: 'SQUASH',
      includeStack: true,
      expectedHeadOid: head(2),
    });
    expect(github.startAsyncMerge).not.toHaveBeenCalled();
  });

  test.each([
    [
      { autoMerge: { enabledAt: null, mergeMethod: 'SQUASH', prNumber: 1 } },
      'Nothing needs to be done',
    ],
    [{ viewerCanEnableAutoMerge: false }, 'GitHub does not permit auto-merge'],
  ])('gives no auto-merge card for %o', async (overrides, reason) => {
    pulls = [githubPr(1, overrides)];
    const { propose } = await working();

    const result = await propose({ mode: 'auto-merge' });

    expect(result.ok).toBe(false);
    expect(result.text).toContain(reason);
    expect(result.cards).toEqual([]);
  });

  test.each([
    ['enqueued', 'Added to the merge queue: PR #1. The merge is still pending.'],
    ['pending', 'Merge pending.'],
  ])('reports a merge that is %s', async (status, text) => {
    github.startAsyncMerge.mockResolvedValue(mergeResult('pending'));
    github.getAsyncMergeResult.mockResolvedValue(mergeResult(status));
    const { propose, decide } = await working();
    const [card] = (await propose()).cards;

    const outcome = await decide(card.id);

    expect(outcome.state).toBe('completed');
    expect(outcome.result).toContain(text);
    expect(github.getAsyncMergeResult).toHaveBeenCalledWith('acme', 'app', 1, 'merge-1');
  });

  test('reports a failed merge with the message of GitHub', async () => {
    github.startAsyncMerge.mockResolvedValue(mergeResult('pending'));
    github.getAsyncMergeResult.mockResolvedValue(mergeResult('failed', 'Required check failed'));
    const { propose, decide } = await working();
    const [card] = (await propose()).cards;

    const outcome = await decide(card.id);

    expect(outcome.state).toBe('failed');
    expect(outcome.result).toContain('Required check failed');
  });

  test('reports a merge request that GitHub refuses', async () => {
    github.startAsyncMerge.mockRejectedValue(new Error('PR is a draft'));
    const { propose, decide } = await working();
    const [card] = (await propose()).cards;

    const outcome = await decide(card.id);

    expect(outcome.state).toBe('failed');
    expect(outcome.result).toContain('PR is a draft');
  });
});
