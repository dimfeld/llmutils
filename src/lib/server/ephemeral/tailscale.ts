/** The part of the Tailscale API that issues enrollment keys for managed machines. */
import * as z from 'zod/v4';

import type { TimConfig } from '$tim/configSchema.js';
import { readCredential } from './credentials.js';

const DEFAULT_BASE_URL = 'https://api.tailscale.com';
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** The guest uses the key immediately. */
const KEY_EXPIRY_SECONDS = 600;
const MAX_DESCRIPTION_LENGTH = 50;

/** The message has only our own text and the HTTP status, so it is safe to show and to store. */
export class TailscaleApiError extends Error {
  constructor(
    operation: string,
    reason: string,
    readonly status?: number
  ) {
    super(`The Tailscale operation "${operation}" failed: ${reason}`);
    this.name = 'TailscaleApiError';
  }
}

export interface TailscaleSettings {
  clientId: string;
  clientSecret: NonNullable<
    NonNullable<NonNullable<TimConfig['managedMachines']>['tailscale']>['clientSecret']
  >;
  tag: string;
  /** `-` is the tailnet of the OAuth client. */
  tailnet: string;
}

export interface TailscaleApiOptions {
  baseUrl?: string;
  requestTimeoutMs?: number;
}

/** Throws an error that names the first missing setting. */
export function requireTailscaleSettings(config: TimConfig): TailscaleSettings {
  const { clientId, clientSecret, tag, tailnet = '-' } = config.managedMachines?.tailscale ?? {};
  if (!clientId) throw new Error('managedMachines.tailscale.clientId is not set');
  if (!clientSecret) throw new Error('managedMachines.tailscale.clientSecret is not set');
  if (!tag) throw new Error('managedMachines.tailscale.tag is not set');
  return { clientId, clientSecret, tag, tailnet };
}

async function post<T>(
  operation: string,
  url: string,
  init: { headers?: Record<string, string>; body: string | URLSearchParams },
  schema: z.ZodType<T>,
  timeoutMs: number
): Promise<T> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(url, {
      ...init,
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    body = response.ok ? JSON.parse(text) : undefined;
  } catch {
    // The cause can contain the request, so it is not attached.
    throw new TailscaleApiError(operation, 'there was no complete response');
  }
  if (!response.ok) {
    throw new TailscaleApiError(operation, `HTTP status ${response.status}`, response.status);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new TailscaleApiError(operation, 'the response is not valid');
  }
  return parsed.data;
}

/** Issues a key that adds one ephemeral, pre-authorized device with the configured tag. */
export async function issueEnrollmentKey(
  settings: TailscaleSettings,
  description: string,
  options: TailscaleApiOptions = {}
): Promise<string> {
  const { baseUrl = DEFAULT_BASE_URL, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = options;
  const { clientId, tag, tailnet } = settings;
  const { access_token } = await post(
    'get access token',
    `${baseUrl}/api/v2/oauth/token`,
    {
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: await readCredential(settings.clientSecret),
        grant_type: 'client_credentials',
        scope: 'auth_keys',
        tags: tag,
      }),
    },
    z.looseObject({ access_token: z.string().min(1) }),
    requestTimeoutMs
  );
  const { key } = await post(
    'create auth key',
    `${baseUrl}/api/v2/tailnet/${encodeURIComponent(tailnet)}/keys`,
    {
      headers: {
        Authorization: `Bearer ${access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        capabilities: {
          devices: {
            create: { reusable: false, ephemeral: true, preauthorized: true, tags: [tag] },
          },
        },
        expirySeconds: KEY_EXPIRY_SECONDS,
        description: description.replace(/[^A-Za-z0-9 -]/g, '-').slice(0, MAX_DESCRIPTION_LENGTH),
      }),
    },
    z.looseObject({ key: z.string().min(1) }),
    requestTimeoutMs
  );
  return key;
}
