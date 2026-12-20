import { timingSafeEqual } from 'node:crypto';

export function isSecureTransport(request: Request): boolean {
  const url = new URL(request.url);
  if (url.protocol === 'https:') {
    return true;
  }

  const forwardedProto = request.headers.get('x-forwarded-proto')?.toLowerCase();
  if (forwardedProto === 'https') {
    return true;
  }

  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
}

export function constantTimeEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return timingSafeEqual(leftBuffer, rightBuffer);
}

/** Returns the token of an `Authorization: Bearer <token>` header, or null if there is none. */
export function getBearerToken(request: Request): string | null {
  const match = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i);
  return match?.[1] ?? null;
}

export function hasValidBearerToken(request: Request, expectedToken: string): boolean {
  const token = getBearerToken(request);
  return token !== null && constantTimeEquals(token, expectedToken);
}
