// -----------------------------------------------------------------------
// Durable Analytics sales ingest (ANALYTICS_INGEST).
//
// Pulls recent sales from BOTH providers into AnalyticsSalesLine so the
// Analytics page reads Postgres only. Read-only against Shopify and Square,
// local-write only, so not consent-gated (assertReviewedContextUnchanged
// passes it through) — the same standing as CATALOG_REBUILD.
//
// INCREMENTAL BY WATERMARK. Each (shop, source) keeps the newest instant it
// has fully ingested (AnalyticsSourceState.watermark = the RUN-START of the
// last successful pass, never a provider clock). A pass searches orders
// UPDATED since watermark − 2 days: the overlap re-reads what clock skew or
// in-flight writes might have hidden, and the per-order replace makes the
// re-read idempotent. A first pass backfills a capped window. A later
// permission change can expand that window. The cap prevents an accidental
// full-history crawl. backfilledAt records the initial backfill time.
// historyStartDay records where the available history begins.
//
// PERSISTENCE IS DELIBERATELY NOT ONE BIG TRANSACTION. The replace runs as
// bounded steps — delete the touched orders' old rows, insert the new rows
// (skipDuplicates), THEN advance the watermark — because this table's
// correctness survives a crash between steps: the watermark hasn't moved, so
// the next pass re-reads the same window and heals. Holding one transaction
// across thousands of rows is what the lock-budget rules exist to prevent,
// and analytics rows are the one table where a briefly missing line costs a
// chart a pixel, not a merchant an inventory write.
//
// A source whose scope is not granted is SKIPPED silently here — absence of
// access is a page-level state (the loader computes it and offers the grant),
// not a job failure. If one source fails after the other succeeded, the
// succeeded watermark keeps its progress and the job still throws, so the
// queue retries only the cheap overlap for the healthy source.
// -----------------------------------------------------------------------

import { randomUUID } from "node:crypto";

import type { Prisma, PrismaClient } from "@prisma/client";

import prisma from "../../db.server";
import { describeThrownSync } from "../error-detail";
import { unauthenticated } from "../../shopify.server";
import {
  enqueueExclusiveSyncJob,
  hasActiveSyncJob,
  registerSyncJobHandler,
  type EnqueueExclusiveSyncJobResult,
  type SyncJobContext,
} from "../sync-jobs";
import {
  SHOPIFY_ALL_ORDERS_SCOPES,
  SHOPIFY_ORDERS_READ_SCOPES,
  getShopifyGrantedScopes,
  hasShopifyScopes,
} from "../shopify/access-scopes";
import { sweepRedactedShopifyOrders } from "./customer-redaction";
import {
  SHOPIFY_PCD_PENDING_PREFIX,
  clearShopifyPcdMarker,
} from "./pcd-marker";
import { getSquareConnection, hasSquareScopes } from "../square/client";
import { SQUARE_ORDERS_READ_SCOPES } from "../square/oauth";
import { toReportDay } from "../../lib/analytics-periods";
import { getReportZone } from "./report-zone";
import { collectSquareSalesLines, type SalesLineRow } from "./square-ingest";
import {
  ShopifyOrdersAccessDeniedError,
  collectShopifyAgreementRows,
  type ShopifySalesLineRow,
} from "./shopify-ingest";
import { ShopifyReadError } from "../shopify/call";

const ANALYTICS_INGEST_JOB = "ANALYTICS_INGEST" as const;

// Two years covers "this period vs the same period last year" for every
// preset the picker offers, with margin. Stated here rather than inherited
// from a range so the backfill's cost ceiling is a reviewed number.
export const ANALYTICS_BACKFILL_DAYS = 730;

// Shopify approved read_all_orders on 2026-07-29, so a shop that granted it
// backfills the full analytics window. A grant WITHOUT read_all_orders (the
// Quadru Dev app, or a shop that has not accepted the updated permissions)
// reaches only Shopify's read_orders limit — asking for more would not
// error, it would silently return 60 days under a clean watermark, which is
// worse. shopifyBackfillDaysFor picks per grant.
export const SHOPIFY_BACKFILL_DAYS = ANALYTICS_BACKFILL_DAYS;
export const SHOPIFY_LIMITED_BACKFILL_DAYS = 60;

// Version 2 stores all provider dashboard sales parts. Version 1 stores only
// product lines. A source stays on version 1 until a full recrawl completes.
export const ANALYTICS_LEDGER_VERSION = 2;

export function shopifyBackfillDaysFor(granted: string[]): number {
  return hasShopifyScopes(granted, [...SHOPIFY_ALL_ORDERS_SCOPES])
    ? SHOPIFY_BACKFILL_DAYS
    : SHOPIFY_LIMITED_BACKFILL_DAYS;
}

// The incremental re-read window behind the watermark. Two days absorbs
// provider clock skew and writes that were in flight when a pass started;
// the per-order replace makes re-reading them free of double-counting.
export const ANALYTICS_OVERLAP_MS = 2 * 24 * 60 * 60 * 1000;

const DELETE_CHUNK = 500;
const INSERT_CHUNK = 1000;

type AnalyticsSource = "SHOPIFY" | "SQUARE";

// How long the AUTOMATIC page-load top-up stays quiet after a terminally
// failed ingest. Without it, a shop whose ingest dead-letters (a provider
// hard-down, an order past the nested page limits) re-crawls both providers
// on EVERY page view — an unbounded failure loop driven by clicks. The
// merchant's explicit Refresh button deliberately bypasses this: an operator
// re-running after a fix should not wait.
const ANALYTICS_INGEST_FAILURE_COOLDOWN_MS = 15 * 60 * 1000;

// A shop can hold read_orders while Shopify still withholds order data:
// for a listed app, the protected-customer-data approval gates the Orders
// API server-side, and the ACCESS_DENIED it returns is a STATE, not a
// failure — retrying cannot change it, and a red banner would tell the
// merchant something is broken when nothing is. The state is recorded
// under this prefix so the page renders it calmly and the auto top-up
// stops asking until the approval lands.
//
// Defined in ./pcd-marker.ts (a leaf that imports only Prisma, so
// shop-settings can clear the marker without closing an import cycle) and
// re-exported here, which is where every existing importer looks for it.
export { SHOPIFY_PCD_PENDING_PREFIX };

// Approval is an EXTERNAL state change that clears nothing here, so a shop
// stuck on the pending marker re-probes once a day: the day the approval
// lands, the next probe succeeds, finishSource clears the marker, and the
// series lights up without anyone pressing anything.
export const SHOPIFY_PCD_REPROBE_MS = 24 * 60 * 60 * 1000;

// Page-load staleness gates for the background top-up, shared by every page
// that renders sales (Analytics and Home). A source is due when it has never
// ingested or its last pass is older than the window. A range that includes
// today is watching LIVE sales — a merchant checking "how is today going"
// must not stare at a six-hour-old zero — so it re-fills on minutes instead.
// The exclusive admission slot and the auto failure cooldown are what make
// firing on every page load safe.
export const INGEST_STALE_MS = 6 * 60 * 60 * 1000;
export const TODAY_INGEST_STALE_MS = 15 * 60 * 1000;

/** Whether any ready source needs a background ingest pass. Pure, so both
 *  loaders share ONE definition of "due" and cannot drift apart. */
export function analyticsIngestDue(
  sources: Array<{
    ready: boolean;
    state:
      | {
          lastSyncedAt: Date | null;
          lastError: string | null;
          updatedAt: Date;
          ledgerVersion: number;
        }
      | undefined;
  }>,
  staleMs: number,
  now: number = Date.now(),
): boolean {
  return sources.some(({ ready, state }) => {
    if (!ready) return false;
    // A fresh approval-pending marker re-probes on its own daily cadence
    // (SHOPIFY_PCD_REPROBE_MS); page loads must not turn that into a hammer.
    const pendingFresh =
      Boolean(state?.lastError?.startsWith(SHOPIFY_PCD_PENDING_PREFIX)) &&
      state !== undefined &&
      now - state.updatedAt.getTime() < SHOPIFY_PCD_REPROBE_MS;
    if (pendingFresh) return false;
    if (state && state.ledgerVersion < ANALYTICS_LEDGER_VERSION) return true;
    // A failed pass anchors its retry on the ATTEMPT (updatedAt), not the
    // last success — an erroring source backs off by the staleness window
    // instead of re-firing on every page view until it heals.
    const anchor = state?.lastError ? state.updatedAt : state?.lastSyncedAt;
    return !anchor || now - anchor.getTime() > staleMs;
  });
}

/** Structured classification only — the collector throws a typed error off
 *  Shopify's `extensions.code === "ACCESS_DENIED"`, and a hard 403 from the
 *  read policy carries the same meaning once the scope check has passed.
 *  Prose is never consulted: Shopify's message text is free to change. */
function isShopifyPcdDenial(error: unknown): boolean {
  if (error instanceof ShopifyOrdersAccessDeniedError) return true;
  if (error instanceof ShopifyReadError) {
    return (
      error.httpStatus === 403 ||
      error.graphqlErrorCodes.includes("ACCESS_DENIED")
    );
  }
  return false;
}

/**
 * Admission, not uniqueness, dedupes ingest runs — the same shape (and the
 * same lesson) as enqueueTokenRotationJob: a constant key would let one
 * dead-lettered run brick the shop's analytics refresh forever, so the key
 * is per-run and the advisory-locked (type, shop) slot is the dedupe.
 */
export async function enqueueAnalyticsIngest(
  shop: string,
  options: { auto?: boolean } = {},
  db: PrismaClient = prisma,
): Promise<EnqueueExclusiveSyncJobResult> {
  return enqueueExclusiveSyncJob(
    {
      type: ANALYTICS_INGEST_JOB,
      shop,
      idempotencyKey: `analytics-ingest:${new Date().toISOString()}:${randomUUID()}`,
      progressTotal: 2, // one unit per source
    },
    db,
    options.auto
      ? { failureCooldownMs: ANALYTICS_INGEST_FAILURE_COOLDOWN_MS }
      : {},
  );
}

/** Whether an analytics ingest currently holds this shop's slot. The
 *  Analytics page renders this as the refresh button's spinner and polls
 *  while it stays true. */
export async function analyticsIngestActive(
  shop: string,
  db: PrismaClient = prisma,
): Promise<boolean> {
  return hasActiveSyncJob(shop, ANALYTICS_INGEST_JOB, db);
}

type AnyRow = SalesLineRow | ShopifySalesLineRow;

/** Replace ONE PAGE of orders' rows: delete the touched orders' old lines,
 *  insert the fresh ones. Called per API page by the streaming collectors,
 *  so memory holds one page at a time — never a whole backfill window (the
 *  version that buffered the window OOM-crash-looped production). A crash
 *  between pages is safe: the watermark only advances in finishSource, so
 *  the next pass re-reads and the per-order replace re-converges. */
async function persistPage(
  db: PrismaClient,
  shop: string,
  source: AnalyticsSource,
  rows: AnyRow[],
  orderIds: string[],
): Promise<void> {
  for (let i = 0; i < orderIds.length; i += DELETE_CHUNK) {
    await db.analyticsSalesLine.deleteMany({
      where: {
        shop,
        source,
        orderId: { in: orderIds.slice(i, i + DELETE_CHUNK) },
      },
    });
  }
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await db.analyticsSalesLine.createMany({
      data: rows.slice(i, i + INSERT_CHUNK).map((row) => ({
        ...row,
        ledgerVersion: ANALYTICS_LEDGER_VERSION,
      })) as Prisma.AnalyticsSalesLineCreateManyInput[],
      skipDuplicates: true,
    });
  }
}

/** Advance the watermark — only after EVERY page of the pass persisted. */
async function finishSource(
  db: PrismaClient,
  shop: string,
  source: AnalyticsSource,
  runStart: Date,
  /** Report-local day the backfill window began.
   *  A history expansion also supplies it.
   *  The page shows this day when a selected range starts earlier. */
  historyStartDay: string | null,
  /** Set this only for the first successful backfill. */
  recordInitialBackfill: boolean,
): Promise<void> {
  await db.analyticsSourceState.upsert({
    where: { shop_source: { shop, source } },
    create: {
      shop,
      source,
      watermark: runStart,
      lastSyncedAt: runStart,
      backfilledAt: runStart,
      historyStartDay,
      lastError: null,
      ledgerVersion: ANALYTICS_LEDGER_VERSION,
    },
    update: {
      watermark: runStart,
      lastSyncedAt: runStart,
      lastError: null,
      ledgerVersion: ANALYTICS_LEDGER_VERSION,
      ...(historyStartDay === null ? {} : { historyStartDay }),
      ...(recordInitialBackfill ? { backfilledAt: runStart } : {}),
    },
  });
}

async function recordSourceError(
  db: PrismaClient,
  shop: string,
  source: AnalyticsSource,
  error: unknown,
): Promise<void> {
  const message = describeThrownSync(error);
  await db.analyticsSourceState.upsert({
    where: { shop_source: { shop, source } },
    create: { shop, source, lastError: message },
    update: { lastError: message },
  });
}

export async function runAnalyticsIngestJob(
  context: SyncJobContext,
): Promise<void> {
  const { job, db, reportProgress, log } = context;
  const shop = job.shop;
  const { admin } = await unauthenticated.admin(shop);
  // The job writes durable day strings off this zone, so it must not guess:
  // a lookup failure propagates and the queue retries.
  const { zone } = await getReportZone(shop, admin, { surface: "WORKER" });

  const failures: string[] = [];
  let done = 0;

  // --- Square ---------------------------------------------------------
  const connection = await getSquareConnection(shop);
  const squareReady =
    connection !== null &&
    !connection.authFailedAt &&
    hasSquareScopes(connection.scopes, [...SQUARE_ORDERS_READ_SCOPES]);
  if (squareReady) {
    try {
      const runStart = new Date();
      const state = await db.analyticsSourceState.findUnique({
        where: { shop_source: { shop, source: "SQUARE" } },
      });
      const backfillStart = new Date(
        runStart.getTime() - ANALYTICS_BACKFILL_DAYS * 24 * 60 * 60 * 1000,
      );
      const needsBackfill =
        !state?.watermark || state.ledgerVersion < ANALYTICS_LEDGER_VERSION;
      const filter = needsBackfill
        ? {
            field: "closed_at" as const,
            startAt: backfillStart,
            endAt: runStart,
          }
        : {
            field: "updated_at" as const,
            startAt: new Date(
              state.watermark!.getTime() - ANALYTICS_OVERLAP_MS,
            ),
          };
      const summary = await collectSquareSalesLines(
        shop,
        zone,
        filter,
        null,
        (rows, orderIds) => persistPage(db, shop, "SQUARE", rows, orderIds),
        db,
      );
      await finishSource(
        db,
        shop,
        "SQUARE",
        runStart,
        needsBackfill ? toReportDay(backfillStart, zone) : null,
        !state?.backfilledAt,
      );
      log({
        type: "analytics-ingest",
        source: "SQUARE",
        shop,
        orders: summary.orders,
        lines: summary.lines,
        mode: needsBackfill ? "backfill" : "incremental",
      });
    } catch (error) {
      await recordSourceError(db, shop, "SQUARE", error);
      failures.push(`SQUARE: ${describeThrownSync(error)}`);
    }
  }
  done += 1;
  await reportProgress({ done, total: 2, message: "Square ingested" });

  // --- Shopify --------------------------------------------------------
  const granted = await getShopifyGrantedScopes(shop, admin);
  const shopifyReady = hasShopifyScopes(granted, [
    ...SHOPIFY_ORDERS_READ_SCOPES,
  ]);
  if (shopifyReady) {
    // The marker check sits OUTSIDE the try: a fresh approval-pending
    // marker skips the probe entirely, because a run admitted for the
    // OTHER source's staleness would otherwise re-stamp the marker on
    // every page-load top-up and its daily re-probe cadence would never
    // hold. The day approval lands, the next AGED probe catches it. (The
    // page-load gate skips per-page; this is the job-side half.)
    const state = await db.analyticsSourceState.findUnique({
      where: { shop_source: { shop, source: "SHOPIFY" } },
    });
    const pendingFresh =
      state?.lastError?.startsWith(SHOPIFY_PCD_PENDING_PREFIX) &&
      Date.now() - state.updatedAt.getTime() < SHOPIFY_PCD_REPROBE_MS;
    if (pendingFresh) {
      log({
        type: "analytics-ingest",
        source: "SHOPIFY",
        shop,
        state: "protected-data-approval-pending",
      });
    } else {
      try {
        const runStart = new Date();
        // Depth follows the grant: read_all_orders reaches the full window,
        // read_orders alone reaches Shopify's 60-day limit.
        const backfillStart = new Date(
          runStart.getTime() -
            shopifyBackfillDaysFor(granted) * 24 * 60 * 60 * 1000,
        );
        const backfillStartDay = toReportDay(backfillStart, zone);
        const needsBackfill =
          !state?.watermark ||
          state.ledgerVersion < ANALYTICS_LEDGER_VERSION ||
          !state.historyStartDay ||
          state.historyStartDay > backfillStartDay;
        const since = needsBackfill
          ? backfillStart
          : new Date(state.watermark!.getTime() - ANALYTICS_OVERLAP_MS);
        // Updated time includes new orders and later refunds on older orders.
        // The day filter keeps only agreements inside the capped window.
        const search = `updated_at:>='${since.toISOString()}'`;
        // Truncated nested connections THROW inside the collector, before the
        // offending page persists — see collectShopifyAgreementRows. Loud
        // beats wrong; the error lands in lastError and the banner.
        const summary = await collectShopifyAgreementRows(
          admin,
          shop,
          zone,
          search,
          "UPDATED_AT",
          needsBackfill
            ? { start: backfillStartDay, end: toReportDay(runStart, zone) }
            : null,
          (rows, orderIds) => persistPage(db, shop, "SHOPIFY", rows, orderIds),
        );
        await finishSource(
          db,
          shop,
          "SHOPIFY",
          runStart,
          needsBackfill ? backfillStartDay : null,
          !state?.backfilledAt,
        );
        log({
          type: "analytics-ingest",
          source: "SHOPIFY",
          shop,
          orders: summary.orders,
          lines: summary.lines,
          mode: needsBackfill ? "backfill" : "incremental",
        });
      } catch (error) {
        const message = describeThrownSync(error);
        if (isShopifyPcdDenial(error)) {
          // A state, not a failure: the scope is granted but Shopify withholds
          // order data until the protected-customer-data approval. Retrying
          // cannot change it, so it does not fail the job — the page renders
          // it as "pending approval" and stops asking (see the loader).
          await db.analyticsSourceState.upsert({
            where: { shop_source: { shop, source: "SHOPIFY" } },
            create: {
              shop,
              source: "SHOPIFY",
              lastError: `${SHOPIFY_PCD_PENDING_PREFIX}${message}`,
            },
            update: { lastError: `${SHOPIFY_PCD_PENDING_PREFIX}${message}` },
          });
          log({
            type: "analytics-ingest",
            source: "SHOPIFY",
            shop,
            state: "protected-data-approval-pending",
          });
        } else {
          await recordSourceError(db, shop, "SHOPIFY", error);
          failures.push(`SHOPIFY: ${message}`);
        }
      } finally {
        // The ingest-side half of the GDPR redaction ordering proof: this pass
        // may have re-inserted lines for an order that customers/redact deleted
        // while the pass was in flight. The tombstones were committed before
        // that webhook's delete, and this sweep reads them after this pass's
        // pages committed, so one of the two always removes the rows — see
        // redactShopifyOrderLines for the full argument.
        //
        // IT RUNS IN `finally` BECAUSE THE FAILED PASS IS THE DANGEROUS ONE.
        // The collector throws deterministically on an order past the nested
        // agreement/sale page limits, so the same pass fails on every retry —
        // while pages 1..N-1 have ALREADY persisted, and any tombstoned order
        // among them was re-inserted by persistPage's blind replace. Sweeping
        // only on success left those rows in the ledger for as long as the
        // ingest stayed broken, which is exactly as long as nobody fixed it.
        //
        // Its own try/catch: a sweep failure must not mask the ingest error nor
        // fail an otherwise clean pass. The tombstones are durable, so the next
        // pass sweeps what this one could not.
        try {
          const swept = await sweepRedactedShopifyOrders(shop, db);
          if (swept > 0) {
            log({
              type: "analytics-ingest",
              source: "SHOPIFY",
              event: "redaction-sweep",
              shop,
              swept,
            });
          }
        } catch (sweepError) {
          log({
            type: "analytics-ingest",
            source: "SHOPIFY",
            event: "redaction-sweep-failed",
            shop,
            error: describeThrownSync(sweepError),
          });
        }
      }
    }
  } else {
    // The shop does not hold read_orders, so a PCD marker left on this row is
    // describing a state it can no longer be in: "Shopify is withholding order
    // data pending approval" presumes we can ASK for order data. Left in place
    // the marker is a fossil, and the moment the merchant accepts the updated
    // permissions the Analytics page reads it back and renders "pending
    // approval, nothing needs doing here" over a shop that is now perfectly
    // fine — which is the exact sentence that hid this bug for two days.
    // Cleared HERE rather than only muted in the loader, because this is the
    // pass that learned the scope is gone. It is not the only clear: a pass
    // only runs when something makes it due, so shop-settings also clears on
    // any change to the persisted grant.
    await clearShopifyPcdMarker(shop, db);
  }
  done += 1;
  await reportProgress({ done, total: 2, message: "Shopify ingested" });

  if (failures.length > 0) {
    // The healthy source's watermark already advanced, so the retry this
    // throw buys re-reads only the cheap overlap on that side.
    throw new Error(`Analytics ingest failed — ${failures.join("; ")}`);
  }
}

registerSyncJobHandler(ANALYTICS_INGEST_JOB, (context) =>
  runAnalyticsIngestJob(context),
);
