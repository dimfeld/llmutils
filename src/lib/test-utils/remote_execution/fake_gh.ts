// The fake `gh` command of the remote execution tests. It records each call, and has no network.
// After `gh pr create`, `gh pr list` gives the new pull request.

import * as fs from 'node:fs';
import * as path from 'node:path';

const args = process.argv.slice(2);
const directory = process.env.TIM_FAKE_DIR!;
const created = path.join(directory, 'pr-created');
const url = 'https://github.com/acme/app/pull/1';
fs.appendFileSync(path.join(directory, 'gh.jsonl'), `${JSON.stringify(args)}\n`);
if (args[0] === 'pr' && args[1] === 'list') {
  process.stdout.write(`${JSON.stringify(fs.existsSync(created) ? [{ url }] : [])}\n`);
}
if (args[0] === 'pr' && args[1] === 'create') {
  fs.writeFileSync(created, '');
  process.stdout.write(`${url}\n`);
}
