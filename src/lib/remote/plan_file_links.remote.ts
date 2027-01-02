import { query } from '$app/server';
import * as z from 'zod';

import { getServerContext } from '#lib/server/init.js';
import { resolvePlanHrefs } from '#lib/server/plan_file_links.js';

const planFileLinksSchema = z.object({
  projectId: z.number().int().positive(),
  planNumbers: z.array(z.number().int().nonnegative()),
});

/** The in-app links of the plans of a project, by plan number. */
export const getPlanFileLinkTargets = query(
  planFileLinksSchema,
  async ({ projectId, planNumbers }): Promise<Record<number, string>> => {
    const { db } = await getServerContext();
    return resolvePlanHrefs(db, projectId, planNumbers);
  }
);
