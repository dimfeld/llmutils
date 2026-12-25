import type { ApprovalTarget, ProtectedOperation } from '$tim/db/agent_approval.js';
import type { AgentScope } from '$tim/db/agent_scope.js';

/** The sessions that an agent can start together without the approval of the user. */
export const MAX_UNAPPROVED_SESSIONS = 3;

interface OperationPolicy {
  /** Whether a project agent can do it, in its own project. The overseer can do each operation. */
  projectAgent: boolean;
  /** An action with more targets needs an approval. */
  unapprovedTargets: number;
}

const OPERATION_POLICIES: Record<ProtectedOperation, OperationPolicy> = {
  delete_plan: { projectAgent: true, unapprovedTargets: 0 },
  delete_project: { projectAgent: false, unapprovedTargets: 0 },
  remove_host: { projectAgent: false, unapprovedTargets: 0 },
  revoke_host: { projectAgent: false, unapprovedTargets: 0 },
  merge_pr: { projectAgent: true, unapprovedTargets: 0 },
  enable_auto_merge: { projectAgent: true, unapprovedTargets: 0 },
  start_sessions: { projectAgent: true, unapprovedTargets: MAX_UNAPPROVED_SESSIONS },
  start_plan_actions: { projectAgent: true, unapprovedTargets: MAX_UNAPPROVED_SESSIONS },
  start_pr_actions: { projectAgent: true, unapprovedTargets: MAX_UNAPPROVED_SESSIONS },
};

/**
 * The one check of the protected actions of agents. Throws when the agent cannot do the action at
 * all. Else tells if the action can run now, or needs the approval of the user on a card. A request
 * of the user in a message does not replace the card.
 *
 * `count` is the number of targets that the limit applies to, when it is not only `targets`.
 */
export function checkAgentAction(
  scope: AgentScope,
  operation: ProtectedOperation,
  targets: readonly ApprovalTarget[],
  count: number = targets.length
): 'allowed' | 'approval' {
  const policy = OPERATION_POLICIES[operation];
  if (targets.length === 0) throw new Error('The action has no target.');
  if (scope.kind === 'project') {
    if (!policy.projectAgent) {
      throw new Error('A project agent cannot do this action. Only the overseer can propose it.');
    }
    if (targets.some((target) => target.projectId !== scope.projectId)) {
      throw new Error('A project agent can do this action only in its own project.');
    }
  }
  return count > policy.unapprovedTargets ? 'approval' : 'allowed';
}
