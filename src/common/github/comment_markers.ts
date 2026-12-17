/** Start of each comment that an agent posts with the user's GitHub account. */
export const AI_RESPONSE_PREFIX = 'AI Response:';

export function isAiResponseBody(body: string | null | undefined): boolean {
  return body?.trimStart().startsWith(AI_RESPONSE_PREFIX) === true;
}

/** Start of the hidden marker in the comments that hold the proof artifacts of a plan. */
export const PLAN_ARTIFACTS_MARKER_PREFIX = '<!-- tim:plan-artifacts:';

export function isPlanArtifactsCommentBody(body: string | null | undefined): boolean {
  return body?.includes(PLAN_ARTIFACTS_MARKER_PREFIX) === true;
}
