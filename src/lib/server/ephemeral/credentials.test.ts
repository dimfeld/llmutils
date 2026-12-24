import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { readCredential } from './credentials.js';

const VARIABLE = 'TIM_TEST_CREDENTIAL';

describe('readCredential', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-credential-'));
  });

  afterEach(async () => {
    delete process.env[VARIABLE];
    await fs.rm(directory, { recursive: true, force: true });
  });

  test('reads and trims a variable or a file', async () => {
    process.env[VARIABLE] = ' from-env\n';
    expect(await readCredential({ env: VARIABLE })).toBe('from-env');

    const file = path.join(directory, 'token');
    await fs.writeFile(file, 'from-file\n');
    expect(await readCredential({ file })).toBe('from-file');
  });

  test('errors name the source', async () => {
    await expect(readCredential({ env: VARIABLE })).rejects.toThrow(`${VARIABLE} is not set`);
    process.env[VARIABLE] = ' ';
    await expect(readCredential({ env: VARIABLE })).rejects.toThrow(`${VARIABLE} is empty`);

    const file = path.join(directory, 'token');
    await expect(readCredential({ file })).rejects.toThrow(`${file}: ENOENT`);
    await fs.writeFile(file, '\n');
    await expect(readCredential({ file })).rejects.toThrow(`${file} is empty`);
  });
});
