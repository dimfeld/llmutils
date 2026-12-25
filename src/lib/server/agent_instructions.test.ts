import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { AGENT_INSTRUCTIONS_CHARACTER_LIMIT } from '$tim/agent_instructions.js';
import {
  ensureAgentMemory,
  resolveAgentDirectory,
  type AgentDirectoryOwner,
} from '$tim/agent_memory.js';

import { loadAgentInstructions, saveAgentInstructions } from './agent_instructions.js';

describe('agent instructions', () => {
  let tempDir: string;
  const overseer: AgentDirectoryOwner = { role: 'overseer' };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-instructions-test-'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const fileOf = (owner: AgentDirectoryOwner): string =>
    path.join(resolveAgentDirectory(owner), 'INSTRUCTIONS.md');

  test('gives an empty text for a missing file, and does not create it', async () => {
    expect(await loadAgentInstructions(overseer)).toBe('');
    expect(fs.existsSync(resolveAgentDirectory(overseer))).toBe(false);
  });

  test('creates the directory and keeps the exact text', async () => {
    const text = '  # Style\r\n\nBe brief. ✓\n\n';

    await saveAgentInstructions(overseer, text);

    expect(await loadAgentInstructions(overseer)).toBe(text);
    expect(fs.readFileSync(fileOf(overseer), 'utf8')).toBe(text);
    expect(fs.statSync(resolveAgentDirectory(overseer)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(fileOf(overseer)).mode & 0o777).toBe(0o600);
    await saveAgentInstructions(overseer, '');
    expect(await loadAgentInstructions(overseer)).toBe('');
  });

  test('does not change the memory', async () => {
    const memory = ensureAgentMemory(resolveAgentDirectory(overseer));
    fs.writeFileSync(path.join(memory, 'color.md'), 'blue');

    await saveAgentInstructions(overseer, 'Be brief.');

    expect(fs.readdirSync(memory).sort()).toEqual(['MEMORY.md', 'color.md']);
    expect(fs.readFileSync(path.join(memory, 'color.md'), 'utf8')).toBe('blue');
    expect(fs.readFileSync(path.join(memory, 'MEMORY.md'), 'utf8')).toBe('# Memory\n');
  });

  test('keeps the instructions of each agent apart', async () => {
    const owners: AgentDirectoryOwner[] = [
      overseer,
      { role: 'project', projectUuid: '11111111-1111-4111-8111-111111111111' },
      { role: 'project', projectUuid: '22222222-2222-4222-8222-222222222222' },
    ];
    for (const [index, owner] of owners.entries()) {
      await saveAgentInstructions(owner, `text ${index}`);
    }

    expect(await Promise.all(owners.map(loadAgentInstructions))).toEqual([
      'text 0',
      'text 1',
      'text 2',
    ]);
  });

  test('uses the configured directory of the overseer', async () => {
    const directory = path.join(tempDir, 'custom');

    await saveAgentInstructions({ role: 'overseer', configuredDirectory: directory }, 'custom');

    expect(fs.readFileSync(path.join(directory, 'INSTRUCTIONS.md'), 'utf8')).toBe('custom');
    expect(await loadAgentInstructions(overseer)).toBe('');
  });

  test('refuses a long text, and loads a long file in full', async () => {
    await saveAgentInstructions(overseer, 'kept');
    const long = 'x'.repeat(AGENT_INSTRUCTIONS_CHARACTER_LIMIT + 1);

    await expect(saveAgentInstructions(overseer, long)).rejects.toThrow('The limit is 16,000');
    expect(await loadAgentInstructions(overseer)).toBe('kept');

    fs.writeFileSync(fileOf(overseer), long);
    expect(await loadAgentInstructions(overseer)).toBe(long);
  });

  test('throws when the file cannot be read or written', async () => {
    fs.mkdirSync(fileOf(overseer), { recursive: true });

    await expect(saveAgentInstructions(overseer, 'text')).rejects.toThrow('EISDIR');
    await expect(loadAgentInstructions(overseer)).rejects.toThrow('EISDIR');
  });
});
