import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Database } from 'bun:sqlite';

import { openDatabase } from '../db/database.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import { getOrCreateProject } from '../db/project.js';
import { deferTriageItem, ignoreTriageItem } from '../db/triage_bot.js';
import {
  DEFAULT_TRIAGE_BOT_SETTING,
  parseTriageBotSetting,
  type TriageBotSetting,
} from './settings.js';
import {
  collectTimPlanItems,
  collectTriageItems,
  compareTriageItems,
  buildGitHubTriageQueries,
  buildLinearTriageFilters,
  githubIssueToTriageItem,
  linearIssueToTriageItem,
  boardflowIssueToTriageItem,
  fetchBoardflowTriageItems,
  type TriageItem,
} from './sources.js';

const UUID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function issueItem(
  source: 'github' | 'linear' | 'boardflow',
  key: string,
  overrides: Partial<TriageItem> = {}
): TriageItem {
  return {
    source,
    key,
    label: key,
    url: `https://example.com/${source}/${key}`,
    title: `Issue ${key}`,
    bodyPreview: '',
    labels: [],
    assignees: [],
    assignedToMe: false,
    author: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    priority: null,
    extra: {},
    ...overrides,
  };
}

describe('collectTimPlanItems', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
  });

  test('returns only pending, non-epic, non-temp plans whose dependencies are complete', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: UUID(1),
      planId: 1,
      title: 'Ready',
      status: 'pending',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: UUID(2),
      planId: 2,
      title: 'Running',
      status: 'in_progress',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: UUID(3),
      planId: 3,
      title: 'Epic',
      status: 'pending',
      epic: true,
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: UUID(4),
      planId: 4,
      title: 'Temp',
      status: 'pending',
      temp: true,
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: UUID(5),
      planId: 5,
      title: 'Blocked',
      status: 'pending',
      dependencyUuids: [UUID(2)],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: UUID(6),
      planId: 6,
      title: 'Done dep',
      status: 'done',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: UUID(7),
      planId: 7,
      title: 'Unblocked',
      status: 'pending',
      dependencyUuids: [UUID(6)],
      tasks: [{ title: 'Task', description: 'Do it' }],
    });

    const items = collectTimPlanItems(db, projectId);
    expect(items.map((item) => item.title).sort()).toEqual(['Ready', 'Unblocked']);
    const unblocked = items.find((item) => item.key === UUID(7));
    expect(unblocked).toMatchObject({ source: 'tim', label: 'plan 7' });
    expect(unblocked?.extra).toMatchObject({ planId: 7, hasTasks: true });
    expect(items.find((item) => item.key === UUID(1))?.extra.hasTasks).toBe(false);
  });
});

describe('collectTriageItems', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
  });

  const allSources: TriageBotSetting = {
    sources: { tim: true, github: true, linear: true },
  };

  test('leaves out ignored items and issues that are already linked to a plan', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: UUID(1),
      planId: 1,
      title: 'Imported',
      status: 'in_progress',
      issue: ['https://example.com/github/2'],
    });
    ignoreTriageItem(db, { projectId, source: 'linear', itemKey: 'ENG-1' });

    const result = await collectTriageItems(db, projectId, allSources, {
      github: async () => [issueItem('github', '1'), issueItem('github', '2')],
      linear: async () => [issueItem('linear', 'ENG-1'), issueItem('linear', 'ENG-2')],
    });

    expect(result.errors).toEqual([]);
    expect(result.items.map((item) => `${item.source}:${item.key}`).sort()).toEqual([
      'github:1',
      'linear:ENG-2',
    ]);
    expect(result.counts).toEqual({ tim: 0, github: 2, linear: 2 });
  });

  test('leaves out deferred items', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: UUID(1),
      planId: 1,
      title: 'Imported',
      status: 'in_progress',
      issue: ['https://example.com/github/3'],
    });
    deferTriageItem(db, { projectId, source: 'github', itemKey: '1', url: null, title: 'One' });
    ignoreTriageItem(db, { projectId, source: 'github', itemKey: '2' });

    const result = await collectTriageItems(db, projectId, allSources, {
      github: async () => [
        issueItem('github', '1'),
        issueItem('github', '2'),
        issueItem('github', '3'),
        issueItem('github', '4'),
      ],
      linear: async () => {
        throw new Error('no key');
      },
    });

    expect(result.items.map((item) => item.key)).toEqual(['4']);
  });

  test('reports a failed source and keeps the others', async () => {
    const result = await collectTriageItems(db, projectId, allSources, {
      github: async () => {
        throw new Error('rate limited');
      },
      linear: async () => [issueItem('linear', 'ENG-2')],
    });
    expect(result.errors).toEqual([{ source: 'github', message: 'rate limited' }]);
    expect(result.items.map((item) => item.key)).toEqual(['ENG-2']);
  });

  test('collects Boardflow issues and leaves out imported ones', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: UUID(1),
      planId: 1,
      title: 'Imported',
      status: 'in_progress',
      issue: ['https://example.com/boardflow/BF-1'],
    });

    const result = await collectTriageItems(
      db,
      projectId,
      { sources: { tim: false, github: false, linear: false, boardflow: true } },
      {
        boardflow: async () => [issueItem('boardflow', 'BF-1'), issueItem('boardflow', 'BF-2')],
      }
    );

    expect(result.items.map((item) => `${item.source}:${item.key}`)).toEqual(['boardflow:BF-2']);
    expect(result.counts).toEqual({ boardflow: 2 });
  });

  test('does not call disabled sources', async () => {
    let called = false;
    const result = await collectTriageItems(db, projectId, DEFAULT_TRIAGE_BOT_SETTING, {
      github: async () => {
        called = true;
        return [];
      },
    });
    expect(called).toBe(false);
    expect(result.items).toEqual([]);
  });
});

describe('item mapping and order', () => {
  test('maps a GitHub issue and detects the user as assignee', () => {
    const item = githubIssueToTriageItem(
      {
        number: 12,
        title: 'Crash',
        body: 'Line one\n\nline two',
        html_url: 'https://github.com/o/r/issues/12',
        created_at: '2026-02-01T00:00:00Z',
        updated_at: '2026-02-02T00:00:00Z',
        user: { login: 'someone' },
        assignees: [{ login: 'Me' }],
        labels: ['bug', { name: 'p1' }],
      },
      'me'
    );
    expect(item).toMatchObject({
      key: '12',
      label: '#12',
      assignedToMe: true,
      labels: ['bug', 'p1'],
      bodyPreview: 'Line one line two',
      author: 'someone',
    });
    expect(
      githubIssueToTriageItem(
        { number: 1, title: 't', html_url: 'u', created_at: '', updated_at: '' },
        null
      ).assignedToMe
    ).toBe(false);
  });

  test('Linear filters select only issues assigned to the user or created by the user and unassigned', () => {
    const open = { state: { type: { nin: ['completed', 'canceled'] } } };
    expect(buildLinearTriageFilters([])).toEqual({
      assignedToMe: { ...open, assignee: { isMe: { eq: true } } },
      createdByMeUnassigned: {
        ...open,
        creator: { isMe: { eq: true } },
        assignee: { null: true },
      },
    });
    const withTeams = buildLinearTriageFilters(['ENG', 'OPS']);
    expect(withTeams.assignedToMe.team).toEqual({ key: { in: ['ENG', 'OPS'] } });
    expect(withTeams.createdByMeUnassigned.team).toEqual({ key: { in: ['ENG', 'OPS'] } });
  });

  test('GitHub queries select only issues assigned to the user or created by the user and unassigned', () => {
    const queries = buildGitHubTriageQueries({ owner: 'o', repo: 'r' }, 'me');
    const base = {
      owner: 'o',
      repo: 'r',
      state: 'open',
      sort: 'created',
      direction: 'desc',
      per_page: 100,
    };
    expect(queries).toEqual({
      assignedToMe: { ...base, assignee: 'me' },
      createdByMeUnassigned: { ...base, creator: 'me', assignee: 'none' },
    });
  });

  test('maps a Linear issue', () => {
    const item = linearIssueToTriageItem({
      identifier: 'ENG-5',
      title: 'Add export',
      url: 'https://linear.app/x/issue/ENG-5',
      priorityLabel: 'No priority',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
      team: { key: 'ENG' },
      assignee: { displayName: 'me', isMe: true },
      labels: { nodes: [{ name: 'feature' }] },
    });
    expect(item).toMatchObject({
      key: 'ENG-5',
      assignedToMe: true,
      assignees: ['me'],
      priority: null,
      labels: ['feature'],
    });
    expect(item.extra.team).toBe('ENG');
  });

  test('maps a Boardflow issue', () => {
    const item = boardflowIssueToTriageItem(
      boardflowThread({ identifier: 'BF-7', assignee: 'u_me', author: 'u_other' }),
      'https://board.example.com',
      'u_me'
    );
    expect(item).toMatchObject({
      source: 'boardflow',
      key: 'BF-7',
      url: 'https://board.example.com/issues/BF-7',
      assignedToMe: true,
      assignees: ['Person u_me'],
      author: 'Person u_other',
      priority: 'high',
      labels: ['bug'],
    });
    expect(item.extra).toMatchObject({ project: 'Auth', status: 'open' });
  });

  test('sorts items assigned to the user first, then the newest first', () => {
    const items = [
      issueItem('github', 'old', { createdAt: '2025-01-01T00:00:00Z' }),
      issueItem('github', 'new', { createdAt: '2026-06-01T00:00:00Z' }),
      issueItem('github', 'mine-old', { createdAt: '2024-01-01T00:00:00Z', assignedToMe: true }),
    ];
    expect(items.sort(compareTriageItems).map((item) => item.key)).toEqual([
      'mine-old',
      'new',
      'old',
    ]);
  });
});

function boardflowThread(options: {
  identifier: string;
  assignee: string | null;
  author: string;
}): any {
  const person = (id: string) => ({ id, display_name: `Person ${id}`, handle: id });
  return {
    id: `t_${options.identifier}`,
    title: `Issue ${options.identifier}`,
    url: 'ignored',
    author: {
      id: `a_${options.author}`,
      type: 'person',
      display_name: `Person ${options.author}`,
      person: person(options.author),
      label: `Person ${options.author}`,
    },
    project: { id: 'p_1', name: 'Auth', status: 'active' },
    labels: [{ id: 'l_1', name: 'bug', color: null }],
    issue: {
      number: Number(options.identifier.split('-')[1]),
      identifier: options.identifier,
      status: 'open',
      priority: 'high',
      category: 'bug',
      assignee: options.assignee ? person(options.assignee) : null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
    },
    created_at: '2026-01-01T00:00:00Z',
    last_activity_at: '2026-01-02T00:00:00Z',
    version: 1,
  };
}

describe('fetchBoardflowTriageItems', () => {
  let server: ReturnType<typeof Bun.serve>;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/v1/me') {
          return Response.json({
            data: {
              actor: { id: 'a_me', type: 'agent', display_name: 'Me', person: null, label: 'Me' },
              person: { id: 'u_me', display_name: 'Me', handle: 'me' },
            },
          });
        }
        if (url.pathname === '/api/v1/issues') {
          const assignee = url.searchParams.get('assignee');
          const data =
            assignee === 'me'
              ? [boardflowThread({ identifier: 'BF-1', assignee: 'u_me', author: 'u_other' })]
              : [
                  boardflowThread({ identifier: 'BF-2', assignee: null, author: 'u_me' }),
                  boardflowThread({ identifier: 'BF-3', assignee: null, author: 'u_other' }),
                ];
          return Response.json({ data, next_cursor: null });
        }
        return Response.json({ error: { message: 'not found' } }, { status: 404 });
      },
    });
    for (const key of ['BOARD_URL', 'BOARD_ENV_FILE']) savedEnv[key] = process.env[key];
    process.env.BOARD_URL = `http://localhost:${server.port}`;
  });

  afterEach(() => {
    server.stop(true);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('returns issues assigned to the user and the unassigned issues that the user created', async () => {
    // The project has no primary workspace, so the credentials come from the process environment.
    const items = await fetchBoardflowTriageItems(999_999);

    expect(items.map((item) => [item.key, item.assignedToMe])).toEqual([
      ['BF-1', true],
      ['BF-2', false],
    ]);
  });
});

describe('parseTriageBotSetting', () => {
  test('accepts settings that were saved before the Boardflow source existed', () => {
    const setting = parseTriageBotSetting({
      sources: { tim: true, github: true, linear: false },
      guidance: 'Prefer bugs',
    });
    expect(setting.guidance).toBe('Prefer bugs');
    expect(setting.sources.github).toBe(true);
    expect(setting.sources.boardflow).toBeUndefined();
  });
});
