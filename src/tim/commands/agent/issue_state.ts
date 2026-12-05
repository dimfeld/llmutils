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
import { getDatabase } from '../../db/database.js';
import { getProjectById } from '../../db/project.js';
import { loadPlansFromDb } from '../../plans_db.js';
import type { TimConfig } from '../../configSchema.js';
import type { PlanSchema } from '../../planSchema.js';
import { findBoardflowAncestorIssue } from '../../boardflow_plan_links.js';

/**
 * The plans of the project, when the plan has a parent and the project uses Boardflow, so that
 * the agent start can find the Boardflow issue of an ancestor. Undefined otherwise or on error.
 */
export function loadPlansForBoardflowAncestor(
  config: TimConfig,
  projectId: number | undefined,
  planData: Pick<PlanSchema, 'parent'>
): Map<number, PlanSchema> | undefined {
  if (projectId === undefined || planData.parent === undefined) {
    return undefined;
  }
  if (!projectUsesIssueTracker(config, 'boardflow')) {
    return undefined;
  }
  try {
    const project = getProjectById(getDatabase(), projectId);
    return project ? loadPlansFromDb('', project.repository_id).plans : undefined;
  } catch (err) {
    warn(`Could not load the parent plans to find a Boardflow issue: ${err as Error}`);
    return undefined;
  }
}

/** Trackers that have workflow states, so an agent run can move their issues. */
const TRACKERS_WITH_STATES: IssueTrackerType[] = ['linear', 'boardflow'];

/**
 * When an agent run starts, move the plan's linked issues that are waiting to be started
 * into an in-progress state. Each issue goes to its own tracker, so a project can use Linear
 * and Boardflow together. Only trackers that the project uses are changed.
 *
 * Child plans of a Boardflow-linked plan have no Boardflow issues of their own. When
 * `plansById` is given, the Boardflow issue of the nearest linked ancestor also moves.
 */
export async function moveIssuesToInProgressForAgentRun(
  planData: PlanSchema,
  config: TimConfig,
  projectId?: number,
  options: { plansById?: ReadonlyMap<number, PlanSchema> } = {}
): Promise<void> {
  const ancestorIssue =
    options.plansById && projectUsesIssueTracker(config, 'boardflow')
      ? findBoardflowAncestorIssue(planData, options.plansById)
      : null;
  const issueRefs = [
    ...new Set([...(planData.issue ?? []), ...(ancestorIssue ? [ancestorIssue.url] : [])]),
  ];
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
          `Moved ${trackerName} issue ${result.identifier} from ${result.fromState} to ${result.toState}` +
            (result.assignedTo ? ` and assigned it to ${result.assignedTo}.` : '.')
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
