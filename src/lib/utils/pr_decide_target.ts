import type { PrDecisionsSummary, StackDecisionsSummary } from '#lib/server/pr_decisions.js';
import { SHEPHERD_BOT_FIX_COMMANDS } from '$tim/shepherd_bot/fix_commands.js';

/** The text becomes a command-line argument, so it must stay far below the limits of the OS. */
export const PR_DECIDE_MESSAGE_MAX_LENGTH = 20_000;

/** The PRs whose decisions a session on `pr` handles, without the PRs that have none. */
export function getDecideScope(
  stack: StackDecisionsSummary,
  pr: PrDecisionsSummary
): PrDecisionsSummary[] {
  return stack.prs.filter(
    (entry) => entry.decisions.length > 0 && pr.scopePrNumbers.includes(entry.prNumber)
  );
}

/** The label of the button that starts a session on `pr`. */
export function getDecideLabel(pr: PrDecisionsSummary): string {
  return `Decide ${pr.scopeCount}${pr.stacked ? ' (from root)' : ''}`;
}

/** What a session on `pr` handles. */
export function getDecideDescription(pr: PrDecisionsSummary): string {
  return pr.stacked
    ? `Decide the items of PR #${pr.prNumber} and of all PRs below it`
    : `Decide the items of PR #${pr.prNumber}`;
}

/**
 * The PR to start `tim pr decide` on for a whole stack: the PR whose decide session handles the
 * most decisions. A session on a PR also handles the PRs below it, so in a linear stack this is
 * the PR nearest to the tip. On a tie, the later PR (nearer the tip) wins.
 */
export function getStackDecideTarget(stack: StackDecisionsSummary): PrDecisionsSummary | null {
  let best: PrDecisionsSummary | null = null;
  for (const pr of stack.prs) {
    if (!best || pr.scopeCount >= best.scopeCount) {
      best = pr;
    }
  }
  return best;
}

/** The first active session that changes the branches of the stack, if one runs. */
export function findActiveStackSession(
  stack: Pick<StackDecisionsSummary, 'stackPrUrls'>,
  hasActiveSessionForPr: (
    prUrl: string,
    command: string[]
  ) => { active: boolean; connectionId?: string }
): { active: boolean; connectionId?: string } | undefined {
  return stack.stackPrUrls
    .map((url) => hasActiveSessionForPr(url, [...SHEPHERD_BOT_FIX_COMMANDS]))
    .find((session) => session.active);
}
