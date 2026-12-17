import { query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '$lib/server/init.js';
import {
  findProofComparisonTarget,
  loadProofChanges,
  loadProofCurrency,
  type ProofChanges,
} from '$lib/server/proof_currency.js';
import type { ProofCurrency } from '$tim/proof/currency.js';

const proofTargetSchema = z.object({
  planUuid: z.string().min(1),
  /** Compare with the head of this PR. Without it, the newest open PR or the plan branch. */
  prUrl: z.string().url().optional(),
});

/** Is the newest proof result of a plan current? Null when the plan has no readable result. */
export const getProofCurrency = query(
  proofTargetSchema,
  async ({ planUuid, prUrl }): Promise<ProofCurrency | null> => {
    const { db } = await getServerContext();
    try {
      return await loadProofCurrency(db, { planUuid, prUrl });
    } catch (err) {
      return {
        state: 'unknown',
        changedFiles: [],
        baseMoved: null,
        reason: `tim could not compare the result: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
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
