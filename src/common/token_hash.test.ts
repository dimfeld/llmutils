import { describe, expect, test } from 'vitest';
import { hashToken, tokenMatchesHash } from './token_hash.js';

describe('token hash', () => {
  test('hashToken returns lowercase sha256 hex', () => {
    expect(hashToken('secret')).toBe(
      '2bb80d537b1da3e38bd30361aa855686bde0eacd7162fef6a25fe97bf527a25b'
    );
    expect(hashToken('MixedCase TOKEN 123!')).toMatch(/^[0-9a-f]{64}$/);
  });

  test('accepts the token of the stored hash, also when the hash is uppercase', () => {
    expect(tokenMatchesHash('secret', hashToken('secret'))).toBe(true);
    expect(tokenMatchesHash('secret', hashToken('secret').toUpperCase())).toBe(true);
  });

  test('rejects a wrong token', () => {
    expect(tokenMatchesHash('wrong', hashToken('secret'))).toBe(false);
  });

  test.each([null, undefined, ''])('rejects a missing token (%j)', (token) => {
    expect(tokenMatchesHash(token, hashToken('secret'))).toBe(false);
    expect(tokenMatchesHash(token, hashToken(''))).toBe(false);
  });

  test('rejects a stored hash that is truncated or empty', () => {
    expect(tokenMatchesHash('secret', hashToken('secret').slice(0, 16))).toBe(false);
    expect(tokenMatchesHash('secret', '')).toBe(false);
  });
});
