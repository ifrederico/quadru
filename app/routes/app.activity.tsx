import { Fragment, useEffect, useState } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import {
  loadSyncActivityPage,
  type SyncActivityRow,
} from "../.server/sync-activity";
import { formatAbsoluteTime } from "../lib/format";
import { FooterHelp } from "../components/FooterHelp";

// The sync audit trail on its own page (reached from Settings → Resources),
// in the native activity log's shape: plain two-line entries with full text
// for conflicts, a Load more expander, absolute local times.

const ACTIVITY_PAGE_SIZE = 20;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const url = new URL(request.url);

  // ?activity= counts how many batches of the feed are expanded ("Load
  // more" bumps it), capped so a crafted URL cannot demand the whole table.
  const activityPageParam = Number(url.searchParams.get("activity") ?? "1");
  const activityPages =
    Number.isInteger(activityPageParam) && activityPageParam >= 1
      ? Math.min(activityPageParam, 50)
      : 1;

  const activity = await loadSyncActivityPage(
    shop,
    1,
    ACTIVITY_PAGE_SIZE * activityPages,
  );

  return { activity, activityPages };
};

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

// "August 1, 2026 at 1:42 PM EDT" in the VIEWER's timezone, the native
// activity log's timestamp format. Client-only — the server can't know the
// viewer's zone.
function viewerAbsoluteTime(iso: string): string {
  const date = new Date(iso);
  const day = date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  const time = date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return `${day} at ${time}`;
}

/** Absolute timestamp in the viewer's zone, hydration-safe the same way
 *  RelativeTime is: the server writes a UTC-pinned string, hydration keeps
 *  it as-is, and an effect swaps in the viewer-local text right after
 *  mount. */
function AbsoluteTime({ iso }: { iso: string }) {
  const [text, setText] = useState(() => formatAbsoluteTime(iso));
  useEffect(() => setText(viewerAbsoluteTime(iso)), [iso]);
  return <span suppressHydrationWarning>{text}</span>;
}

const ACTIVITY_DIRECTION_LABELS: Record<string, string> = {
  SQUARE_TO_SHOPIFY: "Square → Shopify",
  SHOPIFY_TO_SQUARE: "Shopify → Square",
  RECONCILE: "Reconcile",
};

const ACTIVITY_STATUS_BADGES: Record<
  string,
  { tone: "success" | "warning" | "critical"; label: string }
> = {
  SUCCESS: { tone: "success", label: "Synced" },
  // CONFLICT internally means "left untouched on purpose" — the merchant
  // word for that is Skipped, not Conflict.
  CONFLICT: { tone: "warning", label: "Skipped" },
  ERROR: { tone: "critical", label: "Error" },
};

function activityChangeLabel(event: SyncActivityRow): string {
  if (event.fromQty !== null && event.toQty !== null) {
    return `${event.fromQty} → ${event.toQty}`;
  }
  if (event.toQty !== null) return `→ ${event.toQty}`;
  if (event.delta !== null) {
    return `${event.delta} ${event.delta === 1 ? "product" : "products"}`;
  }
  return "—";
}

export default function ActivityLog() {
  const data = useLoaderData<typeof loader>();

  // Load more re-runs the loader through a fetcher with a raised ?activity=,
  // then renders the fetcher's larger feed. Deliberately NOT a URL
  // navigation: the address stays clean, so a page refresh naturally snaps
  // the feed back to the latest batch.
  const activityFetcher = useFetcher<typeof loader>();
  const fetchedActivity = activityFetcher.data ?? null;
  const loadingMoreActivity = activityFetcher.state !== "idle";

  const loadMoreActivity = (pages: number) => {
    activityFetcher.load(`/app/activity?activity=${pages}`);
  };

  // A route revalidation (a completed action elsewhere) replaces
  // `data.activity` but not the fetcher's expanded snapshot, which would
  // otherwise keep the feed pinned to stale events. Re-fetch the same
  // expanded window whenever fresh loader data lands while Load more is in
  // effect.
  const expandedActivityPages = fetchedActivity?.activityPages ?? 0;
  useEffect(() => {
    if (expandedActivityPages > 1) loadMoreActivity(expandedActivityPages);
    // Keyed on `data` alone: re-fire only when the loader revalidates, not
    // when the fetcher's own load settles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const feed = fetchedActivity?.activity ?? data.activity;
  const feedPages = fetchedActivity?.activityPages ?? data.activityPages;

  return (
    <s-page heading="Activity log">
      <s-section accessibilityLabel="Sync activity">
        {feed.events.length === 0 ? (
          <s-text color="subdued">No sync activity yet.</s-text>
        ) : (
          <s-box border="base" borderRadius="base">
            {feed.events.map((event, index) => {
              const badge = ACTIVITY_STATUS_BADGES[event.status] ?? {
                tone: "warning" as const,
                label: event.status,
              };
              // A reconcile row IS the check — repeating "· Reconcile"
              // after it is jargon; pushes keep their direction
              // ("Square → Shopify"). A clean check says what it
              // verified: "5 products in sync".
              const detail =
                event.error ??
                (event.direction === "RECONCILE"
                  ? `${activityChangeLabel(event)} in sync`
                  : `${activityChangeLabel(event)} · ${
                      ACTIVITY_DIRECTION_LABELS[event.direction] ??
                      event.direction
                    }`);
              // A routine synced row is one sentence. Anything else splits
              // into its natural parts: the event as the title, the status
              // as a badge (the admin's language for state, not a prose
              // prefix), and the explanation on its own line.
              const plain = badge.tone === "success";
              const sentence = `${event.label}: ${detail}`;
              return (
                <Fragment key={event.id}>
                  {index > 0 && (
                    <s-box paddingInline="small-100">
                      <s-divider />
                    </s-box>
                  )}
                  <s-box padding="small-100">
                    <s-stack direction="block" gap="small-500">
                      {plain ? (
                        <s-text>
                          {sentence.endsWith(".") ? sentence : `${sentence}.`}
                        </s-text>
                      ) : (
                        <>
                          <s-stack
                            direction="inline"
                            gap="small-200"
                            alignItems="center"
                          >
                            <s-text>{event.label}</s-text>
                            <s-badge tone={badge.tone}>{badge.label}</s-badge>
                          </s-stack>
                          <s-text>
                            {detail.endsWith(".") ? detail : `${detail}.`}
                          </s-text>
                        </>
                      )}
                      <s-text color="subdued">
                        <AbsoluteTime iso={event.createdAt} />
                      </s-text>
                    </s-stack>
                  </s-box>
                </Fragment>
              );
            })}
            {feed.hasNextPage && (
              <>
                <s-box paddingInline="small-100">
                  <s-divider />
                </s-box>
                <s-clickable
                  onClick={() => loadMoreActivity(feedPages + 1)}
                  padding="small-100"
                  accessibilityLabel="Load more sync activity"
                >
                  <s-stack
                    direction="inline"
                    gap="small-200"
                    alignItems="center"
                  >
                    {loadingMoreActivity ? (
                      <s-spinner
                        size="base"
                        accessibilityLabel="Loading more activity"
                      />
                    ) : (
                      <s-icon type="chevron-down" size="small" />
                    )}
                    <s-text>Load more</s-text>
                  </s-stack>
                </s-clickable>
              </>
            )}
          </s-box>
        )}
      </s-section>
      <FooterHelp />
    </s-page>
  );
}
