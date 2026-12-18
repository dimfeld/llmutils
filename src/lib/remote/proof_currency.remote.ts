import { query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '$lib/server/init.js';
import {
  findProofComparisonTarget,
  loadProofChanges,
  loadProofStatus,
  type ProofChanges,
} from '$lib/server/proof_currency.js';
import type { ProofResultSummary } from '$tim/proof/summary.js';

const proofTargetSchema = z.object({
  planUuid: z.string().min(1),
  /** Compare with the head of this PR. Without it, the newest open PR or the plan branch. */
  prUrl: z.string().url().optional(),
});

/**
 * The newest proof result of a plan for a detail page: with the valid manual checks and the
 * currency. Null when the plan has no readable result.
 */
export const getProofStatus = query(
  proofTargetSchema,
  async ({ planUuid, prUrl }): Promise<ProofResultSummary | null> => {
    const { db } = await getServerContext();
    return await loadProofStatus(db, { planUuid, prUrl });
  }
);

/** The changes after proof, without the changes that come only from the base. */
export const getProofChanges = query(
  proofTargetSchema,
  async ({ planUuid, prUrl }): Promise<ProofChanges> => {
    const { db } = await getServerContext();
    const lookup = await findProofComparisonTarget(db, { planUuid, prUrl });
    if (!lookup) {
      error(404, 'The plan has no proof result');
    }
    if ('unknownReason' in lookup) {
      return { status: 'unavailable', reason: lookup.unknownReason };
    }
    try {
      return await loadProofChanges(lookup.target);
    } catch (err) {
      error(502, err instanceof Error ? err.message : String(err));
    }
  }
);
