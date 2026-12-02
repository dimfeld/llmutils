import { getIssueTracker } from '../../../common/issue_tracker/factory.js';
import {
  projectUsesIssueTracker,
  resolveIssueTrackerTypeForSpec,
} from '../../../common/issue_tracker/routing.js';
import {
  ISSUE_TRACKER_DISPLAY_NAMES,
  type IssueTrackerClient,
  type IssueTrackerType,
} from '../../../common/issue_tracker/types.js';
import { log, warn } from '../../../logging.js';
import type { TimConfig } from '../../configSchema.js';
import type { PlanSchema } from '../../planSchema.js';

/** Trackers that have workflow states, so an agent run can move their issues. */
const TRACKERS_WITH_STATES: IssueTrackerType[] = ['linear', 'boardflow'];

/**
 * When an agent run starts, move the plan's linked issues that are waiting to be started
 * into an in-progress state. Each issue goes to its own tracker, so a project can use Linear
 * and Boardflow together. Only trackers that the project uses are changed.
 */
export async function moveIssuesToInProgressForAgentRun(
  planData: PlanSchema,
  config: TimConfig,
  projectId?: number
): Promise<void> {
  const issueRefs = [...new Set(planData.issue ?? [])];
  if (issueRefs.length === 0) {
    return;
  }

  // One client per tracker. A null value means that the tracker could not be set up.
  const clients = new Map<IssueTrackerType, IssueTrackerClient | null>();
  const getClient = async (trackerType: IssueTrackerType): Promise<IssueTrackerClient | null> => {
    if (!clients.has(trackerType)) {
      try {
        clients.set(
          trackerType,
          await getIssueTracker({ ...config, issueTracker: trackerType }, { projectId })
        );
      } catch (err) {
        warn(
          `Failed to initialize ${ISSUE_TRACKER_DISPLAY_NAMES[trackerType]} issue tracker for agent startup: ${err as Error}`
        );
        clients.set(trackerType, null);
      }
    }
    return clients.get(trackerType) ?? null;
  };

  for (const issueRef of issueRefs) {
    const trackerType = resolveIssueTrackerTypeForSpec(issueRef, config);
    if (
      !TRACKERS_WITH_STATES.includes(trackerType) ||
      !projectUsesIssueTracker(config, trackerType)
    ) {
      continue;
    }
    const trackerName = ISSUE_TRACKER_DISPLAY_NAMES[trackerType];

    const issueTracker = await getClient(trackerType);
    if (
      !issueTracker?.transitionIssueToInProgressIfReady ||
      !issueTracker.parseIssueIdentifier(issueRef)
    ) {
      continue;
    }

    try {
      const result = await issueTracker.transitionIssueToInProgressIfReady(issueRef);
      if (result.changed) {
        log(
          `Moved ${trackerName} issue ${result.identifier} from ${result.fromState} to ${result.toState}.`
        );
      } else if (result.reason === 'target-state-missing') {
        warn(
          `${trackerName} issue ${result.identifier} has no "In Progress" workflow state to move to.`
        );
      }

      const parent = result.parent;
      if (parent && 'error' in parent) {
        warn(
          `Failed to update parent ${trackerName} issue ${parent.identifier} of ${result.identifier}: ${parent.error}`
        );
      } else if (parent?.changed) {
        log(
          `Moved parent ${trackerName} issue ${parent.identifier} from ${parent.fromState} to ${parent.toState}.`
        );
      }
    } catch (err) {
      warn(`Failed to update ${trackerName} issue ${issueRef} before agent run: ${err as Error}`);
    }
  }
}
