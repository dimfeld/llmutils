// Each command that the web actions build must be accepted by the real `tim` program. The test only
// parses the arguments. It runs no action and no hook.

import type { Command } from 'commander';
import { describe, expect, test } from 'vitest';

import { program } from '../tim.js';
import {
  buildPlanActionCommand,
  buildPrActionCommand,
  type PlanCommandAction,
  type PrCommandAction,
} from './action_command.js';

const PR_URL = 'https://github.com/acme/app/pull/7';

/** Parses the arguments as commander does before it runs an action. */
function parse(args: string[]): { unknown: string[]; command: Command; operands: string[] } {
  let command: Command = program;
  let operands: string[] = [];
  let unknown = args;
  for (;;) {
    const parsed = command.parseOptions(unknown);
    operands = [...operands, ...parsed.operands];
    unknown = parsed.unknown;
    const child = command.commands.find(
      (candidate) => candidate.name() === operands[0] || candidate.aliases().includes(operands[0])
    );
    if (!child) return { unknown, command, operands };
    command = child;
    operands = operands.slice(1);
  }
}

function expectAccepted(args: string[]): void {
  const { unknown, command, operands } = parse(args);
  expect(unknown, args.join(' ')).toEqual([]);
  const declared = command.registeredArguments;
  expect(operands.length, args.join(' ')).toBeGreaterThanOrEqual(
    declared.filter((argument) => argument.required).length
  );
  if (!declared.some((argument) => argument.variadic)) {
    expect(operands.length, args.join(' ')).toBeLessThanOrEqual(declared.length);
  }
}

const prFix = {
  type: 'pr-fix',
  unattended: true,
  stack: true,
  executor: 'codex-cli',
  model: 'm',
} as const;
const chat = {
  type: 'chat',
  executor: 'codex',
  model: 'm',
  initialPrompt: '--not-an-option',
  title: 'A title',
} as const;

// A record of each action type, so that a new type needs an entry here.
const planActions: { [T in PlanCommandAction['type']]: PlanCommandAction & { type: T } } = {
  generate: { type: 'generate' },
  agent: { type: 'agent' },
  'agent-multi': { type: 'agent-multi', children: [{ planId: 13 }, { planId: 14 }] },
  chat,
  review: { type: 'review' },
  autoreview: { type: 'autoreview' },
  'review-guide': { type: 'review-guide', guideOnly: true },
  proof: { type: 'proof' },
  'proof-fix': { type: 'proof-fix' },
  'draft-preparation-proof': { type: 'draft-preparation-proof' },
  shell: { type: 'shell' },
  rebase: { type: 'rebase' },
  merge: { type: 'merge' },
  'update-docs': { type: 'update-docs' },
  'pr-create': { type: 'pr-create' },
  'pr-split': { type: 'pr-split' },
  'upload-artifacts': { type: 'upload-artifacts' },
  'pr-fix': prFix,
  'ci-fix': { type: 'ci-fix' },
};

const prActions: { [T in PrCommandAction['type']]: PrCommandAction & { type: T } } = {
  chat: { ...chat, headBranch: 'feature' },
  'pr-fix': prFix,
  'ci-fix': { type: 'ci-fix' },
  decide: {
    type: 'decide',
    message: '-1 first',
    itemIds: [1, 2],
    items: [{ prNumber: 7, sourceKey: 'thread:a', itemNumber: 1 }],
  },
  rebase: { type: 'rebase' },
  shell: { type: 'shell' },
  autoreview: { type: 'autoreview' },
  'review-guide': { type: 'review-guide', guideOnly: true },
  'draft-review': { type: 'draft-review', guide: true, review: true },
};

describe('the commands of the web actions', () => {
  test('the check finds an option that a command does not have', () => {
    expect(parse(['review', '12', '--no-terminal-input']).unknown).toEqual(['--no-terminal-input']);
  });

  test.each(Object.values(planActions))('plan action $type', (action) => {
    expectAccepted(buildPlanActionCommand(12, action).args);
  });

  test.each(Object.values(prActions))('PR action $type', (action) => {
    expectAccepted(buildPrActionCommand({ prUrl: PR_URL, prNumber: 7 }, action).args);
  });
});
