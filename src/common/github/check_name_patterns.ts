// This module has no imports so that the browser can use it too.

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Make a matcher for check-name patterns, such as `ciFix.ignoredChecks`. Each pattern matches
 * the full check name. `*` matches any sequence of characters (including none); all other
 * characters match literally.
 */
export function compileCheckNamePatterns(
  patterns: readonly string[]
): (checkName: string) => boolean {
  const regexes = patterns
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`, 's'));

  return (checkName: string): boolean => regexes.some((regex) => regex.test(checkName));
}
