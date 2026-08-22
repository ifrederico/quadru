import { useRef, type ComponentProps } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
  ShouldRevalidateFunctionArgs,
} from "react-router";
import {
  useFetcher,
  useLoaderData,
  useRouteError,
  useSearchParams,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import { getComparisonContextWithAutomaticLinks } from "../.server/catalog-links";
import {
  buildCatalogMetrics,
  countCatalogViews,
  type CatalogMetric,
} from "../.server/catalog-overview";
import {
  FALLBACK_REPORT_ZONE,
  getReportZone,
} from "../.server/analytics/report-zone";
import {
  computeSalesByChannel,
  computeSalesOverTime,
  type ChannelSales,
  type SalesOverTime,
} from "../.server/analytics/aggregate";
import prisma from "../db.server";
import {
  resolveComparison,
  resolveRangeWithPreference,
} from "../.server/analytics/request";
import { saveAnalyticsRangePreference } from "../.server/analytics/range-preference";
import {
  formatDay,
  toReportDay,
  type DayRange,
} from "../lib/analytics-periods";
import { getSquareConnection, hasSquareScopes } from "../.server/square/client";
import { squareConnectionAction } from "../.server/square/connection-action";
import {
  SQUARE_ORDERS_READ_SCOPES,
  SQUARE_SCOPES,
} from "../.server/square/oauth";
import {
  INGEST_STALE_MS,
  TODAY_INGEST_STALE_MS,
  analyticsIngestDue,
  enqueueAnalyticsIngest,
} from "../.server/analytics/ingest-job";
import {
  SHOPIFY_ORDERS_READ_SCOPES,
  getShopifyGrantedScopes,
  hasShopifyScopes,
} from "../.server/shopify/access-scopes";
import { getShopSettings } from "../.server/shop-settings";
import {
  RefreshAlreadyRunningError,
  getLatestRefreshLog,
  isSyncStaleOnOpen,
  startDeltaRefresh,
  startFullRefresh,
} from "../.server/square/refresh";
import { DISCONNECT_WARNING } from "../lib/constants";
import { PeriodPicker } from "../components/analytics/PeriodPicker";
import { SalesOverTimeCard } from "../components/analytics/SalesOverTimeCard";
import { OrdersByChannelCard } from "../components/analytics/OrdersByChannelCard";
import { FooterHelp } from "../components/FooterHelp";
import { RelativeTime } from "../components/RelativeTime";
import { useRefreshStatusPolling } from "../hooks/useRefreshStatusPolling";
import { useTopLevelAuthorizationRedirect } from "../hooks/useTopLevelAuthorizationRedirect";

// The dashboard GET reads the local DB plus the same cached Shopify sweep
// the Catalog page uses (60s TTL, stale-while-revalidate), so most loads
// make no Admin API calls; Square API calls (catalog, inventory, merchant
// refresh) only happen from the refresh-full action below.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const connection = await getSquareConnection(shop);
  const url = new URL(request.url);

  if (!connection) {
    return {
      connected: false as const,
      squareStatus: url.searchParams.get("square"),
    };
  }

  const [refreshLog, settings, reportZone] = await Promise.all([
    getLatestRefreshLog(shop),
    getShopSettings(shop),
    // Shop-zone "today" and the reporting currency. On a lookup failure the
    // fallback prefers the shop's PERSISTED currency (the catalog snapshot
    // carries it) over the generic USD default — the sales queries scope by
    // currency, so a USD fallback on a non-USD shop would chart zero sales
    // for the duration of a Shopify hiccup. Same policy as the Analytics
    // loader.
    getReportZone(shop, admin).catch(async () => {
      const snapshot = await prisma.shopifyCatalogSnapshot.findUnique({
        where: { shop },
        select: { shopCurrency: true },
      });
      return {
        zone: FALLBACK_REPORT_ZONE.zone,
        currency: snapshot?.shopCurrency ?? FALLBACK_REPORT_ZONE.currency,
      };
    }),
  ]);
  const today = toReportDay(new Date(), reportZone.zone);
  const currency = reportZone.currency;
  const { preset, range } = resolveRangeWithPreference(
    url.searchParams,
    today,
    {
      preset: settings.analyticsRangePreset,
      start: settings.analyticsRangeStart,
      end: settings.analyticsRangeEnd,
    },
  );
  // Home carries only the period picker; the comparison window resolves to
  // its default (previous period) unless a URL still carries compare params.
  // The full picker set — comparison, channel filter — lives on Analytics.
  const { window: comparisonWindow } = resolveComparison(
    url.searchParams,
    range,
    today,
  );

  // The Home charts and platform counts. A failure hides the cards rather
  // than taking Home down.
  let sales: SalesOverTime | null = null;
  let channelSales: ChannelSales[] | null = null;
  let squareItemCount: number | null = null;
  try {
    let grantedShopifyScopes: string[] = [];
    let sourceStates: Awaited<
      ReturnType<typeof prisma.analyticsSourceState.findMany>
    > = [];
    [sales, channelSales, squareItemCount, grantedShopifyScopes, sourceStates] =
      await Promise.all([
        computeSalesOverTime(
          shop,
          range,
          comparisonWindow,
          currency,
          undefined,
          reportZone.zone,
        ),
        computeSalesByChannel(shop, range, currency),
        prisma.squareItem.count({ where: { shop, status: "ACTIVE" } }),
        getShopifyGrantedScopes(shop, admin),
        prisma.analyticsSourceState.findMany({ where: { shop } }),
      ]);

    // Home renders the same sales the Analytics page does, so it carries the
    // same background top-up: a merchant whose only habit is the dashboard
    // must not need a detour through Analytics for the charts to refill. The
    // freshness gate is shared (analyticsIngestDue); a window that includes
    // today re-fills on minutes, not hours.
    const stateFor = (source: string) =>
      sourceStates.find((state) => state.source === source);
    const staleMs =
      range.end >= today ? TODAY_INGEST_STALE_MS : INGEST_STALE_MS;
    if (
      analyticsIngestDue(
        [
          {
            ready:
              !connection.authFailedAt &&
              hasSquareScopes(connection.scopes, [
                ...SQUARE_ORDERS_READ_SCOPES,
              ]),
            state: stateFor("SQUARE"),
          },
          {
            ready: hasShopifyScopes(grantedShopifyScopes, [
              ...SHOPIFY_ORDERS_READ_SCOPES,
            ]),
            state: stateFor("SHOPIFY"),
          },
        ],
        staleMs,
      )
    ) {
      // auto: honors the failure cooldown, so a dead-lettered ingest cannot
      // become a crawl loop driven by page views.
      void enqueueAnalyticsIngest(shop, { auto: true }).catch(() => {});
    }
  } catch (error) {
    console.error(`Home charts failed for shop ${shop}`, error);
  }

  // The same metrics the Catalog page shows, as an at-a-glance overview.
  // It's a bonus: any failure (sweep scope, Square hiccup) renders Home
  // without the bar instead of taking the page down.
  let catalogMetrics: CatalogMetric[] | null = null;
  let shopifyProductCount: number | null = null;
  let automaticLinksCreated = 0;
  let inventoryDrift = 0;
  try {
    const { context, linkedCount } =
      await getComparisonContextWithAutomaticLinks(
        admin,
        shop,
        settings.autoLinkEnabled,
      );
    automaticLinksCreated = linkedCount;
    shopifyProductCount = context.stats.shopifyProducts;
    inventoryDrift = context.stats.locationScoped
      ? context.stats.inventoryDrift
      : 0;
    catalogMetrics = await buildCatalogMetrics(
      shop,
      countCatalogViews(context),
      Boolean(connection.catalogSyncedAt),
    );
  } catch (error) {
    console.error(`Catalog overview failed for shop ${shop}`, error);
  }

  // Self-heal a missed catalog.version.updated. Detached and never awaited:
  // the page renders from the cache we already read, and a delta over an
  // unchanged catalog is one search request that returns nothing. If a refresh
  // is already running, startDeltaRefresh drops this one on the lock; if the
  // Square grant was revoked it drops this one on connection.authFailedAt,
  // which is why there's no auth-health condition duplicated here.
  if (
    settings.autoRefreshEnabled &&
    isSyncStaleOnOpen(connection.catalogSyncedAt, refreshLog)
  ) {
    void startDeltaRefresh(shop).catch((error) => {
      console.error(`Square on-open delta failed for shop ${shop}`, error);
    });
  }

  return {
    connected: true as const,
    catalogMetrics,
    today,
    preset,
    range,
    currency,
    sales,
    channelSales,
    shopifyProductCount,
    squareItemCount,
    automaticLinksCreated,
    merchantName: connection.merchantName ?? connection.merchantId,
    connectedSince: connection.createdAt.toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: "UTC",
    }),
    squareStatus: url.searchParams.get("square"),
    missingPermissions: !hasSquareScopes(connection.scopes, SQUARE_SCOPES),
    // Square definitively rejected our credentials (revoked from the Square
    // dashboard, usually) — everything background is silently failing until
    // the merchant reconnects, so Home says so out loud.
    connectionUnhealthy: Boolean(connection.authFailedAt),
    connectionFailedAt: connection.authFailedAt?.toISOString() ?? null,
    // Linked products whose stock disagrees at the linked locations. Zero
    // whenever the comparison wasn't location-scoped (no pair, or the
    // per-location read failed and totals were compared) — the banner's
    // "at your linked locations" claim must never ride on a totals compare.
    inventoryDrift,
    refreshLog: refreshLog
      ? {
          id: refreshLog.id,
          status: refreshLog.status,
          completedAt: refreshLog.completedAt
            ? refreshLog.completedAt.toISOString()
            : null,
          itemsFetched: refreshLog.itemsFetched,
          categoriesFetched: refreshLog.categoriesFetched,
          locationsFetched: refreshLog.locationsFetched,
          errorMessage: refreshLog.errorMessage,
        }
      : null,
  };
};

export const action = async (args: ActionFunctionArgs) => {
  // Peek at the intent on a clone: squareConnectionAction consumes the
  // original request's body itself.
  const form = await args.request.clone().formData();

  if (form.get("intent") === "save-range-preference") {
    const { session } = await authenticate.admin(args.request);
    return {
      rangePreferenceSaved: await saveAnalyticsRangePreference(
        session.shop,
        form,
      ),
    };
  }

  if (form.get("intent") === "refresh-full") {
    const { session } = await authenticate.admin(args.request);
    try {
      const { refreshLogId } = await startFullRefresh(session.shop);
      return { refreshStarted: true as const, refreshLogId };
    } catch (error) {
      if (error instanceof RefreshAlreadyRunningError) {
        return { refreshAlreadyRunning: true as const };
      }
      throw error;
    }
  }

  return squareConnectionAction(args);
};

export function shouldRevalidate({
  formData,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (formData?.get("intent") === "save-range-preference") return false;
  return defaultShouldRevalidate;
}

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

const DISCONNECT_MODAL_ID = "square-disconnect-modal";

// "Jun 3, 2026 – Jul 2, 2026" — the chart cards' legend and label text.
function windowLabel(range: DayRange): string {
  return `${formatDay(range.start)} – ${formatDay(range.end)}`;
}

// Full cents, matching the chart card's metric ($4,918.74) — the platform
// values sit directly under it and a rounded $4,919 reads as a different
// number.
function money(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

/** Native-Marketing-page channel card styles. Inlined — route-imported CSS
 *  files can fail to apply in the embedded-admin dev session. */
const PLATFORM_CARD_STYLES = `
/* Same style as the chart cards' metric value (20px / 650), so every big
   number on the page reads as one family. */
.platform-card-value {
  color: #202223;
  font-size: 20px;
  font-weight: 650;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
`;

/** One platform's half of the channels card: brand icon and name on the
 *  left, product count grey on the right (a quiet link into the platform's
 *  table — the moment a merchant reads a count is the moment they ask
 *  "which products?"), the provider's reported sales below. */
function PlatformCell({
  iconSrc,
  name,
  productCount,
  countHref,
  channel,
  currency,
}: {
  iconSrc: string;
  name: string;
  productCount: number | null;
  countHref: string;
  channel: ChannelSales | undefined;
  currency: string;
}) {
  return (
    <s-box>
      <s-stack direction="block" gap="base">
        {/* The whole header row — icon, name, count — is one clickable into
            the platform's table; the hover background is the affordance, no
            underline. The tiny padding gives the highlight breathing room
            without visibly shifting alignment. */}
        <s-clickable
          href={countHref}
          borderRadius="base"
          padding="small-300"
          accessibilityLabel={`${name}: view ${productCount ?? ""} products`}
        >
          {/* Plain flex, not s-grid: icon and name are one unbreakable
              unit (nowrap), and when the cell is too narrow the count
              wraps below as a whole instead of the name breaking under
              the icon. */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              columnGap: "12px",
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                whiteSpace: "nowrap",
              }}
            >
              <img
                src={iconSrc}
                alt=""
                width={18}
                height={18}
                style={{ borderRadius: 4, display: "block" }}
              />
              {/* Native <strong>: s-text's type="strong" no-ops in the
                  current Polaris bundle. */}
              <s-text>
                <strong>{name}</strong>
              </s-text>
            </span>
            {productCount !== null && (
              <span style={{ whiteSpace: "nowrap" }}>
                <s-text color="subdued">
                  {`${productCount} ${productCount === 1 ? "product" : "products"}`}
                </s-text>
              </span>
            )}
          </div>
        </s-clickable>
        {/* Matches the clickable header's inner padding so the value lines
            up with the icon above it. */}
        <s-box paddingInline="small-300">
          <s-stack direction="block" gap="small-300">
            <span className="platform-card-value">
              {money(channel?.sales ?? 0, currency)}
            </span>
            <s-text color="subdued">
              {channel?.metricLabel ??
                (name === "Shopify" ? "Total sales" : "Gross sales")}
            </s-text>
          </s-stack>
        </s-box>
      </s-stack>
    </s-box>
  );
}

/** One quick-link tile: bold heading, one line of subdued copy, a button
 *  into the page. The subdued background marks it as an inner tile of the
 *  Quick links card, not a card of its own. */
function QuickLinkTile({
  heading,
  body,
  buttonLabel,
  href,
}: {
  heading: string;
  body: string;
  buttonLabel: string;
  href: string;
}) {
  return (
    <s-box background="subdued" borderRadius="base" padding="base">
      <s-stack direction="block" gap="small-200">
        <s-text>
          <strong>{heading}</strong>
        </s-text>
        <s-paragraph color="subdued">{body}</s-paragraph>
        <s-box paddingBlockStart="small-300">
          <s-button href={href}>{buttonLabel}</s-button>
        </s-box>
      </s-stack>
    </s-box>
  );
}

/** One catalog count row: brand icon, name, count badge, chevron — a
 *  single line that clicks through to its Catalog view. */
function CatalogCountCard({
  iconSrc,
  iconType,
  name,
  count,
  href,
  badgeTone,
}: {
  iconSrc?: string;
  iconType?: ComponentProps<"s-icon">["type"];
  name: string;
  count: number;
  href: string;
  badgeTone?: ComponentProps<"s-badge">["tone"];
}) {
  return (
    <s-clickable
      href={href}
      padding="small-100"
      accessibilityLabel={`${name}: ${count}`}
    >
      <s-grid
        gridTemplateColumns="auto 1fr auto auto"
        alignItems="center"
        gap="base"
      >
        {iconSrc ? (
          <img
            src={iconSrc}
            alt=""
            width={18}
            height={18}
            style={{ borderRadius: 4, display: "block" }}
          />
        ) : (
          <s-icon type={iconType} />
        )}
        <s-heading>{name}</s-heading>
        <s-badge tone={badgeTone}>{count}</s-badge>
        <s-icon type="chevron-right" />
      </s-grid>
    </s-clickable>
  );
}

export default function Index() {
  const data = useLoaderData<typeof loader>();

  const connectionFetcher = useFetcher<typeof action>();
  const refreshFetcher = useFetcher<typeof action>();
  const rangePreferenceFetcher = useFetcher<typeof action>();
  const lastRangeSelectionMs = useRef(0);
  const [searchParams, setSearchParams] = useSearchParams();
  const setParams = (updates: Record<string, string | null>) => {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(updates)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    setSearchParams(next, { preventScrollReset: true });
  };

  const applyRange = (preset: string, nextRange: DayRange) => {
    const selectedAtMs = Math.max(Date.now(), lastRangeSelectionMs.current + 1);
    lastRangeSelectionMs.current = selectedAtMs;
    rangePreferenceFetcher.submit(
      {
        intent: "save-range-preference",
        preset,
        selectedAt: new Date(selectedAtMs).toISOString(),
        start: preset === "custom" ? nextRange.start : "",
        end: preset === "custom" ? nextRange.end : "",
      },
      { method: "post" },
    );
    setParams({
      preset,
      start: preset === "custom" ? nextRange.start : null,
      end: preset === "custom" ? nextRange.end : null,
    });
  };

  useTopLevelAuthorizationRedirect(connectionFetcher.data);
  const { liveLog, isRunning } = useRefreshStatusPolling(
    data.connected ? data.refreshLog : null,
  );
  const refreshBusy = refreshFetcher.state !== "idle";

  const refreshAlreadyRunning =
    refreshFetcher.data && "refreshAlreadyRunning" in refreshFetcher.data
      ? refreshFetcher.data.refreshAlreadyRunning
      : false;

  const connectionBusy = connectionFetcher.state !== "idle";

  const submitConnect = () =>
    connectionFetcher.submit({ intent: "connect" }, { method: "post" });

  if (!data.connected) {
    return (
      <s-page heading="Quadru">
        {/* The admin's account-connection pattern, mirroring the connected
            card's shape: heading row with the action on the right, then the
            full-width description below. */}
        <s-section>
          <s-stack direction="block" gap="base">
            <s-grid
              gridTemplateColumns="1fr auto"
              gap="base"
              alignItems="center"
            >
              <s-grid-item>
                <s-stack direction="block" gap="small-500">
                  <s-stack
                    direction="inline"
                    gap="small-200"
                    alignItems="center"
                  >
                    <s-heading>Square Connection</s-heading>
                    <s-badge>Off</s-badge>
                  </s-stack>
                  <s-text color="subdued">No account connected</s-text>
                </s-stack>
              </s-grid-item>
              <s-grid-item>
                <s-button
                  variant="primary"
                  disabled={connectionBusy}
                  loading={connectionBusy}
                  onClick={submitConnect}
                >
                  Connect
                </s-button>
              </s-grid-item>
            </s-grid>
            <s-text>
              Connect your Square account. Compare both catalogs by SKU, and
              import items into Shopify.
            </s-text>
          </s-stack>
        </s-section>
        <FooterHelp />
      </s-page>
    );
  }

  const {
    connectedSince,
    squareStatus,
    missingPermissions,
    connectionUnhealthy,
  } = data;

  // One badge tells the whole story: "Connected" means connected AND nothing
  // needs fixing. A rejected credential outranks everything — nothing else
  // works until it's fixed.
  const reviewCount =
    data.catalogMetrics?.find((metric) => metric.view === "differences")
      ?.count ?? 0;

  const statusBadge = connectionUnhealthy
    ? ({ tone: "critical", label: "Needs attention", icon: undefined } as const)
    : missingPermissions
      ? ({
          tone: "warning",
          label: "Needs attention",
          icon: undefined,
        } as const)
      : isRunning || refreshBusy
        ? ({ tone: "info", label: "Refreshing", icon: "in-progress" } as const)
        : liveLog?.status === "ERROR"
          ? ({
              tone: "critical",
              label: "Needs attention",
              icon: undefined,
            } as const)
          : ({ tone: "success", label: "Connected", icon: "enabled" } as const);

  return (
    <>
      <s-page heading="Quadru">
        {/* Connection controls live in the page header, the admin's home for
            page-level actions. The card below keeps only the status story. */}
        {missingPermissions || connectionUnhealthy ? (
          <s-button
            slot="secondary-actions"
            variant="secondary"
            disabled={connectionBusy}
            loading={connectionBusy}
            onClick={submitConnect}
          >
            Reconnect Square
          </s-button>
        ) : (
          <>
            <s-button
              slot="secondary-actions"
              variant="secondary"
              commandFor="home-more-actions"
            >
              More actions
            </s-button>
            <s-menu id="home-more-actions" accessibilityLabel="More actions">
              <s-button
                icon="disabled"
                tone="critical"
                {...(connectionBusy ? { disabled: true } : {})}
                commandFor={DISCONNECT_MODAL_ID}
                command="--show"
              >
                Disconnect Square
              </s-button>
            </s-menu>
          </>
        )}

        {/* Transient statuses live at the top of the page, the admin's home
            for contextual banners — and a banner's built-in bottom margin
            reads as intended here instead of bloating a card's bottom. */}
        {squareStatus === "connected" && (
          <s-banner tone="success">Square connected successfully</s-banner>
        )}
        {squareStatus === "denied" && (
          <s-banner tone="warning">
            Square access was denied. Connect again when you are ready.
          </s-banner>
        )}
        {squareStatus === "error" && (
          <s-banner tone="critical">
            Something went wrong connecting Square. Please try again.
          </s-banner>
        )}

        {data.automaticLinksCreated > 0 && (
          <s-banner tone="success">
            Quadru automatically linked {data.automaticLinksCreated}{" "}
            {data.automaticLinksCreated === 1 ? "product" : "products"} using
            unique one-to-one SKUs. Product names did not need to match.
          </s-banner>
        )}

        {refreshAlreadyRunning && (
          <s-banner tone="info">A refresh is already running.</s-banner>
        )}
        {!isRunning && !refreshBusy && liveLog?.status === "ERROR" && (
          <s-banner tone="critical">
            {liveLog.errorMessage ?? "The last refresh failed."}
          </s-banner>
        )}

        {connectionUnhealthy && (
          <s-banner tone="critical">
            Square stopped accepting Quadru&rsquo;s connection
            {data.connectionFailedAt ? (
              <>
                {" "}
                <RelativeTime iso={data.connectionFailedAt} />
                {"."}
              </>
            ) : (
              "."
            )}{" "}
            This usually means access was revoked from the Square dashboard.
            Catalog refresh and inventory sync are paused until you reconnect.
          </s-banner>
        )}

        {!connectionUnhealthy && missingPermissions && (
          <s-banner tone="critical">
            Quadru&rsquo;s Square permissions have changed. Reconnect Square to
            restore access.
          </s-banner>
        )}

        {data.inventoryDrift > 0 && (
          <s-banner tone="warning">
            {data.inventoryDrift === 1
              ? "1 linked product has"
              : `${data.inventoryDrift} linked products have`}{" "}
            different stock counts between Shopify and Square at your linked
            locations. Use Review and sync in{" "}
            <s-link href="/app/settings">Settings</s-link> to see and resolve
            the differences.
          </s-banner>
        )}

        {/* One control row, no card: connection status and the manual
            refresh escape hatch on the left (Square pushes catalog changes
            to us, so refresh is a rescue, not the normal fill path), the
            date range and the jump to the full Analytics page on the right.
            Comparison and channel filtering live on Analytics. */}
        <s-box paddingBlockEnd="base">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              flexWrap: "wrap",
            }}
          >
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-badge tone={statusBadge.tone} icon={statusBadge.icon}>
                {statusBadge.label}
              </s-badge>
              {/* Sentence and refresh icon are one flex unit so they wrap
                  together — never the icon alone on its own line. */}
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "8px",
                }}
              >
                {isRunning || refreshBusy ? (
                  <s-text color="subdued">
                    Refreshing your Square catalog…
                  </s-text>
                ) : liveLog?.status === "SUCCESS" ? (
                  <s-text color="subdued">
                    {"Last refresh "}
                    <RelativeTime iso={liveLog.completedAt} />
                    {"."}
                  </s-text>
                ) : (
                  <s-text color="subdued">
                    Connected since {connectedSince}.
                  </s-text>
                )}
                <s-button
                  variant="tertiary"
                  icon="refresh"
                  accessibilityLabel="Refresh the Square catalog"
                  disabled={isRunning || refreshBusy}
                  loading={isRunning || refreshBusy}
                  onClick={() =>
                    refreshFetcher.submit(
                      { intent: "refresh-full" },
                      { method: "post" },
                    )
                  }
                />
              </span>
            </s-stack>
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <PeriodPicker
                preset={data.preset}
                range={data.range}
                today={data.today}
                onApply={applyRange}
              />
              <s-button variant="tertiary" href="/app/analytics">
                View Analytics
              </s-button>
            </s-stack>
          </div>
        </s-box>

        {/* The store's numbers, native-Marketing-page style: the sales
            sparkline beside the Total orders channel bar. Below 768px they
            stack. The s-query-container makes the @container values live. */}
        {data.sales && data.channelSales && (
          <s-box paddingBlockEnd="base">
            <s-query-container>
              <s-grid
                gridTemplateColumns="@container (inline-size <= 768px) 1fr, 1fr 1fr"
                gap="base"
              >
                <SalesOverTimeCard
                  compact
                  minimal
                  definition="Shopify uses Total sales. Square uses Gross sales. The combined value adds these provider dashboard metrics."
                  points={data.sales.points}
                  totalTy={data.sales.totalTy}
                  totalLy={data.sales.totalLy}
                  changePct={data.sales.changePct}
                  rangeLabel={windowLabel(data.sales.range)}
                  comparisonLabel={windowLabel(data.sales.comparison)}
                  currency={data.currency}
                />
                <OrdersByChannelCard rows={data.channelSales} />
              </s-grid>
            </s-query-container>
          </s-box>
        )}

        {/* Both platforms in ONE card, metrics-strip style: same cell shape
            either side of a hairline — icon and name, grey product count,
            the provider's reported sales. */}
        {data.channelSales && (
          <s-box paddingBlockEnd="base">
            <s-section padding="base" accessibilityLabel="Channels">
              <style>{PLATFORM_CARD_STYLES}</style>
              <s-grid gridTemplateColumns="1fr auto 1fr" gap="small">
                <PlatformCell
                  iconSrc="/channel-shopify.png"
                  name="Shopify"
                  countHref="/app/catalog"
                  productCount={data.shopifyProductCount}
                  channel={data.channelSales.find(
                    (row) => row.source === "SHOPIFY",
                  )}
                  currency={data.currency}
                />
                <s-divider direction="block" />
                <PlatformCell
                  iconSrc="/channel-square.png"
                  name="Square"
                  countHref="/app/square"
                  productCount={data.squareItemCount}
                  channel={data.channelSales.find(
                    (row) => row.source === "SQUARE",
                  )}
                  currency={data.currency}
                />
              </s-grid>
            </s-section>
          </s-box>
        )}

        {/* The one catalog count that demands a decision, under its own
            small heading so the card states its purpose. Hidden entirely
            when nothing needs review. */}
        {reviewCount > 0 && (
          <s-box paddingBlockEnd="base">
            <s-section heading="Catalog">
              <s-box paddingBlockStart="small-300" />
              <s-box border="base" borderRadius="base">
                <CatalogCountCard
                  iconType="alert-triangle"
                  name="Review"
                  count={reviewCount}
                  href="/app/catalog?view=differences"
                  badgeTone="warning"
                />
              </s-box>
            </s-section>
          </s-box>
        )}

        {/* Quick links into the app's three main working surfaces, as
            subdued tiles inside one card. Below 768px they stack. */}
        <s-box paddingBlockEnd="base">
          <s-section accessibilityLabel="Quick links">
            <s-query-container>
              <s-grid
                gridTemplateColumns="@container (inline-size <= 768px) 1fr, 1fr 1fr 1fr"
                gap="base"
              >
                <QuickLinkTile
                  heading="Review your catalog"
                  body="See how products match between Shopify and Square, and resolve differences."
                  buttonLabel="Open catalog"
                  href="/app/catalog"
                />
                <QuickLinkTile
                  heading="Create channel rules"
                  body="Keep certain products in just Shopify or just Square."
                  buttonLabel="Set up rules"
                  href="/app/rules"
                />
                <QuickLinkTile
                  heading="Import from Square"
                  body="Bring Square items that are not in Shopify yet into your store."
                  buttonLabel="Open Square products"
                  href="/app/square"
                />
              </s-grid>
            </s-query-container>
          </s-section>
        </s-box>

        <FooterHelp />
      </s-page>

      <s-modal id={DISCONNECT_MODAL_ID} heading="Disconnect Square?">
        <s-paragraph>{DISCONNECT_WARNING}</s-paragraph>
        <s-button
          slot="primary-action"
          variant="primary"
          tone="critical"
          commandFor={DISCONNECT_MODAL_ID}
          command="--hide"
          onClick={() =>
            connectionFetcher.submit(
              { intent: "disconnect" },
              { method: "post" },
            )
          }
        >
          Disconnect
        </s-button>
        <s-button
          slot="secondary-actions"
          commandFor={DISCONNECT_MODAL_ID}
          command="--hide"
        >
          Cancel
        </s-button>
      </s-modal>
    </>
  );
}
