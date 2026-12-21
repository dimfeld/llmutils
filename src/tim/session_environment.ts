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
