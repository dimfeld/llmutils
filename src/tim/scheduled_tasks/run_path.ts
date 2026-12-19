/**
 * The page of a run in the web interface. The session of a run also has it as its `returnTo` value,
 * so it connects a run with its active session. Browser code can import this module.
 */
export function getScheduledTaskRunPath(projectId: number, runId: number): string {
  return `/projects/${projectId}/scheduled/runs/${runId}`;
}
