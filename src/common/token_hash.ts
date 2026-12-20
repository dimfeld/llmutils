import { createHash } from 'node:crypto';
import { constantTimeEquals } from '../webhooks/security.js';

/** Returns the lowercase SHA-256 hex digest of a token. Store this value, not the token. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Compares a presented token with a stored hash from `hashToken()` in constant time. */
export function tokenMatchesHash(
  presentedToken: string | null | undefined,
  storedHash: string
): boolean {
  if (!presentedToken) {
    return false;
  }
  return constantTimeEquals(hashToken(presentedToken), storedHash.toLowerCase());
}
