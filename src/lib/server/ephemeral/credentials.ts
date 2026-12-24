import * as fs from 'node:fs/promises';

import type { CredentialReference } from '$tim/configSchema.js';

/** Reads a secret. An error names the variable or the file, and never contains the secret. */
export async function readCredential(reference: CredentialReference): Promise<string> {
  let value: string;
  let source: string;
  if ('env' in reference) {
    source = `environment variable ${reference.env}`;
    const variable = process.env[reference.env];
    if (variable === undefined) {
      throw new Error(`The ${source} is not set`);
    }
    value = variable;
  } else {
    source = `file ${reference.file}`;
    try {
      value = await fs.readFile(reference.file, 'utf-8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
      throw new Error(`Could not read the ${source}: ${code}`);
    }
  }

  const secret = value.trim();
  if (!secret) {
    throw new Error(`The ${source} is empty`);
  }
  return secret;
}
