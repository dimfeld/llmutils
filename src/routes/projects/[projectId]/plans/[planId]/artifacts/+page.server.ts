import * as fs from 'node:fs/promises';

import { error, redirect } from '@sveltejs/kit';

import { compareArtifactsByFilename } from '$common/artifact_sort.js';
import { getServerContext } from '$lib/server/init.js';
import {
  getPlanDetailRouteData,
  loadProofConfiguredForProject,
} from '$lib/server/plans_browser.js';
import { loadProofPageResult } from '$lib/server/proof_currency.js';
import { classifyArtifactPreview, type ArtifactViewKind } from '$lib/utils/artifact_preview.js';
import { isProofArtifact, PROOF_ARTIFACT_PREFIX } from '$tim/artifacts/proof.js';
import type { PlanArtifactWithFileState } from '$tim/artifacts/service.js';
import type { StoredProofResult } from '$tim/proof/results_schema.js';
import type { PageServerLoad } from './$types';

interface ArtifactViewFile {
  uuid: string;
  filename: string;
  mimeType: string;
  size: number;
  createdAt: string;
  viewKind: ArtifactViewKind;
  content: string | null;
  url: string;
  downloadUrl: string;
}

async function toViewFile(artifact: PlanArtifactWithFileState): Promise<ArtifactViewFile> {
  const viewKind = classifyArtifactPreview(artifact);
  const shouldReadContent = viewKind === 'markdown' || viewKind === 'html' || viewKind === 'source';

  return {
    uuid: artifact.uuid,
    filename: artifact.filename,
    mimeType: artifact.mimeType,
    size: artifact.size,
    createdAt: artifact.createdAt,
    viewKind,
    content: shouldReadContent ? await fs.readFile(artifact.storagePath, 'utf8') : null,
    url: `/api/artifacts/${artifact.uuid}?view=1`,
    downloadUrl: `/api/artifacts/${artifact.uuid}`,
  };
}

function markStaleEvidenceMissing(
  result: StoredProofResult,
  runId: string,
  artifacts: readonly PlanArtifactWithFileState[]
): StoredProofResult {
  const currentMessage = `${PROOF_ARTIFACT_PREFIX}${runId}`;
  const currentFiles = new Set(
    artifacts
      .filter((artifact) => artifact.message === currentMessage)
      .map((artifact) => artifact.filename)
  );
  const legacyFiles = new Set(
    artifacts
      .filter((artifact) => artifact.message === PROOF_ARTIFACT_PREFIX)
      .map((artifact) => artifact.filename)
  );
  return {
    ...result,
    scenarios: result.scenarios.map((scenario) => {
      if (scenario.checkedByRunId !== runId) return scenario;
      let changed = false;
      const checks = scenario.checks.map((check) => {
        if (check.carriedOver || !check.evidence) return check;
        const missing = check.evidence.filter(
          (name) => !currentFiles.has(name) && !legacyFiles.has(name)
        );
        if (missing.length === 0) return check;
        changed = true;
        return {
          ...check,
          missingEvidence: [...new Set([...(check.missingEvidence ?? []), ...missing])],
        };
      });
      return changed ? { ...scenario, checks } : scenario;
    }),
  };
}

export const load: PageServerLoad = async ({ params }) => {
  const { db } = await getServerContext();
  const result = await getPlanDetailRouteData(db, params.planId, params.projectId, 'plans');

  if (!result) {
    error(404, 'Plan not found');
  }

  if (result.redirectTo) {
    redirect(302, `${result.redirectTo}/artifacts`);
  }

  const planDetail = result.planDetail;
  // The result with the valid manual checks and the currency. Null without a readable result; then
  // the summary of the plan says when the result is not readable.
  const proofPage = await loadProofPageResult(db, { planUuid: planDetail.uuid });
  const currentRunMessage =
    proofPage?.summary.kind === 'result'
      ? `${PROOF_ARTIFACT_PREFIX}${proofPage.summary.runId}`
      : null;
  const artifacts = [...(result.planDetail.artifacts ?? [])]
    .filter((artifact) => artifact.deletedAt === null && isProofArtifact(artifact.message))
    .sort(
      (left, right) =>
        compareArtifactsByFilename(left, right) ||
        Number(left.message === currentRunMessage) - Number(right.message === currentRunMessage)
    );

  const proofResult =
    proofPage?.result && proofPage.summary.kind === 'result'
      ? markStaleEvidenceMissing(proofPage.result, proofPage.summary.runId, artifacts)
      : (proofPage?.result ?? null);

  return {
    proofSummary: proofPage?.summary ?? planDetail.proofSummary,
    proofResult,
    manualChecks: proofPage?.manualChecks ?? [],
    proofConfigured: await loadProofConfiguredForProject(db, planDetail.projectId),
    proofEligibility: {
      status: planDetail.status,
      epic: planDetail.epic,
      children: planDetail.children.map(({ status }) => ({ status })),
    },
    plan: {
      uuid: result.planDetail.uuid,
      planId: result.planDetail.planId,
      title: result.planDetail.title,
      projectId: result.planDetail.projectId,
    },
    artifacts: await Promise.all(artifacts.map(toViewFile)),
  };
};
