// Command handler for `tim mark-complete`.
// Marks the plan's work complete. Refuses while follow-up items are open.

import type { Command } from 'commander';
import { getGitRoot } from '../../common/git.js';
import { log } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { markPlanComplete } from '../plans/mark_done.js';

export async function handleMarkCompleteCommand(
  planId: number,
  options: { commit?: boolean },
  command: Command
): Promise<void> {
  const globalOpts = command.parent?.opts() ?? {};
  const gitRoot = (await getGitRoot()) || process.cwd();
  const config = await loadEffectiveConfig(globalOpts.config);
  await markPlanComplete(planId, { commit: options.commit }, gitRoot, config, globalOpts.config);
  log(
    'If you started subagents, use ListTimAgents to check for active subagents and use StopTimAgent to shut down any that remain.'
  );
}
