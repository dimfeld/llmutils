import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  comparePatchMaps,
  computePatchMap,
  isPatchIdentityIgnored,
  mergeOntoNewBase,
  parseNameStatusZ,
  runGit,
} from './patch_identity.js';

describe('isPatchIdentityIgnored', () => {
  test.each([
    'README.md',
    'docs/guide.MDX',
    'src/a.test.ts',
    'src/a.spec.js',
    'src/lib/Widget.svelte.e2e.test.ts',
    'pkg/handler_test.go',
    'app/test_models.py',
    'app/models_test.py',
    'spec/models/user_spec.rb',
    'src/__tests__/a.ts',
    'tests/integration.rs',
    'test/fixtures/data.json',
  ])('ignores %s', (filePath) => {
    expect(isPatchIdentityIgnored(filePath)).toBe(true);
  });

  test.each([
    'src/a.ts',
    'bun.lock',
    'package-lock.json',
    'Cargo.lock',
    'tsconfig.json',
    '.github/workflows/ci.yml',
    'src/testing.ts',
    'src/contest/a.ts',
  ])('keeps %s', (filePath) => {
    expect(isPatchIdentityIgnored(filePath)).toBe(false);
  });
});

test('parseNameStatusZ reads renames and plain entries', () => {
  expect(parseNameStatusZ('M\0src/a.ts\0R087\0old.ts\0new.ts\0D\0gone.ts\0')).toEqual([
    { path: 'src/a.ts', oldPath: null },
    { path: 'new.ts', oldPath: 'old.ts' },
    { path: 'gone.ts', oldPath: null },
  ]);
});

test('comparePatchMaps lists changed, added, and removed paths', () => {
  expect(comparePatchMaps({ a: '1', b: '2', c: '3' }, { a: '1', b: 'x', d: '4' })).toEqual([
    'b',
    'c',
    'd',
  ]);
});

describe('in a Git repository', () => {
  let repo: string;

  async function git(...args: string[]): Promise<string> {
    return (await runGit(repo, args)).trim();
  }

  async function write(file: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await fs.writeFile(path.join(repo, file), content);
  }

  async function commit(message: string): Promise<string> {
    await git('add', '-A');
    await git('commit', '-q', '-m', message);
    return await git('rev-parse', 'HEAD');
  }

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-patch-identity-'));
    await git('init', '-q', '-b', 'main');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test');
    await git('config', 'commit.gpgsign', 'false');
  });

  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  test('the map has renames and deletions, and leaves out Markdown and test files', async () => {
    await write('src/old.ts', 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
    await write('src/gone.ts', 'gone\n');
    const base = await commit('base');
    await fs.rename(path.join(repo, 'src/old.ts'), path.join(repo, 'src/new.ts'));
    await fs.rm(path.join(repo, 'src/gone.ts'));
    await write('README.md', 'docs\n');
    await write('src/new.test.ts', 'test\n');
    await write('bun.lock', 'lock\n');
    const head = await commit('change');

    const map = await computePatchMap(repo, base, head);
    expect(Object.keys(map).toSorted()).toEqual(['bun.lock', 'src/gone.ts', 'src/new.ts']);
  });

  test('mergeOntoNewBase reports a conflict when the base changed the same lines', async () => {
    await write('src/a.ts', 'one\n');
    const oldBase = await commit('base');
    await git('checkout', '-q', '-b', 'feature');
    await write('src/a.ts', 'feature\n');
    const checked = await commit('feature');
    await git('checkout', '-q', 'main');
    await write('src/a.ts', 'main\n');
    const newBase = await commit('main');

    const merged = await mergeOntoNewBase(repo, { oldBase, newBase, checkedCommit: checked });
    expect(merged.status).toBe('conflict');
  });
});
