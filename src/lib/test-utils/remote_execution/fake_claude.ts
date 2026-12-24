// The fake `claude` process of the remote execution tests. It takes the first message of tim from
// stdin, does the work of the step with real `tim` and `git` commands, and writes stream-json.

import * as fs from 'node:fs';
import * as path from 'node:path';

const fakeDir = process.env.TIM_FAKE_DIR!;
const args = process.argv.slice(2);

async function readPrompt(): Promise<string> {
  const decoder = new TextDecoder();
  let buffered = '';
  for await (const chunk of Bun.stdin.stream()) {
    buffered += decoder.decode(chunk, { stream: true });
    const end = buffered.indexOf('\n');
    if (end === -1) continue;
    const message = JSON.parse(buffered.slice(0, end)) as {
      message: { content: string | Array<{ text?: string }> };
    };
    const { content } = message.message;
    return typeof content === 'string'
      ? content
      : content.map((part) => part.text ?? '').join('\n');
  }
  return buffered;
}

function emit(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ session_id: 'fake', ...message })}\n`);
}

function say(text: string): void {
  emit({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
}

function record(entry: Record<string, unknown>): void {
  fs.appendFileSync(path.join(fakeDir, 'claude.jsonl'), `${JSON.stringify(entry)}\n`);
}

function run(command: string[]): void {
  const result = Bun.spawnSync(command, { env: process.env, stdout: 'pipe', stderr: 'pipe' });
  record({
    command,
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`.slice(-4000),
  });
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(' ')} failed: ${result.stderr.toString()}`);
  }
}

/** Waits while the test holds the step with the given name. */
async function gate(name: string): Promise<void> {
  fs.writeFileSync(path.join(fakeDir, `reached-${name}`), '');
  while (fs.existsSync(path.join(fakeDir, `hold-${name}`))) {
    await Bun.sleep(50);
  }
}

const prompt = await readPrompt();
const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD']).stdout.toString().trim();
record({ prompt, args, cwd: process.cwd(), head });
emit({
  type: 'system',
  subtype: 'init',
  tools: [],
  mcp_servers: [],
  model: 'fake',
  cwd: process.cwd(),
});

const schemaIndex = args.indexOf('--json-schema');
let structured: unknown;
if (schemaIndex !== -1) {
  structured = {
    issues: [
      {
        severity: 'major',
        category: 'bug',
        content: 'The fake review found this.',
        file: 'feature.txt',
        line: '1',
        suggestion: 'Correct it.',
      },
    ],
    recommendations: [],
    actionItems: [],
  };
} else {
  const behavior = path.join(fakeDir, 'behavior.ts');
  const module = (await import(behavior)) as {
    default: (context: {
      prompt: string;
      say: typeof say;
      run: typeof run;
      gate: typeof gate;
    }) => Promise<void>;
  };
  await module.default({ prompt, say, run, gate });
}
emit({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Done.',
  duration_ms: 1,
  num_turns: 1,
  total_cost_usd: 0,
  ...(structured ? { structured_output: structured } : {}),
});
process.exit(0);
