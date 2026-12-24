/**
 * Issue tracker factory implementation
 *
 * This module provides a factory for creating issue tracker clients based on
 * configuration, following the same pattern as model_factory.ts. It handles
 * client instantiation, API key validation, and provides helpful error messages.
 */

import { createGitHubClient } from './github.js';
import { createLinearClient } from '../linear.js';
import { createBoardflowClient } from './boardflow.js';
import { boardflowCredentialsFromEnv, getBoardflowCredentials } from '../boardflow/credentials.js';
import { readDotEnvFromDirectory } from '../env.js';
import { loadEffectiveConfig } from '../../tim/configLoader.js';
import { debugLog } from '../../logging.js';
import { hasGitHubCredentials } from '../github/credentials.js';
import { resolveGitHubToken } from '../github/token.js';
import { getDatabase } from '../../tim/db/database.js';
import { getPrimaryWorkspacePath } from '../../tim/db/workspace.js';
import type { TimConfig } from '../../tim/configSchema.js';
import type {
  IssueTrackerClient,
  IssueTrackerConfig,
  IssueTrackerRegistry,
  IssueTrackerType,
} from './types.js';

/**
 * Registry of available issue tracker client factories
 */
const issueTrackerRegistry: IssueTrackerRegistry = {
  github: createGitHubClient,
  linear: createLinearClient,
  boardflow: createBoardflowClient,
};

/** The setting that a user must supply to use each tracker. */
const TRACKER_CREDENTIAL_HINTS: Record<IssueTrackerType, string> = {
  github: 'GITHUB_TOKEN',
  linear: 'LINEAR_API_KEY',
  boardflow: 'BOARD_URL (run `board setup` to configure Boardflow)',
};

type TrackerAvailability = Record<IssueTrackerType, boolean> & {
  available: IssueTrackerType[];
  unavailable: IssueTrackerType[];
};

function getTrackerAvailabilityFromKeys(
  keys: Record<IssueTrackerType, boolean>
): TrackerAvailability {
  const available: IssueTrackerType[] = [];
  const unavailable: IssueTrackerType[] = [];

  for (const tracker of Object.keys(keys) as IssueTrackerType[]) {
    if (keys[tracker]) available.push(tracker);
    else unavailable.push(tracker);
  }

  return { ...keys, available, unavailable };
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
  return getTrackerAvailabilityFromKeys({
    github: hasGitHubCredentials(),
    linear: !!(await getLinearApiKey(projectId)),
    boardflow: !!(await getBoardflowCredentials(projectId)),
  });
}

/**
 * Check which issue trackers are available based on API keys in the process environment.
 * This does not read the Boardflow env file; use `getAvailableTrackersForProject` for that.
 *
 * @returns Object indicating which trackers have API keys configured
 */
export function getAvailableTrackers(): TrackerAvailability {
  return getTrackerAvailabilityFromKeys({
    github: hasGitHubCredentials(),
    linear: !!getLinearApiKeyFromProcessEnv(),
    boardflow: !!boardflowCredentialsFromEnv(process.env),
  });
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
  const availableTrackers = await getAvailableTrackersForProject(options?.projectId);
  if (!availableTrackers[trackerType]) {
    const envVarName = TRACKER_CREDENTIAL_HINTS[trackerType];
    throw new Error(
      `${trackerType} issue tracker is not properly configured. ` +
        `Missing environment variable: ${envVarName}. ` +
        `Available trackers: ${availableTrackers.available.join(', ') || 'none'}`
    );
  }

  // Create the tracker configuration with the appropriate credentials
  const trackerConfig: IssueTrackerConfig = { type: trackerType };
  if (trackerType === 'github') {
    trackerConfig.apiKey = resolveGitHubToken() ?? undefined;
  } else if (trackerType === 'linear') {
    trackerConfig.apiKey = await getLinearApiKey(options?.projectId);
  } else {
    trackerConfig.boardflow = await getBoardflowCredentials(options?.projectId);
    trackerConfig.baseUrl = trackerConfig.boardflow?.baseUrl;
  }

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
export function getMissingTrackerError(requestedTracker: IssueTrackerType): string {
  const availableTrackers = getAvailableTrackers();
  const envVarName = TRACKER_CREDENTIAL_HINTS[requestedTracker];

  let message = `${requestedTracker} issue tracker is not properly configured.\n`;
  message += `Missing environment variable: ${envVarName}\n\n`;

  if (availableTrackers.available.length > 0) {
    message += `Available trackers: ${availableTrackers.available.join(', ')}\n`;
    message += `Consider changing your issueTracker config to one of the available options, `;
    message += `or configure the ${envVarName} environment variable.`;
  } else {
    message += `No issue trackers are currently configured.\n`;
    message += `To use GitHub: Set the GITHUB_TOKEN environment variable\n`;
    message += `To use Linear: Set the LINEAR_API_KEY environment variable\n`;
    message += `To use Boardflow: Set BOARD_URL, BOARD_CLIENT_ID and BOARD_CLIENT_SECRET, or run \`board setup\``;
  }

  return message;
}

/**
 * Check if a specific issue tracker is available and configured
 *
 * @param tracker The tracker type to check
 * @returns true if the tracker is available and configured
 */
export function isTrackerAvailable(tracker: IssueTrackerType): boolean {
  const available = getAvailableTrackers();
  return available[tracker];
}

/**
 * Get the default issue tracker based on what's available
 *
 * @returns The best available tracker, preferring GitHub if both are available
 */
export function getDefaultTracker(): IssueTrackerType | null {
  const available = getAvailableTrackers();

  if (available.github) return 'github';
  if (available.linear) return 'linear';
  if (available.boardflow) return 'boardflow';

  return null;
}
