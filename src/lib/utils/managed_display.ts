// The words for managed machines and their launches in the web interface.

import type { ChatLaunchProvider } from '#lib/types/chat_launch.js';
import type { ManagedLaunchView } from '#lib/types/managed.js';
import type { ManagedMachinePhase, ManagedPlanAction } from '$tim/db/managed_machine.js';

export const MANAGED_ACTION_LABELS: Record<ManagedPlanAction, string> = {
  generate: 'Generate',
  agent: 'Run Agent',
  review: 'Review',
  proof: 'Generate Proof',
};

export const MANAGED_PHASE_LABELS: Record<ManagedMachinePhase, string> = {
  creating: 'The server creates the machine',
  setup: 'Setup in progress',
  online: 'Working',
  finishing: 'The server checks the work',
  idle: 'Idle',
  hibernated: 'Asleep',
  needs_attention: 'Needs attention',
  destroying: 'The server deletes the machine',
  destroyed: 'Deleted',
};

/** What can happen to the account of the user when a launch goes to the provider. */
export function describeProviderCost({ label, limits }: ChatLaunchProvider): string {
  return (
    `A launch can create a machine that ${label} bills. After its work, the machine stays awake ` +
    `for ${limits.idleMinutes} minutes, then sleeps for up to ${limits.sleepRetentionHours} hours ` +
    `before tim deletes it. At most ${limits.maxActiveMachines} machines are active. ` +
    'More launches wait.'
  );
}

/** The short form of `describeProviderCost`, for a compact row. */
export function describeProviderCostShort({ limits }: ChatLaunchProvider): string {
  return (
    `Billed machine: awake ${limits.idleMinutes} min, then asleep up to ` +
    `${limits.sleepRetentionHours} h. Max ${limits.maxActiveMachines} active; more wait.`
  );
}

export function describeLaunchState(view: ManagedLaunchView): string {
  switch (view.state) {
    case 'queued':
      return `Waits for a managed machine. Position ${view.position} in the queue.`;
    case 'assigned':
      return 'The machine is in preparation.';
    case 'running':
      return 'Running.';
    case 'completed':
      return 'Completed.';
    case 'failed':
      return 'Failed.';
    case 'cancelled':
      return 'Cancelled.';
    case 'unknown':
      return 'The state is not known. The server continues to check it.';
  }
}

export function describeLaunchSubject(view: ManagedLaunchView): string {
  if (view.action) {
    const plan = view.planNumber === null ? 'a removed plan' : `plan #${view.planNumber}`;
    return `${MANAGED_ACTION_LABELS[view.action]} for ${plan}`;
  }
  const chat = view.prNumber === null ? 'Chat' : `Chat for PR #${view.prNumber}`;
  return view.chatTitle ? `${chat}: ${view.chatTitle}` : chat;
}
