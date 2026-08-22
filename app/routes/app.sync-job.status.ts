import type { LoaderFunctionArgs } from "react-router";

import { authenticate } from "../shopify.server";
import { getSyncJobProgress } from "../.server/sync-jobs";

// Polled by Settings (every 2s while a confirmed baseline job is queued or
// running) so the Review and sync modal can show real progress without holding
// the confirm request open — see app/.server/reconcile-job.ts.
//
// getSyncJobProgress scopes the lookup by shop AND id, so a job id belonging to
// another store simply doesn't resolve; the id is never trusted on its own.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const jobId = new URL(request.url).searchParams.get("jobId");
  if (!jobId) return { job: null };

  const job = await getSyncJobProgress(session.shop, jobId);
  return {
    job: job
      ? {
          id: job.id,
          status: job.status,
          active: job.active,
          done: job.done,
          total: job.total,
          percent: job.percent,
          message: job.message,
          lastError: job.lastError,
          attempts: job.attempts,
          startedAt: job.startedAt ? job.startedAt.toISOString() : null,
          finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
        }
      : null,
  };
};
