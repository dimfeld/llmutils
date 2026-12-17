import { command } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '$lib/server/init.js';
import {
  addProofManualCheck as addManualCheck,
  ProofManualCheckError,
  removeProofManualCheck as removeManualCheck,
} from '$lib/server/proof_manual_checks.js';

const checkTargetSchema = z.object({
  planUuid: z.string().min(1),
  scenarioId: z.string().min(1),
  checkTitle: z.string().min(1),
});

const addSchema = checkTargetSchema.extend({
  kind: z.enum(['checked', 'accepted']),
  note: z.string().trim().min(1, 'A note is necessary').max(4000),
});

async function run(action: () => Promise<void>): Promise<{ ok: true }> {
  try {
    await action();
  } catch (err) {
    if (err instanceof ProofManualCheckError) {
      error(err.status, err.message);
    }
    throw err;
  }
  return { ok: true };
}

/**
 * Records that the user checked a gap by hand (`checked`) or accepted a failure (`accepted`), with
 * a note. A new manual check replaces the earlier one for the same check.
 */
export const addProofManualCheck = command(addSchema, async (input) => {
  const { db } = await getServerContext();
  return await run(() => addManualCheck(db, input));
});

export const removeProofManualCheck = command(checkTargetSchema, async (input) => {
  const { db } = await getServerContext();
  return await run(() => removeManualCheck(db, input));
});
