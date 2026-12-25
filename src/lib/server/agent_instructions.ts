import * as fs from 'node:fs/promises';

import {
  AGENT_INSTRUCTIONS_CHARACTER_LIMIT,
  agentInstructionsPath,
  readAgentInstructions,
} from '$tim/agent_instructions.js';
import {
  makeAgentDirectory,
  resolveAgentDirectory,
  type AgentDirectoryOwner,
} from '$tim/agent_memory.js';

/** The full text of the instructions of an agent, also when it is longer than the limit. */
export function loadAgentInstructions(owner: AgentDirectoryOwner): Promise<string> {
  return readAgentInstructions(agentInstructionsPath(resolveAgentDirectory(owner)));
}

export async function saveAgentInstructions(
  owner: AgentDirectoryOwner,
  content: string
): Promise<void> {
  if (content.length > AGENT_INSTRUCTIONS_CHARACTER_LIMIT) {
    const limit = AGENT_INSTRUCTIONS_CHARACTER_LIMIT.toLocaleString('en-US');
    const length = content.length.toLocaleString('en-US');
    throw new Error(`The instructions have ${length} characters. The limit is ${limit}.`);
  }
  const directory = resolveAgentDirectory(owner);
  makeAgentDirectory(directory);
  // Written in place. A rename over the file would replace a read-only file or a symlink.
  await fs.writeFile(agentInstructionsPath(directory), content, { mode: 0o600 });
}
