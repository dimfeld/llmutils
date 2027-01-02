import { beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { agentUnread } from '#lib/stores/agent_unread.svelte.js';
import type { ProjectWithMetadata } from '#lib/server/db_queries.js';
import type { SessionData } from '#lib/types/session.js';
import { listAgents } from '#lib/utils/agent_list.js';
import AgentList from './AgentList.svelte';

const { goto, sessions } = vi.hoisted(() => ({
  goto: vi.fn(async () => {}),
  sessions: new Map<string, unknown>(),
}));

vi.mock('$app/navigation', () => ({ goto }));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({
    sessions,
    hasSessionAttention: (session: SessionData) => session.activePrompts.length > 0,
  }),
}));

function project(id: number, agentEnabled: boolean, featured = false): ProjectWithMetadata {
  return {
    id,
    displayName: `app${id}`,
    agentEnabled,
    featured,
    origin: 'created',
    archivedAt: null,
    sidebarVisibility: 'auto',
  } as ProjectWithMetadata;
}

const agents = listAgents([project(1, true), project(2, false), project(3, true, true)]);

function renderList(selectedKey: string | null): void {
  render(AgentList, { props: { agents, selectedKey, routeProjectId: 'all' } });
}

beforeEach(() => {
  goto.mockClear();
  sessions.clear();
  agentUnread.reports = [];
});

test('lists the overseer and then the enabled project agents in sidebar order', async () => {
  sessions.set('s1', {
    status: 'active',
    projectId: 1,
    sessionInfo: { agentConversation: 'project' },
    activePrompts: [],
  });
  renderList(null);

  await expect.element(page.getByRole('link', { name: /app1 agent/ })).toBeVisible();
  const links = [...document.querySelectorAll('[data-list-item-id]')];
  expect(links.map((link) => link.getAttribute('data-list-item-id'))).toEqual([
    'overseer',
    '3',
    '1',
  ]);
  expect(links[2].getAttribute('href')).toBe('/projects/all/sessions/agents/1');
  expect(links[2].querySelector('[aria-label="Active"]')).not.toBeNull();
  expect(links[1].querySelector('[aria-label="Active"]')).toBeNull();
});

test('goes to the adjacent agent and to the agent that needs attention', async () => {
  agentUnread.reports = [
    {
      conversationId: 'task-1',
      projectId: 1,
      kind: 'task',
      agentName: 'app1 agent',
      href: '/projects/1/agent?conversation=task-1',
      seq: 1,
      preview: 'Done',
      trigger: null,
    },
  ];
  renderList('overseer');
  await expect.element(page.getByRole('img', { name: 'Needs attention' })).toBeInTheDocument();

  await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
  expect(goto).toHaveBeenLastCalledWith('/projects/all/sessions/agents/3');

  await userEvent.keyboard('{Alt>}{Shift>}{ArrowDown}{/Shift}{/Alt}');
  expect(goto).toHaveBeenLastCalledWith('/projects/all/sessions/agents/1?conversation=task-1');
});
