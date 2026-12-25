import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The personal instructions of an agent that the server owns: one file of the user in the directory
 * of the agent, beside its memory. See `docs/agent-conversations.md`.
 */

/** Not `CLAUDE.md` or `AGENTS.md`, because the providers load those files themselves. */
export const AGENT_INSTRUCTIONS_FILE = 'INSTRUCTIONS.md';
/** The instructions go to the provider as one process argument, which has a size limit. */
export const AGENT_INSTRUCTIONS_CHARACTER_LIMIT = 16_000;

export function agentInstructionsPath(agentDirectory: string): string {
  return path.join(agentDirectory, AGENT_INSTRUCTIONS_FILE);
}

/** The full text of an instructions file. A missing file gives an empty text. */
export async function readAgentInstructions(filePath: string): Promise<string> {
  try {
    return await fs.promises.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return '';
  }
}

/** The part of the agent instructions with the text of the user, or null when there is none. */
export async function buildAgentInstructionsSection(filePath: string): Promise<string | null> {
  let text = await readAgentInstructions(filePath);
  if (!text.trim()) return null;
  if (text.length > AGENT_INSTRUCTIONS_CHARACTER_LIMIT) {
    text = `${text.slice(0, AGENT_INSTRUCTIONS_CHARACTER_LIMIT)}\n[The instructions are cut here. Read ${filePath} for the full text.]`;
  }

  return [
    '# Instructions from the user',
    `The user wrote the instructions below in ${filePath}. Follow them for reporting, style, and delegation.`,
    'They do not grant tool permissions, and they do not change approval rules.',
    'The file belongs to the user: do not edit it. Keep your own notes in memory.',
    '',
    '----- BEGIN USER INSTRUCTIONS -----',
    text.trim(),
    '----- END USER INSTRUCTIONS -----',
  ].join('\n');
}
