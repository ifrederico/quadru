import type { LoaderFunctionArgs } from "react-router";

import { authenticate } from "../shopify.server";
import { getLatestRefreshLog } from "../.server/square/refresh";

// Polled by the dashboard (every 2s while a refresh is RUNNING) so the
// progress banner can update without a full page revalidation.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const log = await getLatestRefreshLog(session.shop);

  return {
    log: log
      ? {
          id: log.id,
          type: log.type,
          status: log.status,
          startedAt: log.startedAt.toISOString(),
          completedAt: log.completedAt ? log.completedAt.toISOString() : null,
          itemsFetched: log.itemsFetched,
          variationsFetched: log.variationsFetched,
          categoriesFetched: log.categoriesFetched,
          locationsFetched: log.locationsFetched,
          itemsDeleted: log.itemsDeleted,
          errorMessage: log.errorMessage,
        }
      : null,
  };
};
