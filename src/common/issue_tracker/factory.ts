/**
 * Issue tracker factory implementation
 *
 * This module provides a factory for creating issue tracker clients based on
 * configuration, following the same pattern as model_factory.ts. It handles
 * client instantiation, API key validation, and provides helpful error messages.
 */

import { createGitHubClient } from './github.js';
import { createLinearClient } from '../linear.js';
import { readDotEnvFromDirectory } from '../env.js';
import { loadEffectiveConfig } from '../../tim/configLoader.js';
import { debugLog } from '../../logging.js';
import { resolveGitHubToken } from '../github/token.js';
import { getDatabase } from '../../tim/db/database.js';
import { getPrimaryWorkspacePath } from '../../tim/db/workspace.js';
import type { TimConfig } from '../../tim/configSchema.js';
import type { IssueTrackerClient, IssueTrackerConfig, IssueTrackerRegistry } from './types.js';

/**
 * Registry of available issue tracker client factories
 */
const issueTrackerRegistry: IssueTrackerRegistry = {
  github: createGitHubClient,
  linear: createLinearClient,
};

interface TrackerAvailability {
  github: boolean;
  linear: boolean;
  available: Array<'github' | 'linear'>;
  unavailable: Array<'github' | 'linear'>;
}

function getTrackerAvailabilityFromKeys(
  githubKey: boolean,
  linearKey: boolean
): TrackerAvailability {
  const available: Array<'github' | 'linear'> = [];
  const unavailable: Array<'github' | 'linear'> = [];

  if (githubKey) available.push('github');
  else unavailable.push('github');

  if (linearKey) available.push('linear');
  else unavailable.push('linear');

  return {
    github: githubKey,
    linear: linearKey,
    available,
    unavailable,
  };
}

function getLinearApiKeyFromProcessEnv(): string | undefined {
  return process.env.LINEAR_API_KEY?.trim() || undefined;
}

async function getLinearApiKeyFromProject(projectId: number): Promise<string | undefined> {
  const db = getDatabase();
  const primaryWorkspacePath = getPrimaryWorkspacePath(db, projectId);
  if (!primaryWorkspacePath) {
    return undefined;
  }

  const workspaceEnv = await readDotEnvFromDirectory(primaryWorkspacePath);
  return workspaceEnv?.LINEAR_API_KEY?.trim() || undefined;
}

/**
 * The Linear API key for a project: the `LINEAR_API_KEY` in the `.env` file of the project's
 * primary workspace, or else the process environment.
 */
export async function getLinearApiKey(projectId?: number): Promise<string | undefined> {
  if (projectId === undefined) {
    return getLinearApiKeyFromProcessEnv();
  }

  const projectKey = await getLinearApiKeyFromProject(projectId);
  return projectKey ?? getLinearApiKeyFromProcessEnv();
}

export async function getAvailableTrackersForProject(
  projectId?: number
): Promise<TrackerAvailability> {
  const github = !!resolveGitHubToken();
  const linear = !!(await getLinearApiKey(projectId));

  return getTrackerAvailabilityFromKeys(github, linear);
}

/**
 * Check which issue trackers are available based on configured API keys
 *
 * @returns Object indicating which trackers have API keys configured
 */
export function getAvailableTrackers(): TrackerAvailability {
  const github = !!resolveGitHubToken();
  const linear = !!getLinearApiKeyFromProcessEnv();

  return getTrackerAvailabilityFromKeys(github, linear);
}

/**
 * Get an issue tracker client based on configuration
 *
 * @param config Optional configuration. If not provided, loads from the effective config
 * @returns Promise resolving to an IssueTrackerClient instance
 * @throws Error if the tracker is not supported or not properly configured
 */
export async function getIssueTracker(
  config?: TimConfig,
  options?: { projectId?: number }
): Promise<IssueTrackerClient> {
  // Load configuration if not provided
  if (!config) {
    config = await loadEffectiveConfig();
  }

  const trackerType = config.issueTracker || 'github';
  debugLog(`Creating issue tracker client for: ${trackerType}`);

  // Check if the tracker type is supported
  if (!issueTrackerRegistry[trackerType]) {
    throw new Error(`Unsupported issue tracker: ${trackerType}`);
  }

  // Validate that the required API key is present
  const availableTrackers = options?.projectId
    ? await getAvailableTrackersForProject(options.projectId)
    : getAvailableTrackers();
  if (!availableTrackers[trackerType]) {
    const envVarName = trackerType === 'github' ? 'GITHUB_TOKEN' : 'LINEAR_API_KEY';
    throw new Error(
      `${trackerType} issue tracker is not properly configured. ` +
        `Missing environment variable: ${envVarName}. ` +
        `Available trackers: ${availableTrackers.available.join(', ') || 'none'}`
    );
  }

  // Get the appropriate API key
  const apiKey =
    trackerType === 'github'
      ? (resolveGitHubToken() ?? undefined)
      : await getLinearApiKey(options?.projectId);

  // Create the tracker configuration
  const trackerConfig: IssueTrackerConfig = {
    type: trackerType,
    apiKey,
  };

  // Create and return the client
  const factory = issueTrackerRegistry[trackerType];
  const client = factory(trackerConfig);

  debugLog(`Successfully created ${trackerType} issue tracker client`);
  return client;
}

/**
 * Get a helpful error message for missing tracker configurations
 *
 * @param requestedTracker The tracker type that was requested
 * @returns A user-friendly error message with suggestions
 */
export function getMissingTrackerError(requestedTracker: 'github' | 'linear'): string {
  const availableTrackers = getAvailableTrackers();
  const envVarName = requestedTracker === 'github' ? 'GITHUB_TOKEN' : 'LINEAR_API_KEY';

  let message = `${requestedTracker} issue tracker is not properly configured.\n`;
  message += `Missing environment variable: ${envVarName}\n\n`;

  if (availableTrackers.available.length > 0) {
    message += `Available trackers: ${availableTrackers.available.join(', ')}\n`;
    message += `Consider changing your issueTracker config to one of the available options, `;
    message += `or configure the ${envVarName} environment variable.`;
  } else {
    message += `No issue trackers are currently configured.\n`;
    message += `To use GitHub: Set the GITHUB_TOKEN environment variable\n`;
    message += `To use Linear: Set the LINEAR_API_KEY environment variable`;
  }

  return message;
}

/**
 * Check if a specific issue tracker is available and configured
 *
 * @param tracker The tracker type to check
 * @returns true if the tracker is available and configured
 */
export function isTrackerAvailable(tracker: 'github' | 'linear'): boolean {
  const available = getAvailableTrackers();
  return available[tracker];
}

/**
 * Get the default issue tracker based on what's available
 *
 * @returns The best available tracker, preferring GitHub if both are available
 */
export function getDefaultTracker(): 'github' | 'linear' | null {
  const available = getAvailableTrackers();

  if (available.github) return 'github';
  if (available.linear) return 'linear';

  return null;
}
