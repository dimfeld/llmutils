import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  buildAgentMemoryInstructions,
  ensureAgentMemory,
  MEMORY_INDEX_CHARACTER_LIMIT,
  resolveAgentDirectory,
} from './agent_memory.js';

describe('agent memory', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-test-'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('HOME', path.join(tempDir, 'home'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const agents = (): string => path.join(tempDir, 'config', 'tim', 'agents');

  test('gives each agent its own directory, without a checkout', () => {
    const first = '11111111-1111-4111-8111-111111111111';
    const second = '22222222-2222-4222-8222-222222222222';

    expect(resolveAgentDirectory({ role: 'overseer' })).toBe(path.join(agents(), 'overseer'));
    expect(resolveAgentDirectory({ role: 'project', projectUuid: first })).toBe(
      path.join(agents(), 'projects', first)
    );
    expect(resolveAgentDirectory({ role: 'project', projectUuid: second })).toBe(
      path.join(agents(), 'projects', second)
    );
  });

  test('refuses a project UUID that is not a UUID', () => {
    expect(() =>
      resolveAgentDirectory({ role: 'project', projectUuid: '../../overseer' })
    ).toThrow();
  });

  test('uses a configured overseer directory, also with "~/"', () => {
    const absolute = path.join(tempDir, 'notes');

    expect(resolveAgentDirectory({ role: 'overseer', configuredDirectory: absolute })).toBe(
      absolute
    );
    expect(resolveAgentDirectory({ role: 'overseer', configuredDirectory: '~/notes' })).toBe(
      path.join(os.homedir(), 'notes')
    );
  });

  test('creates the memory directory and the index on the first use', () => {
    const memory = ensureAgentMemory(path.join(tempDir, 'agent'));

    expect(memory).toBe(path.join(tempDir, 'agent', 'memory'));
    expect(fs.statSync(memory).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(path.join(memory, 'MEMORY.md'), 'utf8')).toBe('# Memory\n');
  });

  test('does not change an existing index or note', () => {
    const memory = path.join(tempDir, 'agent', 'memory');
    fs.mkdirSync(memory, { recursive: true });
    const files = { 'MEMORY.md': '- [Color](color.md) — blue', 'color.md': 'blue\r\n' };
    for (const [name, text] of Object.entries(files)) {
      fs.writeFileSync(path.join(memory, name), text);
    }

    ensureAgentMemory(path.join(tempDir, 'agent'));

    expect(fs.readdirSync(memory).sort()).toEqual(['MEMORY.md', 'color.md']);
    for (const [name, text] of Object.entries(files)) {
      expect(fs.readFileSync(path.join(memory, name), 'utf8')).toBe(text);
    }
  });

  test('gives the rules, the path, and the current index', async () => {
    const memory = ensureAgentMemory(path.join(tempDir, 'agent'));
    fs.writeFileSync(path.join(memory, 'MEMORY.md'), '- [Color](color.md) — blue\n');

    const instructions = await buildAgentMemoryInstructions('overseer', memory);

    expect(instructions).toContain(memory);
    expect(instructions).toContain('one file for each fact');
    expect(instructions).toContain('about work across projects');
    expect(instructions).toContain(
      '----- BEGIN MEMORY INDEX -----\n- [Color](color.md) — blue\n----- END MEMORY INDEX -----'
    );
  });

  test('has no notes without an index', async () => {
    const instructions = await buildAgentMemoryInstructions('overseer', tempDir);
    expect(instructions).toContain('(no notes)');
  });

  test('does not hide other read errors', async () => {
    fs.mkdirSync(path.join(tempDir, 'MEMORY.md'));
    await expect(buildAgentMemoryInstructions('overseer', tempDir)).rejects.toThrow('EISDIR');
  });

  test('cuts a long index', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'MEMORY.md'),
      `${'x'.repeat(MEMORY_INDEX_CHARACTER_LIMIT)}the end`
    );

    const instructions = await buildAgentMemoryInstructions('overseer', tempDir);

    expect(instructions).toContain('The index is cut here. Read ');
    expect(instructions).not.toContain('the end');
    expect(instructions.length).toBeLessThan(MEMORY_INDEX_CHARACTER_LIMIT + 3_000);
  });
});
