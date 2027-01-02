// The requests and answers of the runner HTTP API (`POST /tim-runner/api/<action>`). The server and
// the CLI on the runner machine both use this module, so it must use relative imports only.

import * as path from 'node:path';
import * as z from 'zod/v4';

import { isLocalRepositoryId } from '../db/project_location.js';

const absolutePathSchema = z
  .string()
  .refine((value) => path.isAbsolute(value), { message: 'must be an absolute path' });

const projectKindSchema = z.enum(['repository', 'directory']);

/** A policy without a host ID: the host is always the host of the token. */
export const runnerHostPolicyModeSchema = z.enum(['any', 'default', 'required']);
export type RunnerHostPolicyMode = z.infer<typeof runnerHostPolicyModeSchema>;

export const projectsRequestSchema = z.object({});

export const projectLocationRequestSchema = z.object({
  /** A project ID, UUID, repository ID, or name. */
  project: z.string().trim().min(1),
  /** The directory. The server stores it for a directory project. */
  path: absolutePathSchema,
  /** The Git root that contains `path`. The server stores it for a repository project. */
  gitRoot: absolutePathSchema.optional(),
  /** Only an ID from an origin remote. Other IDs are valid only on the runner machine. */
  repositoryId: z.string().min(1).optional(),
  remoteUrl: z.string().optional(),
});

export const projectCreateRequestSchema = z.object({
  source: z.enum(['local', 'git-url', 'directory']),
  kind: projectKindSchema,
  repositoryId: z
    .string()
    .min(1)
    .refine((value) => !isLocalRepositoryId(value), { message: 'must come from an origin remote' })
    .optional(),
  remoteUrl: z.string().optional(),
  gitRoot: absolutePathSchema.optional(),
  /** The location of the project: the Git root of a repository, or the directory. */
  path: absolutePathSchema,
  name: z.string().optional(),
  description: z.string().optional(),
  hostPolicy: z.strictObject({ mode: runnerHostPolicyModeSchema }).optional(),
  /** False disables the agent of a new or adopted project. */
  projectAgent: z.boolean().optional(),
  /** Only finds what the create would do, and writes nothing. */
  check: z.boolean().optional(),
});

const serverProjectSchema = z.object({
  id: z.number(),
  uuid: z.string(),
  name: z.string().nullable(),
  repositoryId: z.string(),
  kind: projectKindSchema.nullable(),
});

export const projectsResponseSchema = z.object({
  ok: z.literal(true),
  projects: z.array(
    serverProjectSchema.extend({
      remoteUrl: z.string().nullable(),
      /** The location on the host of the token. */
      location: z
        .object({ path: z.string(), state: z.enum(['ready', 'setting_up', 'failed']) })
        .nullable(),
    })
  ),
});

export const projectLocationResponseSchema = z.object({
  ok: z.literal(true),
  project: serverProjectSchema,
  path: z.string(),
  /** The path of the location that this one replaced. */
  previousPath: z.string().nullable(),
  note: z.string().optional(),
});

export const projectCreateCheckResponseSchema = z.object({
  ok: z.literal(true),
  action: z.enum(['create', 'adopt', 'refuse']),
  name: z.string(),
  existingProject: z
    .object({
      id: z.number(),
      uuid: z.string(),
      repositoryId: z.string(),
      name: z.string().nullable(),
      origin: z.enum(['created', 'discovered']).nullable(),
    })
    .nullable(),
  problems: z.array(z.string()),
});

export const projectCreateResponseSchema = z.object({
  ok: z.literal(true),
  project: serverProjectSchema,
  action: z.enum(['create', 'adopt']),
  path: z.string(),
});

export const runnerApiErrorSchema = z.object({ ok: z.literal(false), error: z.string() });

export type ProjectLocationRequest = z.infer<typeof projectLocationRequestSchema>;
export type ProjectCreateRequest = z.infer<typeof projectCreateRequestSchema>;
export type ServerProject = z.infer<typeof serverProjectSchema>;
export type ProjectsResponse = z.infer<typeof projectsResponseSchema>;
export type ListedServerProject = ProjectsResponse['projects'][number];
export type ProjectLocationResponse = z.infer<typeof projectLocationResponseSchema>;
export type ProjectCreateCheckResponse = z.infer<typeof projectCreateCheckResponseSchema>;
export type ProjectCreateResponse = z.infer<typeof projectCreateResponseSchema>;

/** The server takes the project from the host of the token. A request cannot name one. */
export const githubTokenRequestSchema = z.strictObject({});

export const githubTokenResponseSchema = z.object({
  ok: z.literal(true),
  token: z.string().min(1),
  expiresAt: z.string(),
  /** `owner/repo`. The token has access to only this repository. */
  repository: z.string(),
});
export type GithubTokenResponse = z.infer<typeof githubTokenResponseSchema>;
