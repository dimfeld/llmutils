import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';

import { BoardflowApi } from '../../common/boardflow/api.js';
import type { TimConfig } from '../configSchema.js';
import { buildPrCreationPrompt, linkPrToBoardflowIssues } from './create_pr.js';

const BF12 = 'https://board.example.com/issues/BF-12';

describe('Boardflow links in the PR prompt', () => {
  const base = {
    vcsType: 'git' as const,
    baseBranch: 'main',
    comparison: { branch: 'feature', base: 'base-sha', head: 'head-sha', changedFiles: '' },
  };

  test('a closing link asks for a closing keyword', () => {
    const prompt = buildPrCreationPrompt({
      ...base,
      boardflowLinks: [{ identifier: 'BF-12', url: BF12, relation: 'closing', source: 'ancestor' }],
    });
    expect(prompt).toContain('`Closes BF-12`');
    expect(prompt).not.toContain('Related to BF-12');
  });

  test('a related link asks for a related reference', () => {
    const prompt = buildPrCreationPrompt({
      ...base,
      boardflowLinks: [{ identifier: 'BF-12', url: BF12, relation: 'related', source: 'ancestor' }],
    });
    expect(prompt).toContain('`Related to BF-12`');
    expect(prompt).not.toContain('`Closes BF-12`');
  });

  test('without links, a Boardflow issueRef closes its issue', () => {
    const prompt = buildPrCreationPrompt({ ...base, issueRef: BF12 });
    expect(prompt).toContain('`Closes BF-12`');
  });
});

describe('linkPrToBoardflowIssues', () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let requests: Array<{ method: string; path: string; body: any }>;
  let failFor: string | null;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === 'GET' ? undefined : await req.json();
        requests.push({ method: req.method, path: url.pathname, body });
        if (failFor && url.pathname.includes(failFor)) {
          return Response.json(
            { error: { code: 'not_found', message: 'no issue' } },
            { status: 404 }
          );
        }
        return Response.json({ data: {} });
      },
    });
    baseUrl = `http://localhost:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
  });

  beforeEach(() => {
    requests = [];
    failFor = null;
  });

  const config = { issueTracker: 'linear', additionalIssueTrackers: ['boardflow'] } as TimConfig;
  const createApi = async (): Promise<BoardflowApi> => new BoardflowApi({ baseUrl });
  const prUrl = 'https://github.com/owner/repo/pull/7';

  test('sets each link by hand and continues after a failure', async () => {
    failFor = 'BF-3';
    await linkPrToBoardflowIssues(
      prUrl,
      [
        { identifier: 'BF-3', url: '', relation: 'closing', source: 'plan' },
        { identifier: 'BF-12', url: BF12, relation: 'related', source: 'ancestor' },
      ],
      { config, baseDir: '/unused', createApi }
    );
    expect(requests).toEqual([
      {
        method: 'PUT',
        path: '/api/v1/issues/BF-3/pull-requests',
        body: { url: prUrl, relation: 'closing' },
      },
      {
        method: 'PUT',
        path: '/api/v1/issues/BF-12/pull-requests',
        body: { url: prUrl, relation: 'related' },
      },
    ]);
  });

  test('does nothing when the project does not use Boardflow', async () => {
    await linkPrToBoardflowIssues(
      prUrl,
      [{ identifier: 'BF-12', url: BF12, relation: 'related', source: 'ancestor' }],
      { config: { issueTracker: 'linear' } as TimConfig, baseDir: '/unused', createApi }
    );
    expect(requests).toEqual([]);
  });
});
