// The GitHub token of a managed machine. See `docs/runner.md`.

import {
  getProjectRepositoryToken,
  ProjectRepositoryTokenRefusedError,
  type GetProjectRepositoryTokenDeps,
  type ProjectRepositoryToken,
} from '$common/github/app_auth.js';
import { getHost } from '$tim/db/host.js';
import { getManagedMachineByHostId } from '$tim/db/managed_machine.js';
import type { GithubTokenResponse } from '$tim/runner/server_api_schema.js';

import type { RunnerApiContext } from './runner_api.js';
import { RunnerApiError } from './runner_api_error.js';

export type MintRepositoryToken = GetProjectRepositoryTokenDeps['mint'];

/** The project of the managed machine of this host. Throws when the host must not get a token. */
function requireAssignedProject({ db, host }: RunnerApiContext): number {
  if (getHost(db, host.host_id)?.revoked_at !== null) {
    throw new RunnerApiError(403, `The token of host ${host.name} was revoked.`);
  }
  const machine = getManagedMachineByHostId(db, host.host_id);
  if (!machine) {
    throw new RunnerApiError(
      403,
      `Host ${host.name} is not a managed machine. The server gives GitHub tokens only to managed machines.`
    );
  }
  if (machine.project_id === null) {
    throw new RunnerApiError(403, `The managed machine of host ${host.name} has no project.`);
  }
  if (machine.phase === 'destroying') {
    throw new RunnerApiError(403, `The managed machine of host ${host.name} is being destroyed.`);
  }
  return machine.project_id;
}

/** A short-lived token for the repository of the project of the machine. */
export async function getGithubToken(context: RunnerApiContext): Promise<GithubTokenResponse> {
  const projectId = requireAssignedProject(context);
  const { db, host, mintRepositoryToken } = context;
  let result: ProjectRepositoryToken;
  try {
    result = await getProjectRepositoryToken(
      { projectId, db },
      mintRepositoryToken ? { mint: mintRepositoryToken } : undefined
    );
  } catch (err) {
    if (err instanceof ProjectRepositoryTokenRefusedError) {
      throw new RunnerApiError(403, err.message);
    }
    // A request error contains the App JWT, so neither the error nor its text goes anywhere.
    const status = (err as { status?: unknown } | null)?.status;
    const detail = typeof status === 'number' ? ` (GitHub HTTP status ${status})` : '';
    console.error(`[runner_api] Could not create a GitHub token for host ${host.host_id}${detail}`);
    throw new RunnerApiError(
      502,
      `The server could not create a GitHub token${detail}. Examine the GitHub App settings on the server, and that the App installation includes the repository.`
    );
  }
  // The assignment can change during the request to GitHub.
  if (requireAssignedProject(context) !== projectId) {
    throw new RunnerApiError(403, `The project of host ${host.name} changed. Try again.`);
  }
  const { token, expiresAt, repository } = result;
  return { ok: true, token, expiresAt, repository };
}
