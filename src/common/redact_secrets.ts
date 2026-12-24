const SECRET_PATTERNS = [/tskey-[A-Za-z0-9_-]+/g, /timh_[A-Za-z0-9_-]+/g];

/** Removes the known secrets, and anything that looks like an auth key or a host token. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let result = text;
  for (const secret of secrets) {
    if (secret) result = result.replaceAll(secret, '[redacted]');
  }
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, '[redacted]');
  }
  return result;
}
