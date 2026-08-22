import {
  Prisma,
  type PrismaClient,
  type ShopInstallation,
} from "@prisma/client";

import prisma from "../db.server";
import {
  lockShopLifecycle,
  SHOP_LIFECYCLE_TRANSACTION_OPTIONS,
} from "./shop-lifecycle-lock";
import { forgetShopifyAppPricingShop } from "./shopify/app-pricing";
import type { SquareCallOptions } from "./square/call";
import { revokeAccess } from "./square/oauth";

type TeardownDb = PrismaClient | Prisma.TransactionClient;

// Revoke first, and best-effort: if it fails (already revoked, network blip,
// merchant gone), we still want the local rows gone — a stray connection row is
// worse than a Square token nobody uses anymore. The injected client is
// load-bearing for teardownShop: its connection lookup and revoke run while the
// cross-process shop lifecycle lock is held, so a reinstall cannot slip between
// the guard and the destructive transaction.
//
// Returns the Square merchant id this shop was connected to (null when it was
// not connected). teardownShop needs it: the row it just read here is the ONLY
// place the merchant id is stored, and the delete below is about to remove it,
// so anything keyed by merchant rather than by shop has to be resolved from
// this same lookup or it can never be resolved again.
async function revokeSquareConnection(
  shop: string,
  db: TeardownDb,
  // The calling surface picks the deadline budget: disconnect is interactive;
  // uninstall/redact must acknowledge quickly and passes WEBHOOK explicitly.
  options: SquareCallOptions = {},
): Promise<string | null> {
  const connection = await db.squareConnection.findUnique({
    where: { shop },
    select: { merchantId: true },
  });
  if (!connection) return null;
  try {
    await revokeAccess(connection.merchantId, {
      surface: "INTERACTIVE",
      ...options,
    });
  } catch (error) {
    console.error(`Square revoke failed for ${shop}`, error);
  }
  // Returned even when the revoke failed: the local rows go regardless (see
  // above), and that includes the merchant-keyed ones.
  return connection.merchantId;
}

// The cached catalog and its refresh bookkeeping — everything derived from
// Square, but not the connection row itself. Split out from
// cacheAndConnectionDeletes so the OAuth callback can wipe a stale cache when
// a shop reconnects as a *different* Square merchant, while keeping (and
// overwriting) the connection row.
function cacheDeletes(shop: string, db: TeardownDb = prisma) {
  return [
    db.refreshLock.deleteMany({ where: { shop } }),
    db.refreshLog.deleteMany({ where: { shop } }),
    // Explicit, even though SquareItem's cascade would remove these too —
    // keeps the transaction self-documenting about everything it touches.
    db.squareVariation.deleteMany({ where: { shop } }),
    db.squareItem.deleteMany({ where: { shop } }),
    db.squareCategory.deleteMany({ where: { shop } }),
    db.squareLocation.deleteMany({ where: { shop } }),
    // Identity links are keyed to this merchant's Square catalog object ids;
    // without that merchant they're meaningless. VariantLink cascades from
    // ProductLink, but stays explicit like squareVariation above.
    db.variantLink.deleteMany({ where: { shop } }),
    db.productLink.deleteMany({ where: { shop } }),
    db.pendingSquareExport.deleteMany({ where: { shop } }),
    db.sidekickSkuEntry.deleteMany({
      where: { shop, source: "SQUARE" },
    }),
    // The staging table for an in-flight read-model build. Its own GC is
    // per-build (discardStage) plus an orphan sweep that only runs when the
    // NEXT build for this shop+source starts — which a shop with no Square
    // connection never reaches. Same source scoping as the index above.
    db.sidekickStage.deleteMany({ where: { shop, source: "SQUARE" } }),
    db.sidekickReadState.updateMany({
      where: { shop },
      data: {
        squareConnected: false,
        squareComplete: false,
        // Both Sidekick clocks: how old the Square data was, and when a refresh
        // last confirmed it against Square. Neither describes anything once the
        // cache above is gone, and a verification stamp left behind would make
        // a reconnect look confirmed before its first refresh had run.
        squareDataAt: null,
        squareVerifiedAt: null,
        // The overview counts were computed against the Square catalog deleted
        // above (square_only/needs_review are literally counts of those rows).
        // freshness() treats squareConnected !== true as satisfying its Square
        // half, so getSidekickCatalogOverview would go on serving the PREVIOUS
        // connection's numbers as status "ok" until catalogCountsDataAt ages
        // past SHOPIFY_FRESH_MS — worst on a reconnect as a DIFFERENT merchant
        // (wipeSquareCache), where the new merchant reads the old one's totals.
        //
        // Prisma.DbNull, not null: catalogCounts is a Json? column, where a bare
        // null is ambiguous (SQL NULL vs the JSON value `null`) and rejected by
        // the generated types. DbNull is the SQL NULL the read path expects.
        catalogCounts: Prisma.DbNull,
        catalogCountsDataAt: null,
      },
    }),
  ];
}

// The durable background state that only exists because a Square connection
// does (P1-2): the coalescing refresh trigger and the periodic reconciliation
// schedule. Both are keyed by shop and seeded from SquareConnection, so once
// the connection row is gone nothing would ever remove them — the schedule
// stays in the due scan forever, re-firing a pointless catalog-refresh trigger
// every interval for a shop that has no Square merchant to refresh from.
//
// Deliberately NOT part of cacheDeletes: wipeSquareCache runs while the shop IS
// still connected (as a different merchant), and there the schedule is still
// wanted.
//
// teardownShop below still lists both tables explicitly, next to the WebhookInbox
// delete it must document for the privacy statement. That repeat is a deliberate
// no-op (the second deleteMany matches zero rows) — the uninstall transaction
// stays readable on its own.
function backgroundStateDeletes(shop: string, db: TeardownDb = prisma) {
  return [
    db.squareRefreshTrigger.deleteMany({ where: { shop } }),
    db.reconciliationSchedule.deleteMany({ where: { shop } }),
  ];
}

// Everything derived from the Square connection: the cached catalog, its
// refresh bookkeeping, the durable background state, and the connection row
// itself. Deliberately excludes Session — disconnect
// (square/connection-action.ts) wipes this and nothing else, since the
// merchant is still using the app.
function cacheAndConnectionDeletes(shop: string, db: TeardownDb = prisma) {
  return [
    ...cacheDeletes(shop, db),
    ...backgroundStateDeletes(shop, db),
    db.squareConnection.deleteMany({ where: { shop } }),
  ];
}

// A shop just reconnected as a different Square merchant. The cached catalog
// belongs to the *previous* merchant and is keyed only by shop, so nothing
// else would ever remove it — leaving the new merchant looking at the old
// merchant's items. Drops the cache and clears the sync watermark; the caller
// then overwrites the connection row and runs a fresh full refresh.
//
// Clearing catalogSyncedAt is not optional: it lives on the connection row,
// which persistTokens *updates* rather than recreates, so a leftover
// watermark would make the next sync a delta over the new merchant's catalog
// starting from the old merchant's timestamp — skipping everything older.
//
// Re-stamping connectedAt is that same argument applied to the CONNECTION
// GENERATION: because the row is updated rather than recreated, createdAt still
// points at the previous merchant's connection. The webhook-inbox worker reads
// connectedAt to refuse to replay a merchant-scoped Square delivery onto a shop
// whose connection began after that delivery was accepted, and a merchant change
// on an existing row is the one path where the generation advances without a new
// row — a plain disconnect deletes the row, so its reconnect creates a fresh
// generation on its own.
export async function wipeSquareCache(shop: string): Promise<void> {
  await prisma.$transaction([
    ...cacheDeletes(shop),
    prisma.squareConnection.updateMany({
      where: { shop },
      data: { catalogSyncedAt: null, connectedAt: new Date() },
    }),
  ]);
}

// Disconnect ≠ uninstall: drops the Square link and everything derived from
// it, but keeps Session rows — the merchant is still using the app, just not
// connected to Square right now. Used by the connect/disconnect action.
export async function disconnectSquareData(shop: string): Promise<void> {
  await revokeSquareConnection(shop, prisma);
  await prisma.$transaction(async (tx) => {
    await lockShopLifecycle(tx, shop);
    await Promise.all(cacheAndConnectionDeletes(shop, tx));
  }, SHOP_LIFECYCLE_TRANSACTION_OPTIONS);
}

// Stamp a live installation for this shop at OAuth (re)authorization time
// (to-do.md V9.1). Called from shopify.server.ts's afterAuth hook — the
// earliest trusted point where we know the shop and hold an offline session.
// A fresh install creates generation 1; any later authorization (reinstall or
// reauth) advances the generation and moves installedAt forward.
//
// Reinstall deliberately does NOT clear uninstalledAt. That column is the
// durable record of the most recent uninstall EVIDENCE we have seen, and it
// SURVIVES a reinstall: liveness is derived by comparison (installedAt >
// uninstalledAt), not by nulling it. Keeping it is what lets shouldSkipTeardown
// prove a reinstall-after-uninstall for a delayed shop/redact WITHOUT trusting
// X-Shopify-Triggered-At (see there for why that header cannot be trusted for
// redact).
/** What kind of lifecycle event this authentication actually was — the
 *  distinction the install ping needs: only a first-ever install or a
 *  reinstall-after-uninstall is news; a plain re-auth (scope update, token
 *  refresh cycle) happens all the time and must stay silent. */
export type InstallationKind = "install" | "reinstall" | "reauth";

/** Pure classification, extracted so it can be pinned by unit tests. The
 *  uninstall tombstone deliberately SURVIVES a reinstall (that ordering
 *  proof is what teardown relies on), so its mere presence means nothing —
 *  a reinstall is only when the shop is presently uninstalled, i.e. the
 *  tombstone is not older than the last install. Anything else with a row
 *  is a routine re-auth and must never read as a signup. */
export function classifyInstallation(
  current: { installedAt: Date; uninstalledAt: Date | null } | null,
): InstallationKind {
  if (!current) return "install";
  if (
    current.uninstalledAt &&
    current.installedAt.getTime() <= current.uninstalledAt.getTime()
  ) {
    return "reinstall";
  }
  return "reauth";
}

export async function recordShopInstallation(
  shop: string,
  onRecorded?: () => Promise<void>,
): Promise<InstallationKind> {
  return prisma.$transaction(async (tx) => {
    await lockShopLifecycle(tx, shop);
    const current = await tx.shopInstallation.findUnique({ where: { shop } });
    const kind = classifyInstallation(current);
    const wallClock = new Date();
    // PostgreSQL timestamps and JS Dates have finite precision. If teardown and
    // reinstall happen in the same tick, strict installedAt > uninstalledAt must
    // still hold or the new installation would look uninstalled.
    const installedAt =
      current?.uninstalledAt &&
      wallClock.getTime() <= current.uninstalledAt.getTime()
        ? new Date(current.uninstalledAt.getTime() + 1)
        : wallClock;
    await tx.shopInstallation.upsert({
      where: { shop },
      create: { shop, generation: 1, installedAt, uninstalledAt: null },
      update: {
        installedAt,
        generation: { increment: 1 },
      },
    });
    // Shopify's session adapter stores the new session before afterAuth. A
    // teardown that already owns this lock may therefore delete that row while
    // this hook waits. Re-store it inside the serialized hand-off so the
    // installation cannot finish with its just-issued session missing.
    await onRecorded?.();
    return kind;
  }, SHOP_LIFECYCLE_TRANSACTION_OPTIONS);
}

// Why a teardown delivery arrived. app/uninstalled and shop/redact are the same
// destructive operation but fail in OPPOSITE directions when a reinstall cannot
// be proven: shop/redact is the mandatory GDPR wipe and must never retain PII,
// so it wipes; app/uninstalled is a best-effort early cleanup that shop/redact
// backstops ~48h later, so it preserves a live installation rather than risk
// destroying a reinstalled shop's data. See shouldSkipTeardown.
type TeardownReason = "uninstall" | "redact";

export interface TeardownTrigger {
  reason: TeardownReason;
  // X-Shopify-Triggered-At: when Shopify generated this webhook event, i.e.
  // when the uninstall/redaction was triggered — NOT when we received it. Null
  // when the header is absent or unparseable.
  triggeredAt: Date | null;
  // When this app durably ACCEPTED the delivery, which for the headerless case
  // is the timestamp the uninstall evidence is recorded at.
  //
  // Explicit rather than `new Date()` because teardown no longer runs on the
  // webhook request: the routes enqueue the delivery and the inbox worker calls
  // this, so "now" at processing time can be arbitrarily later than receipt —
  // late enough to post-date a reinstall that happened in between, which would
  // stamp a live installation as uninstalled and hand its data to the next
  // redact. The inbox row's `receivedAt` is the instant the inline code meant.
  // Optional: an inline/test caller that genuinely is handling the delivery now
  // can omit it and get the old behavior.
  receivedAt?: Date;
}

// Read Shopify's X-Shopify-Triggered-At header (ISO 8601) — the moment Shopify
// generated the webhook event. Reading the header does not consume the request
// body, so this is safe to call after authenticate.webhook(). Returns null when
// the header is absent or unparseable; the guard treats a null trigger time
// conservatively (see shouldSkipTeardown).
export function parseTriggeredAt(request: Request): Date | null {
  const raw = request.headers.get("x-shopify-triggered-at");
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export interface TeardownResult {
  // False when the guard refused to destroy data because a newer/live
  // installation exists. The route still acknowledges 2xx — a skipped
  // destruction is a correct outcome, not a delivery failure.
  tornDown: boolean;
}

// The install-generation guard (to-do.md V9.1). Returns true when this teardown
// delivery must NOT destroy data because it belongs to an installation that has
// since been superseded by a newer/still-live one.
//
// THE INVARIANT (both halves must hold; they pull in opposite directions):
//
//   (1) Never wipe a live reinstall. Destruction is skipped only when our own
//       rows hold positive evidence of BOTH an uninstall and a LATER
//       authorization for the same shop (uninstalledAt !== null AND
//       installedAt > uninstalledAt).
//   (2) Never permanently retain a shop that is genuinely gone. uninstalledAt
//       therefore records EVERY app/uninstalled delivery we observe — including
//       ones we decline to act on, and including ones with no usable
//       X-Shopify-Triggered-At (receipt time is used then; see teardownShop's
//       skip path). A genuinely-uninstalled shop's newest uninstall evidence
//       always post-dates its newest authorization, so the row reads "not live"
//       and the mandatory shop/redact wipes it.
//
// (2) is what makes (1) safe: because a skipped uninstall still advances the
// evidence, "installedAt > uninstalledAt" can only mean an authorization that
// really did happen after every uninstall we know about — never merely "we
// never got around to writing anything down".
//
// Liveness is DERIVED, not stored: an installation is "live" when no uninstall
// has ever been observed (uninstalledAt null) or when its most recent
// authorization post-dates the most recent uninstall evidence (installedAt >
// uninstalledAt).
//
// Comparison rule, made explicit:
//
//   * No ShopInstallation row → nothing known blocks teardown. Either the shop
//     predates this guard, or a prior redact already wiped the row. Proceeding
//     is safe: teardown is all idempotent deleteMany calls.
//
//   * Not live (installedAt <= uninstalledAt) → a currently-uninstalled shop:
//     the last thing we know about it is an uninstall, with no later
//     authorization. Genuinely gone, so every teardown proceeds. This is the
//     state a headerless uninstall leaves behind once its receipt time is
//     recorded, which is how a preserved-but-genuine uninstall still gets wiped
//     by its shop/redact.
//
//   * Live + a recorded prior uninstall (uninstalledAt !== null AND
//     installedAt > uninstalledAt) → a PROVABLE reinstall-after-uninstall. We
//     have positive evidence of both an uninstall and a later reauthorization,
//     entirely from our own durable rows.
//       - redact SKIPS, WITHOUT consulting triggeredAt. A shop/redact is
//         generated by a Shopify job that fires ~48h after the uninstall; the
//         reinstall we can prove necessarily happened after that uninstall, so
//         this redact can only pertain to the prior, superseded installation.
//         We must NOT trust X-Shopify-Triggered-At here: Shopify only documents
//         it as "when the triggering event occurred", and for a 48h-delayed job
//         its semantics are undocumented. If it carried the job-generation time
//         (uninstall + ~48h), a merchant who uninstalled at T and reinstalled at
//         T+1h would have installedAt < triggeredAt, and a triggeredAt-based
//         rule would WIPE the reinstalled shop — the exact within-window
//         destruction V9.1 exists to prevent. The surviving tombstone proves the
//         reinstall without the header, so the redact path ignores it.
//       - uninstall SKIPS a stale retry / PRESERVES on a missing header, exactly
//         as below — the same live installation, reached via triggeredAt.
//
//   * Live with uninstalledAt null → liveness ALONE is not proof of a reinstall.
//     app/uninstalled is the only writer of uninstalledAt, so a null column on a
//     "live" row means NO uninstall delivery ever reached us: either the webhook
//     was lost for a genuinely-gone shop, or Shopify misfired a redact for a
//     still-active one. The two reasons fail deliberately in opposite
//     directions:
//       - redact WIPES. A never-delivered app/uninstalled leaves a
//         genuinely-uninstalled shop looking live forever, and Shopify never
//         re-sends shop/redact. GDPR says fail toward wiping — matching
//         pre-guard behavior — so an unprovable redact still performs the
//         mandatory wipe.
//       - uninstall: with no recorded uninstall to prove a reinstall, fall back
//         to the trigger timestamp. No triggeredAt → a live install cannot be
//         shown stale, and destruction is irreversible, so PRESERVE it; the
//         delivery is still recorded (teardownShop's skip path) so the shop is
//         no longer "live" and shop/redact performs the wipe ~48h later. With a
//         triggeredAt, skip only when the live installation provably began AFTER
//         this delivery fired (installedAt > triggeredAt) — the sole
//         header-based evidence of a reinstall — and tear down otherwise
//         (installedAt <= triggeredAt: the genuine target).
//
// Accepted residual limitation (double-fault): a reinstall cycle followed by a
// MISSED second uninstall webhook, then that second uninstall's redact, resolves
// to "live + prior uninstall evidence" and is SKIPPED — so PII from the second,
// genuine uninstall is retained. Recording skipped deliveries does not help
// here: the second uninstall produced no delivery at all, so nothing advanced
// the evidence. It requires two independent delivery failures and the skip is
// loudly logged, so it is observable and recoverable rather than silent.
export function shouldSkipTeardown(
  installation: Pick<ShopInstallation, "installedAt" | "uninstalledAt"> | null,
  trigger: TeardownTrigger,
): boolean {
  if (!installation) return false;

  const live =
    installation.uninstalledAt === null ||
    installation.installedAt.getTime() > installation.uninstalledAt.getTime();

  // A currently-uninstalled shop (installedAt <= uninstalledAt) is genuinely
  // gone — every teardown proceeds.
  if (!live) return false;

  if (trigger.reason === "redact") {
    // live + a recorded prior uninstall == provable reinstall-after-uninstall;
    // the redact necessarily pertains to that prior uninstall, so skip —
    // WITHOUT consulting triggeredAt. live + uninstalledAt === null == our
    // uninstall webhook never landed (missed delivery) for a genuinely-gone
    // shop, or Shopify misfired for an active one; GDPR says fail toward
    // wiping, matching pre-guard behavior.
    return installation.uninstalledAt !== null;
  }

  // uninstall: the tombstone cannot date THIS delivery, so we lean on the
  // trigger timestamp instead.
  if (trigger.triggeredAt === null) {
    // Cannot prove a live install stale, and destruction is irreversible:
    // preserve. teardownShop still records this delivery at receipt time, so
    // shop/redact backstops the wipe if the shop really is gone.
    return true;
  }
  return installation.installedAt.getTime() > trigger.triggeredAt.getTime();
}

// Everything that must disappear when a shop is fully done with Quadru
// (app uninstalled or shop redacted). Idempotent — every destructive step is a
// deleteMany, so calling this twice (or on a shop with nothing to clean up) is
// a no-op, not an error. Guarded by shouldSkipTeardown so a delayed/retried
// delivery can never wipe a newer installation's data. Used by
// webhooks.app.uninstalled.tsx and webhooks.shop_redact.ts.
export async function teardownShop(
  shop: string,
  trigger: TeardownTrigger,
): Promise<TeardownResult> {
  // The original generation guard read ShopInstallation, awaited Square
  // revocation, deleted the shop, and only then wrote the uninstall tombstone.
  // A concurrent afterAuth could complete in either await gap: the stale
  // teardown would erase the new installation and finally stamp it uninstalled.
  //
  // A transaction-scoped PostgreSQL advisory lock closes the whole interval,
  // across processes as well as within one Node instance. recordShopInstallation
  // takes this same lock before it advances the generation. If authentication
  // already won, this guard sees the new row and skips; if teardown won,
  // afterAuth waits until deletion+tombstone commit, then advances installedAt
  // and re-persists its new Session row.
  // The delivery's receipt time — see TeardownTrigger.receivedAt. Resolved once,
  // before the transaction, so every timestamp this call writes agrees.
  const receivedAt = trigger.receivedAt ?? new Date();

  // The in-memory billing caches are keyed by shop and hold a CONFIRMED
  // positive plus the shop's Shopify gid, so an uninstall must drop them or the
  // stale-grace window in app-pricing.ts can outlive the installation it
  // describes. Purely local state, and cheap to be wrong about in either
  // direction: a request racing this teardown may repopulate the entry, but it
  // holds a session that is about to be deleted and the next request
  // re-authenticates from scratch; and running it when the guard below decides
  // NOT to tear down costs one extra Partner API check.
  forgetShopifyAppPricingShop(shop);

  return prisma.$transaction(
    async (tx) => {
      await lockShopLifecycle(tx, shop);
      const installation = await tx.shopInstallation.findUnique({
        where: { shop },
      });

      if (shouldSkipTeardown(installation, trigger)) {
        // Invariant half (2): an app/uninstalled delivery is evidence that the
        // merchant uninstalled, and that evidence must outlive our decision NOT to
        // act on it. Record it before returning, so the shop/redact that follows
        // ~48h later compares the current installedAt against THIS delivery rather
        // than against a stale (or absent) earlier one.
        //
        //   * With a triggeredAt (stale retry after a reinstall): store the event
        //     time. It predates installedAt, so the row stays live and the delayed
        //     redact for that same uninstall correctly recognizes the reinstall.
        //   * Without one (headerless delivery we preserved rather than acted on):
        //     store the RECEIPT time. We cannot prove this delivery stale, so we
        //     must assume it is genuine: receipt time post-dates installedAt, the
        //     row reads "not live", and the redact performs the mandatory wipe.
        //     Without this write a shop that had ever reinstalled would keep its
        //     old evidence, look reinstalled to that redact, and be retained
        //     forever. A merchant who is in fact still installed self-heals: the
        //     next authorization moves installedAt past this timestamp.
        //
        // Guarded so the stored evidence only ever moves FORWARD — a concurrent
        // newer uninstall (or a re-delivery of an older one) can never regress it.
        //
        // Deliberately not done for reason "redact": a skipped redact pertains to
        // the prior uninstall already recorded here, and the shop is provably
        // reinstalled, so it is not evidence of anything new.
        let recordedUninstallAt: Date | null = null;
        if (trigger.reason === "uninstall") {
          recordedUninstallAt = trigger.triggeredAt ?? receivedAt;
          await tx.shopInstallation.updateMany({
            where: {
              shop,
              OR: [
                { uninstalledAt: null },
                { uninstalledAt: { lt: recordedUninstallAt } },
              ],
            },
            data: { uninstalledAt: recordedUninstallAt },
          });
        }
        console.log(
          `Skipping ${trigger.reason} teardown for ${shop}: a newer/live installation is present (installedAt=${installation?.installedAt.toISOString()}, uninstalledAt=${installation?.uninstalledAt?.toISOString() ?? "null"}, triggeredAt=${trigger.triggeredAt?.toISOString() ?? "null"}, recordedUninstallAt=${recordedUninstallAt?.toISOString() ?? "none"}).`,
        );
        return { tornDown: false };
      }

      // Reached from app/uninstalled and shop/redact; use the tight request
      // budget while the lifecycle lock is held. Revoke remains best effort.
      const merchantId = await revokeSquareConnection(shop, tx, {
        surface: "WEBHOOK",
      });

      // Square WebhookInbox rows are keyed by MERCHANT id, not by shop domain,
      // so the shop-domain delete below never touches them — and nothing else
      // ever would either, now that the retention sweep deliberately leaves
      // WebhookInbox alone (its (provider, deliveryId) key is anti-replay
      // state, not prunable history). Left here, the raw Square payloads would
      // outlive the install forever, contradicting what
      // RETAINED_SAFETY_RECORDS_DESCRIPTION (app/lib/data-practices.ts)
      // promises: "They are deleted when you uninstall."
      //
      // ONLY when no OTHER shop is still connected to this merchant. One Square
      // merchant may be connected to several shops (webhooks.square.ts's
      // shopsForMerchant is built for exactly that), and while any of those
      // installs is live those rows are its ACTIVE anti-replay state: deleting
      // them would let a redelivered Square event reprocess against the shop
      // that is still connected.
      //
      // The probe runs BEFORE this shop's own connection row is deleted and
      // excludes self by shop, so it does not depend on where Prisma orders the
      // deletes inside the Promise.all below — the answer is the same either
      // way. The lifecycle lock is per shop, so a DIFFERENT shop could still be
      // connecting to this merchant concurrently; that install writes a fresh
      // connectedAt, and the inbox worker already refuses to replay a
      // merchant-scoped delivery accepted before a connection generation began
      // (see wipeSquareCache), so it cannot be harmed by rows we removed here.
      const merchantStillConnectedElsewhere =
        merchantId === null
          ? false
          : (await tx.squareConnection.findFirst({
              where: { merchantId, shop: { not: shop } },
              select: { shop: true },
            })) !== null;
      const orphanedMerchantId = merchantStillConnectedElsewhere
        ? null
        : merchantId;

      await Promise.all([
        ...cacheAndConnectionDeletes(shop, tx),
        // Rules survive a disconnect (they're conditions, not Square data) but
        // not an uninstall — the privacy page promises they go too. Count
        // history survives for the same reason: wiping it on a disconnect reset
        // the metrics bar's baselines to a day of em dashes.
        tx.platformRule.deleteMany({ where: { shop } }),
        // Same reasoning as rules, and the same omission until now: a SavedView
        // is merchant-authored config keyed only by shop, so nothing else would
        // ever remove it and an uninstalled shop's views would outlive the
        // install. app/routes/privacy.tsx lists saved views among what is
        // stored and promises everything listed is deleted on uninstall.
        tx.savedView.deleteMany({ where: { shop } }),
        tx.catalogCountsDay.deleteMany({ where: { shop } }),
        tx.sidekickSkuEntry.deleteMany({ where: { shop } }),
        // Every generation, both sources: crash-orphaned staging rows carry the
        // same SKUs, names and prices as the index, and privacy.tsx promises
        // the SKU index is gone once the app is removed.
        tx.sidekickStage.deleteMany({ where: { shop } }),
        tx.sidekickProductRevision.deleteMany({ where: { shop } }),
        tx.sidekickReadState.deleteMany({ where: { shop } }),
        // The durable Shopify snapshot contains titles, SKUs, prices, and
        // inventory; a reinstall must rebuild it from a fresh crawl.
        tx.shopifyCatalogSnapshot.deleteMany({ where: { shop } }),
        tx.shopSettings.deleteMany({ where: { shop } }),
        // Billing state exists only to deduplicate operator notifications for
        // this installation. A reinstall must establish a fresh transition.
        tx.shopBillingState.deleteMany({ where: { shop } }),
        // Any in-flight Square OAuth nonces this shop minted (V9.2). They self-GC
        // by expiry, but an uninstall should leave nothing behind.
        tx.squareOAuthState.deleteMany({ where: { shop } }),
        // Durable background state (P1-2). Left behind, a SquareRefreshTrigger or
        // ReconciliationSchedule row keeps an uninstalled shop in the due scan
        // forever, and — more importantly for shop/redact — WebhookInbox rows hold
        // the RAW payloads (titles, SKUs, prices, inventory) verbatim, which
        // app/routes/privacy.tsx promises are gone once the app is removed.
        // Shopify rows are keyed by shop domain; Square rows are keyed by the
        // merchant id, so BOTH deletes are needed and teardown is the only
        // deleter of either (the retention sweep no longer prunes this table at
        // all). See the merchant-exclusivity probe above for why the second
        // delete is conditional.
        tx.webhookInbox.deleteMany({ where: { shopOrMerchantId: shop } }),
        ...(orphanedMerchantId
          ? [
              tx.webhookInbox.deleteMany({
                where: { shopOrMerchantId: orphanedMerchantId },
              }),
            ]
          : []),
        tx.squareRefreshTrigger.deleteMany({ where: { shop } }),
        tx.reconciliationSchedule.deleteMany({ where: { shop } }),
        // Durable jobs and their per-link results must not survive uninstall.
        tx.syncJobLinkResult.deleteMany({ where: { shop } }),
        tx.syncJob.deleteMany({ where: { shop } }),
        // Analytics: order-level sales facts are exactly the class of data
        // shop/redact exists for, and a reinstall must never surface the prior
        // installation's numbers. Links and source watermarks go with them —
        // a fresh install re-backfills from its own grant.
        tx.analyticsSalesLine.deleteMany({ where: { shop } }),
        tx.analyticsCategoryLink.deleteMany({ where: { shop } }),
        tx.analyticsSourceState.deleteMany({ where: { shop } }),
        // GDPR tombstones go with the rest of the shop's rows: after
        // shop/redact, Shopify itself is the redacted source of truth for any
        // future reinstall, and keeping order ids here would itself be
        // retained shop data.
        tx.analyticsRedactedOrder.deleteMany({ where: { shop } }),
        // Acknowledging customers/data_request creates a 30-day obligation
        // that uninstall/redaction cannot cancel. Remove completed audit rows,
        // but retain OPEN cases until the operator fulfils them; completion
        // scrubs their requested order ids and disclosure summary.
        tx.complianceDataRequest.deleteMany({
          where: { shop, status: "FULFILLED" },
        }),
        // The inventory-sync mutex, which is per-shop durable state like the
        // rows above. Nothing else would ever remove it: the only other reclaim
        // is the steal inside acquireSyncLock, which a shop that no longer
        // exists will never reach. Left behind, the row outlives the install and
        // pins the staleSyncLocks gauge (docs/monitoring.md, L9) above zero
        // forever.
        tx.syncLock.deleteMany({ where: { shop } }),
        // Operational detail (P3-13.1). Retention prunes OLD rows on a timer, but
        // an uninstall must wipe a shop's rows in full regardless of age:
        // SyncEvent holds this shop's inventory-sync deltas, ProviderOperation
        // holds the exact request bodies (SKUs, quantities) of every outbound
        // mutation, and SyncRetentionDay holds the rolled-up per-day counts — all
        // shop-derived and promised gone by app/routes/privacy.tsx once the app is
        // removed.
        tx.syncEvent.deleteMany({ where: { shop } }),
        tx.providerOperation.deleteMany({ where: { shop } }),
        tx.syncRetentionDay.deleteMany({ where: { shop } }),
        // Gift-card transfer audit rows. Shop data like the rows above, and
        // promised gone at uninstall by app/routes/privacy.tsx — the retention
        // sweep never prunes them, so teardown is their only deleter.
        // Deliberately NOT in disconnectSquareData/cacheDeletes: a transfer is a
        // financial audit record keyed to the shop, not cached Square data, so
        // it survives a Square disconnect the way rules and count history do.
        tx.giftCardTransfer.deleteMany({ where: { shop } }),
        tx.session.deleteMany({ where: { shop } }),
      ]);

      if (trigger.reason === "redact") {
        // Final GDPR wipe: remove the installation record itself too. The guard
        // above proved this is not a reinstall we must protect (either tombstoned,
        // or no provable post-trigger reinstall), so nothing depends on the row
        // anymore.
        await tx.shopInstallation.deleteMany({ where: { shop } });
      } else {
        // app/uninstalled: keep the row as a tombstone recording that this
        // generation is uninstalled, so a shop/redact arriving during the ~48h
        // window (with no reinstall) still resolves to "genuinely uninstalled" and
        // performs the final wipe, while a reinstall in that window moves
        // installedAt past it and makes the row live again.
        //
        // Upsert, not updateMany: a shop that predates this guard's migration has
        // NO row, and without a durable tombstone its reinstall would create a live
        // row with uninstalledAt null — leaving the delayed shop/redact for this
        // very uninstall free to erase the new installation. A legacy create uses
        // the same timestamp for installedAt and uninstalledAt so the row is
        // unambiguously not live until afterAuth moves installedAt forward on a
        // real reinstall.
        //
        // Receipt time, not triggeredAt: the stored evidence must never move
        // backwards (see the skip path), and receipt time is monotonic by
        // construction — a re-delivery of an older uninstall cannot rewind it into
        // a value that would make an uninstalled shop look live again.
        //
        // Clamped to any evidence already on the row for the same reason, now
        // that receipt time is the DELIVERY's receipt time rather than the wall
        // clock at execution: two uninstall deliveries drain in inbox order, but
        // a retry backoff can still put an older delivery behind a newer one, and
        // the older one must not rewind the tombstone. Computing the max here is
        // safe because the lifecycle lock is held and `installation` was read
        // under it.
        const uninstalledAt =
          installation?.uninstalledAt &&
          installation.uninstalledAt.getTime() > receivedAt.getTime()
            ? installation.uninstalledAt
            : receivedAt;
        await tx.shopInstallation.upsert({
          where: { shop },
          create: {
            shop,
            installedAt: uninstalledAt,
            uninstalledAt,
          },
          update: { uninstalledAt },
        });
      }

      return { tornDown: true };
    },
    // revokeAccess has its own bounded deadline. Leave enough headroom for the
    // provider call plus the local deletes without Prisma aborting after Square
    // accepted the revoke but before the tombstone committed.
    SHOP_LIFECYCLE_TRANSACTION_OPTIONS,
  );
}
