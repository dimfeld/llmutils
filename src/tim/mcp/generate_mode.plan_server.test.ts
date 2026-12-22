import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { FastMCP } from 'fastmcp';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createCheckout } from '../../lib/test-utils/git_remote.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { clearAllTimCaches } from '../../testing.js';
import { writeRunnerConfig } from '../commands/runner.js';
import { getDefaultConfig } from '../configSchema.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getPlansByProject } from '../db/plan.js';
import type { Project } from '../db/project.js';
import { refreshPlanData } from '../plan_server/refresh.js';
import { registerGenerateMode } from './generate_mode.js';

type Handler = (args?: Record<string, unknown>) => Promise<unknown>;

describe('the MCP server on a remote host', () => {
  let tempDir: string;
  let checkout: string;
  let originalCwd: string;
  let server: PlanServerFixture;
  let project: Project;
  let planUuid: string;
  let handlers: Map<string, Handler>;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-mcp-remote-')));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    checkout = await createCheckout(path.join(tempDir, 'app'), 'https://github.com/acme/app.git');
    await fs.mkdir(path.join(checkout, '.tim', 'config'), { recursive: true });
    await fs.writeFile(path.join(checkout, '.tim', 'config', 'tim.yml'), '{}\n');
    originalCwd = process.cwd();
    process.chdir(checkout);

    server = new PlanServerFixture();
    project = server.addProject('github.com__acme__app', 'App');
    planUuid = await server.addPlan(project, 1);
    server.attach(getDatabase());
    await refreshPlanData(getDatabase(), { cwd: checkout });
    server.requests.length = 0;

    handlers = new Map();
    const add = (entry: Record<string, any>): void => {
      handlers.set(entry.uri ?? entry.uriTemplate ?? entry.name, (args) =>
        entry.execute
          ? entry.execute(args, { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } })
          : entry.load(args)
      );
    };
    registerGenerateMode(
      {
        addPrompt: add,
        addTool: add,
        addResource: add,
        addResourceTemplate: add,
      } as unknown as FastMCP,
      { config: getDefaultConfig(), gitRoot: checkout }
    );
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    server.close();
    closeDatabaseForTesting();
    clearAllTimCaches();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function call(name: string, args?: Record<string, unknown>): Promise<string> {
    return JSON.stringify(await handlers.get(name)!(args));
  }

  test('each handler gets the newest data first', async () => {
    expect(handlers.size).toBe(11);
    for (const [name, handler] of handlers) {
      const { manifestCount } = server;
      // Some handlers refuse these arguments. The refresh comes before that.
      await handler({ plan: 1, planId: '1' }).catch(() => undefined);
      expect({ name, refreshes: server.manifestCount - manifestCount }).toEqual({
        name,
        refreshes: 1,
      });
    }
  });

  test('a tool, a resource, and a prompt give a change that the server got later', async () => {
    const reads: Array<[string, Record<string, unknown>]> = [
      ['get-plan', { plan: 1 }],
      ['tim://plans/{planId}', { planId: '1' }],
      ['load-plan', { plan: '1' }],
    ];
    for (const [name, args] of reads) {
      const text = `Text before ${name}`;
      await server.setText(planUuid, 'details', text);
      expect(await call(name, args)).toContain(text);
    }
    await server.addPlan(project, 2, { title: 'Later plan' });
    expect(await call('tim://plans/list')).toContain('Later plan');
  });

  test('the write tools change the server', async () => {
    await call('update-plan-details', { plan: 1, details: 'Text of the agent', append: false });
    expect(server.readPlan(planUuid).details).toContain('Text of the agent');
    await call('create-plan', { title: 'Plan of the agent' });
    expect(getPlansByProject(server.db, project.id).map(({ plan_id }) => plan_id)).toEqual([1, 2]);
  });

  test('without a server, a tool gives the copy', async () => {
    server.stopServer();
    expect(await call('get-plan', { plan: 1 })).toContain('First text');
  });

  test('the stdio server gives current data after its command ended', async () => {
    const { serverUrl, hostId, token } = server.runner;
    await writeRunnerConfig({ server: serverUrl, hostId, token });
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(import.meta.dirname, '..', 'tim.ts'), 'mcp-server'],
        cwd: checkout,
        env: { ...(process.env as Record<string, string>), TIM_LOAD_GLOBAL_CONFIG: '1' },
        stderr: 'ignore',
      })
    );
    try {
      const getPlan = async (): Promise<string> =>
        JSON.stringify(await client.callTool({ name: 'get-plan', arguments: { plan: 1 } }));
      await server.setText(planUuid, 'details', 'Text after the start');
      expect(await getPlan()).toContain('Text after the start');
      server.stopServer();
      expect(await getPlan()).toContain('Text after the start');
    } finally {
      await client.close();
    }
  });
});
