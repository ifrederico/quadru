import { useEffect, useRef } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
  ShouldRevalidateFunctionArgs,
} from "react-router";
import {
  useFetcher,
  useLoaderData,
  useRevalidator,
  useRouteError,
  useSearchParams,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { useAppBridge } from "@shopify/app-bridge-react";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import {
  daysInRange,
  formatDay,
  percentChange,
  toReportDay,
  type ComparisonMode,
  type DayRange,
} from "../lib/analytics-periods";
import {
  resolveComparison,
  resolveRangeWithPreference,
} from "../.server/analytics/request";
import {
  getAnalyticsRangePreference,
  saveAnalyticsRangePreference,
} from "../.server/analytics/range-preference";
import {
  computeOrdersAndAovOverTime,
  computeSalesByCategory,
  computeSalesByChannel,
  computeSalesByLocation,
  computeSalesOverTime,
  computeSalesSummary,
  computeTopProducts,
  loadSalesLedgerWindow,
  type SalesOverTime,
  type SalesSummaryWindow,
} from "../.server/analytics/aggregate";
import {
  FALLBACK_REPORT_ZONE,
  getReportZone,
} from "../.server/analytics/report-zone";
import {
  INGEST_STALE_MS,
  SHOPIFY_PCD_PENDING_PREFIX,
  SHOPIFY_PCD_REPROBE_MS,
  TODAY_INGEST_STALE_MS,
  analyticsIngestDue,
  analyticsIngestActive,
  enqueueAnalyticsIngest,
  shopifyBackfillDaysFor,
} from "../.server/analytics/ingest-job";
import {
  SHOPIFY_ORDERS_READ_SCOPES,
  getShopifyGrantedScopes,
  hasShopifyScopes,
  shopifyReauthorizeUrl,
} from "../.server/shopify/access-scopes";
import { getSquareConnection, hasSquareScopes } from "../.server/square/client";
import { SQUARE_ORDERS_READ_SCOPES } from "../.server/square/oauth";
import { PeriodPicker } from "../components/analytics/PeriodPicker";
import { ComparisonPicker } from "../components/analytics/ComparisonPicker";
import {
  ChannelPicker,
  resolveChannel,
  type SalesChannelFilter,
} from "../components/analytics/ChannelPicker";
import {
  SalesOverTimeCard,
  formatMoney,
} from "../components/analytics/SalesOverTimeCard";
import {
  DonutBreakdownCard,
  MetricCard,
  SalesBreakdownCard,
  SalesByChannelCard,
  TopSalesListCard,
} from "../components/analytics/SalesSummaryCards";
import { FooterHelp } from "../components/FooterHelp";

interface SourceView {
  ready: boolean;
  watermark: string | null;
  lastSyncedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  historyStartDay: string | null;
  /** Scope granted but Shopify withholds order data pending the
   *  protected-customer-data approval — a calm state, not an error. */
  approvalPending: boolean;
  /** When the pending marker was last written; drives the daily re-probe. */
  pendingSince: string | null;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const url = new URL(request.url);

  // Display-only resolution may fall back; durable day strings are written
  // by the ingest job, which refuses to guess (see report-zone.ts). The
  // currency, though, now scopes the QUERY — so the fallback prefers the
  // shop's persisted currency (the catalog snapshot carries it) over the
  // generic USD default, or a non-USD shop would chart zero sales for the
  // duration of a Shopify hiccup even though its facts are intact.
  const [reportZone, rangePreference] = await Promise.all([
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
    getAnalyticsRangePreference(shop),
  ]);
  const today = toReportDay(new Date(), reportZone.zone);
  const { preset, range } = resolveRangeWithPreference(
    url.searchParams,
    today,
    rangePreference,
  );
  const { compare, window: comparisonWindow } = resolveComparison(
    url.searchParams,
    range,
    today,
  );
  const channel = resolveChannel(url.searchParams.get("channel"));

  // The links stay here (the category breakdown folds by them); everything
  // else about EDITING combined categories lives on /app/analytics/settings.
  const [connection, grantedShopifyScopes, sourceStates, links, locations] =
    await Promise.all([
      getSquareConnection(shop),
      getShopifyGrantedScopes(shop, admin),
      prisma.analyticsSourceState.findMany({ where: { shop } }),
      prisma.analyticsCategoryLink.findMany({
        where: { shop },
        orderBy: { shopifyProductType: "asc" },
      }),
      prisma.squareLocation.findMany({
        where: { shop },
        select: { squareLocationId: true, name: true },
      }),
    ]);

  const squareReady =
    connection !== null &&
    !connection.authFailedAt &&
    hasSquareScopes(connection.scopes, [...SQUARE_ORDERS_READ_SCOPES]);
  const shopifyReady = hasShopifyScopes(grantedShopifyScopes, [
    ...SHOPIFY_ORDERS_READ_SCOPES,
  ]);

  const stateFor = (source: string) =>
    sourceStates.find((state) => state.source === source);
  const sourceView = (
    source: "SQUARE" | "SHOPIFY",
    ready: boolean,
  ): SourceView => {
    const state = stateFor(source);
    // Two DIFFERENT questions, deliberately not one flag.
    //
    // pcdMarked asks what the stored marker SAYS. It is what suppresses the
    // critical error banner, because the marker's raw text
    // ("SHOPIFY_PROTECTED_DATA_PENDING: ...ACCESS_DENIED...") is an internal
    // classification, never something to shout at a merchant.
    //
    // approvalPending asks whether "waiting on order-data approval" is a true
    // description of this shop RIGHT NOW, and that additionally requires the
    // scope to be granted. A shop that has LOST read_orders — which every
    // reinstall used to cause while the scope was optional — is not pending
    // approval; it needs to accept the updated permissions, and telling it
    // "nothing needs doing here" off a stale marker is exactly how te-company
    // sat silently broken for two days.
    const pcdMarked = Boolean(
      state?.lastError?.startsWith(SHOPIFY_PCD_PENDING_PREFIX),
    );
    // ...and the marker must be RECENT. A pending shop re-probes daily and
    // every probe re-stamps the row, so a marker older than that window is one
    // no probe has confirmed — which is precisely a shop that lost the scope
    // and a shop that has just re-granted it. Without this, accepting the
    // updated permissions flips `ready` back to true against a marker nobody
    // rewrote, and the page greets the merchant with the same false
    // reassurance the moment they do the thing it asked for. The ingest also
    // clears the marker when it finds the scope gone (ingest-job.ts); this is
    // the half that protects a tab already open.
    const markerFresh = Boolean(
      state?.updatedAt &&
      Date.now() - state.updatedAt.getTime() < SHOPIFY_PCD_REPROBE_MS,
    );
    const approvalPending = pcdMarked && ready && markerFresh;
    return {
      ready,
      watermark: state?.watermark?.toISOString() ?? null,
      lastSyncedAt: state?.lastSyncedAt?.toISOString() ?? null,
      lastAttemptAt: state?.updatedAt?.toISOString() ?? null,
      // Suppressed off pcdMarked, NOT approvalPending: a shop without the
      // scope would otherwise start leaking the raw marker text into the
      // "Last sync hit a problem" banner.
      lastError: pcdMarked ? null : (state?.lastError ?? null),
      historyStartDay: state?.historyStartDay ?? null,
      approvalPending,
      pendingSince:
        approvalPending && state?.updatedAt
          ? state.updatedAt.toISOString()
          : null,
    };
  };
  const square = sourceView("SQUARE", squareReady);
  const shopify = sourceView("SHOPIFY", shopifyReady);

  // Background top-up: any ready source that has never ingested, or whose
  // last pass has aged out, re-fills without the merchant asking. Admission
  // dedupes; failures surface via AnalyticsSourceState.lastError (and
  // anchor their retry on the attempt, so an erroring source backs off
  // instead of re-firing every view), and a fresh approval-pending marker
  // keeps its own daily re-probe cadence (see analyticsIngestDue). A window
  // that includes today watches live sales and goes stale on minutes, not
  // hours.
  const staleMs = range.end >= today ? TODAY_INGEST_STALE_MS : INGEST_STALE_MS;
  // History expansion: read_all_orders granted AFTER the first backfill
  // means the recorded history start is shallower than what the scope now
  // reaches — one more pass deepens it, without waiting for staleness.
  const pendingFresh = (view: SourceView) =>
    view.approvalPending &&
    view.pendingSince !== null &&
    Date.now() - Date.parse(view.pendingSince) < SHOPIFY_PCD_REPROBE_MS;
  // The reachable depth follows the shop's grant: without read_all_orders
  // (the dev app, or an unaccepted permission update) the target is the
  // 60-day read_orders limit — aiming at the full window would re-enqueue
  // an expansion on every page view that no pass can ever satisfy.
  const shopifyHistoryTargetDay = toReportDay(
    new Date(
      Date.now() -
        shopifyBackfillDaysFor(grantedShopifyScopes) * 24 * 60 * 60 * 1000,
    ),
    reportZone.zone,
  );
  const shopifyNeedsBackfill =
    shopify.ready &&
    !pendingFresh(shopify) &&
    !shopify.lastError &&
    (!shopify.historyStartDay ||
      shopify.historyStartDay > shopifyHistoryTargetDay);
  if (
    analyticsIngestDue(
      [
        { ready: squareReady, state: stateFor("SQUARE") },
        { ready: shopifyReady, state: stateFor("SHOPIFY") },
      ],
      staleMs,
    ) ||
    shopifyNeedsBackfill
  ) {
    // auto: the page-load path honors the failure cooldown, so a
    // dead-lettered ingest cannot become a crawl loop driven by page views.
    void enqueueAnalyticsIngest(shop, { auto: true }).catch(() => {});
  }

  // Any in-flight ingest, not only the merchant's own click: the refresh
  // button renders this as its spinner and the page polls while it is true.
  // (The un-awaited auto-enqueue above may race this read; the next poll or
  // load catches it.)
  const ingestRunning = await analyticsIngestActive(shop);

  const sourceFilter =
    channel === "shopify"
      ? ("SHOPIFY" as const)
      : channel === "square"
        ? ("SQUARE" as const)
        : undefined;

  // Every card reads the same resolved windows and channel filter, so all
  // numbers on the page describe one period. The ledger window is fetched
  // ONCE and handed to every fold — a poll used to issue eight identical
  // full-window reads per request; now it issues two (this, plus the
  // summary's own narrow gross/discount query).
  const hourly = range.start === range.end;
  const [ledger, summary] = await Promise.all([
    loadSalesLedgerWindow(
      shop,
      range,
      comparisonWindow,
      reportZone.currency,
      sourceFilter,
      hourly,
    ),
    computeSalesSummary(
      shop,
      range,
      comparisonWindow,
      reportZone.currency,
      sourceFilter,
    ),
  ]);

  const sales = await computeSalesOverTime(
    shop,
    range,
    comparisonWindow,
    reportZone.currency,
    sourceFilter,
    reportZone.zone,
    prisma,
    ledger,
  );
  // With the channel filter active the ledger is already narrowed to that
  // source; the hidden channel folds to zero here and the components
  // narrow their display rows the same way, so ring and center agree.
  const channelSales = await computeSalesByChannel(
    shop,
    range,
    reportZone.currency,
    prisma,
    ledger,
  );
  const channelSalesComparison = await computeSalesByChannel(
    shop,
    comparisonWindow,
    reportZone.currency,
    prisma,
    ledger,
  );
  const ordersAndAov = await computeOrdersAndAovOverTime(
    shop,
    range,
    comparisonWindow,
    reportZone.currency,
    sourceFilter,
    reportZone.zone,
    prisma,
    ledger,
  );
  const topProducts = await computeTopProducts(
    shop,
    range,
    comparisonWindow,
    reportZone.currency,
    sourceFilter,
    5,
    prisma,
    ledger,
  );
  const salesByCategory = await computeSalesByCategory(
    shop,
    range,
    comparisonWindow,
    reportZone.currency,
    links.map((link) => ({
      shopifyProductType: link.shopifyProductType,
      squareCategoryId: link.squareCategoryId,
    })),
    sourceFilter,
    5,
    prisma,
    ledger,
  );
  const salesByLocation = await computeSalesByLocation(
    shop,
    range,
    comparisonWindow,
    reportZone.currency,
    new Map(
      locations.map((location) => [location.squareLocationId, location.name]),
    ),
    sourceFilter,
    prisma,
    ledger,
  );

  return {
    today,
    currency: reportZone.currency,
    preset,
    compare,
    channel,
    sales,
    summary,
    channelSales,
    channelSalesComparison,
    ordersOverTime: ordersAndAov.orders,
    aovOverTime: ordersAndAov.aov,
    topProducts,
    salesByCategory,
    salesByLocation,
    square,
    shopify,
    ingestRunning,
    // Where "update the app's permissions" actually goes, same pattern as
    // Settings: managed installation shows the updated permission request when
    // the app is opened FROM the admin, so this is a destination rather than
    // an instruction. Both order scopes are required.
    // App Bridge scope requests support only optional scopes.
    reauthorizeUrl: shopifyReauthorizeUrl(session.shop),
    // Two states, deliberately NOT collapsed into one flag. "No connection at
    // all" and "connected, but Square definitively rejected our credentials"
    // need opposite instructions: connect versus reconnect. Collapsing them
    // told a revoked shop to "Connect Square" here while Home (app._index.tsx,
    // connectionUnhealthy) told the same shop its access had been revoked.
    squareConnected: connection !== null,
    connectionUnhealthy: Boolean(connection?.authFailedAt),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "save-range-preference") {
    return {
      rangePreferenceSaved: await saveAnalyticsRangePreference(
        shop,
        formData,
      ),
    };
  }

  // Combined-category edits live on /app/analytics/settings; the one action
  // left here is the manual refresh.
  if (intent === "refresh") {
    const result = await enqueueAnalyticsIngest(shop);
    return { refreshStarted: true, alreadyRunning: result.isDuplicate };
  }

  return { refreshStarted: false, alreadyRunning: false };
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

type LoaderData = Awaited<ReturnType<typeof loader>>;
type ActionData = { refreshStarted: boolean; alreadyRunning: boolean };

function windowLabel(range: DayRange): string {
  return `${formatDay(range.start)} – ${formatDay(range.end)}`;
}

/** Net sales over orders, in cents; 0 when the window has no orders (the
 *  delta then reads as no-comparison rather than an infinity). */
function averageOrderValue(window: SalesSummaryWindow): number {
  return window.orders > 0 ? Math.round(window.netCents / window.orders) : 0;
}

export default function Analytics() {
  const data = useLoaderData<LoaderData>();
  const [searchParams, setSearchParams] = useSearchParams();
  const rangePreferenceFetcher = useFetcher<typeof action>();
  const lastRangeSelectionMs = useRef(0);
  const shopifyBridge = useAppBridge();
  const revalidator = useRevalidator();

  const sales: SalesOverTime = data.sales;
  const range = sales.range;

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

  const applyComparison = (mode: ComparisonMode) => {
    setParams({ compare: mode, compareStart: null, compareEnd: null });
  };

  const applyChannel = (value: SalesChannelFilter) => {
    setParams({ channel: value === "all" ? null : value });
  };

  const applyCustomComparison = (window: DayRange) => {
    setParams({
      compare: "custom",
      compareStart: window.start,
      compareEnd: window.end,
    });
  };

  // --- Refresh -----------------------------------------------------------
  // The click toasts "Refreshing sales…" once; from there the button itself
  // is the status. It spins from the click (fetcher in flight) through the
  // whole background ingest (loader-reported ingestRunning), and the numbers
  // refresh when it stops.
  const refreshFetcher = useFetcher<ActionData>();
  const refreshBusy = refreshFetcher.state !== "idle";
  const syncRunning = refreshBusy || data.ingestRunning;

  // --- Sync polling ------------------------------------------------------
  // Revalidate on a slow tick while either (a) a ready source has never
  // completed a pass, so the chart is knowably incomplete, or (b) an ingest
  // is in flight, so the spinner above knows when to stop.
  const awaitingFirstSync =
    (data.square.ready && !data.square.watermark) ||
    (data.shopify.ready &&
      !data.shopify.watermark &&
      !data.shopify.approvalPending);
  const pollForSync = awaitingFirstSync || data.ingestRunning;
  useEffect(() => {
    if (!pollForSync) return;
    // 5s, not faster: every tick re-reads the ledger window server-side,
    // and during a long backfill this loop runs for the whole crawl.
    const interval = setInterval(() => {
      if (revalidator.state === "idle") revalidator.revalidate();
    }, 5000);
    return () => clearInterval(interval);
  }, [pollForSync, revalidator]);

  const rangeLabel = windowLabel(range);
  const comparisonLabel = windowLabel(sales.comparison);
  // Days in the current period — the span every custom comparison window is
  // locked to. daysInRange is the exact function the chart builds its points
  // from, so the picker's locked span can never drift from what the resolver
  // derives.
  const rangeDays = daysInRange(range).length;

  // Per-channel current+comparison sales, narrowed by the channel filter —
  // what the channel donut renders.
  const channelPairs = data.channelSales
    .filter(
      (row) =>
        data.channel === "all" || data.channel === row.source.toLowerCase(),
    )
    .map((row) => ({
      source: row.source,
      ty: row.sales,
      ly:
        data.channelSalesComparison.find(
          (candidate) => candidate.source === row.source,
        )?.sales ?? 0,
    }));

  return (
    <s-page heading="Analytics" inlineSize="large">
      <s-button
        slot="primary-action"
        variant="primary"
        href="/app/analytics/settings"
      >
        Settings
      </s-button>
      <s-box paddingBlockEnd="base">
        <s-stack direction="inline" gap="small" alignItems="end">
          <PeriodPicker
            preset={data.preset}
            range={range}
            today={data.today}
            onApply={applyRange}
          />
          <ComparisonPicker
            compare={data.compare}
            window={sales.comparison}
            today={data.today}
            rangeDays={rangeDays}
            onSelect={applyComparison}
            onApplyCustom={applyCustomComparison}
          />
          <ChannelPicker channel={data.channel} onChange={applyChannel} />
          <s-button
            icon="refresh"
            variant="tertiary"
            accessibilityLabel="Sync sales now"
            disabled={syncRunning}
            loading={syncRunning}
            onClick={() => {
              shopifyBridge.toast.show("Refreshing sales…");
              refreshFetcher.submit({ intent: "refresh" }, { method: "post" });
            }}
          />
        </s-stack>
      </s-box>

      {/* A revoked credential outranks the permissions prompt below: the shop
          does not need one MORE permission, it needs the ones it already
          granted back. Same framing Home uses, so the two pages cannot tell a
          merchant opposite things about one Square connection. */}
      {data.connectionUnhealthy && (
        <s-banner
          tone="critical"
          heading="Square stopped accepting the connection"
        >
          <s-paragraph>
            This usually means access was revoked from the Square dashboard.
            Square sales stop updating until you{" "}
            <s-link href="/app">reconnect Square</s-link>.
          </s-paragraph>
        </s-banner>
      )}
      {data.squareConnected &&
        !data.connectionUnhealthy &&
        !data.square.ready && (
          <s-banner
            tone="warning"
            heading="Square sales need one more permission"
          >
            <s-paragraph>
              Quadru&rsquo;s Square permissions now include reading orders.{" "}
              <s-link href="/app">Reconnect Square</s-link> once and Square
              sales appear here.
            </s-paragraph>
          </s-banner>
        )}
      {!data.squareConnected && (
        <s-banner tone="info" heading="Square is not connected">
          <s-paragraph>
            <s-link href="/app">Connect Square</s-link> to include Square sales
            in these numbers.
          </s-paragraph>
        </s-banner>
      )}
      {!data.shopify.ready && (
        <s-banner tone="info" heading="Add Shopify sales">
          <s-paragraph>
            Quadru needs permission to read your Shopify orders before Shopify
            sales can join these numbers. Opening Quadru from the Shopify admin
            shows the updated permissions to accept — nothing else changes.
          </s-paragraph>
          {/* s-banner only takes a "secondary-actions" slot, and only
              secondary/auto variants in it. target="_top" because
              admin.shopify.com refuses to be framed. */}
          <s-button
            slot="secondary-actions"
            variant="secondary"
            href={data.reauthorizeUrl}
            target="_top"
          >
            Review permissions
          </s-button>
        </s-banner>
      )}
      {data.shopify.approvalPending && (
        <s-banner tone="info" heading="Shopify sales pending approval">
          <s-paragraph>
            Shopify sales will join these numbers once order-data approval is
            completed. Nothing is broken and nothing needs doing here.
          </s-paragraph>
        </s-banner>
      )}
      {awaitingFirstSync && (
        <s-banner tone="info" heading="First sync is running">
          <s-paragraph>
            Pulling up to two years of sales. The chart fills in as data
            arrives, and this page refreshes itself.
          </s-paragraph>
        </s-banner>
      )}
      {(data.square.lastError || data.shopify.lastError) && (
        <s-banner tone="critical" heading="Last sync hit a problem">
          <s-paragraph>
            {data.square.lastError ?? data.shopify.lastError}. It will retry
            automatically; the numbers below may be behind.
          </s-paragraph>
        </s-banner>
      )}

      {/* The headline numbers, no charts: gross, orders, average order
          value, each against the comparison window. Below 768px they
          stack. */}
      <s-box paddingBlockEnd="base">
        <s-query-container>
          <s-grid
            gridTemplateColumns="@container (inline-size <= 768px) 1fr, 1fr 1fr 1fr"
            gap="base"
          >
            <MetricCard
              heading="Product gross sales"
              definition="Product sales before discounts, returns, and taxes, from Shopify and Square."
              value={formatMoney(
                data.summary.current.grossCents,
                data.currency,
              )}
              changePct={percentChange(
                data.summary.current.grossCents,
                data.summary.comparison.grossCents,
              )}
            />
            <MetricCard
              heading="Orders"
              definition="Orders with a sale in the selected period, across Shopify and Square."
              value={new Intl.NumberFormat("en-US").format(
                data.summary.current.orders,
              )}
              changePct={percentChange(
                data.summary.current.orders,
                data.summary.comparison.orders,
              )}
            />
            <MetricCard
              heading="Average order value"
              definition="Net sales divided by orders in the selected period."
              value={formatMoney(
                averageOrderValue(data.summary.current),
                data.currency,
              )}
              changePct={percentChange(
                averageOrderValue(data.summary.current),
                averageOrderValue(data.summary.comparison),
              )}
            />
          </s-grid>
        </s-query-container>
      </s-box>

      {/* The chart beside its breakdown, native-Analytics style; they stack
          below 768px. */}
      <s-box paddingBlockEnd="base">
        <s-query-container>
          <s-grid
            gridTemplateColumns="@container (inline-size <= 768px) 1fr, 2fr 1fr"
            gap="base"
          >
            <s-section accessibilityLabel="Sales over time">
              <SalesOverTimeCard
                definition="Shopify uses Total sales. Square uses Gross sales. The combined value adds these provider dashboard metrics."
                points={sales.points}
                totalTy={sales.totalTy}
                totalLy={sales.totalLy}
                changePct={sales.changePct}
                rangeLabel={rangeLabel}
                comparisonLabel={comparisonLabel}
                currency={data.currency}
              />
              {/* A window that reaches past where a source's ingested history
                  begins is knowably incomplete — say so instead of letting a
                  short Shopify history read as a sales dip. Only the sources
                  the channel filter actually includes: a filtered-out
                  source's short history is irrelevant to the numbers on
                  screen, and its notice would claim sales that are not
                  included at all. */}
              {[
                ["Shopify", data.shopify] as const,
                ["Square", data.square] as const,
              ]
                .filter(
                  ([name]) =>
                    data.channel === "all" ||
                    data.channel === name.toLowerCase(),
                )
                .filter(
                  ([, source]) =>
                    source.ready &&
                    source.historyStartDay &&
                    (range.start < source.historyStartDay ||
                      sales.comparison.start < source.historyStartDay),
                )
                .map(([name, source]) => (
                  <s-text key={name} color="subdued">
                    {name} sales are included from{" "}
                    {formatDay(source.historyStartDay!)}; earlier days in this
                    view predate the connected history.
                  </s-text>
                ))}
            </s-section>
            <SalesByChannelCard rows={channelPairs} currency={data.currency} />
          </s-grid>
        </s-query-container>
      </s-box>

      {/* Orders and AOV as small time charts — the same two-line look as
          the main chart — plus how net sales is built. Side by side;
          they stack below 768px. */}
      <s-box paddingBlockEnd="base">
        <s-query-container>
          <s-grid
            gridTemplateColumns="@container (inline-size <= 768px) 1fr, 1fr 1fr 1fr"
            gap="base"
          >
            <SalesOverTimeCard
              compact
              heading="Orders over time"
              unit="count"
              definition="Orders with a sale in the selected period, from Shopify and Square, compared with the previous period."
              points={data.ordersOverTime.points}
              totalTy={data.ordersOverTime.totalTy}
              totalLy={data.ordersOverTime.totalLy}
              changePct={data.ordersOverTime.changePct}
              rangeLabel={rangeLabel}
              comparisonLabel={comparisonLabel}
            />
            <SalesOverTimeCard
              compact
              heading="Average order value over time"
              definition="Net sales divided by orders, for each day in the selected period."
              points={data.aovOverTime.points}
              totalTy={data.aovOverTime.totalTy}
              totalLy={data.aovOverTime.totalLy}
              changePct={data.aovOverTime.changePct}
              rangeLabel={rangeLabel}
              comparisonLabel={comparisonLabel}
              currency={data.currency}
            />
            <SalesBreakdownCard
              current={data.summary.current}
              comparison={data.summary.comparison}
              currency={data.currency}
            />
          </s-grid>
        </s-query-container>
      </s-box>

      {/* The top-N lists: what sold, which reporting group it belongs to,
          and where it was sold. Side by side; they stack below 768px. */}
      <s-box paddingBlockEnd="base">
        <s-query-container>
          <s-grid
            gridTemplateColumns="@container (inline-size <= 768px) 1fr, 1fr 1fr 1fr"
            gap="base"
          >
            <DonutBreakdownCard
              heading="Reported sales by location"
              definition="Shopify uses Total sales. Each Square location uses Gross sales. The combined value adds these provider dashboard metrics."
              rows={data.salesByLocation}
              currency={data.currency}
              emptyLabel="No sales in this period."
            />
            <TopSalesListCard
              heading="Net sales by product"
              definition="The period's top products by net sales, matched across Shopify and Square by SKU. The paler bar is the comparison period."
              rows={data.topProducts}
              currency={data.currency}
              emptyLabel="No product sales in this period."
            />
            <TopSalesListCard
              heading="Net sales by category"
              definition="The period's top categories by net sales. Combined Shopify types and Square categories count as one bar."
              rows={data.salesByCategory}
              currency={data.currency}
              emptyLabel="No categorized sales in this period."
              action={{
                label: "Combine categories",
                href: "/app/analytics/settings",
              }}
            />
          </s-grid>
        </s-query-container>
      </s-box>

      <FooterHelp />
    </s-page>
  );
}
