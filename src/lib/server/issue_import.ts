import {
  combineRmprOptions,
  parseCommandOptionsFromComment,
  type RmprOptions,
} from '$common/comment_options.js';
import type { Database } from 'bun:sqlite';
import { isDirectoryProject } from './directory_project.js';
import { getGitRepository } from '$common/git.js';
import {
  getAvailableTrackers,
  getAvailableTrackersForProject,
  getIssueTracker,
} from '$common/issue_tracker/factory.js';
import { createLinearClient } from '$common/linear.js';
import {
  getDefaultIssueTrackerType,
  getProjectIssueTrackerTypes,
  resolveIssueTrackerTypeForSpec,
} from '$common/issue_tracker/routing.js';
import { readDotEnvFromDirectory } from '$common/env.js';
import {
  ISSUE_TRACKER_DISPLAY_NAMES,
  type IssueTrackerType,
  type IssueWithComments,
} from '$common/issue_tracker/types.js';
import { loadEffectiveConfig } from '$tim/configLoader.js';
import { getRepositoryIdentity } from '$tim/assignments/workspace_identifier.js';
import {
  applyBlockingIssueDependencies,
  reserveImportedPlanStartId,
  writeImportedPlansToDbTransactionally,
  type PendingImportedPlanWrite,
} from '$tim/commands/import/import_helpers.js';
import {
  createStubPlanFromIssue,
  parseIssueInput,
  type IssueInstructionData,
} from '$tim/issue_utils.js';
import type { PlanSchema, PlanWithLegacyMetadata } from '$tim/planSchema.js';
import { loadPlansFromDb } from '$tim/plans_db.js';
import { resolvePlanByNumericId } from '$tim/plans.js';
import { getPreferredProjectGitRoot } from '$tim/workspace/workspace_info.js';
import { getServerContext } from './init.js';

export type IssueImportMode = 'single' | 'separate' | 'merged';

export interface SelectedIssueContent {
  selectedParentContent: number[];
  selectedChildIndices: number[];
  selectedChildContent: Record<number, number[]>;
}

export interface CreatePlansFromIssueOptions {
  simple?: boolean;
  basePlan?: number;
}

export interface IssueTrackerStatus {
  available: boolean;
  /** The default tracker, or the tracker that fetched an issue. */
  trackerType: IssueTrackerType;
  /** All trackers that the project uses and that have credentials. The default is first. */
  trackerTypes: IssueTrackerType[];
  displayName: string;
  supportsHierarchical: boolean;
}

export interface ImportBasePlanCandidate {
  planId: number;
  uuid?: string;
  title: string;
  status: PlanSchema['status'];
  updatedAt?: string;
}

function getTrackerDisplayName(trackerType: IssueTrackerType): string {
  return ISSUE_TRACKER_DISPLAY_NAMES[trackerType];
}

function normalizeSelectionIndexes(indexes: number[], maxIndex: number): number[] {
  if (maxIndex < 0) {
    return [];
  }

  return [...new Set(indexes)]
    .filter((index) => Number.isInteger(index) && index >= 0 && index <= maxIndex)
    .toSorted((a, b) => a - b);
}

function extractSelectedContent(issueData: IssueWithComments, selectedIndexes: number[]): string[] {
  // Callers always pass indexes through normalizeSelectionIndexes first,
  // which already deduplicates and sorts.
  const content: string[] = [];

  for (const index of selectedIndexes) {
    if (index === 0) {
      const body = issueData.issue.body?.trim();
      if (body) {
        content.push(body);
      }
      continue;
    }

    const comment = issueData.comments[index - 1];
    const body = comment?.body?.trim();
    if (body) {
      content.push(body);
    }
  }

  return content;
}

function buildSuggestedFileName(issueData: IssueWithComments): string {
  return `issue-${issueData.issue.number}-${issueData.issue.title.replace(/[^a-zA-Z0-9]+/g, '-')}.md`.toLowerCase();
}

function getIssueInstructionData(
  issueData: IssueWithComments,
  selectedContentIndexes: number[],
  options?: { skipRmprOptions?: boolean }
): IssueInstructionData {
  const selectedContent = extractSelectedContent(issueData, selectedContentIndexes);
  return {
    suggestedFileName: buildSuggestedFileName(issueData),
    issue: {
      ...issueData.issue,
      html_url: issueData.issue.htmlUrl,
    },
    plan: selectedContent.join('\n\n'),
    rmprOptions: options?.skipRmprOptions ? null : getRmprOptions(issueData),
  };
}

function getRmprOptions(issueData: IssueWithComments): RmprOptions | null {
  let rmprOptions: RmprOptions | null = null;
  if (issueData.issue.body) {
    rmprOptions = parseCommandOptionsFromComment(issueData.issue.body).options;
  }
  for (const comment of issueData.comments) {
    if (!comment.body) {
      continue;
    }
    const commentOptions = parseCommandOptionsFromComment(comment.body).options;
    if (!commentOptions) {
      continue;
    }
    rmprOptions = rmprOptions ? combineRmprOptions(rmprOptions, commentOptions) : commentOptions;
  }

  return rmprOptions;
}

function findPlanByIssueUrl(
  plans: Map<number, PlanSchema>,
  issueUrl: string
): PlanSchema | undefined {
  for (const plan of plans.values()) {
    if ((plan.issue ?? [])[0] === issueUrl) {
      return plan;
    }
  }
  return undefined;
}

function appendMissingSegments(
  existingDetails: string | undefined,
  candidateSegments: string[]
): { details: string; newSegments: string[] } {
  const current = existingDetails ?? '';
  const newSegments = candidateSegments.filter((segment) => !current.includes(segment));
  if (newSegments.length === 0) {
    return { details: current, newSegments: [] };
  }

  let updated = current.trim();
  if (updated && !updated.endsWith('\n')) {
    updated += '\n';
  }
  if (updated) {
    updated += '\n';
  }
  updated += newSegments.join('\n\n');

  return { details: updated, newSegments };
}

function hasSelectableIssueContent(issueData: IssueWithComments): boolean {
  return Boolean(
    issueData.issue.body?.trim() || issueData.comments.some((comment) => comment.body?.trim())
  );
}

function getTimestamp(value: string | undefined): number {
  if (!value) {
    return 0;
  }

  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function isEligibleImportBasePlan(plan: PlanSchema, now: Date): boolean {
  if (plan.status !== 'done') {
    return true;
  }

  const updatedAt = getTimestamp(plan.updatedAt);
  if (updatedAt === 0) {
    return false;
  }

  return now.getTime() - updatedAt <= 7 * 24 * 60 * 60 * 1000;
}

function getImportBasePlanCandidatesFromPlans(
  plans: Iterable<PlanSchema>
): ImportBasePlanCandidate[] {
  const now = new Date();
  return [...plans]
    .filter((plan) => isEligibleImportBasePlan(plan, now))
    .map((plan) => ({
      planId: plan.id,
      uuid: plan.uuid,
      title: plan.title ?? `Plan ${plan.id}`,
      status: plan.status,
      updatedAt: plan.updatedAt,
    }))
    .toSorted(
      (a, b) => getTimestamp(b.updatedAt) - getTimestamp(a.updatedAt) || b.planId - a.planId
    );
}

export async function getImportBasePlanCandidates(
  projectId: number
): Promise<ImportBasePlanCandidate[]> {
  const { db } = await getServerContext();
  const repoRoot = getPreferredProjectGitRoot(db, projectId);
  if (!repoRoot) {
    return [];
  }

  const repository = await getRepositoryIdentity({ cwd: repoRoot });
  const { plans } = loadPlansFromDb(repoRoot, repository.repositoryId);
  return getImportBasePlanCandidatesFromPlans(plans.values());
}

async function getPreferredProjectLinearApiKey(projectId?: number): Promise<string | undefined> {
  if (projectId === undefined) {
    return undefined;
  }

  const { db } = await getServerContext();
  const preferredGitRoot = getPreferredProjectGitRoot(db, projectId);
  if (!preferredGitRoot) {
    return undefined;
  }

  const workspaceEnv = await readDotEnvFromDirectory(preferredGitRoot);
  return workspaceEnv?.LINEAR_API_KEY?.trim() || undefined;
}

async function getIssueTrackerForImport(
  trackerType: IssueTrackerType,
  config: Awaited<ReturnType<typeof loadEffectiveConfig>>,
  projectId?: number
) {
  if (trackerType === 'linear') {
    const preferredApiKey = await getPreferredProjectLinearApiKey(projectId);
    if (preferredApiKey) {
      return createLinearClient({
        type: 'linear',
        apiKey: preferredApiKey,
      });
    }
  }

  return getIssueTracker(config, { projectId });
}

export async function fetchIssueForImport(
  identifier: string,
  mode: IssueImportMode,
  gitRoot: string,
  projectId?: number,
  options: { trackerType?: IssueTrackerType } = {}
): Promise<{ issueData: IssueWithComments; tracker: IssueTrackerStatus }> {
  const loadedConfig = await loadEffectiveConfig(undefined, { cwd: gitRoot });
  // In a project with more than one tracker, the identifier picks the tracker.
  const trackerType =
    options.trackerType ?? resolveIssueTrackerTypeForSpec(identifier, loadedConfig);
  // getIssueTracker() picks the tracker from the config, so make the config agree.
  const config =
    loadedConfig.issueTracker === trackerType
      ? loadedConfig
      : { ...loadedConfig, issueTracker: trackerType };
  const trackerStatus = await getIssueTrackerStatusFromType(trackerType, projectId);
  if (!trackerStatus.available) {
    throw new Error(`${trackerStatus.displayName} issue tracker is not configured`);
  }

  const trimmedIdentifier = identifier.trim();
  if (!trimmedIdentifier) {
    throw new Error(
      'Invalid issue identifier. Enter an issue ID, issue URL, or branch name containing the issue ID.'
    );
  }

  const parsedInput = parseIssueInput(trimmedIdentifier);

  const issueTracker = await getIssueTrackerForImport(trackerType, config, projectId);
  const supportsHierarchical = Boolean(issueTracker.fetchIssueWithChildren);

  // parseIssueInput handles common formats (bare numbers, URLs, branch names).
  // If it doesn't recognize the identifier, pass it through directly to the tracker
  // which supports additional formats (e.g. owner/repo#123, #123, owner/repo/123).
  let trackerIdentifier: string;
  if (parsedInput?.isBranchName) {
    trackerIdentifier = parsedInput.identifier;
    if (trackerType === 'github' && /^\d+$/.test(trackerIdentifier)) {
      const repository = await getGitRepository(gitRoot);
      trackerIdentifier = `${repository}#${trackerIdentifier}`;
    }
  } else if (parsedInput) {
    trackerIdentifier = trimmedIdentifier;
    if (trackerType === 'github' && /^\d+$/.test(trackerIdentifier)) {
      const repository = await getGitRepository(gitRoot);
      trackerIdentifier = `${repository}#${trackerIdentifier}`;
    }
  } else {
    // Unrecognized format — pass directly to tracker
    trackerIdentifier = trimmedIdentifier;
  }

  const issueData =
    mode !== 'single' && supportsHierarchical
      ? await issueTracker.fetchIssueWithChildren!(trackerIdentifier)
      : await issueTracker.fetchIssue(trackerIdentifier);

  return {
    issueData,
    tracker: {
      ...trackerStatus,
      displayName: issueTracker.getDisplayName(),
      supportsHierarchical,
    },
  };
}

export async function createPlansFromIssue(
  projectId: number,
  issueData: IssueWithComments,
  mode: IssueImportMode,
  selectedContent: SelectedIssueContent,
  options?: CreatePlansFromIssueOptions
): Promise<{ planUuid: string }> {
  const { db } = await getServerContext();
  const repoRoot = getPreferredProjectGitRoot(db, projectId);
  if (!repoRoot) {
    throw new Error('Project does not have a git root configured');
  }

  const repository = await getRepositoryIdentity({ cwd: repoRoot });
  const { plans: allPlans } = loadPlansFromDb(repoRoot, repository.repositoryId);
  const simple = options?.simple === true;
  const selectedBasePlan = options?.basePlan;
  if (selectedBasePlan !== undefined) {
    const validBasePlans = new Set(
      getImportBasePlanCandidatesFromPlans(allPlans.values()).map((plan) => plan.planId)
    );
    if (!validBasePlans.has(selectedBasePlan)) {
      throw new Error('Selected base plan is no longer available for this project.');
    }
  }
  const createImportedStubPlan = (issueInstruction: IssueInstructionData, planId: number) => {
    const plan = simple
      ? createStubPlanFromIssue(issueInstruction, planId, { simple })
      : createStubPlanFromIssue(issueInstruction, planId);
    if (selectedBasePlan !== undefined) {
      plan.basePlan = selectedBasePlan;
    }
    applyBlockingIssueDependencies(plan, issueInstruction.issue.blockedBy, allPlans);
    return plan;
  };
  const assertNotSelfBasePlan = (planId: number) => {
    if (selectedBasePlan === planId) {
      throw new Error(`basePlan cannot refer to the imported plan (${planId})`);
    }
  };

  const children = issueData.children ?? [];
  const normalizedParentContent = normalizeSelectionIndexes(
    selectedContent.selectedParentContent,
    issueData.comments.length
  );
  const selectedChildIndices = [...new Set(selectedContent.selectedChildIndices)]
    .filter((index) => Number.isInteger(index) && index >= 0 && index < children.length)
    .toSorted((a, b) => a - b);
  const normalizedChildContent = Object.fromEntries(
    selectedChildIndices.map((index) => [
      index,
      normalizeSelectionIndexes(
        selectedContent.selectedChildContent[index] ?? [],
        children[index].comments.length
      ),
    ])
  );

  const parentExtracted = extractSelectedContent(issueData, normalizedParentContent);

  const pendingWrites: PendingImportedPlanWrite[] = [];
  let parentPlanId = 0;

  if (mode === 'single' || selectedChildIndices.length === 0) {
    const parentIssueUrl = issueData.issue.htmlUrl;
    const existingParentPlan = findPlanByIssueUrl(allPlans, parentIssueUrl);
    const parentInstruction = getIssueInstructionData(issueData, normalizedParentContent);
    if (existingParentPlan) {
      const resolvedParentPlan = await resolvePlanByNumericId(existingParentPlan.id, repoRoot);
      const currentPlan = resolvedParentPlan.plan as PlanWithLegacyMetadata;
      const { details: updatedDetails, newSegments } = appendMissingSegments(currentPlan.details, [
        ...parentExtracted,
      ]);
      const rmprOptions = getRmprOptions(issueData);
      const rmfilterChanged =
        rmprOptions?.rmfilter &&
        JSON.stringify(currentPlan.rmfilter) !== JSON.stringify(rmprOptions.rmfilter);
      const titleChanged = currentPlan.title !== issueData.issue.title;
      const hasNewContent = newSegments.length > 0;
      const simpleChanged = simple && currentPlan.simple !== true;
      const basePlanChanged =
        selectedBasePlan !== undefined && currentPlan.basePlan !== selectedBasePlan;

      parentPlanId = currentPlan.id;
      assertNotSelfBasePlan(parentPlanId);
      if (
        !titleChanged &&
        !rmfilterChanged &&
        !hasNewContent &&
        !simpleChanged &&
        !basePlanChanged
      ) {
        if (!currentPlan.uuid) {
          throw new Error('Failed to determine imported plan UUID');
        }
        return { planUuid: currentPlan.uuid };
      }

      const updatedPlan: PlanWithLegacyMetadata = {
        ...currentPlan,
        title: issueData.issue.title,
        details: updatedDetails,
        updatedAt: new Date().toISOString(),
      };
      if (rmprOptions?.rmfilter) {
        updatedPlan.rmfilter = rmprOptions.rmfilter;
      }
      if (simpleChanged) {
        updatedPlan.simple = true;
      }
      if (basePlanChanged) {
        updatedPlan.basePlan = selectedBasePlan;
      }
      pendingWrites.push({ plan: updatedPlan, filePath: null });
    } else {
      if (parentExtracted.length === 0 && hasSelectableIssueContent(issueData)) {
        throw new Error('Select at least one parent content item with non-empty text to import.');
      }
      parentPlanId = await reserveImportedPlanStartId(repoRoot, 1);
      const parentPlan = createImportedStubPlan(parentInstruction, parentPlanId);
      pendingWrites.push({ plan: parentPlan, filePath: null });
    }
  } else if (mode === 'separate') {
    const parentIssueUrl = issueData.issue.htmlUrl;
    const existingParentPlan = findPlanByIssueUrl(allPlans, parentIssueUrl);
    const parentInstruction = getIssueInstructionData(issueData, normalizedParentContent);
    const existingChildren = new Map<number, PlanSchema | undefined>();
    const childExtracted = new Map<number, string[]>();
    for (const childIndex of selectedChildIndices) {
      existingChildren.set(
        childIndex,
        findPlanByIssueUrl(allPlans, children[childIndex].issue.htmlUrl)
      );
      const extracted = extractSelectedContent(
        children[childIndex],
        normalizedChildContent[childIndex] ?? []
      );
      childExtracted.set(childIndex, extracted);
    }
    const hasAnyContent =
      parentExtracted.length > 0 ||
      [...childExtracted.values()].some((content) => content.length > 0);
    const hasSelectableContent =
      hasSelectableIssueContent(issueData) ||
      selectedChildIndices.some((index) => hasSelectableIssueContent(children[index]));
    const needsNewPlans =
      !existingParentPlan || selectedChildIndices.some((index) => !existingChildren.get(index));
    if (needsNewPlans && !hasAnyContent && hasSelectableContent) {
      throw new Error('Select at least one parent or subissue content item to import.');
    }

    const existingChildPlans = selectedChildIndices.map((index) => existingChildren.get(index));
    const newPlansCount =
      (existingParentPlan ? 0 : 1) + existingChildPlans.filter((plan) => !plan).length;
    const startId =
      newPlansCount > 0 ? await reserveImportedPlanStartId(repoRoot, newPlansCount) : 0;
    let nextPlanId = startId;

    let parentPlan: PlanSchema;
    let shouldWriteParent = false;
    if (existingParentPlan) {
      const resolvedParentPlan = await resolvePlanByNumericId(existingParentPlan.id, repoRoot);
      const currentParentPlan = resolvedParentPlan.plan;
      parentPlanId = currentParentPlan.id;
      const { details: updatedDetails, newSegments } = appendMissingSegments(
        currentParentPlan.details,
        [parentInstruction.plan.trim()]
      );
      const titleChanged = currentParentPlan.title !== issueData.issue.title;
      const hasNewContent = newSegments.length > 0;
      const simpleChanged = simple && currentParentPlan.simple !== true;
      const basePlanChanged =
        selectedBasePlan !== undefined && currentParentPlan.basePlan !== selectedBasePlan;
      assertNotSelfBasePlan(parentPlanId);
      shouldWriteParent = titleChanged || hasNewContent || simpleChanged || basePlanChanged;
      if (shouldWriteParent) {
        parentPlan = {
          ...currentParentPlan,
          title: issueData.issue.title,
          details: updatedDetails,
          updatedAt: new Date().toISOString(),
        };
        if (simpleChanged) {
          parentPlan.simple = true;
        }
        if (basePlanChanged) {
          parentPlan.basePlan = selectedBasePlan;
        }
      } else {
        parentPlan = currentParentPlan;
      }
    } else {
      parentPlanId = nextPlanId;
      nextPlanId++;
      parentPlan = createImportedStubPlan(parentInstruction, parentPlanId);
      shouldWriteParent = true;
    }

    const childIds: number[] = [];
    for (let index = 0; index < selectedChildIndices.length; index++) {
      const childIssueIndex = selectedChildIndices[index];
      const childIssue = children[childIssueIndex];
      const childInstruction = getIssueInstructionData(
        childIssue,
        normalizedChildContent[childIssueIndex] ?? [],
        { skipRmprOptions: true }
      );
      const existingChildPlan = existingChildPlans[index];
      let childPlan: PlanSchema;
      let childPlanId: number;
      let shouldWriteChild = false;

      if (existingChildPlan) {
        const resolvedChildPlan = await resolvePlanByNumericId(existingChildPlan.id, repoRoot);
        const currentChildPlan = resolvedChildPlan.plan;
        childPlanId = currentChildPlan.id;
        const { details: updatedDetails, newSegments } = appendMissingSegments(
          currentChildPlan.details,
          [childInstruction.plan.trim()]
        );
        const titleChanged = currentChildPlan.title !== childIssue.issue.title;
        const hasNewContent = newSegments.length > 0;
        const parentChanged = currentChildPlan.parent !== parentPlanId;
        const simpleChanged = simple && currentChildPlan.simple !== true;
        const basePlanChanged =
          selectedBasePlan !== undefined && currentChildPlan.basePlan !== selectedBasePlan;
        assertNotSelfBasePlan(childPlanId);
        shouldWriteChild =
          titleChanged || hasNewContent || parentChanged || simpleChanged || basePlanChanged;
        if (shouldWriteChild) {
          childPlan = {
            ...currentChildPlan,
            title: childIssue.issue.title,
            details: updatedDetails,
            parent: parentPlanId,
            updatedAt: new Date().toISOString(),
          };
          if (simpleChanged) {
            childPlan.simple = true;
          }
          if (basePlanChanged) {
            childPlan.basePlan = selectedBasePlan;
          }
        } else {
          childPlan = currentChildPlan;
        }
      } else {
        childPlanId = nextPlanId;
        nextPlanId++;
        childPlan = createImportedStubPlan(childInstruction, childPlanId);
        childPlan.parent = parentPlanId;
        shouldWriteChild = true;
      }

      childIds.push(childPlanId);
      if (shouldWriteChild) {
        pendingWrites.push({ plan: childPlan, filePath: null });
      }
    }

    const originalDependencies = parentPlan.dependencies ?? [];
    const updatedDependencies = [...new Set([...originalDependencies, ...childIds])];
    const dependenciesChanged =
      updatedDependencies.length !== originalDependencies.length ||
      updatedDependencies.some(
        (dependencyId, index) => dependencyId !== originalDependencies[index]
      );
    if (dependenciesChanged) {
      shouldWriteParent = true;
      parentPlan = {
        ...parentPlan,
        dependencies: updatedDependencies,
        updatedAt: new Date().toISOString(),
      };
    } else if (shouldWriteParent) {
      parentPlan = {
        ...parentPlan,
        dependencies: updatedDependencies,
      };
    }

    if (!existingParentPlan && childIds.length > 0) {
      // A new parent must exist before the children that reference it, but the
      // parent's dependencies point at those children. Create the parent first
      // without the child dependencies, then add them in the final parent write.
      pendingWrites.unshift({
        plan: {
          ...parentPlan,
          dependencies: (parentPlan.dependencies ?? []).filter(
            (dependencyId) => !childIds.includes(dependencyId)
          ),
        },
        filePath: null,
        syncOnly: true,
      });
    }

    if (shouldWriteParent) {
      pendingWrites.push({ plan: parentPlan, filePath: null });
    }
  } else {
    const parentIssueUrl = issueData.issue.htmlUrl;
    const existingParentPlan = findPlanByIssueUrl(allPlans, parentIssueUrl);
    const parentInstruction = getIssueInstructionData(issueData, normalizedParentContent);
    const mergedDetailsSegments: string[] = [];
    if (parentInstruction.plan.trim()) {
      mergedDetailsSegments.push(parentInstruction.plan.trim());
    }

    const mergedIssueUrls = new Set<string>([issueData.issue.htmlUrl]);
    for (const childIssueIndex of selectedChildIndices) {
      const childIssue = children[childIssueIndex];
      const childInstruction = getIssueInstructionData(
        childIssue,
        normalizedChildContent[childIssueIndex] ?? []
      );
      mergedIssueUrls.add(childIssue.issue.htmlUrl);
      if (!childInstruction.plan.trim()) {
        continue;
      }
      mergedDetailsSegments.push(
        `## Subissue ${childIssue.issue.number}: ${childIssue.issue.title}\n\n${childInstruction.plan.trim()}`
      );
    }

    if (existingParentPlan) {
      const resolvedParentPlan = await resolvePlanByNumericId(existingParentPlan.id, repoRoot);
      const currentParentPlan = resolvedParentPlan.plan;
      parentPlanId = currentParentPlan.id;
      const { details: updatedDetails, newSegments } = appendMissingSegments(
        currentParentPlan.details,
        mergedDetailsSegments
      );
      const updatedIssueUrls = [
        ...new Set([...(currentParentPlan.issue ?? []), ...mergedIssueUrls]),
      ];
      const issueUrlsChanged =
        updatedIssueUrls.length !== (currentParentPlan.issue ?? []).length ||
        updatedIssueUrls.some((url, index) => url !== (currentParentPlan.issue ?? [])[index]);
      const titleChanged = currentParentPlan.title !== issueData.issue.title;
      const hasNewContent = newSegments.length > 0;
      const simpleChanged = simple && currentParentPlan.simple !== true;
      const basePlanChanged =
        selectedBasePlan !== undefined && currentParentPlan.basePlan !== selectedBasePlan;
      assertNotSelfBasePlan(parentPlanId);
      if (
        !titleChanged &&
        !hasNewContent &&
        !issueUrlsChanged &&
        !simpleChanged &&
        !basePlanChanged
      ) {
        if (!currentParentPlan.uuid) {
          throw new Error('Failed to determine imported plan UUID');
        }
        return { planUuid: currentParentPlan.uuid };
      }

      const parentPlan: PlanSchema = {
        ...currentParentPlan,
        title: issueData.issue.title,
        details: updatedDetails,
        issue: updatedIssueUrls,
        updatedAt: new Date().toISOString(),
      };
      if (simpleChanged) {
        parentPlan.simple = true;
      }
      if (basePlanChanged) {
        parentPlan.basePlan = selectedBasePlan;
      }
      pendingWrites.push({ plan: parentPlan, filePath: null });
    } else {
      if (mergedDetailsSegments.length === 0) {
        throw new Error('Select at least one parent or subissue content item to import.');
      }
      parentPlanId = await reserveImportedPlanStartId(repoRoot, 1);
      const parentPlan = createImportedStubPlan(parentInstruction, parentPlanId);
      parentPlan.details = mergedDetailsSegments.join('\n\n');
      parentPlan.issue = [...mergedIssueUrls];
      pendingWrites.push({ plan: parentPlan, filePath: null });
    }
  }

  if (pendingWrites.length === 0) {
    const existingParentPlan = allPlans.get(parentPlanId);
    if (!existingParentPlan?.uuid) {
      throw new Error('Failed to determine imported plan UUID');
    }
    return { planUuid: existingParentPlan.uuid };
  }

  const persistedWrites = await writeImportedPlansToDbTransactionally(repoRoot, pendingWrites);
  // Match by position, because a persisted plan can have a different ID than the requested one.
  const parentIndex = pendingWrites
    .filter((entry) => !entry.syncOnly)
    .findIndex((entry) => entry.plan.id === parentPlanId);
  const parentUuid = persistedWrites[parentIndex]?.plan.uuid ?? allPlans.get(parentPlanId)?.uuid;
  if (!parentUuid) {
    throw new Error('Failed to determine imported plan UUID');
  }

  return { planUuid: parentUuid };
}

async function getIssueTrackerStatusFromType(
  trackerType: IssueTrackerType,
  projectId?: number
): Promise<IssueTrackerStatus> {
  const available = await isTrackerAvailableForProject(trackerType, projectId);
  return {
    available,
    trackerType,
    trackerTypes: available ? [trackerType] : [],
    displayName: getTrackerDisplayName(trackerType),
    supportsHierarchical: trackerType === 'linear',
  };
}

async function isTrackerAvailableForProject(
  trackerType: IssueTrackerType,
  projectId?: number
): Promise<boolean> {
  if (trackerType === 'linear' && (await getPreferredProjectLinearApiKey(projectId))) {
    return true;
  }
  const availableTrackers = projectId
    ? await getAvailableTrackersForProject(projectId)
    : getAvailableTrackers();
  return availableTrackers[trackerType];
}

export async function getIssueTrackerStatus(
  db: Database,
  projectId: number
): Promise<IssueTrackerStatus> {
  // Import Issue is a Git feature, so a directory project does not have it.
  const gitRoot = isDirectoryProject(db, projectId)
    ? null
    : getPreferredProjectGitRoot(db, projectId);
  if (!gitRoot) {
    return {
      available: false,
      trackerType: 'github',
      trackerTypes: [],
      displayName: getTrackerDisplayName('github'),
      supportsHierarchical: false,
    };
  }
  const config = await loadEffectiveConfig(undefined, { cwd: gitRoot });
  const defaultTracker = getDefaultIssueTrackerType(config);

  // A project can use more than one tracker. Import works when any of them has credentials.
  const trackerTypes: IssueTrackerType[] = [];
  for (const trackerType of getProjectIssueTrackerTypes(config)) {
    if (await isTrackerAvailableForProject(trackerType, projectId)) {
      trackerTypes.push(trackerType);
    }
  }

  return {
    available: trackerTypes.length > 0,
    trackerType: trackerTypes[0] ?? defaultTracker,
    trackerTypes,
    displayName: (trackerTypes.length > 0 ? trackerTypes : [defaultTracker])
      .map(getTrackerDisplayName)
      .join(' or '),
    supportsHierarchical: trackerTypes.includes('linear'),
  };
}
