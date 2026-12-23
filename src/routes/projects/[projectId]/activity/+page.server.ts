import type { Database } from 'bun:sqlite';
import { getServerContext } from '#lib/server/init.js';
import { getRunnerHub } from '#lib/server/session_context.js';
import { planHref, prHref } from '#lib/server/object_hrefs.js';
import { getHost } from '$tim/db/host.js';
import { getLatestReviewByPlanUuid, getLatestReviewByPrUrl } from '$tim/db/review.js';
import { listRecentJobs, type JobRow } from '$tim/db/job.js';
import type { PageServerLoad } from './$types';

export interface ActivityJob extends JobRow {
  /** Relative or external URL to the job's primary output, or null if none. */
  outputHref: string | null;
  /** True when {@link outputHref} points off-site (e.g. a GitHub PR). */
  outputExternal: boolean;
  /** The remote host of the job, or null for a job of the server. The ID when the host was removed. */
  hostName: string | null;
  /** True for a running job whose host is not connected. Its status is from the last contact. */
  hostOffline: boolean;
}

/** Job types whose natural output is a generated review guide. */
const REVIEW_JOB_TYPES = new Set(['review', 'review-guide', 'autoreview']);
/** Job types whose natural output is the created/updated pull request. */
const PR_JOB_TYPES = new Set(['pr-create', 'pr-fix', 'pr-decide', 'ci-fix']);

function reviewHref(job: JobRow, reviewId: number): string | null {
  if (job.project_id == null) {
    return null;
  }
  if (job.pr_number != null) {
    return `/projects/${job.project_id}/prs/${job.pr_number}/reviews/${reviewId}`;
  }
  if (job.plan_uuid) {
    return `/projects/${job.project_id}/plans/${job.plan_uuid}/reviews/${reviewId}`;
  }
  return null;
}

function resolveOutput(db: Database, job: JobRow): { href: string | null; external: boolean } {
  // Review-style jobs jump to the latest generated guide for their target.
  if (REVIEW_JOB_TYPES.has(job.job_type)) {
    let review = null;
    if (job.plan_uuid) {
      review = getLatestReviewByPlanUuid(db, job.plan_uuid, {
        projectId: job.project_id ?? undefined,
      });
    }
    if (!review && job.pr_url) {
      review = getLatestReviewByPrUrl(db, job.pr_url, {
        projectId: job.project_id ?? undefined,
      });
    }
    if (review) {
      const href = reviewHref(job, review.id);
      if (href) {
        return { href, external: false };
      }
    }
    // Fall back to the plan or PR if no guide is stored yet.
    const pr = prHref(job.project_id, job.pr_number, job.pr_url);
    if (job.plan_uuid) {
      return { href: planHref(job.project_id, job.plan_uuid), external: false };
    }
    if (pr) {
      return pr;
    }
    return { href: null, external: false };
  }

  // Proof jobs jump to the plan's artifacts.
  if (job.job_type === 'proof' && job.project_id != null && job.plan_uuid) {
    return {
      href: `/projects/${job.project_id}/plans/${job.plan_uuid}/artifacts`,
      external: false,
    };
  }

  // PR jobs jump to the pull request.
  if (PR_JOB_TYPES.has(job.job_type)) {
    const pr = prHref(job.project_id, job.pr_number, job.pr_url);
    if (pr) {
      return pr;
    }
    return { href: planHref(job.project_id, job.plan_uuid), external: false };
  }

  // Everything else (agent, generate, rebase, chat, ...) jumps to the plan,
  // falling back to a linked PR when there is no plan.
  const plan = planHref(job.project_id, job.plan_uuid);
  if (plan) {
    return { href: plan, external: false };
  }
  const pr = prHref(job.project_id, job.pr_number, job.pr_url);
  if (pr) {
    return pr;
  }
  return { href: null, external: false };
}

/** Returns a function that reads each host only one time. */
function createHostNameLookup(db: Database): (hostId: string) => string {
  const names = new Map<string, string>();
  return (hostId) => {
    const name = names.get(hostId) ?? getHost(db, hostId)?.name ?? hostId;
    names.set(hostId, name);
    return name;
  };
}

export const load: PageServerLoad = async ({ parent }) => {
  const { projectId } = await parent();
  const { db } = await getServerContext();

  const jobs = listRecentJobs(db, {
    projectId: projectId === 'all' ? 'all' : Number(projectId),
  });

  const hub = getRunnerHub();
  const hostName = createHostNameLookup(db);
  const activity: ActivityJob[] = jobs.map((job) => {
    const output = resolveOutput(db, job);
    return {
      ...job,
      outputHref: output.href,
      outputExternal: output.external,
      hostName: job.host_id === null ? null : hostName(job.host_id),
      hostOffline:
        job.host_id !== null && job.status === 'running' && !(hub?.isOnline(job.host_id) ?? false),
    };
  });

  return { activity };
};
