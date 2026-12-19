import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import yaml from 'yaml';
import { handleAddCommand } from './add.js';
import { resolvePlanByNumericId } from '../plans.js';
import { startTitleServer, TITLE_SERVER_API_KEYS, titleResponse } from '../test_title_server.js';

describe('tim add with details', () => {
  let tempDir: string;
  let tasksDir: string;
  let configPath: string;

  beforeEach(async () => {
    // Create temporary directory structure
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-test-add-details-'));
    tasksDir = path.join(tempDir, 'tasks');
    await fs.mkdir(tasksDir, { recursive: true });

    // Create config file that points to tasks directory
    configPath = path.join(tempDir, '.rmfilter', 'tim.yml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      yaml.stringify({
        paths: {
          tasks: tasksDir,
        },
        modelApiKeys: TITLE_SERVER_API_KEYS,
      })
    );
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('should add plan with inline details', async () => {
    const title = ['Test', 'Plan'];
    const details = '## Overview\nThis is a test plan\n\n## Details\nWith multiple sections';
    const options = {
      details,
    };
    const command = {
      parent: {
        opts: () => ({ config: configPath }),
      },
    };

    await handleAddCommand(title, options, command);

    const { plan } = await resolvePlanByNumericId(1, tempDir);

    expect(plan.title).toBe('Test Plan');
    expect(plan.details).toBe(details);
  });

  test('should add plan with details from file', async () => {
    const title = ['Test', 'Plan'];
    const detailsContent =
      '## Research\nFound important information\n\n## Approach\nDo this and that';

    // Create details file
    const detailsFile = path.join(tempDir, 'details.md');
    await fs.writeFile(detailsFile, detailsContent);

    const options = {
      detailsFile,
    };
    const command = {
      parent: {
        opts: () => ({ config: configPath }),
      },
    };

    await handleAddCommand(title, options, command);

    const { plan } = await resolvePlanByNumericId(1, tempDir);

    expect(plan.title).toBe('Test Plan');
    expect(plan.details).toBe(detailsContent);
  });

  test('should work without details (existing behavior)', async () => {
    const title = ['Test', 'Plan'];
    const options = {};
    const command = {
      parent: {
        opts: () => ({ config: configPath }),
      },
    };

    await handleAddCommand(title, options, command);

    const { plan } = await resolvePlanByNumericId(1, tempDir);

    expect(plan.title).toBe('Test Plan');
    expect(plan.details).toBe('');
  });

  test('should handle multiline details with special characters', async () => {
    const title = ['Test', 'Plan'];
    const details =
      '## Code Example\n```typescript\nconst x = { foo: "bar" };\n```\n\n## Notes\n- Item 1\n- Item 2';
    const options = {
      details,
    };
    const command = {
      parent: {
        opts: () => ({ config: configPath }),
      },
    };

    await handleAddCommand(title, options, command);

    const { plan } = await resolvePlanByNumericId(1, tempDir);

    expect(plan.details).toBe(details);
  });

  test('should handle empty details string', async () => {
    const title = ['Test', 'Plan'];
    const options = {
      details: '',
    };
    const command = {
      parent: {
        opts: () => ({ config: configPath }),
      },
    };

    await handleAddCommand(title, options, command);

    const { plan } = await resolvePlanByNumericId(1, tempDir);

    expect(plan.title).toBe('Test Plan');
    expect(plan.details).toBe('');
  });

  test('should handle details from file with YAML-like content', async () => {
    const title = ['Test', 'Plan'];
    const detailsContent = '## Config\n```yaml\nkey: value\nlist:\n  - item1\n  - item2\n```';

    const detailsFile = path.join(tempDir, 'details.md');
    await fs.writeFile(detailsFile, detailsContent);

    const options = {
      detailsFile,
    };
    const command = {
      parent: {
        opts: () => ({ config: configPath }),
      },
    };

    await handleAddCommand(title, options, command);

    const { plan } = await resolvePlanByNumericId(1, tempDir);

    expect(plan.title).toBe('Test Plan');
    expect(plan.details).toBe(detailsContent);
  });

  test('should combine details with other options', async () => {
    const title = ['Test', 'Plan'];
    const details = '## Overview\nThis is a high priority plan';
    const options = {
      details,
      priority: 'high',
      status: 'in_progress',
      temp: true,
    };
    const command = {
      parent: {
        opts: () => ({ config: configPath }),
      },
    };

    await handleAddCommand(title, options, command);

    const { plan } = await resolvePlanByNumericId(1, tempDir);

    expect(plan.title).toBe('Test Plan');
    expect(plan.details).toBe(details);
    expect(plan.priority).toBe('high');
    expect(plan.status).toBe('in_progress');
    expect(plan.temp).toBe(true);
  });

  test('should throw error if details file does not exist', async () => {
    const title = ['Test', 'Plan'];
    const options = {
      detailsFile: path.join(tempDir, 'nonexistent.md'),
    };
    const command = {
      parent: {
        opts: () => ({ config: configPath }),
      },
    };

    await expect(handleAddCommand(title, options, command)).rejects.toThrow();
  });

  test('generates a title from the details when there is none', async () => {
    const server = startTitleServer(() => titleResponse('Add CSV export'));
    try {
      const command = { parent: { opts: () => ({ config: configPath }) } };
      await handleAddCommand([], { details: 'Export reports as CSV' }, command);

      const { plan } = await resolvePlanByNumericId(1, tempDir);
      expect(plan.title).toBe('Add CSV export');
      expect(plan.details).toBe('Export reports as CSV');
      expect(server.requests).toHaveLength(1);
    } finally {
      await server.stop();
    }
  });

  test('rejects a plan with no title and no details', async () => {
    const command = { parent: { opts: () => ({ config: configPath }) } };
    await expect(handleAddCommand([], {}, command)).rejects.toThrow('Plan title is required');

    const detailsFile = path.join(tempDir, 'empty.md');
    await fs.writeFile(detailsFile, ' \n');
    await expect(handleAddCommand([], { detailsFile }, command)).rejects.toThrow(
      'Plan title is required'
    );
    await expect(resolvePlanByNumericId(1, tempDir)).rejects.toThrow();
  });
});
