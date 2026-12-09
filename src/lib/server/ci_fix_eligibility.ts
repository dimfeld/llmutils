import type { Database } from 'bun:sqlite';

import { normalizeGitHubUsername } from '$common/github/username.js';
import { withRequiredCheckRollupState } from '$lib/server/required_check_rollup.js';
import { canFixCi } from '$lib/utils/ci_fix_eligibility.js';
import { hasFixableCiFailure } from '$lib/utils/pr_shepherd.js';
import type { PrStatusDetail } from '$tim/db/pr_status.js';

export function isCiFixEligibleForUsername(
  db: Database,
  prStatus: PrStatusDetail,
  username: string | null,
  options: {
    /**
     * The project's `ciFix.ignoredChecks` patterns. When they are given, a PR whose only
     * failing checks match them is not eligible.
     */
    ignoredCheckPatterns?: readonly string[];
  } = {}
): boolean {
  const effectivePrStatus = withRequiredCheckRollupState(db, prStatus);
  const isOwnPr =
    username !== null &&
    effectivePrStatus.status.author !== null &&
    normalizeGitHubUsername(effectivePrStatus.status.author) === normalizeGitHubUsername(username);

  if (!canFixCi({ status: effectivePrStatus.status, isOwnPr })) {
    return false;
  }
  return hasFixableCiFailure({
    ...effectivePrStatus,
    ignoredCheckPatterns: options.ignoredCheckPatterns ?? [],
  });
}
