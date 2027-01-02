/**
 * Agents often link to materialized plan files (`.tim/plans/<number>.plan.md`, see
 * `plan_materialize.ts`). The web UI changes these links to the in-app page of the plan.
 */
const PLAN_FILE_PATH =
  /(?:^|\/)\.tim\/plans\/(\d+)\.plan\.md(?::\d+(?::\d+)?(?:-\d+)?)?(?:[?#].*)?$/;

/** The plan number of a link to a plan file, or null for other links. */
export function planFileLinkNumber(url: string): number | null {
  // A URL of another scheme, such as a web page of a repository, is not a local plan file.
  if (url.startsWith('//') || (/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^file:/i.test(url))) {
    return null;
  }
  const match = PLAN_FILE_PATH.exec(url);
  return match ? Number(match[1]) : null;
}
