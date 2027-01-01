/**
 * Evidence artifacts show the result of the work on a plan, for example a rendered screenshot.
 * They are not proof artifacts, so a proof run does not delete them.
 */
export const EVIDENCE_ARTIFACT_PREFIX = 'tim-evidence:';

export function buildEvidenceArtifactMessage(description?: string): string {
  return EVIDENCE_ARTIFACT_PREFIX + (description ?? '');
}

export function isEvidenceArtifact(message: string | null | undefined): boolean {
  return message?.startsWith(EVIDENCE_ARTIFACT_PREFIX) === true;
}

export function parseEvidenceArtifactDescription(
  message: string | null | undefined
): string | undefined {
  if (message?.startsWith(EVIDENCE_ARTIFACT_PREFIX) !== true) {
    return undefined;
  }

  return message.slice(EVIDENCE_ARTIFACT_PREFIX.length);
}
