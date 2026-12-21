import { $ } from 'bun';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** Creates `<root>/remotes/<name>.git`, a bare repository with one commit. Returns its path. */
export async function createBareRepository(root: string, name: string): Promise<string> {
  const bare = path.join(root, 'remotes', `${name}.git`);
  const seed = path.join(root, `seed-${name}`);
  await fs.mkdir(bare, { recursive: true });
  await fs.mkdir(seed, { recursive: true });
  await $`git init --bare -b main`.cwd(bare).quiet();
  await $`git init -b main`.cwd(seed).quiet();
  await fs.writeFile(path.join(seed, 'README.md'), '# Test\n');
  await $`git add README.md`.cwd(seed).quiet();
  await $`git -c user.name=Test -c user.email=test@example.com commit -m init`.cwd(seed).quiet();
  await $`git push ${bare} main`.cwd(seed).quiet();
  return bare;
}

/** Creates an empty checkout, with an origin remote when `origin` is given. */
export async function createCheckout(directory: string, origin?: string): Promise<string> {
  await fs.mkdir(directory, { recursive: true });
  await $`git init -b main`.cwd(directory).quiet();
  if (origin) await $`git remote add origin ${origin}`.cwd(directory).quiet();
  return directory;
}
