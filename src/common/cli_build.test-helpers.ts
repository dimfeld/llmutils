import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { CLAUDE_MCP_ENTRY_POINT, CLI_ENTRY_POINT } from './cli_build.js';

/** A tiny `tim` that prints the embedded revision, or tells whether it finds its side file. */
const TIM_SOURCE = `import { existsSync } from 'node:fs';
import * as path from 'node:path';

declare const __TIM_BUILD_REVISION__: string;

if (process.argv.includes('side-file')) {
  console.log(existsSync(path.join(path.dirname(process.execPath), 'claude_code/tim_mcp.js')));
} else {
  console.log(\`\${__TIM_BUILD_REVISION__} (built in a test)\`);
}
`;

export function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
}

/** Commits all changes, and returns the new revision. */
export function commitAll(root: string): string {
  git(root, 'add', '-A');
  git(root, 'commit', '--allow-empty', '-m', 'change');
  return git(root, 'rev-parse', 'HEAD');
}

/** Makes a git checkout with the tim CLI entry points and an ignored `node_modules`. */
export async function createSourceRepo(root: string): Promise<string> {
  await fs.mkdir(path.join(root, 'node_modules'), { recursive: true });
  for (const [file, content] of [
    [CLI_ENTRY_POINT, TIM_SOURCE],
    [CLAUDE_MCP_ENTRY_POINT, "console.log('mcp');\n"],
    ['.gitignore', 'node_modules\n*.ignored\n'],
  ]) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  }
  git(root, 'init', '--quiet');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test User');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'config', 'core.hooksPath', '/dev/null');
  return commitAll(root);
}
