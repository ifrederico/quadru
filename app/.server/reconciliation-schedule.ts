// -----------------------------------------------------------------------
// Periodic reconciliation (to-do.md P1-2.5).
//
// A safety net for drift that the live webhook path missed: a delivery that
// never arrived (subscription paused, app down), one that dead-lettered in the
// P1-2.1/2.3 inbox, or an out-of-order pair that the ordering guards dropped.
// Left alone, that drift persists silently. This schedules, per connected shop,
// two repairs on a durable timer:
//
//  1. CATALOG drift — a coalescing delta refresh (scheduleDeltaRefresh, P1-2.4).
//     It only rewrites the LOCAL Square cache, never a merchant's Shopify or
//     Square stock, but it IS gated on the per-shop `autoRefreshEnabled`
//     operator kill switch (filterAutoRefreshEnabledShops), like every other
//     AUTOMATIC catalog-refresh path. Quieting one shop during an incident has
//     to quiet the timer too, or the flag silences the webhook path while this
//     path keeps hammering Square (and escalates to a FULL refresh for a shop
//     with no baseline).
//
//  2. INVENTORY drift — detected READ-ONLY (detectInventoryDrift: it reads both
//     platforms and compares, writing nothing) and REPORTED on the schedule
//     row. Repair is delegated to reconcileInventory, which stays gated on the
//     per-shop toggle AND the mapped-location/consent model — the drain adds no
//     write path of its own. A shop with sync switched off is skipped by
//     detection entirely, so it is never even read.
//
// Scheduling reuses the P1-2.3 durable-worker machinery rather than a bare
// setInterval: state lives in the ReconciliationSchedule table, drained once per
// worker-loop tick (throttled to RECONCILIATION_DRAIN_INTERVAL_MS). That makes
// it:
//  - RESUMABLE: on restart the drain re-seeds a row per SquareConnection and
//    runs every row whose runAfter has elapsed. Nothing is lost with the
//    process — unlike an in-memory timer.
//  - IDEMPOTENT: a due tick is CLAIMED by advancing runAfter a full interval
//    under a guarded compare-and-set (updateMany guarded on the exact runAfter
//    we observed) BEFORE running it, so two overlapping drains cannot fire the
//    same tick twice — the loser's guarded update matches zero rows. The repairs
//    themselves are idempotent too (scheduleDeltaRefresh coalesces; reconcile is
//    watermark-compare), so even a re-run is harmless.
//  - OBSERVABLE: each cycle records lastRunAt / lastStatus / lastDriftCount /
//    lastRepairPushed / lastError on the row and emits a structured log line.
// -----------------------------------------------------------------------

import type { PrismaClient } from "@prisma/client";

import prisma from "../db.server";
import { unauthenticated } from "../shopify.server";
import { describeThrownSync } from "./error-detail";
import { createLogSink } from "./log-sink";
import { claimScheduleTick } from "./schedule-tick";
import {
  lockShopLifecycle,
  SHOP_LIFECYCLE_TRANSACTION_OPTIONS,
} from "./shop-lifecycle-lock";
import {
  filterAutoRefreshEnabledShops,
  getShopSettings,
} from "./shop-settings";
import type { AdminGraphqlClient } from "./shopify-products";
import {
  buildReconcilePreviewInputs,
  fetchShopifyAvailableAtLocation,
  getSyncConfig,
  planReconcilePreview,
  reconcileInventory,
  summarizeReconcilePlan,
  type ReconcileOutcome,
  type SyncConfig,
} from "./shopify/inventory-sync";
import { fetchInventoryByLocation } from "./square/inventory";
import { scheduleDeltaRefresh } from "./square/refresh";
import {
  backgroundBillingDecision,
  type BackgroundBillingDecision,
} from "./shopify/background-billing";

// -----------------------------------------------------------------------
// Tunables
// -----------------------------------------------------------------------

/** How long between periodic reconciliations for one shop. A safety net, not a
 *  primary sync path (webhooks + on-open sync carry the fast case), so a coarse
 *  interval keeps the platform-read cost negligible. */
export const RECONCILIATION_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** How often the worker loop calls the drain. Far shorter than the interval so a
 *  due tick fires promptly, but not every idle poll — the seed/due scan is
 *  indexed and cheap, yet needn't run every second. */
export const RECONCILIATION_DRAIN_INTERVAL_MS = 60_000;
/** How many due schedules a single drain pass runs, bounding work per call. */
const RECONCILIATION_CLAIM_BATCH = 20;

// -----------------------------------------------------------------------
// Read-only inventory-drift detection
// -----------------------------------------------------------------------

export interface InventoryDriftReport {
  /** False when the shop has no mapped Square+Shopify location pair — there is
   *  nothing to compare, so the drain records "not_configured" and moves on. */
  applicable: boolean;
  /** Linked variants (with an InventoryItem id) considered. */
  total: number;
  /** Links whose authoritative-side quantity differs from the other side at the
   *  mapped location — the drift the next repair would close. */
  drift: number;
  inSync: number;
  /** Links the authoritative side has no quantity for; reconcile leaves them
   *  untouched (asserting a fabricated zero would wipe real stock). */
  skipped: number;
  /** Links whose variation holds (or whose unit permits) fractional inventory
   *  Shopify's integer stock cannot represent. Counted on its own rather than
   *  folded into `skipped`, exactly as the merchant-facing preview counts it —
   *  a blocked link is not a link with nothing to say, and a report that
   *  conflates the two hides the P1-5 class entirely. */
  unsupportedFractional: number;
}

export interface DetectInventoryDriftDeps {
  db?: PrismaClient;
  /** Resolve an offline Admin GraphQL client for the shop; injected in tests. */
  loadAdmin?: (shop: string) => Promise<{ admin: AdminGraphqlClient }>;
  getConfig?: (shop: string) => Promise<SyncConfig>;
  /** The MERCHANT's per-shop inventory-sync toggle, read on its own rather than
   *  through SyncConfig.enabled. Detection is READ-ONLY, so it deliberately
   *  does not inherit whatever else `enabled` folds in: the toggle and the
   *  mapped pair are the only things that make a drift report meaningless,
   *  and anything narrower would silence REPORTING for a shop that is merely
   *  unable to repair. Injected in tests. */
  syncEnabled?: (shop: string) => Promise<boolean>;
  fetchSquareCounts?: (
    shop: string,
    variationIds: string[],
  ) => Promise<Map<string, Map<string, number>>>;
  fetchShopifyAvailable?: (
    admin: AdminGraphqlClient,
    inventoryItemIds: string[],
    locationGid: string,
  ) => Promise<Map<string, number>>;
}

/**
 * Read-only: reads Square's counts and Shopify's available at the mapped
 * locations for every linked variant and counts how many disagree, reusing the
 * SAME per-link decision as the reconcile preview (planReconcilePreview). Writes
 * NOTHING — no lock, no watermark, no SyncEvent, and (unlike previewReconciliation)
 * no confirm token. This is the detection half, valid even when the repair half
 * cannot run.
 *
 * Skipped entirely (applicable: false) for a shop whose merchant has inventory
 * sync switched OFF, or has no mapped location pair: with the feature off there
 * is nothing to reconcile, and reading every linked variant from BOTH platforms
 * every interval would spend the merchant's API budget on a disabled feature.
 * Deliberately NOT gated on SyncConfig.enabled — see syncEnabled above.
 */
export async function detectInventoryDrift(
  shop: string,
  deps: DetectInventoryDriftDeps = {},
): Promise<InventoryDriftReport> {
  const db = deps.db ?? prisma;
  const getConfig = deps.getConfig ?? getSyncConfig;
  const syncEnabled =
    deps.syncEnabled ??
    (async (s: string) => (await getShopSettings(s)).inventorySyncEnabled);

  if (!(await syncEnabled(shop))) {
    return {
      applicable: false,
      total: 0,
      drift: 0,
      inSync: 0,
      skipped: 0,
      unsupportedFractional: 0,
    };
  }

  const config = await getConfig(shop);
  if (!config.squareLocationId || !config.shopifyLocationGid) {
    return {
      applicable: false,
      total: 0,
      drift: 0,
      inSync: 0,
      skipped: 0,
      unsupportedFractional: 0,
    };
  }

  // ACTIVE only, the same predicate reconcileInventory uses to pick the links
  // it would actually write. A tombstoned link (P1-4) is history, not a live
  // pairing, so counting one here would report drift that no repair could ever
  // clear: the gated repair below re-filters ACTIVE and would skip it, leaving
  // the scheduled report permanently above zero for a shop that is in sync.
  //
  // Baselined only, for the same reason: a null lastSyncedQty means the merchant
  // has never reviewed this link, so the timer must leave it inert. Counting it
  // would report drift the gated repair below can never clear either — it runs
  // baselinedOnly and skips the link — leaving a permanently non-zero report for
  // a shop that is in sync.
  const links = await db.variantLink.findMany({
    where: {
      shop,
      status: "ACTIVE",
      inventoryItemId: { not: null },
      lastSyncedQty: { not: null },
    },
    select: { id: true, squareVariationId: true, inventoryItemId: true },
  });
  if (links.length === 0) {
    return {
      applicable: true,
      total: 0,
      drift: 0,
      inSync: 0,
      skipped: 0,
      unsupportedFractional: 0,
    };
  }

  const loadAdmin = deps.loadAdmin ?? ((s: string) => unauthenticated.admin(s));
  const fetchSquareCounts = deps.fetchSquareCounts ?? fetchInventoryByLocation;
  const fetchShopifyAvailable =
    deps.fetchShopifyAvailable ?? fetchShopifyAvailableAtLocation;

  const squareLocationId = config.squareLocationId;
  const shopifyLocationGid = config.shopifyLocationGid;

  const { admin } = await loadAdmin(shop);
  const [countsByVariation, availableByItemId] = await Promise.all([
    fetchSquareCounts(
      shop,
      links.map((link) => link.squareVariationId),
    ),
    fetchShopifyAvailable(
      admin,
      links.map((link) => link.inventoryItemId as string),
      shopifyLocationGid,
    ),
  ]);

  // Cached Square measurement precision. Without it a variation whose unit
  // permits fractional counts is classified SUPPORTED here and counted as
  // ordinary drift — the exact misclassification P1-5 exists to prevent. A
  // variation with no cached row maps to null (precision unknown) and the
  // guard falls back to the live count signal alone, matching
  // loadMeasurementPrecision in inventory-sync.ts.
  const precisionRows = await db.squareVariation.findMany({
    where: {
      shop,
      squareVariationId: { in: links.map((link) => link.squareVariationId) },
    },
    select: { squareVariationId: true, measurementPrecision: true },
  });
  const precisionByVariation = new Map(
    precisionRows.map(
      (row) => [row.squareVariationId, row.measurementPrecision] as const,
    ),
  );

  const plan = planReconcilePreview(
    config.authority,
    buildReconcilePreviewInputs({
      links,
      countsByVariation,
      availableByItemId,
      precisionByVariationId: precisionByVariation,
      squareLocationId,
    }),
  );

  // Bucketed by the SAME exhaustive tally the merchant-facing preview uses.
  // This used to be a local three-way ladder whose `else` swallowed
  // unsupported_fractional into `skipped`, so the identical plan read one way
  // on the settings page and another on the schedule row.
  const summary = summarizeReconcilePlan(plan);

  return {
    applicable: true,
    total: links.length,
    drift: summary.willChange,
    inSync: summary.inSync,
    skipped: summary.skipped,
    unsupportedFractional: summary.unsupportedFractional,
  };
}

// -----------------------------------------------------------------------
// Per-shop reconciliation cycle
// -----------------------------------------------------------------------

type ReconciliationStatus =
  | "billing_denied"
  | "billing_unverified"
  | "in_sync"
  | "no_links"
  | "not_configured"
  | `repair_${ReconcileOutcome["status"]}`
  | "error";

export interface ShopReconciliationResult {
  shop: string;
  status: ReconciliationStatus;
  /** Drift detected read-only this cycle (0 when not applicable/errored). */
  drift: number;
  /** Variants the gated repair pushed, when a repair ran. */
  pushed?: number;
  error?: string;
}

export interface RunShopReconciliationDeps {
  /** Background work runs only after Shopify confirms an entitled plan. */
  billingDecision?: (shop: string) => Promise<BackgroundBillingDecision>;
  /** Defaults to scheduleCatalogRefreshIfAutoRefreshEnabled — NOT to a bare
   *  scheduleDeltaRefresh, so the operator kill switch is honoured here too. */
  scheduleCatalogRefresh?: (shop: string) => Promise<void>;
  detectDrift?: (shop: string) => Promise<InventoryDriftReport>;
  reconcile?: (shop: string) => Promise<ReconcileOutcome>;
  log?: WorkerLog;
}

// This lands in the schedule row's lastError, which is the only record of a
// failed cycle. `unauthenticated.admin(shop)` above throws a bare Response for a
// shop whose offline token cannot be refreshed, and String()ing one wrote
// "[object Response]" into that column. describeThrownSync keeps the status.
function toErrorMessage(error: unknown): string {
  return describeThrownSync(error);
}

/**
 * Schedule the coalescing delta refresh ONLY for a shop whose autoRefreshEnabled
 * flag is still on. That flag is the operator kill switch (shop-settings.ts):
 * flipping it in the database quiets one shop mid-incident without a deploy.
 * Without this gate the periodic timer would keep firing a delta every interval
 * for the very shop being silenced — and for a shop with no catalogSyncedAt
 * baseline the drain escalates that to a FULL catalog refresh, the heaviest
 * possible Square load.
 *
 * The other automatic paths gate on the same flag: the Square webhook branches
 * in webhook-inbox-worker.ts, the on-open self-heal in app/routes/app._index.tsx
 * and — because a SquareRefreshTrigger row persisted before the flip is durable
 * and would otherwise drain regardless — drainDueRefreshTriggers itself, which
 * is where the work actually runs. A trigger belonging to a silenced shop is
 * retained and pushed out, not cleared, so the owed delta is still there when
 * the flag goes back on.
 *
 * Two paths are ungated on purpose, both merchant-initiated in the request the
 * merchant is waiting on: the "Refresh now" button (startFullRefresh, which owes
 * a button press an answer rather than a silent no-op) and the post-OAuth
 * catalog pull in app/routes/app.square-auth-complete.tsx, without which a
 * just-connected merchant lands on an empty Item Library.
 */
export async function scheduleCatalogRefreshIfAutoRefreshEnabled(
  shop: string,
): Promise<void> {
  const [refreshable] = await filterAutoRefreshEnabledShops([shop]);
  if (!refreshable) return;
  await scheduleDeltaRefresh(refreshable);
}

/**
 * One shop's reconciliation cycle: repair catalog cache drift durably (local
 * cache only), detect inventory drift READ-ONLY, and delegate the repair to the
 * gated reconcileInventory. Never throws: a failure is captured in the returned
 * result so the drain records it and moves to the next shop.
 */
export async function runShopReconciliation(
  shop: string,
  deps: RunShopReconciliationDeps = {},
): Promise<ShopReconciliationResult> {
  const scheduleCatalogRefresh =
    deps.scheduleCatalogRefresh ?? scheduleCatalogRefreshIfAutoRefreshEnabled;
  const checkBilling = deps.billingDecision ?? backgroundBillingDecision;
  const detectDrift =
    deps.detectDrift ?? ((s: string) => detectInventoryDrift(s));
  // The timer's repair is restricted to links covered by a reviewed baseline.
  const reconcile =
    deps.reconcile ??
    ((s: string) => reconcileInventory(s, { baselinedOnly: true }));
  const log = deps.log ?? defaultLog;

  const billing = await checkBilling(shop);
  if (billing !== "allowed") {
    log({ event: "billing-paused", shop, billing });
    return {
      shop,
      status: billing === "denied" ? "billing_denied" : "billing_unverified",
      drift: 0,
    };
  }

  // Catalog drift repair — durable + idempotent (coalescing trigger, P1-2.4),
  // and local-cache-only, so it never touches a merchant's stock; it is still
  // gated on the per-shop autoRefreshEnabled operator switch by the default
  // above. Isolated: a failure here must not stop the inventory-drift
  // detection below.
  try {
    await scheduleCatalogRefresh(shop);
  } catch (error) {
    log({
      event: "catalog-refresh-schedule-error",
      shop,
      message: toErrorMessage(error),
    });
  }

  // Inventory drift DETECTION — strictly read-only.
  let report: InventoryDriftReport;
  try {
    report = await detectDrift(shop);
  } catch (error) {
    const message = toErrorMessage(error);
    log({ event: "drift-detect-error", shop, message });
    return { shop, status: "error", drift: 0, error: message };
  }

  if (!report.applicable) {
    return { shop, status: "not_configured", drift: 0 };
  }
  if (report.total === 0) {
    return { shop, status: "no_links", drift: 0 };
  }
  if (report.drift === 0) {
    return { shop, status: "in_sync", drift: 0 };
  }

  // Repair through the EXISTING gated machinery. reconcileInventory re-checks
  // the per-shop toggle, the mapped locations, the granted write scopes, and
  // the sync lock — the drain adds no write path of its own. A shop that fails
  // any of those gets a repair_not_configured status, not a write.
  //
  // This path never passes allowUnenabled, so a cancelled subscription reaches
  // it as the fourth conjunct of getSyncConfig().enabled and surfaces as
  // repair_not_configured too — never as a write. `repair_billing_denied` is in
  // the status type (it is derived from ReconcileOutcome) for the baseline path
  // that CAN return it, and is recorded like any other refusal if it ever does.
  let outcome: ReconcileOutcome;
  try {
    outcome = await reconcile(shop);
  } catch (error) {
    const message = toErrorMessage(error);
    log({ event: "reconcile-error", shop, message });
    return { shop, status: "error", drift: report.drift, error: message };
  }

  log({
    event: "reconciled",
    shop,
    drift: report.drift,
    reconcileStatus: outcome.status,
    pushed: outcome.pushed,
    errors: outcome.errors,
  });
  return {
    shop,
    status: `repair_${outcome.status}`,
    drift: report.drift,
    pushed: outcome.pushed,
  };
}

// -----------------------------------------------------------------------
// Drain — reused from the P1-2.3 worker loop
// -----------------------------------------------------------------------

type WorkerLog = (record: Record<string, unknown>) => void;

// `level` is seeded, not fixed — createLogSink spreads the record after it, so
// a call site that knows better says so. See the note in log-sink.ts.
const defaultLog = createLogSink("reconciliation-schedule");

export interface DrainReconciliationsDeps extends RunShopReconciliationDeps {
  db?: PrismaClient;
  /** Wall clock; injected so tests can pin due/interval arithmetic. */
  now?: () => Date;
  intervalMs?: number;
  claimBatch?: number;
  /** The per-shop cycle; overridable in tests. */
  runShop?: (
    shop: string,
    deps: RunShopReconciliationDeps,
  ) => Promise<ShopReconciliationResult>;
  /** Leadership predicate checked throughout seeding and before every claim /
   *  per-shop provider cycle. */
  shouldContinue?: () => boolean;
}

export interface DrainReconciliationsSummary {
  /** Due schedules considered this pass. */
  due: number;
  /** Ticks this drain actually claimed and ran (a lost claim race is excluded). */
  ran: number;
  /** Total inventory drift detected across the ran shops. */
  drift: number;
}

/**
 * Ensure a schedule row exists for every connected shop, then run every due
 * tick. Seeding is self-healing (create-only upsert): a shop connected after
 * the last drain gets a row here, and an existing row's runAfter is never reset
 * by the seed. A newly-seeded row is due immediately (runAfter = now), so the
 * safety net covers a shop from its first drain after connect/restart.
 */
export async function drainDueReconciliations(
  deps: DrainReconciliationsDeps = {},
): Promise<DrainReconciliationsSummary> {
  const db = deps.db ?? prisma;
  const now = deps.now?.() ?? new Date();
  const intervalMs = deps.intervalMs ?? RECONCILIATION_INTERVAL_MS;
  const claimBatch = deps.claimBatch ?? RECONCILIATION_CLAIM_BATCH;
  const runShop = deps.runShop ?? runShopReconciliation;
  const log = deps.log ?? defaultLog;
  const shouldContinue = deps.shouldContinue ?? (() => true);

  if (!shouldContinue()) return { due: 0, ran: 0, drift: 0 };
  await seedSchedulesForConnections(db, now, shouldContinue);
  if (!shouldContinue()) return { due: 0, ran: 0, drift: 0 };

  const due = await db.reconciliationSchedule.findMany({
    where: { runAfter: { lte: now } },
    orderBy: { runAfter: "asc" },
    take: claimBatch,
  });

  let ran = 0;
  let drift = 0;
  for (const schedule of due) {
    if (!shouldContinue()) break;
    // CLAIM: advance runAfter a full interval, guarded on the EXACT runAfter we
    // observed — the shared compare-and-set (schedule-tick.ts) the retention
    // drain also uses. A concurrent drain that already claimed this tick makes
    // our guarded update match zero rows and we skip it, the same
    // guarded-transition shape as the webhook-inbox claim (P1-2.3) and the
    // refresh-trigger drain (P1-2.4). Advancing BEFORE the run is what makes a
    // due tick fire at most once.
    const claimed = await claimScheduleTick(db.reconciliationSchedule, {
      where: { shop: schedule.shop },
      observedRunAfter: schedule.runAfter,
      now,
      intervalMs,
    });
    if (!claimed) continue;
    if (!shouldContinue()) {
      // Loss can race the awaited claim. Put back only the exact tick this
      // process advanced; a newer event/scheduler update wins the guard and is
      // never rewound.
      await db.reconciliationSchedule.updateMany({
        where: {
          shop: schedule.shop,
          runAfter: new Date(now.getTime() + intervalMs),
        },
        data: { runAfter: now },
      });
      break;
    }

    const result = await runShop(schedule.shop, deps);
    ran += 1;
    drift += result.drift;

    // Record the observable result. Guarded only on shop (not runAfter): a new
    // event may legitimately bump runAfter while we ran, and the last-run
    // summary must still land.
    await db.reconciliationSchedule.updateMany({
      where: { shop: schedule.shop },
      data: {
        lastRunAt: now,
        lastStatus: result.status,
        lastDriftCount: result.drift,
        lastRepairPushed: result.pushed ?? null,
        lastError: result.error ?? null,
      },
    });
  }

  if (ran > 0) {
    log({ event: "drain", due: due.length, ran, drift });
  }
  return { due: due.length, ran, drift };
}

/** Create-only seed of a schedule row per connected shop. runAfter = now so a
 *  freshly-connected (or freshly-restarted) shop is due on this same drain; the
 *  empty `update` guarantees an existing row's runAfter and last-run summary are
 *  never disturbed. */
async function seedSchedulesForConnections(
  db: PrismaClient,
  now: Date,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  const connections = await db.squareConnection.findMany({
    select: { shop: true },
  });
  for (const connection of connections) {
    if (!shouldContinue()) break;
    // The outer list is only a candidate set. A disconnect can delete both the
    // SquareConnection and its schedule after findMany returns; blindly
    // upserting here would recreate an orphan that remains due forever.
    //
    // Re-check under the same cross-process lifecycle lock used by disconnect
    // and teardown. Whichever side wins has a deterministic result:
    //   - seed wins first: disconnect waits, then deletes the new schedule;
    //   - disconnect wins first: this re-read sees no connection and inserts
    //     nothing.
    await db.$transaction(async (tx) => {
      await lockShopLifecycle(tx, connection.shop);
      const stillConnected = await tx.squareConnection.findUnique({
        where: { shop: connection.shop },
        select: { shop: true },
      });
      if (!stillConnected) return;
      await tx.reconciliationSchedule.upsert({
        where: { shop: connection.shop },
        create: { shop: connection.shop, runAfter: now },
        update: {},
      });
    }, SHOP_LIFECYCLE_TRANSACTION_OPTIONS);
  }
}
