// The files of artifacts in the runner HTTP API: `PUT` and `GET /tim-runner/api/artifact/<uuid>`. A
// remote host uploads a file before it attaches the artifact. See `docs/runner.md`.
//
// Use only the `db` of the context here, and never `getDatabase()`.

import * as z from 'zod/v4';

import { MAX_ARTIFACT_BYTES } from '$tim/artifacts/constants.js';
import { ArtifactVerificationError } from '$tim/artifacts/errors.js';
import {
  artifactFileExists,
  resolveArtifactPath,
  writeVerifiedArtifactFile,
} from '$tim/artifacts/storage.js';
import { getArtifactByUuid } from '$tim/db/artifact.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getProjectByUuid } from '$tim/db/project.js';
import { ARTIFACT_UPLOAD_HEADERS } from '$tim/plan_server/api_schema.js';
import { SyncUuidSchema } from '$tim/sync/entity_keys.js';
import { hasSyncTombstone } from '$tim/sync/tombstones.js';

import type { RunnerApiContext } from './runner_api.js';
import { parseRequest, RunnerApiError } from './runner_api_error.js';

export const ARTIFACT_METHODS = ['GET', 'PUT'];

const MAX_EXTENSION_BYTES = 100;

/**
 * The extension becomes a part of a path, so it must stay in one path segment. A filename can have
 * unusual characters, for example a space, and these are valid here.
 */
function isValidExtension(extension: string): boolean {
  return (
    /^(\.[^./\\\p{Cc}]*)?$/u.test(extension) &&
    Buffer.byteLength(extension) <= MAX_EXTENSION_BYTES + 1 &&
    extension === extension.toLowerCase()
  );
}

const artifactPathSchema = z.object({ artifactUuid: SyncUuidSchema });

const uploadSchema = z.object({
  projectUuid: SyncUuidSchema,
  planUuid: SyncUuidSchema,
  extension: z.string().refine(isValidExtension, 'Invalid file extension'),
  size: z.string().regex(/^\d+$/).transform(Number),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

type ArtifactUpload = z.infer<typeof uploadSchema>;

/** The caller did the authentication and checked the method. */
export async function handleArtifactRequest(
  request: Request,
  context: RunnerApiContext,
  artifactUuidInput: string
): Promise<Response> {
  const { artifactUuid } = parseRequest(artifactPathSchema, { artifactUuid: artifactUuidInput });
  return request.method === 'PUT'
    ? await receiveArtifact(request, context, artifactUuid)
    : await sendArtifact(context, artifactUuid);
}

function parseUploadHeaders(headers: Headers): ArtifactUpload {
  const values = Object.fromEntries(
    Object.entries(ARTIFACT_UPLOAD_HEADERS).map(([key, name]) => [key, headers.get(name)])
  );
  try {
    values.extension = values.extension && decodeURIComponent(values.extension);
  } catch {
    throw new RunnerApiError(400, 'Invalid request: extension: Invalid encoding');
  }
  const upload = parseRequest(uploadSchema, values);
  if (upload.size > MAX_ARTIFACT_BYTES) {
    throw new RunnerApiError(
      413,
      `The file is too large: ${upload.size} bytes exceeds ${MAX_ARTIFACT_BYTES} bytes.`
    );
  }
  return upload;
}

/** Checks the upload against the plan data, and returns the path for the file. */
function resolveUploadPath(
  { db }: RunnerApiContext,
  artifactUuid: string,
  { projectUuid, planUuid, extension, size, sha256 }: ArtifactUpload
): string {
  const project = getProjectByUuid(db, projectUuid);
  if (!project || getPlanByUuid(db, planUuid)?.project_id !== project.id) {
    throw new RunnerApiError(404, `The project ${projectUuid} has no plan ${planUuid}.`);
  }
  if (hasSyncTombstone(db, 'plan_artifact', artifactUuid)) {
    throw new RunnerApiError(409, `The artifact ${artifactUuid} was permanently deleted.`);
  }
  const attached = getArtifactByUuid(db, artifactUuid);
  if (!attached) return resolveArtifactPath(projectUuid, planUuid, artifactUuid, extension, db);
  if (attached.planUuid !== planUuid || attached.size !== size || attached.sha256 !== sha256) {
    throw new RunnerApiError(
      409,
      `The artifact ${artifactUuid} already exists with different content or in a different plan.`
    );
  }
  return attached.storagePath;
}

async function receiveArtifact(
  request: Request,
  context: RunnerApiContext,
  artifactUuid: string
): Promise<Response> {
  const upload = parseUploadHeaders(request.headers);
  const storagePath = resolveUploadPath(context, artifactUuid, upload);
  try {
    // An empty file has no body.
    await writeVerifiedArtifactFile(request.body ?? [], storagePath, upload);
  } catch (err) {
    if (err instanceof ArtifactVerificationError) throw new RunnerApiError(400, err.message);
    // The host does not get this answer. It only prevents an entry in the error log.
    if (request.signal.aborted) throw new RunnerApiError(400, 'The host stopped the upload.');
    throw err;
  }
  return Response.json({ ok: true });
}

/** The path comes from the database and never from the request. */
async function sendArtifact({ db }: RunnerApiContext, artifactUuid: string): Promise<Response> {
  const artifact = getArtifactByUuid(db, artifactUuid);
  if (!artifact) throw new RunnerApiError(404, `Artifact not found: ${artifactUuid}`);
  if (!(await artifactFileExists(artifact.storagePath))) {
    throw new RunnerApiError(404, `The server does not have the file of artifact ${artifactUuid}.`);
  }
  return new Response(Bun.file(artifact.storagePath), {
    headers: { 'Content-Type': 'application/octet-stream' },
  });
}
