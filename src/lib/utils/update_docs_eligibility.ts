/** Used by the server for page data, and by the plan page with the settings of the selected host. */
export interface UpdateDocsFinishConfig {
  updateDocsMode?: string;
  applyLessons?: boolean;
}

export interface UpdateDocsPlan {
  docsUpdatedAt: string | null;
  lessonsAppliedAt: string | null;
  epic?: boolean;
  tasks: ReadonlyArray<{ done?: boolean }>;
}

/** Whether the update-docs command would need to start an executor for this plan. */
export function computeCanUpdateDocs(
  plan: UpdateDocsPlan,
  finishConfig: UpdateDocsFinishConfig
): boolean {
  // An epic with no open follow-up items has no work to document.
  if (plan.epic === true && !plan.tasks.some((task) => task.done !== true)) {
    return false;
  }

  const mode = finishConfig.updateDocsMode ?? 'never';
  const needsDocs = plan.docsUpdatedAt === null && mode !== 'never';
  const needsLessons = plan.lessonsAppliedAt === null && finishConfig.applyLessons === true;
  return needsDocs || needsLessons;
}
