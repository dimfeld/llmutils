import type { AgentEventAttribution } from '$tim/db/agent_conversation.js';

import { planHref, prHref, sessionHref } from './object_hrefs.js';
import type { SessionToolTarget } from './session_tool_state.js';

/** The links of a report of tim about a session: to the session, and to its plan or PR. */
export function sessionAttribution(
  kind: AgentEventAttribution['kind'],
  { session, row }: SessionToolTarget
): AgentEventAttribution {
  const projectId = row?.project_id ?? session?.projectId ?? null;
  const info = session?.sessionInfo;
  const plan = planHref(projectId, info?.planUuid ?? null);
  const pr = plan
    ? null
    : prHref(projectId, info?.linkedPrNumber ?? null, info?.linkedPrUrl ?? null);
  return {
    kind,
    sessionHref: session ? sessionHref(session.connectionId) : null,
    work: plan
      ? { href: plan, label: 'Open plan' }
      : pr
        ? { href: pr.href, label: 'Open PR' }
        : null,
  };
}
