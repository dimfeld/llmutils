import { render } from 'svelte/server';
import { describe, expect, test } from 'vitest';

import type { HostView } from '#lib/types/host.js';
import HostCard from './HostCard.svelte';

function makeHost(overrides: Partial<HostView> = {}): HostView {
  return {
    hostId: 'laptop',
    name: 'Laptop',
    kind: 'runner',
    state: 'online',
    ephemeral: false,
    managed: false,
    platform: 'darwin',
    version: 'abc123',
    protocolVersion: 1,
    lastSeenAt: new Date().toISOString(),
    lastConnectedAt: new Date().toISOString(),
    lastError: null,
    lastErrorAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    reportAt: null,
    report: null,
    ...overrides,
  };
}

describe('HostCard', () => {
  test.each([
    ['online', 'Online'],
    ['offline', 'Offline'],
    ['revoked', 'Revoked'],
    ['never_connected', 'Never connected'],
  ] as const)('shows the %s state', (state, label) => {
    const { body } = render(HostCard, { props: { host: makeHost({ state }) } });
    expect(body).toMatch(new RegExp(`data-state="${state}"[^>]*>\\s*${label}`));
  });

  test('shows host details, the last error, and the ephemeral marker', () => {
    const { body } = render(HostCard, {
      props: {
        host: makeHost({
          state: 'revoked',
          ephemeral: true,
          lastError: 'A revoked token was used',
          lastErrorAt: new Date().toISOString(),
        }),
      },
    });
    expect(body).toContain('Laptop');
    expect(body).toContain('laptop');
    expect(body).toContain('darwin');
    expect(body).toContain('abc123');
    expect(body).toContain('just now');
    expect(body).toContain('Ephemeral');
    expect(body).toContain('A revoked token was used');
    // A revoked host can be removed, but not revoked again.
    expect(body).not.toContain('>Revoke<');
    expect(body).toContain('Remove');
  });

  test('a host that never connected shows "never" as its last contact', () => {
    const { body } = render(HostCard, {
      props: { host: makeHost({ state: 'never_connected', lastSeenAt: null }) },
    });
    expect(body).toMatch(/Last contact<\/dt>\s*<dd[^>]*>never/);
    expect(body).toContain('No report yet.');
  });

  test('the server host has no revoke or remove actions', () => {
    const { body } = render(HostCard, {
      props: { host: makeHost({ kind: 'server', hostId: 'node-1', name: 'server' }) },
    });
    expect(body).toContain('This server');
    expect(body).not.toContain('Revoke');
    expect(body).not.toContain('Remove');
  });

  test('a managed host has a Revoke action and no Remove action', () => {
    const { body } = render(HostCard, { props: { host: makeHost({ managed: true }) } });
    expect(body).toContain('Managed');
    expect(body).toContain('>Revoke<');
    expect(body).not.toContain('>Remove<');
  });

  test('lists reported projects with server links and workspaces', () => {
    const { body } = render(HostCard, {
      props: {
        host: makeHost({
          report: {
            projects: [
              {
                repositoryId: 'github.com__owner__shared',
                remoteUrl: null,
                gitRoot: '/src/shared',
                serverProject: { id: 7, repositoryId: 'github.com__owner__shared' },
              },
              { repositoryId: 'local__notes', remoteUrl: null, gitRoot: null, serverProject: null },
            ],
            workspaces: [
              {
                repositoryId: 'github.com__owner__shared',
                path: '/src/shared-1',
                name: null,
                branch: 'feature',
                workspaceType: 1,
                locked: true,
                disabled: true,
              },
            ],
          },
        }),
      },
    });
    expect(body).toMatch(/href="\/projects\/7\/plans"[^>]*>github\.com__owner__shared</);
    expect(body).toMatch(/local__notes<\/span>\s*<span[^>]*>not on server/);
    expect(body).toContain('/src/shared-1');
    expect(body).toContain('feature');
    expect(body).toContain('primary');
    expect(body).toContain('locked');
    expect(body).toContain('disabled');
  });
});
