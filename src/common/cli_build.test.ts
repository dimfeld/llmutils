import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { getSourceRevision, webBuildDefines } from './cli_build.js';
import { createSourceRepo } from './cli_build.test-helpers.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-cli-build-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('getSourceRevision', () => {
  test('returns the full SHA of a clean checkout, also with ignored and unrelated files', async () => {
    const sha = await createSourceRepo(root);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    await fs.writeFile(path.join(root, 'src/local.ignored'), 'x');
    await fs.writeFile(path.join(root, 'notes.md'), 'x');
    expect(await getSourceRevision(root)).toBe(sha);
  });

  test.each(['src/tim/tim.ts', 'src/new_file.ts', 'package.json', 'tsconfig.build.json'])(
    'is dirty after a change to %s',
    async (file) => {
      const sha = await createSourceRepo(root);
      await fs.appendFile(path.join(root, file), '\n');
      expect(await getSourceRevision(root)).toBe(`${sha}-dirty`);
    }
  );

  test('returns null without a checkout at the source root', async () => {
    expect(await getSourceRevision(root)).toBeNull();
    await createSourceRepo(root);
    expect(await getSourceRevision(path.join(root, 'src'))).toBeNull();
  });
});

test('the web build never defines the build time, and works without a revision', async () => {
  expect(await webBuildDefines(root)).toEqual({
    __TIM_BUILD_SOURCE_ROOT__: JSON.stringify(root),
  });

  const sha = await createSourceRepo(root);
  expect(await webBuildDefines(root)).toEqual({
    __TIM_BUILD_SOURCE_ROOT__: JSON.stringify(root),
    __TIM_BUILD_REVISION__: JSON.stringify(sha),
  });
});
