import { createHmac, timingSafeEqual } from 'node:crypto';

import type { NewWebhookEventInput } from './db.js';

/** A signature timestamp more than this many seconds from the clock is rejected (replay protection). */
export const BOARDFLOW_SIGNATURE_TOLERANCE_SECONDS = 300;

/** The hex HMAC-SHA256 of `"<t>.<body>"` with the webhook secret as the key. */
export function computeBoardflowSignature(secret: string, timestamp: number, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/** The `Boardflow-Signature` header value for a body: `t=<unix seconds>,v1=<hex>`. */
export function buildBoardflowSignatureHeader(secret: string, body: string, at: Date): string {
  const t = Math.floor(at.getTime() / 1000);
  return `t=${t},v1=${computeBoardflowSignature(secret, t, body)}`;
}

/**
 * True when `header` is a valid `Boardflow-Signature` for the raw `body`, and its timestamp is
 * within five minutes of `now`. Check the raw body before you parse the JSON.
 */
export function isValidBoardflowSignature(
  secret: string,
  header: string | null,
  body: string,
  now: Date = new Date()
): boolean {
  if (!secret || !header) {
    return false;
  }

  const parts = new Map<string, string>();
  for (const part of header.split(',')) {
    const index = part.indexOf('=');
    if (index > 0) {
      parts.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
    }
  }

  const rawTimestamp = parts.get('t');
  const signature = parts.get('v1');
  if (
    !rawTimestamp ||
    !/^\d+$/.test(rawTimestamp) ||
    !signature ||
    !/^[0-9a-f]+$/i.test(signature)
  ) {
    return false;
  }

  const timestamp = Number.parseInt(rawTimestamp, 10);
  if (Math.abs(now.getTime() / 1000 - timestamp) > BOARDFLOW_SIGNATURE_TOLERANCE_SECONDS) {
    return false;
  }

  const expected = Buffer.from(computeBoardflowSignature(secret, timestamp, body), 'hex');
  const actual = Buffer.from(signature, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** The prefix of the relay `event_type` for Boardflow events, such as `boardflow.issue.delegated`. */
export const BOARDFLOW_EVENT_TYPE_PREFIX = 'boardflow.';

/** The prefix of the relay `delivery_id` for Boardflow events. The rest is the body `id`. */
export const BOARDFLOW_DELIVERY_ID_PREFIX = 'boardflow:';

export type BoardflowWebhookRequestResult =
  | { ok: true; event: NewWebhookEventInput }
  | { ok: false; status: number; error: string };

/**
 * Check a Boardflow agent webhook request and make the relay event for it.
 *
 * The relay key is the body `id` (the activity event ID), not the `Boardflow-Delivery` header.
 * Boardflow can send one event more than once (a retry, or a redelivery with a new delivery ID),
 * and the body `id` is the same each time, so the relay stores the event only once.
 */
export function parseBoardflowWebhookRequest(
  secret: string,
  headers: Headers,
  body: string,
  now: Date = new Date()
): BoardflowWebhookRequestResult {
  if (!isValidBoardflowSignature(secret, headers.get('boardflow-signature'), body, now)) {
    return { ok: false, status: 401, error: 'Invalid webhook signature' };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON payload' };
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, status: 400, error: 'Payload must be a JSON object' };
  }

  const { id, type } = payload as { id?: unknown; type?: unknown };
  if (typeof id !== 'string' || !id || typeof type !== 'string' || !type) {
    return { ok: false, status: 400, error: 'Payload must include string id and type' };
  }

  const headerType = headers.get('boardflow-event');
  if (headerType && headerType !== type) {
    return { ok: false, status: 400, error: 'Boardflow-Event header does not match payload type' };
  }

  return {
    ok: true,
    event: {
      deliveryId: `${BOARDFLOW_DELIVERY_ID_PREFIX}${id}`,
      eventType: `${BOARDFLOW_EVENT_TYPE_PREFIX}${type}`,
      action: null,
      installationId: null,
      repositoryFullName: null,
      payloadJson: body,
    },
  };
}
