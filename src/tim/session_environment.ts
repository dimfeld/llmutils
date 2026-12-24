/** Process-only repository identity used to link a runner chat to its server project. */
export const TIM_PROJECT_REPOSITORY_ID_ENV = 'TIM_PROJECT_REPOSITORY_ID';

let launchedProjectRepositoryId: string | undefined;
let didReadLaunchedProjectRepositoryId = false;

/** Read the launch ID once and remove it from the process environment before child processes start. */
export function consumeLaunchedProjectRepositoryId(): string | undefined {
  if (!didReadLaunchedProjectRepositoryId) {
    launchedProjectRepositoryId = process.env[TIM_PROJECT_REPOSITORY_ID_ENV]?.trim() || undefined;
    didReadLaunchedProjectRepositoryId = true;
  }
  delete process.env[TIM_PROJECT_REPOSITORY_ID_ENV];
  return launchedProjectRepositoryId;
}

/** The ID captured at headless session startup, for setup work in that same chat process. */
export function getLaunchedProjectRepositoryId(): string | undefined {
  return launchedProjectRepositoryId;
}

/** Resolve an identity to the server project ID for this launched chat, when one is set. */
export function resolveProjectRepositoryIdForCurrentProcess(fallbackRepositoryId: string): string {
  return getLaunchedProjectRepositoryId() ?? fallbackRepositoryId;
}

/** Reset process launch state between independent unit tests. */
export function resetLaunchedProjectRepositoryIdForTests(): void {
  launchedProjectRepositoryId = undefined;
  didReadLaunchedProjectRepositoryId = false;
  delete process.env[TIM_PROJECT_REPOSITORY_ID_ENV];
}

export const TIM_LINKED_PR_URL_ENV = 'TIM_LINKED_PR_URL';
export const TIM_LINKED_PR_NUMBER_ENV = 'TIM_LINKED_PR_NUMBER';
export const TIM_LINKED_PR_TITLE_ENV = 'TIM_LINKED_PR_TITLE';
export const TIM_SESSION_RETURN_TO_ENV = 'TIM_SESSION_RETURN_TO';

/**
 * The ID of the launch that started this process. The session and the job report it, so that the
 * server can match them to the launch.
 */
export const TIM_LAUNCH_REQUEST_ID_ENV = 'TIM_LAUNCH_REQUEST_ID';

let launchRequestId: string | undefined;

/**
 * Reads the launch request ID and removes it from the environment, so that a `tim` process that
 * this process starts does not report the same launch. Each call gives the same value.
 */
export function consumeLaunchRequestId(): string | undefined {
  launchRequestId ??= process.env[TIM_LAUNCH_REQUEST_ID_ENV]?.trim() || undefined;
  delete process.env[TIM_LAUNCH_REQUEST_ID_ENV];
  return launchRequestId;
}

/** Reset the launch request ID between independent unit tests. */
export function resetLaunchRequestIdForTests(): void {
  launchRequestId = undefined;
  delete process.env[TIM_LAUNCH_REQUEST_ID_ENV];
}
