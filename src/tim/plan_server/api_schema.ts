// The requests and answers of the plan actions of the runner HTTP API
// (`POST /tim-runner/api/plan-manifest` and `plan-snapshots`). The server and the CLI on a remote
// host both use this module, so it must use relative imports only.

import * as z from 'zod/v4';

import { PROJECT_HOST_LOCATION_STATES } from '../db/project_host_location.js';
import {
  PlanSnapshotSchema,
  ProjectSettingSetSnapshotSchema,
  ProjectSnapshotSchema,
} from '../sync/snapshots.js';

/**
 * Increase this number for each change of a request, a response, or a snapshot. The server refuses
 * a client with a different version. The number is also in all version values, so an increase makes
 * each client get all its tracked plans again, with the new snapshot fields.
 */
export const PLAN_API_VERSION = 1;

/** The maximum number of plans in one `plan-snapshots` request. */
export const MAX_PLAN_SNAPSHOTS = 100;

/** The project version of the last complete refresh. `null` asks for the full list. */
const knownVersionSchema = z.string().nullable();

const trackedProjectSchema = z.union(
  [
    z.strictObject({ projectUuid: z.string().min(1), knownVersion: knownVersionSchema }),
    z.strictObject({ repositoryId: z.string().min(1), knownVersion: knownVersionSchema }),
  ],
  { error: 'must have knownVersion, and either projectUuid or repositoryId' }
);

export const planManifestRequestSchema = z.strictObject({
  apiVersion: z.int(),
  trackedProjects: z.array(trackedProjectSchema),
});

export const manifestProjectSchema = z.object({
  project: ProjectSnapshotSchema,
  /** The location on the host of the token. The path can be empty when the state is not `ready`. */
  location: z.object({ path: z.string(), state: z.enum(PROJECT_HOST_LOCATION_STATES) }).nullable(),
});

const trackedProjectResultSchema = z.discriminatedUnion('status', [
  /** The server does not have this project. */
  z.object({ status: z.literal('missing') }),
  /** `version` is equal to the `knownVersion` of the request. */
  z.object({ status: z.literal('unchanged'), projectUuid: z.string(), version: z.string() }),
  /** Both lists are complete. A setting or plan that is not in them is not on the server. */
  z.object({
    status: z.literal('changed'),
    projectUuid: z.string(),
    version: z.string(),
    settings: z.array(ProjectSettingSetSnapshotSchema),
    plans: z.array(z.object({ uuid: z.string(), version: z.string() })),
  }),
]);

export const planManifestResponseSchema = z.object({
  ok: z.literal(true),
  /** All projects that are not `discovered`, and the tracked projects. */
  projects: z.array(manifestProjectSchema),
  /** One result for each tracked project of the request, in the same order. */
  trackedProjects: z.array(trackedProjectResultSchema),
});

export const planSnapshotsRequestSchema = z.strictObject({
  apiVersion: z.int(),
  projectUuid: z.string().min(1),
  planUuids: z.array(z.string().min(1)).min(1).max(MAX_PLAN_SNAPSHOTS),
});

export const versionedPlanSnapshotSchema = z.object({
  /** The version token of exactly this snapshot. Compare tokens only for equality. */
  version: z.string(),
  snapshot: PlanSnapshotSchema,
});

export const planSnapshotsResponseSchema = z.object({
  ok: z.literal(true),
  plans: z.array(versionedPlanSnapshotSchema),
  /** The requested plans that the project does not have now. */
  missingPlanUuids: z.array(z.string()),
});

export type PlanManifestRequest = z.infer<typeof planManifestRequestSchema>;
export type PlanManifestResponse = z.infer<typeof planManifestResponseSchema>;
export type ManifestProject = z.infer<typeof manifestProjectSchema>;
export type TrackedProject = z.infer<typeof trackedProjectSchema>;
export type TrackedProjectResult = z.infer<typeof trackedProjectResultSchema>;
export type ProjectSettingSetSnapshot = z.infer<typeof ProjectSettingSetSnapshotSchema>;
export type PlanSnapshotsRequest = z.infer<typeof planSnapshotsRequestSchema>;
export type PlanSnapshotsResponse = z.infer<typeof planSnapshotsResponseSchema>;
export type VersionedPlanSnapshot = z.infer<typeof versionedPlanSnapshotSchema>;
