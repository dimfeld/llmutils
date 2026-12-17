export interface ObjectHref {
  href: string;
  external: boolean;
}

export function planHref(projectId: number | null, planUuid: string | null): string | null {
  if (projectId === null || !planUuid) {
    return null;
  }

  return `/projects/${projectId}/plans/${planUuid}`;
}

export function correctionsHref(projectId: number | null): ObjectHref | null {
  return projectId === null
    ? null
    : { href: `/projects/${projectId}/corrections`, external: false };
}

export function prHref(
  projectId: number | null,
  prNumber: number | null,
  prUrl: string | null
): ObjectHref | null {
  if (projectId !== null && prNumber !== null) {
    return { href: `/projects/${projectId}/prs/${prNumber}`, external: false };
  }

  if (prUrl) {
    return { href: prUrl, external: true };
  }

  return null;
}

export function shepherdHref(projectId: number): ObjectHref {
  return { href: `/projects/${projectId}/shepherd`, external: false };
}

/** The section of the shepherd page with the review items that need a decision. */
export function decisionsHref(projectId: number): ObjectHref {
  return { href: `/projects/${projectId}/shepherd#decisions`, external: false };
}
