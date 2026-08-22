import crypto from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";

import prisma from "../../db.server";
import { chunk } from "../../lib/chunk";
import { unauthenticated } from "../../shopify.server";
import { describeThrownSync } from "../error-detail";
import {
  beginProviderOperation,
  beginResumableProviderOperation,
  finalizeProviderOperationError,
  finalizeProviderOperationSuccess,
  finalizeProviderOperationVerified,
  hashRequestBody,
  markProviderOperationReconciling,
  type ProviderOperationExecution,
  type ProviderOperationHandle,
  type RecordIntentInput,
  type ResumableProviderOperationBegin,
  type VerificationContext,
  type VerificationItem,
} from "../provider-operation-ledger";
import type { ProviderCallSurface } from "../provider-call-policy";
import type { AdminGraphqlClient } from "../shopify-products";
import {
  runShopifyGraphql,
  runShopifyGraphqlRead,
  shopifyCallFailureMessage,
} from "./call";
import {
  SHOPIFY_INVENTORY_WRITE_SCOPES,
  hasShopifyScopes,
} from "./access-scopes";
import {
  cachedShopifyBillingAccess,
  checkShopifyBillingAccess,
  shopifyAppPricingConfig,
} from "./app-pricing";
import { createShopifyInventoryAdapter } from "./idempotent-inventory-adapter";
import {
  runIdempotentInventoryMutation,
  type IdempotentInventoryResolution,
} from "./idempotent-inventory-runner";
import { getShopSettings, resolveInventoryAuthority } from "../shop-settings";
// The steal threshold below is shared with the stale-lock gauge in
// operational-metrics.ts, so it lives in a leaf module both can import.
import { STALE_SYNC_LOCK_MS } from "../sync-lock-staleness";
import {
  SquareApiError,
  SquareNotConnectedError,
  getSquareConnection,
  hasSquareScopes,
  squareFetch,
} from "../square/client";
import {
  fetchInventoryByLocation,
  type InventoryCountPayload,
} from "../square/inventory";
import { SQUARE_INVENTORY_WRITE_SCOPES } from "../square/oauth";

// -----------------------------------------------------------------------
// Phase C — the live two-way inventory sync engine.
//
// A merchant-chosen platform is the source of truth for stock
// (ShopSettings.inventoryAuthority, which defaults to SHOPIFY) at ONE mapped
// Square location,
// mirrored to ONE mapped Shopify location, only for variants that have a
// VariantLink row, only when ShopSettings.inventorySyncEnabled. Every
// quantity decision below is pure state-compare against
// VariantLink.lastSyncedQty — the watermark, i.e. the last quantity both
// sides agreed on — never timestamps or windows. Timestamps appear only in
// the per-source ordering guards (lastLevelEventAt / lastCountEventAt),
// which drop strictly-older deliveries and never decide quantities.
//
// SQUARE-authoritative (the original mode):
//   Square -> Shopify (pushSquareCountsToShopify): desired === watermark ->
//     skip (echo). Else write the absolute quantity to Shopify with CAS
//     (changeFromQuantity = watermark), then advance the watermark on
//     confirmed success.
//   Shopify -> Square (applyShopifyLevelToSquare): available === watermark
//     (delta 0) -> skip (echo). Else apply the delta to Square as an
//     ADJUSTMENT, then advance the watermark to `available` on confirmed
//     success.
//
// SHOPIFY-authoritative (the mirror): BOTH live paths are deltas, and the
// authority is expressed where an absolute is safe — reconciliation, which
// asserts Shopify's per-location levels onto Square as PHYSICAL_COUNTs
// under the SyncLock. A live absolute into Square was rejected by design:
// Square has no compare-and-swap, so an absolute write is read-then-
// overwrite, and a POS sale landing in that window would be erased, its
// own count event then classified as our echo — silent stock loss that
// reconciliation would preserve, since both platforms end up agreeing.
// Deltas compose in every interleaving instead. The deliberate cost:
// absolute drift from a missed webhook persists until the next reconcile,
// which is already this engine's stated recovery model.
//   Shopify -> Square: applyShopifyLevelToSquare, shared with the original
//     mode unchanged; under SHOPIFY authority it additionally pre-registers
//     the expected Square count so the returning count event cannot outrun
//     the watermark commit and replay as a delta.
//   Square -> Shopify (applySquareCountsToShopify): count === watermark ->
//     skip (echo). Else apply delta = count - watermark to Shopify via
//     inventoryAdjustQuantities, whose mandatory @idempotent key is derived
//     deterministically from the Square event id + variation so a
//     redelivery replays instead of double-applying, and whose
//     changeFromQuantity is explicitly null: Shopify is the truth side and
//     may legitimately move concurrently, so CAS-ing the delta against the
//     watermark would reject exactly the movements that must compose. Then
//     advance the watermark to `count` on confirmed success.
//
// Watermarks move ONLY after the corresponding external write is confirmed;
// a failed write leaves the watermark untouched and self-heals on the next
// event or reconciliation, rather than being retried from here.
//
// Four termination cases, SQUARE-authoritative:
//  1. POS sale: the push writes Shopify; Shopify's own inventory_levels/update
//     webhook then computes delta 0 against the just-advanced watermark and
//     stops.
//  2. Web sale: the reverse path adjusts Square; Square's own
//     inventory.count.updated webhook then computes desired === watermark
//     and stops.
//  3. Manual Shopify edit: flows INTO Square by design (documented in the
//     Settings copy) — the reverse path cannot distinguish an edit from a
//     sale, and it isn't supposed to.
//  4. Simultaneous POS + web sale: the racing Shopify push fails CAS with
//     CHANGE_FROM_QUANTITY_STALE; the conflict path re-reads the actual
//     Shopify level and adopts it as the watermark WITHOUT writing; the web
//     sale's own webhook still carries its delta to Square; the next Square
//     count event pushes the now-correct total. Both sides converge to
//     start minus 2. No double-decrement is possible: Square-side writes are
//     deltas guarded by idempotency keys, and Shopify-side writes are
//     CAS-guarded absolutes.
//
// The same four cases, SHOPIFY-authoritative:
//  1. Web sale: the shared reverse path adjusts Square by
//     available - watermark; Square's own count event then computes
//     count === the just-advanced watermark and stops (the Square-echo
//     registry entry absorbs the outrun case).
//  2. POS sale: the delta path adjusts Shopify by count - watermark;
//     Shopify's own inventory_levels/update webhook then computes
//     available === watermark, or matches the pre-registered Shopify-echo
//     entry, and stops.
//  3. Manual Square edit: flows INTO Shopify by design (documented in the
//     Settings copy) — the delta path cannot distinguish an edit from a
//     POS sale, and it isn't supposed to.
//  4. Simultaneous POS + web sale: both movements are deltas with
//     single-purpose idempotency keys, so they compose in either order.
//     Shopify webhook first: the web sale's delta adjusts Square, the POS
//     movement composing underneath instead of being overwritten; the POS
//     count event, captured pre-adjust, echo-skips against the advanced
//     watermark — safely, because Square's own adjust-echo carries the
//     merged total back as the next delta. Square event first: the POS
//     delta adjusts Shopify; the web sale's webhook is absorbed by the
//     pre-registered Shopify-echo entry; the adjust's own echo fails both
//     the registry and the watermark compare and carries the merged total
//     to Square. Every interleaving converges to start minus 2, and no
//     double-decrement is possible: every live write on both sides is an
//     idempotency-keyed delta, and watermark advances are guarded updates.
// -----------------------------------------------------------------------

const CHUNK_SIZE = 250;
// Shopify's inventorySetQuantities accepts at most 250 entries per call in
// principle, but we cap batches at 100 to keep a single failed/CAS-stale
// batch small — a smaller blast radius per mutation, and a bound on how many
// stale entries a single conflict-resolution pass has to re-read.
const INVENTORY_BATCH_SIZE = 100;

// Clamp a Square count to a non-negative Shopify Int. Every WRITE path rejects
// fractional Square quantities BEFORE this (the fractional guard below +
// isNonIntegralQuantity checks in the live planners, to-do.md P1-5.2), so the
// value reaching roundQty is already whole — Math.round only ever normalizes an
// already-integral float and Math.max floors negative noise to zero (Shopify
// stock is never negative even transiently). roundQty must NOT be used to make
// a genuinely fractional count "acceptable" to Shopify: that would silently
// corrupt a weighted variation's count on every event.
export function roundQty(quantity: number): number {
  return Math.max(0, Math.round(quantity));
}

// -----------------------------------------------------------------------
// Fractional-inventory guard (to-do.md P1-5.1). Shopify tracks stock as an
// integer; Square lets a weighted item hold a fractional count. Syncing such
// a variation would silently round (roundQty), permanently corrupting the
// count on every event, so the consent layer must REJECT it up front instead
// of ever baselining it. Two independent signals make a variation unsupported:
//   1. Square currently reports a non-integral IN_STOCK count — proof the unit
//      permits fractions right now.
//   2. The cached measurement-unit precision is > 0 — the unit permits
//      fractions even when today's count happens to be whole (measurement
//      precision is cached on SquareVariation.measurementPrecision by the
//      Square refresh).
// A rejected variation is never staged and never gets a watermark, so the live
// push/reverse paths — which skip any link whose lastSyncedQty is null — stay
// inert for it too, with no extra guard needed there.
// -----------------------------------------------------------------------

export const UNSUPPORTED_FRACTIONAL_INVENTORY =
  "UNSUPPORTED_FRACTIONAL_INVENTORY";

export type FractionalSupport =
  "SUPPORTED" | typeof UNSUPPORTED_FRACTIONAL_INVENTORY;

/** True when a Square quantity has a fractional part (weighted-item stock).
 *  null/undefined and non-finite are NOT fractional — absence is not proof. */
export function isNonIntegralQuantity(
  quantity: number | null | undefined,
): boolean {
  return (
    quantity != null && Number.isFinite(quantity) && !Number.isInteger(quantity)
  );
}

/** True when a cached measurement-unit precision permits fractional inventory.
 *  null (no unit / not yet cached) and 0 (whole-unit tracking) are integer-safe. */
export function precisionImpliesFractional(
  precision: number | null | undefined,
): boolean {
  return precision != null && Number.isFinite(precision) && precision > 0;
}

/** Pure: classify one variation's fractional-inventory support from Square's
 *  current count and its cached measurement precision. UNSUPPORTED wins on
 *  EITHER signal; SUPPORTED only when neither fires. */
export function classifyFractionalSupport(input: {
  squareQty: number | null | undefined;
  measurementPrecision: number | null | undefined;
}): FractionalSupport {
  if (isNonIntegralQuantity(input.squareQty)) {
    return UNSUPPORTED_FRACTIONAL_INVENTORY;
  }
  if (precisionImpliesFractional(input.measurementPrecision)) {
    return UNSUPPORTED_FRACTIONAL_INVENTORY;
  }
  return "SUPPORTED";
}

// Not `String(error)`. Half the failures this serializes come from
// `unauthenticated.admin(shop)`, which throws a BARE Response when the shop's
// offline token cannot be refreshed, and String()ing one yields the literal
// "[object Response]" — a ledger row and a sync-activity line that say nothing.
// describeThrownSync keeps the HTTP status. Synchronous on purpose: this runs
// inside catch blocks on the write path, which must not await a body drain.
function toErrorMessage(error: unknown): string {
  return describeThrownSync(error);
}

// -----------------------------------------------------------------------
// Per-link serialization. Every watermark read-then-write pair goes through
// this in-process mutex, keyed by VariantLink id. The app is explicitly
// single-process (see the sweep cache comment in catalog-compare.ts), so an
// in-process mutex fully serializes the watermark writers without holding a
// Postgres connection or row lock across the Square/Shopify network calls —
// which a SELECT ... FOR UPDATE transaction here would do, pinning a pooled
// connection for up to Square's 30s retry backoff and tripping Prisma's 5s
// interactive-transaction timeout AFTER the external write already landed.
// -----------------------------------------------------------------------

const linkLocks = new Map<string, Promise<unknown>>();

function withLinkLock<T>(
  variantLinkId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = linkLocks.get(variantLinkId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  // The stored tail swallows outcomes so one failed holder never poisons the
  // chain; callers still see run's own result or rejection.
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  linkLocks.set(variantLinkId, tail);
  void tail.then(() => {
    if (linkLocks.get(variantLinkId) === tail) linkLocks.delete(variantLinkId);
  });
  return run;
}

/** Acquire several link locks in a stable order. The Shopify-authoritative
 *  reconcile snapshots a whole set of links before issuing provider writes, so
 *  it must keep every affected link out of the live delta paths from snapshot
 *  through commit — otherwise a webhook delta landing between the snapshot and
 *  the absolute PHYSICAL_COUNT is erased along with its newer watermark.
 *  Sorted, deduplicated acquisition means two overlapping multi-lock holders
 *  cannot acquire in opposite orders, and the single-lock webhook paths never
 *  hold one link's lock while waiting for another's, so no cycle exists. The
 *  cost is real and accepted: all locks are held across two platform snapshot
 *  reads and every ledgered Square batch write (minutes for a large catalog),
 *  and webhook deliveries for those links queue on the chain meanwhile — which
 *  is the point, since the reconcile is asserting truth over exactly those
 *  grains. Each nesting level runs in a microtask, so no synchronous stack
 *  growth. */
function withLinkLocks<T>(
  variantLinkIds: string[],
  fn: () => Promise<T>,
): Promise<T> {
  const ids = [...new Set(variantLinkIds)].sort();
  const acquire = (index: number): Promise<T> =>
    index === ids.length
      ? fn()
      : withLinkLock(ids[index], () => acquire(index + 1));
  return acquire(0);
}

// -----------------------------------------------------------------------
// Recent-push registry. Both platforms fire change events for OUR OWN
// inventory writes, and that echo can outrun the watermark commit by
// milliseconds; without this, the receiving path would read the old
// watermark, compute a phantom delta, and write back a change that CAME
// from the other platform. Entries are direction-scoped: a "SHOPIFY" entry
// (our write TO Shopify) may only absorb a Shopify level webhook, never a
// Square count event — one shared pool would let a real movement on one
// side vanish into the other side's echo. Each entry also carries `base`,
// the watermark the write was staged against, so absorption can adopt the
// watermark under the same guard commitPushSuccess uses: adopting
// unconditionally could rewind a watermark another path advanced while the
// echo was in flight, and the NEXT echo would then replay as a real delta.
// Entries are registered optimistically just before the mutation is sent
// (the echo can also outrun the HTTP response) and removed if the write
// definitively failed. A same-quantity merchant edit inside the TTL is
// indistinguishable from our echo and is safely absorbed: both platforms
// already hold that value.
// -----------------------------------------------------------------------

const RECENT_PUSH_TTL_MS = 60_000;

// Which platform's echo an entry absorbs: "SHOPIFY" entries are our writes
// TO Shopify (consumed by the inventory_levels/update path); "SQUARE"
// entries are our writes TO Square (consumed by the count-event path).
type EchoSide = "SHOPIFY" | "SQUARE";

interface RecentPushEntry {
  base: number | null;
  quantity: number;
  expiresAt: number;
}

type EchoMatch = Pick<RecentPushEntry, "base" | "quantity">;

const recentPushes = new Map<string, RecentPushEntry>();

function recentPushKey(side: EchoSide, variantLinkId: string): string {
  return `${side}:${variantLinkId}`;
}

function registerRecentPush(
  side: EchoSide,
  entries: Array<{
    variantLinkId: string;
    quantity: number;
    changeFromQuantity: number | null;
  }>,
): void {
  const expiresAt = Date.now() + RECENT_PUSH_TTL_MS;
  for (const entry of entries) {
    recentPushes.set(recentPushKey(side, entry.variantLinkId), {
      base: entry.changeFromQuantity,
      quantity: entry.quantity,
      expiresAt,
    });
  }
}

function unregisterRecentPush(
  side: EchoSide,
  entries: Array<{ variantLinkId: string }>,
): void {
  for (const entry of entries) {
    recentPushes.delete(recentPushKey(side, entry.variantLinkId));
  }
}

function matchRecentPush(
  side: EchoSide,
  variantLinkId: string,
  value: number,
): RecentPushEntry | null {
  const key = recentPushKey(side, variantLinkId);
  const entry = recentPushes.get(key);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    recentPushes.delete(key);
    return null;
  }
  return entry.quantity === value ? entry : null;
}

const DURABLE_SHOPIFY_ECHO_STATUSES = [
  "PENDING",
  "SUCCESS",
  "RECONCILING",
  "WAITING_RETRY",
  "VERIFIED",
] as const;
const DURABLE_SHOPIFY_ECHO_OPERATIONS = [
  "inventorySetQuantities",
  "inventoryAdjustQuantities",
] as const;
const DURABLE_SHOPIFY_ECHO_QUERY_LIMIT = 500;

function adjustmentBaseFromRequestBody(
  requestBody: string,
  expected: {
    inventoryItemId: string;
    locationId: string;
    quantity: number;
  },
): number | null {
  try {
    const parsed: unknown = JSON.parse(requestBody);
    if (typeof parsed !== "object" || parsed === null) return null;
    const input = (parsed as { input?: unknown }).input;
    if (typeof input !== "object" || input === null) return null;
    const changes = (input as { changes?: unknown }).changes;
    if (!Array.isArray(changes) || changes.length !== 1) return null;
    const change = changes[0];
    if (typeof change !== "object" || change === null) return null;
    const stored = change as {
      delta?: unknown;
      inventoryItemId?: unknown;
      locationId?: unknown;
    };
    if (
      stored.inventoryItemId !== expected.inventoryItemId ||
      stored.locationId !== expected.locationId
    ) {
      return null;
    }
    const delta = stored.delta;
    if (typeof delta !== "number" || !Number.isFinite(delta)) return null;
    return expected.quantity - delta;
  } catch {
    return null;
  }
}

function echoMatchFromProviderOperation(
  operation: string,
  requestBody: string,
  verification: Prisma.JsonValue | null,
  expected: {
    variantLinkId: string;
    inventoryItemId: string;
    locationId: string;
    quantity: number;
    /** The link's LIVE watermark. A candidate is only this link's echo if it
     *  was staged against the value the link is sitting on right now. */
    expectedBase: number | null;
  },
): EchoMatch | null {
  if (
    typeof verification !== "object" ||
    verification === null ||
    Array.isArray(verification)
  ) {
    return null;
  }
  const items = (verification as { items?: unknown }).items;
  const authority = (verification as { authority?: unknown }).authority;
  if (
    (operation === "inventorySetQuantities" &&
      authority !== "SET" &&
      authority !== "RECONCILE_SET") ||
    (operation === "inventoryAdjustQuantities" && authority !== "ADJUST")
  ) {
    return null;
  }
  if (!Array.isArray(items)) return null;

  const item = items.find(
    (candidate): candidate is Record<string, unknown> =>
      typeof candidate === "object" &&
      candidate !== null &&
      !Array.isArray(candidate) &&
      candidate.variantLinkId === expected.variantLinkId &&
      candidate.inventoryItemId === expected.inventoryItemId &&
      candidate.locationId === expected.locationId &&
      candidate.target === expected.quantity,
  );
  if (!item) return null;

  const storedBase = item.base;
  if (
    storedBase !== null &&
    (typeof storedBase !== "number" || !Number.isFinite(storedBase))
  ) {
    return null;
  }
  const base =
    storedBase ??
    (operation === "inventoryAdjustQuantities"
      ? adjustmentBaseFromRequestBody(requestBody, expected)
      : null);
  if (operation === "inventoryAdjustQuantities" && base === null) return null;

  // A RECONCILE_SET stores base null BY CONTRACT — a reconcile asserts truth,
  // it is not staged against a watermark — so the base-equality fence below
  // can never describe it. It gets a recovery-specific fence instead. The
  // hazardous case this exists for: the reconcile wrote Shopify but crashed
  // before commitPushSuccess advanced the watermark, so the echo arrives while
  // the link still holds the OLD value; rejecting the match here would read
  // that echo as a real Shopify change and push a phantom delta back onto the
  // authority (watermark 5, reconcile set 9 → 9-5 re-adjusts Square to 13).
  // The fence is the structural match already enforced above — this exact
  // link/item/location with the op's target EQUAL to the webhook's level —
  // plus the caller's window and status filters. That is sufficient: the
  // webhook itself proves Shopify now holds the asserted target, so absorbing
  // adopts a value both platforms already hold (the same-value absorption rule
  // the in-memory registry has always accepted). Returning the LIVE watermark
  // as the base lets the caller's guarded adopt complete the commit the crash
  // lost, while still refusing to rewind a watermark another path advanced
  // after our read.
  if (authority === "RECONCILE_SET") {
    return { base: expected.expectedBase, quantity: expected.quantity };
  }

  // The target alone does not identify an echo: a stale op can carry the same
  // target while having been staged against a value the watermark has long
  // moved off. Absorbing one swallows a REAL Shopify change, because the
  // caller absorbs the webhook even when its base-guarded CAS matches nothing.
  // The durable lookup only runs when the webhook disagrees with the watermark
  // — the queued/crash race it exists for — where a genuine echo has
  // base === watermark by construction, so this is exactly the set it should
  // match, and the CAS below can no longer lose.
  if (base !== expected.expectedBase) return null;

  return { base, quantity: expected.quantity };
}

async function matchDurableShopifyEcho(
  shop: string,
  receivedAt: Date,
  expected: {
    variantLinkId: string;
    inventoryItemId: string;
    locationId: string;
    quantity: number;
    expectedBase: number | null;
  },
): Promise<EchoMatch | null> {
  const windowStart = new Date(receivedAt.getTime() - RECENT_PUSH_TTL_MS);
  const candidates = await prisma.providerOperation.findMany({
    where: {
      provider: "SHOPIFY",
      shop,
      direction: { in: ["SQUARE_TO_SHOPIFY", "RECONCILE"] },
      operation: { in: [...DURABLE_SHOPIFY_ECHO_OPERATIONS] },
      status: { in: [...DURABLE_SHOPIFY_ECHO_STATUSES] },
      lastAttemptAt: { gte: windowStart, lte: receivedAt },
      // Single-item operations carry the link directly; batch SETs carry it in
      // verification.items and therefore have a null top-level variantLinkId.
      OR: [{ variantLinkId: expected.variantLinkId }, { variantLinkId: null }],
    },
    orderBy: { lastAttemptAt: "desc" },
    take: DURABLE_SHOPIFY_ECHO_QUERY_LIMIT,
    select: {
      operation: true,
      requestBody: true,
      verification: true,
    },
  });

  for (const candidate of candidates) {
    const match = echoMatchFromProviderOperation(
      candidate.operation,
      candidate.requestBody,
      candidate.verification,
      expected,
    );
    if (match) return match;
  }
  return null;
}

// -----------------------------------------------------------------------
// SyncEvent logging — accepts either the top-level Prisma client or a
// transaction client, so callers inside applyShopifyLevelToSquare's
// transaction can log atomically with the watermark write.
// -----------------------------------------------------------------------

type SyncDb = PrismaClient | Prisma.TransactionClient;

type SyncDirection =
  "SQUARE_TO_SHOPIFY" | "SHOPIFY_TO_SQUARE" | "RECONCILE";
type SyncStatus = "SUCCESS" | "CONFLICT" | "ERROR";

interface SyncEventInput {
  shop: string;
  direction: SyncDirection;
  status: SyncStatus;
  variantLinkId?: string | null;
  squareVariationId?: string | null;
  inventoryItemId?: string | null;
  fromQty?: number | null;
  toQty?: number | null;
  delta?: number | null;
  error?: string | null;
}

async function logSyncEvent(db: SyncDb, input: SyncEventInput): Promise<void> {
  await db.syncEvent.create({
    data: {
      shop: input.shop,
      direction: input.direction,
      status: input.status,
      variantLinkId: input.variantLinkId ?? null,
      squareVariationId: input.squareVariationId ?? null,
      inventoryItemId: input.inventoryItemId ?? null,
      fromQty: input.fromQty ?? null,
      toQty: input.toQty ?? null,
      delta: input.delta ?? null,
      error: input.error ?? null,
    },
  });
}

// -----------------------------------------------------------------------
// Config — the mapping + gate every sync path reads before touching stock.
// -----------------------------------------------------------------------

export interface SyncConfig {
  // The OPERATOR suspension (ShopSettings.inventorySyncSuspendedAt,
  // docs/deployment.md) is folded into `enabled` below, which is all the live
  // webhook paths need — they already accept this config's 30s of staleness.
  // It is deliberately NOT carried as a field of its own: the two paths that
  // must see a hold the moment it lands (reconcileInventory's baseline, the
  // import seed's pre-write check) read the settings row directly, because a
  // containment check must not answer from a snapshot taken before the hold.
  enabled: boolean;
  // Which platform's stock counts win. null in ShopSettings resolves to
  // "SQUARE" here: only a shop that enabled sync before the chooser shipped
  // can be enabled without a stored choice, and those shops enabled
  // Square-era semantics; new enables are gated on an explicit choice in
  // the settings action.
  authority: "SQUARE" | "SHOPIFY";
  squareLocationId: string | null;
  shopifyLocationGid: string | null;
  // Whether the Square connection currently grants INVENTORY_WRITE — needed
  // only by the paths that WRITE Square: in Square-authoritative mode the
  // reverse (Shopify -> Square) delta, in Shopify-authoritative mode the
  // forward push and reconciliation. Deliberately NOT folded into `enabled`:
  // the Shopify-writing direction needs no Square write scope, so a store
  // that lost Square write permission after enabling sync keeps flowing in
  // that direction while the Square-writing direction alone goes into ERROR.
  canWriteSquareInventory: boolean;
  // The mirror image on Shopify's side (to-do.md P1-3.3): whether this
  // installation currently grants write_inventory. Read from the PERSISTED
  // grant on ShopSettings, never from a live Admin API call — the webhook hot
  // path must be able to answer "may I write?" without a provider round trip,
  // or a provider outage would decide our authorization for us.
  //
  // Symmetric with canWriteSquareInventory and deliberately NOT folded into
  // `enabled` for the same reason: only the Shopify-WRITING direction needs
  // it. A shop that loses write_inventory keeps pushing Shopify's levels into
  // Square (Square-writing, gated by the Square scope above); it is the
  // Square -> Shopify direction alone that degrades into explicit ERROR
  // SyncEvents. A grant we never recorded reads as false, because an unknown
  // grant may not authorize a write.
  canWriteShopifyInventory: boolean;
}

const SYNC_CONFIG_TTL_MS = 30_000;
const syncConfigCache = new Map<
  string,
  { config: SyncConfig; expiresAt: number }
>();

/** Drop the cached config for a shop. Call this from every settings action
 *  intent that touches the sync mapping or toggle, or a stale in-process
 *  cache entry can keep the old locations/enabled state live for up to 30s. */
export function invalidateSyncConfig(shop: string): void {
  syncConfigCache.delete(shop);
}

/**
 * The Shopify App Pricing entitlement, as a yes/no the write paths can gate on.
 *
 * It lives in this module and not at a route boundary because the background
 * paths have no route — webhook deliveries, the scheduled reconcile and the
 * durable baseline job never pass through `authenticate.admin`, so the
 * document-route gate (app/shopify.server.ts) and the API gate
 * (api-billing-gate.ts) cannot cover them. Without this term a merchant who
 * cancels keeps every cross-platform inventory write running indefinitely.
 *
 * The policy is api-billing-gate.ts's, verbatim (commit a2509b0): fail open on
 * UNVERIFIED, fail closed only on a CONFIRMED denial. A Partner API outage, a
 * missing offline session, or a misconfigured gate proves nothing about
 * entitlement, and treating any of them as "unpaid" would dead-letter webhook
 * deliveries and halt a paying merchant's sync. So this returns true ONLY for a
 * resolved `hasAccess === false`; every throw is logged and read as "not
 * denied".
 */
async function confirmedBillingDenial(shop: string): Promise<boolean> {
  try {
    const pricing = shopifyAppPricingConfig(shop);
    if (!pricing) return false;
    // Zero-I/O first. A fresh cached positive short-circuits to allowed and a
    // cached definitive denial short-circuits to denied, both without any
    // network call; null means "not known here", never "unpaid".
    let access = cachedShopifyBillingAccess(shop);
    if (!access) {
      const { admin } = await unauthenticated.admin(shop);
      access = await checkShopifyBillingAccess({
        shop,
        adminGraphql: admin.graphql,
        config: pricing,
      });
    }
    if (access.hasAccess === false) {
      console.warn(
        JSON.stringify({
          type: "inventory-sync",
          level: "warn",
          event: "billing-denied",
          shop,
          planHandle: access.planHandle,
        }),
      );
      return true;
    }
    return false;
  } catch (error) {
    // Unverifiable, so the merchant is served. Covers all three throwing edges:
    // an enabled-but-miscredentialed shopifyAppPricingConfig, the bare Response
    // `unauthenticated.admin` throws when the offline session is gone, and a
    // checkShopifyBillingAccess that ran past its stale-positive grace window.
    console.warn(
      JSON.stringify({
        type: "inventory-sync",
        level: "warn",
        event: "billing-check-unverified",
        shop,
        message: toErrorMessage(error),
      }),
    );
    return false;
  }
}

export async function getSyncConfig(shop: string): Promise<SyncConfig> {
  const cached = syncConfigCache.get(shop);
  if (cached && cached.expiresAt > Date.now()) return cached.config;

  const [settings, connection] = await Promise.all([
    getShopSettings(shop),
    getSquareConnection(shop),
  ]);

  // The consent model for every live write path (the Square->Shopify push,
  // both reverse directions, the count-event router, and the enabled-guarded
  // reconcile): the MERCHANT's own per-shop toggle AND a complete mapped
  // location pair. Both are required, because a write needs somewhere to land
  // as much as it needs permission to land there.
  //
  // A deployment-wide env gate used to sit above these two. It was containment
  // while the durability work was written (to-do.md C0.1) and was removed once
  // that work shipped and shipped-verified.
  //
  // The operator suspension is the third conjunct and is NOT that gate coming
  // back: it is per shop, lives in the database, and its absence (NULL) means
  // running, so it can never silently disable a merchant nobody disabled. An
  // operator writes it during an incident and clears it afterwards, leaving the
  // merchant's own toggle exactly as the merchant left it.
  const settingsEnabled = Boolean(
    settings.inventorySyncEnabled &&
    settings.squareSyncLocationId &&
    settings.shopifyLocationGid &&
    !settings.inventorySyncSuspendedAt,
  );

  // The FOURTH conjunct: the Shopify App Pricing entitlement — see
  // confirmedBillingDenial above for where it is enforced and why, and for the
  // fail-open-on-unverified policy it implements.
  //
  // Short-circuited for a shop whose sync is already off: no Partner API spend,
  // no admin session resolution, for a decision that cannot change the answer.
  const billingDenied = settingsEnabled
    ? await confirmedBillingDenial(shop)
    : false;

  const config: SyncConfig = {
    // A confirmed denial rides the 30s syncConfigCache below exactly as any
    // other outcome does, so a merchant who subscribes can see sync re-enable
    // lag by up to ~90s (app-pricing's 60s denial cache plus this 30s one).
    // Acceptable: the settings action that a returning merchant lands on calls
    // invalidateSyncConfig anyway, and no write path is harmed by a minute of
    // extra caution.
    enabled: settingsEnabled && !billingDenied,
    authority: resolveInventoryAuthority(settings.inventoryAuthority),
    squareLocationId: settings.squareSyncLocationId,
    shopifyLocationGid: settings.shopifyLocationGid,
    canWriteSquareInventory: hasSquareScopes(
      connection?.scopes ?? "",
      SQUARE_INVENTORY_WRITE_SCOPES,
    ),
    canWriteShopifyInventory: hasShopifyScopes(
      settings.shopifyGrantedScopes,
      SHOPIFY_INVENTORY_WRITE_SCOPES,
    ),
  };

  syncConfigCache.set(shop, {
    config,
    expiresAt: Date.now() + SYNC_CONFIG_TTL_MS,
  });
  return config;
}

// -----------------------------------------------------------------------
// Square -> Shopify push (inventory.count.updated -> inventorySetQuantities)
// -----------------------------------------------------------------------

export interface StagedInventoryEntry {
  variantLinkId: string;
  inventoryItemId: string;
  quantity: number;
  // The watermark this entry was staged against — sent as
  // `changeFromQuantity` for compare-and-swap. null only for reconcile
  // entries (an assert compares against nothing); the live push never
  // stages an unbaselined link at all.
  changeFromQuantity: number | null;
}

export interface VariantLinkForPush {
  id: string;
  squareVariationId: string;
  inventoryItemId: string | null;
  lastSyncedQty: number | null;
  /** Cached Square measurement-unit precision (SquareVariation
   *  .measurementPrecision). Carried on the hot path so the live push applies
   *  the SAME classifyFractionalSupport rule as the reconcile preview: a
   *  variation whose unit permits fractions has to stop syncing as soon as the
   *  unit says so, not only once a count happens to arrive fractional. */
  measurementPrecision: number | null;
}

/** Pure: decides what (if anything) to write to Shopify for a batch of Square
 *  inventory.count.updated entries. No HTTP, no Prisma — every branch here is
 *  unit-testable against fixtures. */
export function planSquareToShopifyPush(
  counts: InventoryCountPayload[],
  config: Pick<SyncConfig, "squareLocationId">,
  links: VariantLinkForPush[],
): StagedInventoryEntry[] {
  const linkByVariationId = new Map(
    links.map((link) => [link.squareVariationId, link] as const),
  );
  // Keyed by variantLinkId so a later count for the same variation in this
  // batch overwrites an earlier one — "last one wins" dedupe.
  const staged = new Map<string, StagedInventoryEntry>();

  for (const count of counts) {
    // Square count webhook entries are PER-STATE. Only IN_STOCK carries the
    // available count; SOLD/RESERVED/etc. say nothing about availability and
    // must never be treated as "stock is now 0".
    if (count.state !== "IN_STOCK") continue;
    if (!count.catalog_object_id) continue;
    if (count.location_id !== config.squareLocationId) continue;

    const link = linkByVariationId.get(count.catalog_object_id);
    if (!link || !link.inventoryItemId) continue;

    const parsed = Number(count.quantity ?? "0");
    if (!Number.isFinite(parsed)) continue;
    // Fractional variation: never round it into Shopify's integer stock
    // (to-do.md P1-5.2). This runs the FULL classifyFractionalSupport rule, not
    // just the live-count half, so it cannot diverge from what the reconcile
    // preview showed the merchant. Both signals matter here:
    //   - a non-integral count (a variation whole at baseline can later report
    //     2.4; staging roundQty(2.4)=2 would truncate it on every event), and
    //   - a cached precision > 0, which is the case a count-only check misses:
    //     the merchant switches the variation to a fraction-capable unit and
    //     today's count is still whole, so the preview classifies it
    //     unsupported while this path would happily keep writing until some
    //     later reconcile clears the watermark.
    // Left unsynced either way — the preview flags it unsupported_fractional
    // and the discrepancy banner surfaces the drift.
    if (
      classifyFractionalSupport({
        squareQty: parsed,
        measurementPrecision: link.measurementPrecision,
      }) === UNSUPPORTED_FRACTIONAL_INVENTORY
    ) {
      continue;
    }
    const desired = roundQty(parsed);

    // No watermark = this link was never covered by a reviewed baseline
    // (linked after the merchant's last Review and sync). Writing an
    // absolute here — with CAS disabled, no less — would overwrite Shopify
    // stock the merchant never approved touching. Inert until the next
    // reviewed reconcile baselines it; the discrepancy banner surfaces it
    // meanwhile.
    if (link.lastSyncedQty === null) continue;

    // Echo skip: this is exactly the value we last confirmed on both sides,
    // so writing it again would just be us echoing our own prior push.
    if (desired === link.lastSyncedQty) continue;

    staged.set(link.id, {
      variantLinkId: link.id,
      inventoryItemId: link.inventoryItemId,
      quantity: desired,
      changeFromQuantity: link.lastSyncedQty,
    });
  }

  return [...staged.values()];
}

interface InventorySetQuantitiesUserError {
  code?: string | null;
  field?: string[] | null;
  message?: string | null;
}

/** Pure: given the batch sent (in `input.quantities` order) and the
 *  userErrors a QuadruInventorySetQuantities call came back with, splits the
 *  batch into the entries CHANGE_FROM_QUANTITY_STALE flagged (by the index
 *  Shopify encodes in the userError's field path) and the remainder, which is
 *  safe to retry once with a fresh key. */
export function splitStaleEntries(
  staged: StagedInventoryEntry[],
  userErrors: InventorySetQuantitiesUserError[],
): { stale: StagedInventoryEntry[]; remaining: StagedInventoryEntry[] } {
  const staleIndexes = new Set<number>();

  for (const error of userErrors) {
    if (error.code !== "CHANGE_FROM_QUANTITY_STALE") continue;
    for (const segment of error.field ?? []) {
      const index = Number(segment);
      if (Number.isInteger(index) && index >= 0 && index < staged.length) {
        staleIndexes.add(index);
        break;
      }
    }
  }

  const stale: StagedInventoryEntry[] = [];
  const remaining: StagedInventoryEntry[] = [];
  staged.forEach((entry, index) => {
    if (staleIndexes.has(index)) stale.push(entry);
    else remaining.push(entry);
  });
  return { stale, remaining };
}

function describeUserErrors(
  userErrors: InventorySetQuantitiesUserError[],
): string {
  return (
    userErrors
      .map((error) => error.message)
      .filter((message): message is string => Boolean(message))
      .join("; ") || "Shopify inventory write failed"
  );
}

// The SET @idempotent mutation and its response shape now live in
// idempotent-inventory-adapter.ts, which owns the SET send/verify/replaceBodyKey
// ports the runner injects. The ADJUST + tracked paths keep their own documents
// below and the shared MutationOutcome envelope.
interface MutationOutcome {
  userErrors: InventorySetQuantitiesUserError[];
  // Set whenever the send did NOT produce a clean or userError response — the
  // "did not land as a normal response" signal the batch caller acts on. Never
  // set for userErrors (a normal response the caller handles: CAS retry / drop).
  transportError?: string;
  // Distinguishes an AMBIGUOUS outcome (a thrown transport/timeout, or a
  // response that could not be parsed AFTER the request went out — the mutation
  // may have landed → RECONCILING, and only these are immediate-retried) from a
  // DEFINITIVE provider rejection (a received non-2xx, or a parsed top-level
  // GraphQL error — nothing landed → ERROR, never retried).
  ambiguous?: boolean;
  // Shopify's request id (x-request-id) when a response was received.
  providerRequestId?: string | null;
}

// Context threaded to the low-level provider-call helpers so each physical
// mutation records its durable intent (to-do.md P1-1.1) with the shop,
// direction, and triggering delivery/event it belongs to before it is sent.
interface OutboundLedgerContext {
  shop: string;
  direction: SyncDirection;
  sourceEventId: string | null;
}

// The mutation input for a set-quantities call. Persisted (with the @idempotent
// key) as JSON and replayed verbatim so a retry reuses byte-equivalent
// parameters (to-do.md P1-1.2). changeFromQuantity is a number for the CAS push
// path and null for the non-CAS reconcile path.
interface SetQuantitiesInput {
  name: string;
  reason: string;
  quantities: Array<{
    inventoryItemId: string;
    locationId: string;
    quantity: number;
    changeFromQuantity: number | null;
  }>;
}

/**
 * Run a ledgered Shopify mutation under the immutable-replay contract (to-do.md
 * P1-1.2). Before EVERY physical send it (re-)records the operation via
 * beginProviderOperation — a durable, committed attempt/status update — then
 * loads and parses the AUTHORITATIVE stored request (never a rebuild) and sends
 * that. Only a genuinely AMBIGUOUS outcome (a thrown transport/timeout, or an
 * unparseable response after IO) is retried, up to `maxAttempts`; a definitive
 * rejection or a clean success stops immediately.
 *
 * Durability guarantees:
 *  1. If a begin's durable update fails, no (further) provider IO happens.
 *  2. EVERY ambiguous outcome — including the final/max-attempt one — is
 *     committed with a STRICT RECONCILING transition immediately after the send.
 *     If that strict update fails, the runner stops with no further provider IO
 *     (the row is left as-is — PENDING — since the update did not land; the
 *     guarantee here is only "no further IO", not that RECONCILING was recorded).
 *  3. A corrupt stored body is a definitive LOCAL error with no IO.
 * The terminal finalize runs ONLY for a non-ambiguous outcome (SUCCESS/ERROR);
 * an ambiguous outcome is already durably RECONCILING via the strict marker.
 */
async function runLedgeredShopifyMutation(
  admin: AdminGraphqlClient,
  beginInput: RecordIntentInput,
  send: (
    admin: AdminGraphqlClient,
    variables: Record<string, unknown>,
  ) => Promise<MutationOutcome>,
  finalizeOutcome: (
    handle: ProviderOperationHandle,
    outcome: MutationOutcome,
  ) => Promise<void>,
  maxAttempts = 2,
): Promise<MutationOutcome> {
  let outcome: MutationOutcome | null = null;
  let handle: ProviderOperationHandle | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let op: ProviderOperationExecution;
    try {
      // Durable committed attempt/status update BEFORE this physical send.
      op = await beginProviderOperation(beginInput);
    } catch (error) {
      // Ledger unavailable → fail closed. First attempt: nothing sent/recorded.
      // Retry: the prior ambiguous state is already durably RECONCILING (below);
      // never send again after a failed durable update.
      return (
        outcome ?? {
          userErrors: [],
          transportError: toErrorMessage(error),
          ambiguous: false,
        }
      );
    }
    handle = op.handle;

    let variables: Record<string, unknown>;
    try {
      // Parse the stored bytes BEFORE any IO. Corrupt/unreadable stored bytes
      // are a definitive LOCAL error (not a provider ambiguity) — send nothing.
      variables = JSON.parse(op.requestBody) as Record<string, unknown>;
    } catch (error) {
      const message = `corrupt stored request body: ${toErrorMessage(error)}`;
      await finalizeProviderOperationError(op.handle, message);
      return { userErrors: [], transportError: message, ambiguous: false };
    }

    outcome = await send(admin, variables);
    // Definitive rejection or clean success → stop; the terminal finalize below
    // records SUCCESS/ERROR.
    if (!outcome.ambiguous) break;

    // Ambiguous (ANY attempt, INCLUDING the last): durably record RECONCILING
    // NOW via the strict marker. If it fails, stop with no further provider IO.
    // If it succeeds and another attempt remains, the loop re-begins; if none
    // remains, the row is already durably RECONCILING.
    try {
      await markProviderOperationReconciling(
        op.handle,
        outcome.transportError ?? "ambiguous provider outcome",
        { providerRequestId: outcome.providerRequestId },
      );
    } catch {
      return outcome;
    }
  }

  // Terminal finalize only for a NON-ambiguous outcome; an ambiguous outcome is
  // already durably RECONCILING via the strict marker above.
  if (handle && outcome && !outcome.ambiguous) {
    await finalizeOutcome(handle, outcome);
  }
  return (
    outcome ?? {
      userErrors: [],
      transportError: "no attempt made",
      ambiguous: false,
    }
  );
}

type SquareChangeOutcome =
  "success" | "rejected" | "ambiguous" | "ledger_failed";

/** One item's parsed, validated Square verification target, projected from the
 *  STORED immutable VerificationContext (to-do.md P1-1.4). For a Square write the
 *  provider inventory identity (the variation / catalog_object_id) travels in the
 *  VerificationItem.inventoryItemId field and the Square location in .locationId;
 *  `variantLinkId` is the stable link identity used to map targets back to their
 *  local rows (never array position). `base` is the pre-write IN_STOCK the write
 *  moved FROM — the locked watermark for a live ADJUST, or null for a reconcile
 *  PHYSICAL_COUNT (an absolute assert overwrites any prior value, so it has no
 *  not-landed base). `target` is the intended absolute IN_STOCK after the write. */
interface SquareVerificationTarget {
  variantLinkId: string | null;
  squareVariationId: string;
  locationId: string;
  base: number | null;
  target: number;
}

/**
 * Parse and VALIDATE the STORED verification context for a Square inventory
 * write (to-do.md P1-1.4). The context is read from the ledger (op.verification),
 * written once at CREATE and never overwritten on replay — so a redelivery
 * classifies AND commits against the ORIGINAL base/target/identity, never a
 * caller's rebuild from a moved watermark. Returns the per-item targets, or null
 * when the stored context is missing or structurally malformed, in which case
 * the caller FAILS CLOSED (sends nothing): an ambiguous outcome could not be
 * safely resolved, nor a watermark safely committed, without it.
 */
function parseStoredSquareVerification(
  verification: VerificationContext | null,
): SquareVerificationTarget[] | null {
  if (
    !verification ||
    !Array.isArray(verification.items) ||
    verification.items.length === 0
  ) {
    return null;
  }
  const targets: SquareVerificationTarget[] = [];
  for (const item of verification.items as VerificationItem[]) {
    const variantLinkId = item?.variantLinkId ?? null;
    const squareVariationId = item?.inventoryItemId;
    const locationId = item?.locationId;
    const base = item?.base;
    const target = item?.target;
    if (variantLinkId !== null && typeof variantLinkId !== "string")
      return null;
    if (
      typeof squareVariationId !== "string" ||
      squareVariationId.length === 0
    ) {
      return null;
    }
    if (typeof locationId !== "string" || locationId.length === 0) return null;
    if (typeof target !== "number" || !Number.isFinite(target)) return null;
    if (base !== null && (typeof base !== "number" || !Number.isFinite(base))) {
      return null;
    }
    targets.push({
      variantLinkId,
      squareVariationId,
      locationId,
      base,
      target,
    });
  }
  return targets;
}

/** Project stored targets into recent-push echo registrations (to-do.md
 *  P1-1.4). The returning echo of a landed write reflects the STORED target, so
 *  the registration MUST carry that target/base — on a replay these are the
 *  ORIGINAL values, not the caller's live rebuild. Items without a link id can't
 *  be keyed in the registry and are skipped. */
function storedTargetsToEchoEntries(
  targets: SquareVerificationTarget[],
): Array<{
  variantLinkId: string;
  quantity: number;
  changeFromQuantity: number | null;
}> {
  const entries: Array<{
    variantLinkId: string;
    quantity: number;
    changeFromQuantity: number | null;
  }> = [];
  for (const target of targets) {
    if (target.variantLinkId === null) continue;
    entries.push({
      variantLinkId: target.variantLinkId,
      quantity: target.target,
      changeFromQuantity: target.base,
    });
  }
  return entries;
}

/** Map the STORED authoritative targets onto a staged reconcile batch by stable
 *  VariantLink identity (to-do.md P1-1.4) — NEVER array position, which could
 *  silently commit one link's target onto another. Returns the batch with each
 *  entry's quantity replaced by its stored target, or null when the membership
 *  does not match EXACTLY (a missing, extra, duplicate, or link-less target) —
 *  the caller then FAILS CLOSED and commits no watermark. */
function mapStoredTargetsToBatch(
  batch: ShopifyAuthorityStagedEntry[],
  targets: SquareVerificationTarget[],
): ShopifyAuthorityStagedEntry[] | null {
  if (targets.length !== batch.length) return null;
  const targetByLink = new Map<string, number>();
  for (const target of targets) {
    if (target.variantLinkId === null) return null;
    targetByLink.set(target.variantLinkId, target.target);
  }
  if (targetByLink.size !== batch.length) return null; // duplicate link ids
  const committed: ShopifyAuthorityStagedEntry[] = [];
  for (const entry of batch) {
    const storedTarget = targetByLink.get(entry.variantLinkId);
    if (storedTarget === undefined) return null; // batch entry absent from stored
    committed.push({ ...entry, quantity: storedTarget });
  }
  return committed;
}

/** A caller-specific validator/projector for the STORED Square verification
 *  context (to-do.md P1-1.4). It BINDS the loaded context to the exact write the
 *  caller is performing — matching authority, item count, and per-item
 *  link/variation/location IDENTITY — and returns the authoritative targets, or
 *  null to FAIL CLOSED (no echo, no send). Only the base/target QUANTITIES may
 *  differ from the caller's live rebuild, because a replay MUST classify and
 *  commit against the stored values. Runs BEFORE any provider IO. */
type SquareVerificationProjector = (
  stored: VerificationContext | null,
) => SquareVerificationTarget[] | null;

/** Projector for the reverse ADJUST write: requires authority ADJUST, exactly
 *  one item, and that item's link/variation/location to equal THIS event's
 *  target identity. Stored base/target may differ from the caller rebuild. */
function projectReverseAdjustTargets(
  stored: VerificationContext | null,
  expected: {
    variantLinkId: string;
    squareVariationId: string;
    squareLocationId: string;
  },
): SquareVerificationTarget[] | null {
  const parsed = parseStoredSquareVerification(stored);
  if (!parsed || parsed.length !== 1) return null;
  if (stored?.authority !== "ADJUST") return null;
  const item = parsed[0];
  if (item.variantLinkId !== expected.variantLinkId) return null;
  if (item.squareVariationId !== expected.squareVariationId) return null;
  if (item.locationId !== expected.squareLocationId) return null;
  return parsed;
}

/** Projector for the reconcile PHYSICAL_COUNT batch: requires authority
 *  RECONCILE_SET, exactly the batch's item count, unique link ids, and each
 *  stored item to match a live batch entry's variantLinkId + squareVariationId +
 *  location (a bijection). Stored base/target may differ from the caller rebuild. */
function projectReconcileTargets(
  stored: VerificationContext | null,
  batch: ShopifyAuthorityStagedEntry[],
  squareLocationId: string,
): SquareVerificationTarget[] | null {
  const parsed = parseStoredSquareVerification(stored);
  if (!parsed || parsed.length !== batch.length) return null;
  if (stored?.authority !== "RECONCILE_SET") return null;
  const batchByLink = new Map<string, ShopifyAuthorityStagedEntry>();
  for (const entry of batch) batchByLink.set(entry.variantLinkId, entry);
  if (batchByLink.size !== batch.length) return null; // duplicate link ids in batch
  const seen = new Set<string>();
  for (const item of parsed) {
    if (item.variantLinkId === null || seen.has(item.variantLinkId))
      return null;
    seen.add(item.variantLinkId);
    const entry = batchByLink.get(item.variantLinkId);
    if (!entry) return null; // stored link not in the batch
    if (item.squareVariationId !== entry.squareVariationId) return null;
    if (item.locationId !== squareLocationId) return null;
  }
  return parsed;
}

/**
 * Begin, send, and finalize one ledgered Square inventory batch-create write
 * (to-do.md P1-1.2 + P1-1.4). Records durable intent (a committed attempt)
 * BEFORE the send, then sends the STORED body/key — the ORIGINAL bytes on a
 * redelivery (e.g. the reverse path's occurred_at), which reusing the
 * idempotency key requires. The caller supplies the immutable verification
 * context via beginInput.verification; this function reads it back from the
 * ledger (op.verification, the STORED original) and hands it to the caller's
 * `hooks.project` validator/projector, which BINDS it to the exact write being
 * performed (authority, item count, per-item link/variation/location identity)
 * and returns the authoritative targets — or fails closed. On a fail-closed
 * projection this FINALIZES ERROR and sends NOTHING (no echo, no provider IO):
 * a stored context that does not describe this write cannot safely classify an
 * ambiguous outcome nor commit a watermark. Only the base/target QUANTITIES may
 * differ from the caller rebuild, since a replay MUST use the stored values.
 *
 * The STORED targets are returned so the caller commits its watermark/log
 * against the ORIGINAL target/base (never this delivery's rebuild), and are
 * passed to `hooks.onBeforeSend` — invoked AFTER the durable begin and a
 * successful projection but BEFORE any provider IO — so the caller registers the
 * returning-echo expectation from those same authoritative values.
 *
 * Classifies the send outcome truthfully (to-do.md P1-1.4):
 *  - a clean 2xx response is the ONLY SUCCESS;
 *  - a DEFINITIVE, documented non-reuse rejection (an auth / invalid-request
 *    4xx, or no Square connection) is an ERROR — nothing landed;
 *  - every AMBIGUOUS outcome — an idempotency-key reuse, a 5xx / API_ERROR, a
 *    thrown network/timeout/parse, or an unknown/undocumented code — is
 *    checkpointed RECONCILING and then RESOLVED by reading Square's OWN current
 *    counts (never by resending or minting a fresh key): the read proving the
 *    STORED target → VERIFIED (treated as a landed success); the read proving
 *    the STORED base → ERROR (rejected); a mismatch or a failed read stays
 *    RECONCILING (ambiguous), left for P1-1.5 terminal replay.
 *
 * Returns what happened plus the STORED `targets` (empty only when nothing was
 * sent: a failed begin or a fail-closed projection). If the durable begin fails,
 * nothing is sent.
 */
async function runLedgeredSquareInventoryChange(
  beginInput: RecordIntentInput,
  hooks: {
    project: SquareVerificationProjector;
    onBeforeSend: (targets: SquareVerificationTarget[]) => void;
  },
): Promise<{
  result: SquareChangeOutcome;
  message?: string;
  targets: SquareVerificationTarget[];
  /** True ONLY for a success RESUMED from an already-terminal ledger row: this
   *  delivery sent nothing and registered no echo, so the stored targets describe
   *  a write that landed at some EARLIER time. A caller committing a watermark
   *  from a resume must therefore re-check that its base is still current — see
   *  the guard in applyShopifyLevelToSquare. A fresh (sent-this-delivery) success
   *  is `false`: it registered an echo, so the recent-push machinery still
   *  reconciles it. */
  resumed: boolean;
}> {
  let begin: ResumableProviderOperationBegin;
  try {
    // Durable committed attempt BEFORE the send — but terminal-aware (to-do.md
    // P1-1.5): a crash BETWEEN a confirmed provider success and the local
    // watermark commit leaves an already-terminal ledger row, and this begin
    // resolves it FROM THE LEDGER with NO re-send. Failure → nothing is sent.
    begin = await beginResumableProviderOperation(beginInput);
  } catch (error) {
    return {
      result: "ledger_failed",
      message: toErrorMessage(error),
      targets: [],
      resumed: false,
    };
  }

  // Crash-after-outcome redelivery: the write already resolved on a prior
  // delivery; only the local commit was interrupted. Resume from the STORED
  // terminal state WITHOUT re-sending — re-issuing an ADJUSTMENT delta would
  // double-apply once Square's own idempotency-key retention has lapsed, which is
  // exactly what completing the commit from the durable ledger avoids.
  if (begin.kind === "TERMINAL") {
    const resumeTargets = hooks.project(begin.verification);
    if (begin.status === "SUCCESS" || begin.status === "VERIFIED") {
      if (!resumeTargets) {
        // The stored context no longer describes this write — cannot safely
        // commit a watermark. Leave the durable row untouched for a P1-1.5
        // reconciliation; report ambiguous so the caller advances nothing.
        return {
          result: "ambiguous",
          message:
            "terminal ledger row's stored verification did not match this write; not committing",
          targets: [],
          resumed: false,
        };
      }
      // A landed write (clean SUCCESS or read-proven VERIFIED): the caller
      // advances its watermark to the STORED target exactly as on a fresh
      // success, but no provider IO and no echo registration happened here.
      return { result: "success", targets: resumeTargets, resumed: true };
    }
    // ERROR / INCONSISTENT / SUPERSEDED — nothing landed (or a fail-closed
    // record): no watermark, no re-send.
    return {
      result: "rejected",
      message: `provider operation already terminal (${begin.status})`,
      targets: resumeTargets ?? [],
      resumed: false,
    };
  }

  const op = begin.execution;

  // Bind the STORED verification to THIS write BEFORE any echo registration or
  // provider IO (begin is DB IO, not provider IO). The context is loaded from
  // the ledger, never the caller's live rebuild, so a replay classifies AND
  // commits against the ORIGINAL base/target — but its IDENTITY (authority,
  // count, link/variation/location) must still match this exact write. A missing,
  // malformed, or mismatched context FAILS CLOSED: send nothing, register no
  // echo, and record a definitive non-landing.
  const targets = hooks.project(op.verification);
  if (!targets) {
    const message =
      "stored Square verification context did not match this write; refusing to send";
    await finalizeProviderOperationError(op.handle, message);
    return { result: "rejected", message, targets: [], resumed: false };
  }

  // Register the returning-echo expectation from the AUTHORITATIVE stored
  // targets, after the durable begin and a successful projection but BEFORE any
  // provider IO (the echo can beat the HTTP response). On a replay this is the
  // ORIGINAL target/base — the echo the STORED body actually produces — never
  // this delivery's rebuild.
  hooks.onBeforeSend(targets);

  try {
    // Send the STORED body verbatim (a Square body is a raw string; on a
    // redelivery this is the ORIGINAL occurred_at, not a rebuild).
    await squareFetch(beginInput.shop, "/v2/inventory/changes/batch-create", {
      method: "POST",
      body: op.requestBody,
    });
    await finalizeProviderOperationSuccess(op.handle);
    return { result: "success", targets, resumed: false };
  } catch (error) {
    const message = toErrorMessage(error);

    if (classifySquareSendError(error) === "definitive") {
      // A documented, non-reuse rejection (auth / invalid request, or no
      // connection): the write was refused outright — nothing landed.
      await finalizeProviderOperationError(op.handle, message);
      return { result: "rejected", message, targets, resumed: false };
    }

    // AMBIGUOUS: an idempotency-key reuse, a 5xx / API_ERROR, a thrown
    // transport/timeout/parse, or an unknown code — the write MAY have landed.
    // Checkpoint RECONCILING strictly BEFORE any verification; if it can't be
    // recorded, leave the row PENDING and report ambiguous WITHOUT a read
    // (VERIFIED can only follow a recorded RECONCILING, and no further provider
    // IO should happen when the ambiguous state itself couldn't be persisted).
    try {
      await markProviderOperationReconciling(op.handle, message);
    } catch {
      return { result: "ambiguous", message, targets, resumed: false };
    }

    // Resolve against Square's OWN current counts — never a resend, never a
    // fresh delta key. base/target come from the STORED verification context.
    const landed = await verifySquareInventoryLanded(beginInput.shop, targets);
    if (landed === "landed") {
      // A durable read proved the STORED target is present: VERIFIED (a
      // read-proven landing, distinct from a clean SUCCESS). The caller
      // advances its watermark to the STORED target exactly as on success.
      try {
        await finalizeProviderOperationVerified(op.handle, {
          outcome: "SQUARE_VERIFIED_LANDED",
        });
        return { result: "success", targets, resumed: false };
      } catch {
        // Lost the RECONCILING→VERIFIED race (a concurrent worker finalized the
        // row): do NOT advance; the durable winner stands and the caller keeps
        // the ambiguous (echo-retaining) posture.
        return { result: "ambiguous", message, targets, resumed: false };
      }
    }
    if (landed === "not_landed") {
      // A durable read proved the STORED untouched base: the write was rejected
      // — nothing landed.
      await finalizeProviderOperationError(op.handle, message);
      return { result: "rejected", message, targets, resumed: false };
    }
    // Mismatch (neither base nor target) or a failed read: genuinely unknown.
    // Stay RECONCILING for the P1-1.5 terminal-replay reconciliation.
    return { result: "ambiguous", message, targets, resumed: false };
  }
}

/** Terminal finalize for a NON-ambiguous Shopify mutation outcome (the runner
 *  records ambiguity as RECONCILING via the strict marker, so it never reaches
 *  here): a definitive transport rejection (non-2xx / top-level errors) or
 *  userErrors (nothing landed) → ERROR; a clean response → SUCCESS. Shared by
 *  set-quantities and inventoryItemUpdate(tracked). */
async function finalizeShopifyMutationOutcome(
  handle: ProviderOperationHandle,
  outcome: MutationOutcome,
): Promise<void> {
  if (outcome.transportError) {
    await finalizeProviderOperationError(handle, outcome.transportError, {
      providerRequestId: outcome.providerRequestId,
    });
  } else if (outcome.userErrors.length > 0) {
    await finalizeProviderOperationError(
      handle,
      describeUserErrors(outcome.userErrors),
      { providerRequestId: outcome.providerRequestId },
    );
  } else {
    await finalizeProviderOperationSuccess(handle, {
      providerRequestId: outcome.providerRequestId,
    });
  }
}

/**
 * Deterministic, collision-safe @idempotent root key for one SET batch. The
 * @idempotent framework needs a key that is STABLE across a webhook redelivery of
 * the same logical write — so a terminal ledger row replays instead of the batch
 * being re-sent — yet DISTINCT for any different write (a different subset,
 * different quantities, or a different triggering event). Minting a fresh random
 * UUID per call (the pre-B2b behaviour) defeated the first property: a redelivered
 * delivery got a brand-new key and re-sent, so a crash-after-success replayed as a
 * fresh attempt instead of returning the stored terminal result. This hashes the
 * STABLE logical intent instead:
 *   - provider / direction / operation / shop — the fixed identity of the write;
 *   - sourceEventId — the triggering webhook delivery id (or reconcile runId), so
 *     two DISTINCT events never collapse onto one key even if their bodies match,
 *     while the SAME delivery redelivered reuses it;
 *   - locationId + the exact ORDERED (variantLinkId, inventoryItemId, quantity,
 *     changeFromQuantity) tuples — so any different body/subset (including the
 *     CAS-stale pruned remainder, a strictly smaller subset) hashes to a different
 *     key and can never reuse this one.
 * variantLinkId is in every tuple ON PURPOSE: a batch's ProviderOperation.
 * variantLinkId is null (the row spans many links) and begin does NOT compare the
 * stored verification or request hash, so this key is the ONLY thing keeping two
 * batches that differ only by link identity from colliding onto one ledger row.
 * The CAS base (changeFromQuantity) is likewise part of each tuple, so even a
 * coincidentally-identical later absolute write is keyed apart by its distinct
 * compare-from base. Collision-safety rests on a SHA-256 over an injective JSON
 * serialization; the readable prefix just makes ledger rows greppable.
 */
function deriveInventorySetKey(
  entries: StagedInventoryEntry[],
  locationGid: string,
  ledger: OutboundLedgerContext,
): string {
  const canonicalIntent = JSON.stringify({
    provider: "SHOPIFY",
    direction: ledger.direction,
    operation: "inventorySetQuantities",
    shop: ledger.shop,
    sourceEventId: ledger.sourceEventId ?? null,
    locationId: locationGid,
    quantities: entries.map((entry) => [
      entry.variantLinkId,
      entry.inventoryItemId,
      entry.quantity,
      entry.changeFromQuantity,
    ]),
  });
  return `shopify-inv-set:${hashRequestBody(canonicalIntent)}`;
}

/** A short, human-readable reason for a non-committing inventory resolution —
 *  SET, ADJUST, or RECONCILE all resolve to the same IdempotentInventoryResolution
 *  — for the SyncEvent error log. Never influences control flow. The runner types
 *  userErrors as code-only; the adapter passes Shopify's verbatim payload, so the
 *  widening cast to read field/message is safe. */
function describeInventoryResolution(
  resolution: IdempotentInventoryResolution,
): string {
  switch (resolution.kind) {
    case "CAS_STALE":
      return describeUserErrors(
        resolution.userErrors as InventorySetQuantitiesUserError[],
      );
    case "DEFINITIVE_ERROR":
    case "INCONSISTENT":
      return resolution.userErrors.length > 0
        ? describeUserErrors(
            resolution.userErrors as InventorySetQuantitiesUserError[],
          )
        : resolution.reason;
    case "RECONCILING":
      return `inventory mutation unresolved: ${resolution.reason}`;
    default:
      return resolution.kind;
  }
}

/**
 * Whether a non-committing inventory outcome (SET, ADJUST, or RECONCILE — they
 * share one IdempotentInventoryResolution) MAY have landed at Shopify. RECONCILING
 * is the only ambiguous outcome — the mutation was sent and its result is genuinely
 * unknown, so the write may have applied and Shopify may still fire its
 * inventory_levels/update echo. In that case the recent-push registration MUST be
 * kept (it TTL-expires on its own): unregistering it would let the landed write's
 * echo be re-applied to Square as a phantom reverse delta. Every other
 * non-committing outcome (DEFINITIVE_ERROR / INCONSISTENT, and the atomic
 * CAS_STALE rejection) definitively did NOT land, so its echo is safe — and
 * correct — to unregister.
 */
function outcomeMayHaveLanded(
  resolution: IdempotentInventoryResolution,
): boolean {
  return resolution.kind === "RECONCILING";
}

/**
 * Run one SET batch through the durable @idempotent runner (to-do.md P1-1.3,
 * checkpoint B2b-2). Builds the immutable per-item verification context (link id,
 * inventory item, location, CAS base, absolute target) and the stored {key,input}
 * body, then injects the standalone Shopify adapter's send/verify/replaceBodyKey
 * ports. The runner owns all begin/transition/verify/successor durability; this
 * function is pure wiring and returns the typed resolution the caller acts on. The
 * @idempotent key is deterministic (see deriveInventorySetKey) so an identical
 * redelivery replays a terminal row instead of re-sending, while a CAS-stale
 * remainder retry — a different subset — gets its own key.
 */
async function executeInventorySetQuantities(
  admin: AdminGraphqlClient,
  entries: StagedInventoryEntry[],
  locationGid: string,
  ledger: OutboundLedgerContext,
): Promise<IdempotentInventoryResolution> {
  const key = deriveInventorySetKey(entries, locationGid, ledger);
  const input: SetQuantitiesInput = {
    name: "available",
    reason: "correction",
    quantities: entries.map((entry) => ({
      inventoryItemId: entry.inventoryItemId,
      locationId: locationGid,
      quantity: entry.quantity,
      changeFromQuantity: entry.changeFromQuantity,
    })),
  };
  const verification: VerificationContext = {
    // RECONCILE stages a non-CAS assert (base null); the live push is a CAS SET.
    authority: ledger.direction === "RECONCILE" ? "RECONCILE_SET" : "SET",
    items: entries.map((entry) => ({
      variantLinkId: entry.variantLinkId,
      inventoryItemId: entry.inventoryItemId,
      locationId: locationGid,
      base: entry.changeFromQuantity,
      target: entry.quantity,
    })),
  };
  const adapter = createShopifyInventoryAdapter(
    admin,
    "inventorySetQuantities",
  );

  return runIdempotentInventoryMutation(
    {
      provider: "SHOPIFY",
      direction: ledger.direction,
      operation: "inventorySetQuantities",
      idempotencyKey: key,
      sourceEventId: ledger.sourceEventId,
      shop: ledger.shop,
      // A batch spans many links; per-entry inventory-item ids are in the body
      // and per-item link ids live in the verification context.
      variantLinkId: entries.length === 1 ? entries[0].variantLinkId : null,
      requestBody: JSON.stringify({ key, input }),
      verification,
    },
    {
      send: adapter.send,
      verify: adapter.verify,
      replaceBodyKey: adapter.replaceBodyKey,
      // Real timer in production; the only sleeping path is the bounded
      // IDEMPOTENCY_CONCURRENT_REQUEST backoff, exercised with a fake sleeper in
      // the runner's own unit tests.
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
  );
}

const INVENTORY_LEVEL_QUERY = `#graphql
  query QuadruInventoryLevel($id: ID!, $locationId: ID!) {
    inventoryItem(id: $id) {
      inventoryLevel(locationId: $locationId) {
        quantities(names: ["available"]) {
          name
          quantity
        }
      }
    }
  }
`;

interface InventoryLevelResponseBody {
  data?: {
    inventoryItem?: {
      inventoryLevel?: {
        quantities?: Array<{ name?: string | null; quantity?: number | null }>;
      } | null;
    } | null;
  };
}

/** Reads Shopify's actual current available quantity for one inventory item
 *  at the mapped location — used only to resolve a CAS conflict, never on the
 *  happy path. Returns null when Shopify couldn't answer; callers leave the
 *  watermark alone in that case so the entry self-heals on the next event.
 *
 *  Runs through the shared throttle policy (to-do.md P2-9.3), which matters
 *  here more than almost anywhere else: this fires in a burst right after a
 *  batch write, exactly when the leaky bucket is emptiest, and a top-level
 *  THROTTLED over an HTTP 200 used to read as "Shopify couldn't answer" and
 *  strand the watermark. A read is READ-idempotent, so the policy is free to
 *  reschedule from extensions.cost.throttleStatus and resend.
 *
 *  The two failure shapes stay exactly as they were, because the caller treats
 *  them differently: a RECEIVED non-2xx returns null and leaves the watermark
 *  alone, while a call that produced nothing this can read (no response at all,
 *  or a body that would not parse) THROWS, so the caller logs the ERROR
 *  SyncEvent that makes the failure visible instead of silently skipping the
 *  entry. That split is deliberate and predates the policy: the old code was
 *  `if (!response.ok) return null` followed by a bare `await response.json()`,
 *  and the json() call is what turned an unparseable body into a throw. */
async function readActualAvailable(
  admin: AdminGraphqlClient,
  inventoryItemId: string,
  locationGid: string,
): Promise<number | null> {
  const { result, last } = await runShopifyGraphql({
    admin,
    query: INVENTORY_LEVEL_QUERY,
    variables: { id: inventoryItemId, locationId: locationGid },
    operation: "inventoryLevel",
    idempotency: "READ",
  });
  if (!last) {
    throw new Error(
      `Shopify inventory level lookup failed (${shopifyCallFailureMessage(result)})`,
    );
  }
  if (!last.ok) return null;
  // NOT folded into the line above. A non-2xx is Shopify declining to answer,
  // which the caller absorbs by leaving the watermark where it is; an
  // unparseable 200 is a response nobody can reason about, and collapsing it to
  // null would make resolveStaleEntries return with no SyncEvent at all, so a
  // CAS conflict left the entry unresolved with zero telemetry. Throwing routes
  // it into that function's catch, which logs the ERROR event.
  if (last.parseError) {
    throw new Error(
      `Shopify inventory level lookup returned an unparseable body (${last.parseError})`,
    );
  }

  const json = (last.json ?? {}) as InventoryLevelResponseBody;
  const quantities = json.data?.inventoryItem?.inventoryLevel?.quantities ?? [];
  const available = quantities.find((entry) => entry.name === "available");
  return available?.quantity ?? null;
}

async function commitPushSuccess(
  db: SyncDb,
  shop: string,
  entries: StagedInventoryEntry[],
  direction: "SQUARE_TO_SHOPIFY" | "RECONCILE",
  reconcileBaselineAt?: Date,
  // Set by a caller that ALREADY holds every entry's link lock (the
  // Shopify-authoritative reconcile, which must span snapshot → provider write
  // → commit). withLinkLock is non-reentrant — a nested acquisition of the same
  // id waits on a tail that only settles when the outer holder returns — so
  // wrapping here would self-deadlock. Every other caller leaves this false and
  // still takes the per-entry lock.
  linkLocksHeld = false,
): Promise<void> {
  const now = new Date();
  await Promise.all(
    entries.map((entry) => {
      const commit = async () => {
        // The push path advances a watermark only if it still equals the
        // value the entry was staged against: between our Shopify write
        // succeeding and this update, the reverse path can commit a NEWER
        // watermark from a web sale, and stomping it with our staged value
        // would reopen the gap the CAS machinery then has to re-close.
        // Reconciliation asserts truth and overwrites unconditionally.
        if (direction === "RECONCILE") {
          await db.variantLink.update({
            where: { id: entry.variantLinkId },
            data: {
              lastSyncedQty: entry.quantity,
              lastSyncedAt: now,
              // Reconciliation asserts a baseline: an in-flight event
              // computed BEFORE the baseline read is superseded by it, and
              // replaying one against the fresh watermark would mint a
              // phantom delta. Stamping BOTH ordering guards forward to the
              // baseline time drops exactly those — both, not just the
              // asserted side's, because an authority flip re-enables
              // through this same path and the other source's guard may
              // still be NULL (never maintained under the old mode). The
              // stamp compares our clock against the platforms' event
              // clocks; skew can only delay a genuinely-newer event until
              // the next absolute payload arrives, never lose a movement
              // permanently.
              ...(reconcileBaselineAt
                ? {
                    lastLevelEventAt: reconcileBaselineAt,
                    lastCountEventAt: reconcileBaselineAt,
                  }
                : {}),
            },
          });
        } else {
          await db.variantLink.updateMany({
            where: {
              id: entry.variantLinkId,
              lastSyncedQty: entry.changeFromQuantity,
            },
            data: { lastSyncedQty: entry.quantity, lastSyncedAt: now },
          });
        }
      };
      return linkLocksHeld
        ? commit()
        : withLinkLock(entry.variantLinkId, commit);
    }),
  );
  // One row per batch, not per variant — Reviewer note in the Phase C plan:
  // keep sync activity volume low. `delta` doubles as "how many variants" for
  // this batch; there's no per-variant detail to show for a bulk success.
  await logSyncEvent(db, {
    shop,
    direction,
    status: "SUCCESS",
    delta: entries.length,
  });
}

async function resolveStaleEntries(
  shop: string,
  admin: AdminGraphqlClient,
  locationGid: string,
  stale: StagedInventoryEntry[],
): Promise<void> {
  // Independent reads against distinct inventory items — fan out instead of
  // serializing N Shopify round trips ahead of the remainder's retry.
  await Promise.all(
    stale.map(async (entry) => {
      let actual: number | null;
      try {
        actual = await readActualAvailable(
          admin,
          entry.inventoryItemId,
          locationGid,
        );
      } catch (error) {
        await logSyncEvent(prisma, {
          shop,
          direction: "SQUARE_TO_SHOPIFY",
          status: "ERROR",
          variantLinkId: entry.variantLinkId,
          inventoryItemId: entry.inventoryItemId,
          error: toErrorMessage(error),
        });
        return;
      }
      // Shopify couldn't answer — leave the watermark alone; the next push
      // or reconciliation will retry with a fresh compare-from value.
      if (actual === null) return;

      await withLinkLock(entry.variantLinkId, () =>
        // Guarded like commitPushSuccess: if the reverse path advanced the
        // watermark after this entry was staged (a web sale won the race the
        // CAS just detected), adopting the possibly-older read here would
        // rewind it and replay that sale's delta into Square.
        prisma.variantLink.updateMany({
          where: {
            id: entry.variantLinkId,
            lastSyncedQty: entry.changeFromQuantity,
          },
          data: { lastSyncedQty: actual, lastSyncedAt: new Date() },
        }),
      );
      await logSyncEvent(prisma, {
        shop,
        direction: "SQUARE_TO_SHOPIFY",
        status: "CONFLICT",
        variantLinkId: entry.variantLinkId,
        inventoryItemId: entry.inventoryItemId,
        fromQty: entry.changeFromQuantity,
        toQty: actual,
      });
    }),
  );
}

async function pushBatch(
  shop: string,
  admin: AdminGraphqlClient,
  entries: StagedInventoryEntry[],
  locationGid: string,
  sourceEventId: string | null,
): Promise<void> {
  const ledger: OutboundLedgerContext = {
    shop,
    direction: "SQUARE_TO_SHOPIFY",
    sourceEventId,
  };
  // Registered BEFORE the mutation is sent: Shopify's echo webhook for this write
  // can arrive before the HTTP response does. A DEFINITELY non-landed outcome
  // (definitive error / inconsistent / CAS-stale) unregisters below; an AMBIGUOUS
  // RECONCILING outcome KEEPS the registration (the write may have landed, so its
  // echo must be absorbed, never replayed into Square) and lets it TTL-expire.
  registerRecentPush("SHOPIFY", entries);
  const result = await executeInventorySetQuantities(
    admin,
    entries,
    locationGid,
    ledger,
  );

  // ONLY a committed success — a clean mutation (MUTATION_SUCCESS) or a durable
  // verify that the intended target is already present (VERIFIED_TARGET) — may
  // advance the watermark.
  if (result.authorizesWatermark) {
    await commitPushSuccess(prisma, shop, entries, "SQUARE_TO_SHOPIFY");
    return;
  }

  if (result.kind === "CAS_STALE") {
    // The atomic mutation landed NOTHING under its CAS preconditions. Preserve
    // the split/resolve/retry: adopt Shopify's actual value for the stale
    // entries (a guarded watermark adopt, no stock write of their own) and retry
    // the remainder ONCE under its own deterministic key. The runner types
    // userErrors code-only; the adapter forwards Shopify's verbatim payload, so
    // reading `field` for the split is safe.
    const userErrors = result.userErrors as InventorySetQuantitiesUserError[];
    const { stale, remaining } = splitStaleEntries(entries, userErrors);
    unregisterRecentPush("SHOPIFY", entries);

    if (stale.length === 0) {
      // CAS_STALE with no locatable stale index (e.g. a terminal replay that no
      // longer re-surfaces the original userErrors): nothing landed, no
      // watermark — log closed and stop.
      await logSyncEvent(prisma, {
        shop,
        direction: "SQUARE_TO_SHOPIFY",
        status: "ERROR",
        delta: entries.length,
        error: describeInventoryResolution(result),
      });
      return;
    }

    await resolveStaleEntries(shop, admin, locationGid, stale);
    if (remaining.length === 0) return;

    registerRecentPush("SHOPIFY", remaining);
    const retry = await executeInventorySetQuantities(
      admin,
      remaining,
      locationGid,
      ledger,
    );
    if (retry.authorizesWatermark) {
      await commitPushSuccess(prisma, shop, remaining, "SQUARE_TO_SHOPIFY");
      return;
    }
    // Same echo rule as the initial push: keep the remainder's registration on a
    // RECONCILING (may-have-landed) retry, unregister a definite non-landed one.
    if (!outcomeMayHaveLanded(retry)) {
      unregisterRecentPush("SHOPIFY", remaining);
    }
    await logSyncEvent(prisma, {
      shop,
      direction: "SQUARE_TO_SHOPIFY",
      status: "ERROR",
      delta: remaining.length,
      error: describeInventoryResolution(retry),
    });
    return;
  }

  // DEFINITIVE_ERROR | INCONSISTENT | RECONCILING: nothing may advance a
  // watermark. A RECONCILING SET may still have landed, so its echo registration
  // is KEPT until it TTL-expires — unregistering would make the landed write's echo
  // replay into Square as a reverse delta. A definite non-landed outcome
  // unregisters so a later same-value webhook is a real, writeable change.
  if (!outcomeMayHaveLanded(result)) {
    unregisterRecentPush("SHOPIFY", entries);
  }
  await logSyncEvent(prisma, {
    shop,
    direction: "SQUARE_TO_SHOPIFY",
    status: "ERROR",
    delta: entries.length,
    error: describeInventoryResolution(result),
  });
}

/**
 * The Shopify write-permission gate for the Square -> Shopify direction
 * (to-do.md P1-3.3). Returns true when the caller must stop.
 *
 * Shared by both consumers of a Square count event because both WRITE Shopify
 * (an absolute CAS push under SQUARE authority, a per-link delta under
 * SHOPIFY), so both need write_inventory regardless of which side is
 * authoritative.
 *
 * CALL IT AFTER THE RELEVANCE FILTER, never before. One merchant's count
 * events fan out to every connected shop, and most of those shops map a
 * different Square location: gating at the top of the router would write one
 * ERROR SyncEvent per webhook DELIVERY for every un-granted shop, including
 * the ones that would have pushed nothing at all. The row has to mean "this
 * shop had counts to push and was not allowed to", or Sync activity turns into
 * noise the merchant cannot act on.
 *
 * Failing loudly rather than silently is still the point: an inventory sync
 * that quietly stops syncing is indistinguishable from one with nothing to do,
 * and the merchant would find out weeks later as drift.
 */
async function refuseSquareToShopifyWithoutGrant(
  shop: string,
  config: SyncConfig,
): Promise<boolean> {
  if (config.canWriteShopifyInventory) return false;
  await logSyncEvent(prisma, {
    shop,
    direction: "SQUARE_TO_SHOPIFY",
    status: "ERROR",
    error:
      "Shopify inventory write permission is not granted. Open Quadru from the Shopify admin and approve the updated permissions.",
  });
  return true;
}

/** IO entry point for the Square inventory.count.updated webhook. Cheap to
 *  call unconditionally — the config gate short-circuits before any Prisma
 *  or Shopify call when sync is off for this shop. */
export async function pushSquareCountsToShopify(
  shop: string,
  counts: InventoryCountPayload[],
  sourceEventId: string | null = null,
): Promise<void> {
  const config = await getSyncConfig(shop);
  // Self-gated on authority as well as the router: an absolute CAS push is
  // the SQUARE-authoritative consumer of count events; under SHOPIFY
  // authority these same events are deltas (applySquareCountsToShopify).
  if (!config.enabled || config.authority !== "SQUARE") return;

  // Filter to the mapped location's IN_STOCK entries BEFORE touching the DB:
  // one merchant's count events fan out to every connected shop, most of
  // which map a different Square location, and those invocations should cost
  // nothing beyond the cached config read.
  const relevant = counts.filter(
    (count) =>
      count.state === "IN_STOCK" &&
      count.location_id === config.squareLocationId &&
      count.catalog_object_id,
  );
  if (relevant.length === 0) return;
  if (await refuseSquareToShopifyWithoutGrant(shop, config)) return;

  const variationIds = [
    ...new Set(relevant.map((count) => count.catalog_object_id as string)),
  ];

  const [linkRows, precisionByVariationId] = await Promise.all([
    prisma.variantLink.findMany({
      // Only ACTIVE links are live identity facts: a link the lifecycle
      // tombstoned (deleted counterpart or merchant-severed pair) must never
      // drive an inventory write.
      where: {
        shop,
        status: "ACTIVE",
        squareVariationId: { in: variationIds },
      },
      select: {
        id: true,
        squareVariationId: true,
        inventoryItemId: true,
        lastSyncedQty: true,
      },
    }),
    // The unit's precision is the half of the fractional guard a count alone
    // can't see; without it this path would keep syncing a variation the
    // reconcile preview already classifies unsupported.
    loadMeasurementPrecision(shop, variationIds),
  ]);
  const links: VariantLinkForPush[] = linkRows.map((link) => ({
    ...link,
    measurementPrecision:
      precisionByVariationId.get(link.squareVariationId) ?? null,
  }));

  // Links created while sync was already on (export, confirm, auto-link)
  // have no InventoryItem id until something backfills them. Heal detached
  // so the next reconcile preview covers them — the planner keeps them
  // inert until a reviewed baseline stamps their watermark either way.
  if (links.some((link) => !link.inventoryItemId)) {
    void (async () => {
      const { admin } = await unauthenticated.admin(shop);
      await backfillInventoryItemIds(admin, shop);
    })().catch((error) => {
      console.error(`Failed to backfill inventory item ids for ${shop}`, error);
    });
  }

  const staged = planSquareToShopifyPush(relevant, config, links);

  // Surface fractional Square counts the planner refused to round into Shopify
  // (to-do.md P1-5.2). The planner drops them silently for correctness; this
  // records ONE CONFLICT event per invocation so the truncation is observable
  // rather than an invisible no-op, mirroring the reconcile's fractional
  // CONFLICT. Only baselined links count — an unbaselined link is inert anyway.
  const linkByVariationId = new Map(
    links.map((link) => [link.squareVariationId, link] as const),
  );
  const fractionalSkips = new Set<string>();
  for (const count of relevant) {
    const link = linkByVariationId.get(count.catalog_object_id as string);
    if (!link || !link.inventoryItemId || link.lastSyncedQty === null) continue;
    const parsed = Number(count.quantity ?? "0");
    if (!Number.isFinite(parsed)) continue;
    // Same classification the planner used, so the CONFLICT count matches what
    // was actually refused — including precision-only rejections.
    if (
      classifyFractionalSupport({
        squareQty: parsed,
        measurementPrecision: link.measurementPrecision,
      }) === UNSUPPORTED_FRACTIONAL_INVENTORY
    ) {
      fractionalSkips.add(link.id);
    }
  }
  if (fractionalSkips.size > 0) {
    await logSyncEvent(prisma, {
      shop,
      direction: "SQUARE_TO_SHOPIFY",
      status: "CONFLICT",
      delta: fractionalSkips.size,
      error: fractionalSkipMessage(fractionalSkips.size),
    });
  }

  if (staged.length === 0) return;

  let admin: AdminGraphqlClient;
  try {
    ({ admin } = await unauthenticated.admin(shop));
  } catch (error) {
    // Uninstalled, or no offline session yet — nothing we can do this event;
    // the next event (or a manual reconciliation once reinstalled) retries.
    await logSyncEvent(prisma, {
      shop,
      direction: "SQUARE_TO_SHOPIFY",
      status: "ERROR",
      delta: staged.length,
      error: toErrorMessage(error),
    });
    return;
  }

  const locationGid = config.shopifyLocationGid as string; // non-null: config.enabled guarantees it
  for (const batch of chunk(staged, INVENTORY_BATCH_SIZE)) {
    await pushBatch(shop, admin, batch, locationGid, sourceEventId);
  }
}

// -----------------------------------------------------------------------
// Shopify -> Square reverse adjustment (inventory_levels/update -> Square
// /v2/inventory/changes/batch-create)
// -----------------------------------------------------------------------

export interface ShopifyLevelPlanPayload {
  available: number;
  locationGid: string;
}

interface ShopifyToSquareAdjustment {
  delta: number;
  fromState: "IN_STOCK" | "NONE";
  toState: "SOLD" | "IN_STOCK";
  quantity: string;
}

// null: echo (delta 0), the wrong location, or a link with no watermark —
// nothing to do. A null watermark means the link was never covered by a
// reviewed baseline: fabricating a delta from an unknown base could
// double-count, and silently adopting a base would let the NEXT event
// write stock the merchant never reviewed (under SQUARE authority the
// adopted base even arms an absolute CAS write). Unbaselined links stay
// inert until a reviewed reconcile stamps their watermark.
export type ShopifyToSquareAdjustmentResult = ShopifyToSquareAdjustment | null;

/** Pure: decides what (if anything) to write to Square for one Shopify
 *  inventory_levels/update payload, already resolved to an availability
 *  number and a location GID. */
export function planShopifyToSquareAdjustment(
  payload: ShopifyLevelPlanPayload,
  config: Pick<SyncConfig, "shopifyLocationGid">,
  link: { lastSyncedQty: number | null; measurementPrecision: number | null },
): ShopifyToSquareAdjustmentResult {
  if (payload.locationGid !== config.shopifyLocationGid) return null;
  // A Shopify integer cannot be used as a delta against a Square variation
  // whose unit permits fractional quantities. The watermark might have been
  // established before the merchant changed the Square unit, so this guard is
  // required even for already-baselined links.
  if (
    classifyFractionalSupport({
      squareQty: null,
      measurementPrecision: link.measurementPrecision,
    }) === UNSUPPORTED_FRACTIONAL_INVENTORY
  ) {
    return null;
  }
  if (link.lastSyncedQty === null) return null;
  if (payload.available === link.lastSyncedQty) return null;

  const delta = payload.available - link.lastSyncedQty;
  const fromState: "IN_STOCK" | "NONE" = delta < 0 ? "IN_STOCK" : "NONE";
  const toState: "SOLD" | "IN_STOCK" = delta < 0 ? "SOLD" : "IN_STOCK";
  return { delta, fromState, toState, quantity: String(Math.abs(delta)) };
}

interface SquareErrorEntry {
  category?: string;
  code?: string;
  detail?: string;
}

// squareFetch throws SquareApiError with `.errors` set to the parsed response
// body, typically `{ errors: [{ category, code, detail }] }` — not a bare
// array. Handle both shapes defensively.
function squareErrorEntries(errors: unknown): SquareErrorEntry[] {
  if (Array.isArray(errors)) return errors as SquareErrorEntry[];
  if (
    errors &&
    typeof errors === "object" &&
    Array.isArray((errors as { errors?: unknown }).errors)
  ) {
    return (errors as { errors: SquareErrorEntry[] }).errors;
  }
  return [];
}

/** Square error codes meaning "this idempotency key was already used" — our
 *  OWN earlier attempt may already have landed this exact change. This is
 *  AMBIGUOUS (verified against Square's counts), NEVER assumed a success: the
 *  deleted isSquareIdempotencyConflict wrongly took an idempotency conflict as
 *  proof the change landed, which a real reuse-with-different-body rejection
 *  would have turned into a silent phantom commit. */
const SQUARE_IDEMPOTENCY_REUSE_CODES = new Set(["IDEMPOTENCY_KEY_REUSED"]);

/** Square error categories that are DEFINITIVE, documented, non-reuse client
 *  rejections: the request was refused before any inventory change, so nothing
 *  landed. Everything NOT in this set — server errors (API_ERROR / 5xx), rate
 *  limits, idempotency reuse, and unknown/undocumented categories — is
 *  AMBIGUOUS and must be verified against Square rather than assumed rejected. */
const SQUARE_DEFINITIVE_REJECTION_CATEGORIES = new Set([
  "AUTHENTICATION_ERROR",
  "AUTHORIZATION_ERROR",
  "INVALID_REQUEST_ERROR",
]);

/**
 * Classify a THROWN Square send error (to-do.md P1-1.4). "definitive" ⇒ the
 * write was refused and nothing landed (finalize ERROR, no read). "ambiguous"
 * ⇒ the write may or may not have landed (checkpoint RECONCILING, then verify
 * against Square's own counts). Fails SAFE: anything not provably a documented,
 * non-reuse client rejection is treated as ambiguous.
 */
export function classifySquareSendError(
  error: unknown,
): "definitive" | "ambiguous" {
  // No connection: nothing was ever sent → definitively not landed.
  if (error instanceof SquareNotConnectedError) return "definitive";
  // A thrown network/timeout/parse failure is not a structured response → ambiguous.
  if (!(error instanceof SquareApiError)) return "ambiguous";

  const entries = squareErrorEntries(error.errors);
  const codes = entries.map((entry) => (entry.code ?? "").toUpperCase());
  const categories = entries.map((entry) =>
    (entry.category ?? "").toUpperCase(),
  );

  // Idempotency-key reuse: our earlier attempt may already have landed.
  if (codes.some((code) => SQUARE_IDEMPOTENCY_REUSE_CODES.has(code))) {
    return "ambiguous";
  }
  // Server-side error: Square may have applied the change before failing.
  if (error.status >= 500) return "ambiguous";
  if (categories.some((category) => category === "API_ERROR"))
    return "ambiguous";
  // Documented client rejection (auth / invalid request) on a 4xx: refused
  // outright, so nothing landed.
  if (
    error.status >= 400 &&
    error.status < 500 &&
    categories.some((category) =>
      SQUARE_DEFINITIVE_REJECTION_CATEGORIES.has(category),
    )
  ) {
    return "definitive";
  }
  // Unknown / undocumented — fail safe and verify.
  return "ambiguous";
}

/**
 * Resolve an ambiguous Square inventory write by reading Square's OWN current
 * IN_STOCK counts (to-do.md P1-1.4) — never a resend, never a fresh key. For
 * each STORED target it compares the actual IN_STOCK (an ABSENT count means 0,
 * since Square omits zero counts) against the immutable base/target:
 *   - actual === target             ⇒ this item landed;
 *   - actual === base (base ≠ null)  ⇒ this item did NOT land (untouched);
 *   - anything else                 ⇒ unresolved for this item.
 * The batch is LANDED only if every item landed, NOT_LANDED only if every item
 * is provably untouched; any mismatch, any unresolved item, or a failed read
 * leaves the whole batch UNRESOLVED (stays RECONCILING). A reconcile
 * PHYSICAL_COUNT carries base=null, so it can prove landed but never
 * not-landed — an unlanded reconcile stays unresolved.
 */
async function verifySquareInventoryLanded(
  shop: string,
  targets: SquareVerificationTarget[],
): Promise<"landed" | "not_landed" | "unresolved"> {
  let byVariation: Map<string, Map<string, number>>;
  try {
    byVariation = await fetchInventoryByLocation(
      shop,
      targets.map((target) => target.squareVariationId),
    );
  } catch {
    // Read failed — genuinely unknown.
    return "unresolved";
  }

  let allLanded = true;
  let allNotLanded = true;
  for (const target of targets) {
    // Absent IN_STOCK means 0.
    const actual =
      byVariation.get(target.squareVariationId)?.get(target.locationId) ?? 0;
    const itemLanded = actual === target.target;
    const itemNotLanded = target.base !== null && actual === target.base;
    if (!itemLanded) allLanded = false;
    if (!itemNotLanded) allNotLanded = false;
  }
  if (allLanded) return "landed";
  if (allNotLanded) return "not_landed";
  return "unresolved";
}

export interface InventoryLevelsUpdatePayload {
  inventory_item_id: number;
  location_id: number;
  available: number | null;
  // When this level actually changed at Shopify — the ordering key for the
  // out-of-order delivery guard. Optional defensively; a missing value just
  // disables the guard for that event.
  updated_at?: string | null;
}

/** IO entry point for the Shopify inventory_levels/update webhook.
 *  `webhookId` is the stable X-Shopify-Webhook-Id delivery id, reused as the
 *  Square idempotency key for this event's adjustment so a redelivery can
 *  never double-apply it. */
export async function applyShopifyLevelToSquare(
  shop: string,
  webhookId: string,
  payload: InventoryLevelsUpdatePayload,
  receivedAt = new Date(),
): Promise<void> {
  const config = await getSyncConfig(shop);
  if (!config.enabled) return;

  const locationGid = `gid://shopify/Location/${payload.location_id}`;
  if (locationGid !== config.shopifyLocationGid) return;

  // Untracked item: Shopify reports `available: null` rather than 0. Nothing
  // to sync, and no case where this should be treated as "went to zero".
  if (payload.available === null) return;
  const available = payload.available;

  const eventAtMs = payload.updated_at
    ? Date.parse(payload.updated_at)
    : Number.NaN;
  const eventAt = Number.isFinite(eventAtMs) ? new Date(eventAtMs) : null;

  const inventoryItemGid = `gid://shopify/InventoryItem/${payload.inventory_item_id}`;
  // Only an ACTIVE link is a live identity to write across: a tombstoned link
  // (P1-4) no longer describes a valid pair, so a Shopify level change on it
  // must not be pushed to Square.
  const link = await prisma.variantLink.findFirst({
    where: { shop, status: "ACTIVE", inventoryItemId: inventoryItemGid },
  });
  if (!link) return;

  if (!config.canWriteSquareInventory) {
    await logSyncEvent(prisma, {
      shop,
      direction: "SHOPIFY_TO_SQUARE",
      status: "ERROR",
      variantLinkId: link.id,
      squareVariationId: link.squareVariationId,
      inventoryItemId: inventoryItemGid,
      error: "Square inventory write scope not granted",
    });
    return;
  }

  const squareLocationId = config.squareLocationId as string; // non-null: config.enabled guarantees it

  // The per-link mutex — not a database transaction — is what serializes
  // this delta computation against every other watermark writer. Holding a
  // pooled Postgres connection and row lock across the Square call instead
  // would let a webhook burst pin the whole pool while squareFetch backs off
  // (up to ~30s per 429), and Prisma's interactive-transaction timeout could
  // expire AFTER the adjustment landed, rolling back the watermark and
  // double-applying the delta on the next event. Single-process is a stated
  // assumption of this app (see the sweep cache in catalog-compare.ts).
  await withLinkLock(link.id, async () => {
    // Re-read under the mutex: the base must reflect any watermark advance
    // that happened while this event waited its turn.
    //
    // `status: "ACTIVE"` is re-asserted here, not just on the outer read. The
    // outer read happened before the lock, and a link-verification sweep, a
    // products/delete webhook or a merchant disconnect can tombstone the link
    // while this event queues behind another writer for the same grain. Without
    // the predicate the row still comes back and we push a Square adjustment
    // across a pairing that no longer exists. A miss returns null and falls into
    // the existing bail below: nothing written, no watermark advanced, no
    // SUCCESS logged, exactly as if the outer read had never matched.
    const [row, precisionByVariationId] = await Promise.all([
      prisma.variantLink.findUnique({
        where: { id: link.id, shop, status: "ACTIVE" },
        select: {
          id: true,
          squareVariationId: true,
          lastSyncedQty: true,
          lastLevelEventAt: true,
        },
      }),
      loadMeasurementPrecision(shop, [link.squareVariationId]),
    ]);
    if (!row) return;
    const measurementPrecision =
      precisionByVariationId.get(row.squareVariationId) ?? null;

    // Out-of-order delivery guard: Shopify doesn't order webhooks, and a
    // late older absolute level would read as a bogus delta (a stale "9"
    // arriving after "8" looks like +1, a phantom restock written into
    // Square). Strictly-older only: a redelivery of the same event carries
    // the same updated_at and must still pass.
    if (
      eventAt &&
      row.lastLevelEventAt &&
      eventAt.getTime() < row.lastLevelEventAt.getTime()
    ) {
      return;
    }
    const eventStamp = eventAt ? { lastLevelEventAt: eventAt } : {};

    // The reverse Shopify -> Square path used to be the one remaining hole in
    // the fractional guard: it computed a Square ADJUSTMENT from lastSyncedQty
    // without consulting the cached Square unit. If the merchant changed that
    // unit to fraction-capable after baseline, Shopify edits kept mutating it
    // until a later reconcile happened to clear the watermark.
    //
    // Reject before echo handling or provider IO, clear the stale baseline so
    // every later path stays inert, and make the refusal observable.
    if (
      classifyFractionalSupport({
        squareQty: null,
        measurementPrecision,
      }) === UNSUPPORTED_FRACTIONAL_INVENTORY
    ) {
      await prisma.variantLink.updateMany({
        where: { id: row.id, lastSyncedQty: row.lastSyncedQty },
        data: {
          lastSyncedQty: null,
          lastSyncedAt: null,
          ...eventStamp,
        },
      });
      await logSyncEvent(prisma, {
        shop,
        direction: "SHOPIFY_TO_SQUARE",
        status: "CONFLICT",
        variantLinkId: row.id,
        squareVariationId: row.squareVariationId,
        inventoryItemId: inventoryItemGid,
        fromQty: row.lastSyncedQty,
        toQty: available,
        error: fractionalSkipMessage(1),
      });
      return;
    }

    // Our own push's echo arriving before that push advanced the watermark:
    // absorb it (both sides already hold the value) and write nothing to
    // Square — the change CAME from Square. The adopt is guarded on the
    // base the push was staged against, exactly like commitPushSuccess: a
    // watermark another path advanced while this echo waited must not be
    // rewound, or that path's own echo would replay as a phantom delta.
    const inMemoryEcho = matchRecentPush("SHOPIFY", row.id, available);
    // Most provider echoes arrive after the success path has already advanced
    // the watermark; planShopifyToSquareAdjustment's zero delta handles those
    // without a ledger read. The durable lookup is needed only in the hazardous
    // crash/queue race where the webhook still differs from the stale watermark.
    const echo =
      inMemoryEcho ??
      (available !== row.lastSyncedQty
        ? await matchDurableShopifyEcho(shop, receivedAt, {
            variantLinkId: row.id,
            inventoryItemId: inventoryItemGid,
            locationId: locationGid,
            quantity: available,
            expectedBase: row.lastSyncedQty,
          })
        : null);
    if (echo) {
      const adopted = await prisma.variantLink.updateMany({
        where: { id: row.id, lastSyncedQty: echo.base },
        data: {
          lastSyncedQty: available,
          lastSyncedAt: new Date(),
          ...eventStamp,
        },
      });
      // Guard lost — absorb without adopting, but still stamp the delivery
      // so an older event can't slip past the ordering guard later.
      if (adopted.count === 0 && eventAt) {
        await prisma.variantLink.update({
          where: { id: row.id },
          data: eventStamp,
        });
      }
      return;
    }

    const plan = planShopifyToSquareAdjustment(
      { available, locationGid },
      config,
      {
        lastSyncedQty: row.lastSyncedQty,
        measurementPrecision,
      },
    );
    if (plan === null) {
      if (eventAt) {
        await prisma.variantLink.update({
          where: { id: row.id },
          data: eventStamp,
        });
      }
      return;
    }

    // Build the live request bytes for a FIRST delivery; a redelivery loads and
    // resends the ORIGINAL stored body from the ledger instead (see below).
    const requestBody = JSON.stringify({
      idempotency_key: webhookId,
      changes: [
        {
          type: "ADJUSTMENT",
          adjustment: {
            from_state: plan.fromState,
            to_state: plan.toState,
            location_id: squareLocationId,
            catalog_object_id: row.squareVariationId,
            quantity: plan.quantity,
            occurred_at: new Date().toISOString(),
          },
        },
      ],
    });

    // Ledgered send (to-do.md P1-1.2 + P1-1.4). webhookId is the Square
    // idempotency key, so a webhook REDELIVERY loads and resends the ORIGINAL
    // stored body (its original occurred_at bytes) rather than this rebuild. The
    // verification context is likewise the ORIGINAL stored one; a clean send or
    // a read-proven landing is classified — and COMMITTED — against that stored
    // target, never this delivery's live rebuild.
    const { result, message, targets, resumed } =
      await runLedgeredSquareInventoryChange(
        {
          provider: "SQUARE",
          direction: "SHOPIFY_TO_SQUARE",
          operation: "squareInventoryChangesBatchCreate",
          idempotencyKey: webhookId,
          sourceEventId: webhookId,
          shop,
          variantLinkId: row.id,
          requestBody,
          // Immutable ADJUST verification context, persisted at CREATE: this delta
          // moves Square's IN_STOCK from the locked watermark (base) to the Shopify
          // available (target). The Square variation id travels in the provider
          // inventory identity field (inventoryItemId); the Square location in
          // locationId. Read back from the ledger to classify and commit.
          verification: {
            authority: "ADJUST",
            items: [
              {
                variantLinkId: row.id,
                inventoryItemId: row.squareVariationId,
                locationId: squareLocationId,
                base: row.lastSyncedQty,
                target: available,
              },
            ],
          },
        },
        {
          // Bind the STORED context to THIS event's identity before any IO — the
          // link/variation/location must match; only base/target may differ on a
          // replay.
          project: (stored) =>
            projectReverseAdjustTargets(stored, {
              variantLinkId: row.id,
              squareVariationId: row.squareVariationId,
              squareLocationId,
            }),
          onBeforeSend: (targets) => {
            // Under SHOPIFY authority this write's echo comes back through the
            // DELTA consumer, where an outrun echo would compute a phantom delta
            // (in SQUARE mode the echo lands in the absolute push, which absorbs it
            // after the commit). Registered after begin but before the send: the
            // echo can beat the HTTP response. Expected count = the STORED target
            // (on a redelivery the STORED body produces an echo of THAT, not this
            // delivery's rebuild).
            if (config.authority === "SHOPIFY") {
              const target = targets[0];
              registerRecentPush("SQUARE", [
                {
                  variantLinkId: target.variantLinkId ?? row.id,
                  quantity: target.target,
                  changeFromQuantity: target.base,
                },
              ]);
            }
          },
        },
      );

    if (result === "success") {
      // Commit the AUTHORITATIVE stored target — what actually landed at Square
      // — never this delivery's live `available`, which on a replay against a
      // moved watermark would write a FALSE watermark.
      const target = targets[0];
      // ...but a RESUMED success (to-do.md P1-1.5) sent nothing this delivery
      // and registered no echo: its stored target describes a write that landed
      // at some EARLIER time, so it is only a legitimate watermark while the
      // watermark still equals the STORED base that write moved Square FROM. The
      // ordering guard above does NOT cover this — commitPushSuccess
      // (SQUARE_TO_SHOPIFY) advances lastSyncedQty WITHOUT stamping
      // lastLevelEventAt, so a newer Square count can move the watermark while
      // this event's `updated_at` is still the newest the guard knows about, and
      // a redelivery carrying that same timestamp passes (strictly-older only).
      // Committing the old stored target would then REWIND the watermark and the
      // next count/level event would compute a phantom delta from the stale
      // value. Refuse instead: stamp the delivery so an older event can't slip
      // past the ordering guard later, and let the next event self-heal. (A
      // fresh, sent-this-delivery success is exempt — it registered a recent
      // push, so its echo is still reconciled by that machinery, and on a first
      // delivery base === row.lastSyncedQty by construction anyway.)
      if (resumed && target.base !== row.lastSyncedQty) {
        if (eventAt) {
          await prisma.variantLink.update({
            where: { id: row.id },
            data: eventStamp,
          });
        }
        await logSyncEvent(prisma, {
          shop,
          direction: "SHOPIFY_TO_SQUARE",
          status: "CONFLICT",
          variantLinkId: row.id,
          squareVariationId: row.squareVariationId,
          inventoryItemId: inventoryItemGid,
          fromQty: row.lastSyncedQty,
          toQty: target.target,
          error:
            "watermark moved since this write's base; not rewinding to the stored target",
        });
        return;
      }
      await prisma.variantLink.update({
        where: { id: row.id },
        data: {
          lastSyncedQty: target.target,
          lastSyncedAt: new Date(),
          ...eventStamp,
        },
      });
      await logSyncEvent(prisma, {
        shop,
        direction: "SHOPIFY_TO_SQUARE",
        status: "SUCCESS",
        variantLinkId: row.id,
        squareVariationId: row.squareVariationId,
        inventoryItemId: inventoryItemGid,
        fromQty: target.base,
        toQty: target.target,
        delta:
          target.base !== null ? target.target - target.base : target.target,
      });
      return;
    }

    if (result === "ambiguous") {
      // RECONCILING: the write MAY have landed, so Square may still fire its
      // count echo. KEEP the recent-push registration (it TTL-expires on its
      // own) — unregistering it would let that landed echo be re-applied to
      // Square as a phantom reverse delta. Watermark and event stamp stay put.
      // Recovery is NOT a Shopify redelivery — the route acknowledges once the
      // durable inbox row persists, so this swallowed failure is never
      // redelivered. What recovers it is the checkpoint: the operation stays
      // RECONCILING in the ProviderOperation ledger for a P1-1.5 reconciliation
      // to resolve, and the pair re-converges through the next level event or
      // the scheduled reconcile.
      await logSyncEvent(prisma, {
        shop,
        direction: "SHOPIFY_TO_SQUARE",
        status: "ERROR",
        variantLinkId: row.id,
        squareVariationId: row.squareVariationId,
        inventoryItemId: inventoryItemGid,
        error: message ?? "Square inventory write unresolved",
      });
      return;
    }

    // Rejected (a definitive rejection, or a read that proved the untouched
    // base) or the durable record failed: nothing landed, so no count echo is
    // coming — clear the lingering registration a real Square movement could
    // otherwise absorb. Watermark and event stamp stay put. Again NOT a Shopify
    // redelivery (the route already acknowledged this delivery off the durable
    // inbox): nothing landed, so the pair simply re-converges on the next level
    // event or the scheduled reconcile.
    unregisterRecentPush("SQUARE", [{ variantLinkId: row.id }]);
    await logSyncEvent(prisma, {
      shop,
      direction: "SHOPIFY_TO_SQUARE",
      status: "ERROR",
      variantLinkId: row.id,
      squareVariationId: row.squareVariationId,
      inventoryItemId: inventoryItemGid,
      error: message ?? `Square inventory write ${result}`,
    });
  });
}

// -----------------------------------------------------------------------
// Square -> Shopify delta path (SHOPIFY authority: inventory.count.updated
// -> inventoryAdjustQuantities). The mirror of applyShopifyLevelToSquare:
// per-link, fully mutex-held, delta-based, idempotency-keyed.
// -----------------------------------------------------------------------

// RFC 4122 v5 (name-based, SHA-1). The delta path's @idempotent keys must
// be DETERMINISTIC: a Square event redelivery has to reuse the exact key so
// Shopify replays the original mutation instead of double-applying the
// delta. One Square event can fan out to several Shopify shops and carry
// counts for several variations, so the name is shop + event id + variation
// id. The namespace is arbitrary but FIXED —
// changing it would re-key in-flight redeliveries.
const IDEMPOTENCY_KEY_NAMESPACE = "9e0a5b48-1f0e-4d5c-8c5a-2f4b8d1c7a3e";

function uuidV5(name: string): string {
  const namespaceBytes = Buffer.from(
    IDEMPOTENCY_KEY_NAMESPACE.replace(/-/g, ""),
    "hex",
  );
  const hash = crypto
    .createHash("sha1")
    .update(namespaceBytes)
    .update(name)
    .digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function adjustmentIdempotencyKey(
  shop: string,
  eventId: string,
  squareVariationId: string,
): string {
  return uuidV5(`${shop}:${eventId}:${squareVariationId}`);
}

export type SquareToShopifyAdjustmentResult = {
  delta: number;
  desired: number;
} | null;

/** Pure: decides what (if anything) to adjust on Shopify for one Square
 *  count under SHOPIFY authority. Mirrors planShopifyToSquareAdjustment. */
export function planSquareToShopifyAdjustment(
  count: InventoryCountPayload,
  config: Pick<SyncConfig, "squareLocationId">,
  link: { lastSyncedQty: number | null; measurementPrecision: number | null },
): SquareToShopifyAdjustmentResult {
  // Per-state entries: only IN_STOCK carries availability, same rule as the
  // absolute push's planner.
  if (count.state !== "IN_STOCK") return null;
  if (count.location_id !== config.squareLocationId) return null;
  const parsed = Number(count.quantity ?? "0");
  if (!Number.isFinite(parsed)) return null;
  // Fractional variation: never round it into a Shopify delta (to-do.md
  // P1-5.2). roundQty(4.6)=5 would fabricate a +/- delta from a value Shopify
  // can't hold, and a fraction-capable UNIT is disqualifying even while the
  // count is still whole — the same full classification the absolute push and
  // the reconcile preview apply, so no path keeps writing a variation the
  // preview already calls unsupported.
  if (
    classifyFractionalSupport({
      squareQty: parsed,
      measurementPrecision: link.measurementPrecision,
    }) === UNSUPPORTED_FRACTIONAL_INVENTORY
  ) {
    return null;
  }
  const desired = roundQty(parsed);
  // No baseline yet: inert, mirror of the reverse path — an unbaselined
  // link syncs nothing until a reviewed reconcile stamps its watermark.
  if (link.lastSyncedQty === null) return null;
  if (desired === link.lastSyncedQty) return null;
  return { delta: desired - link.lastSyncedQty, desired };
}

// The ADJUST @idempotent mutation and its response shape now live in
// idempotent-inventory-adapter.ts, which owns the send/verify/replaceBodyKey
// ports the runner injects (B2b-3). The old message-substring heuristic is gone:
// the durable runner and its code-only classifier make that determination, and a
// landed prior attempt is proven by a verify read, never inferred from a
// userError's message text.

interface AdjustQuantitiesChange {
  delta: number;
  inventoryItemId: string;
  locationGid: string;
  /** Intended ABSOLUTE available after the delta — the immutable verification
   *  target. The verification base is deliberately NULL for ADJUST (a delta
   *  successor could double-apply; see executeInventoryAdjustQuantities), so no
   *  pre-mutation watermark is threaded here. */
  target: number;
}

interface AdjustQuantitiesInput {
  name: string;
  reason: string;
  changes: Array<{
    delta: number;
    inventoryItemId: string;
    locationId: string;
    changeFromQuantity: number | null;
  }>;
}

/**
 * Run one Square→Shopify delta through the durable @idempotent runner (to-do.md
 * P1-1.3, checkpoint B2b-3). Builds the immutable single-item verification
 * context (link id, inventory item, location, target = the intended absolute, and
 * a NULL base — see below) and the stored {key,input} body — with the ADJUST
 * changeFromQuantity null ON PURPOSE (Shopify is the truth side; CAS-ing a delta
 * against the watermark would reject exactly the movements that must compose) —
 * then injects the standalone adapter's send/verify/replaceBodyKey ports. The
 * runner owns all begin/transition/verify durability and replays the STORED delta
 * on any retry/redelivery (never a recompute, which a reused key would reject as a
 * parameter mismatch); this function is pure wiring and returns the typed
 * resolution the caller acts on.
 *
 * The verification base is NULL, NOT the staged watermark. A delta is not
 * idempotent, so a fresh-key successor that re-applies it is UNSAFE: if the
 * original delta landed and an intervening Shopify movement then returned
 * available to the old watermark, a base=watermark "not-landed" check would read
 * EQUAL and mint a successor that RE-APPLIES the delta — a silent double-apply.
 * With base null the runner can only VERIFY the absolute target (→ VERIFIED_TARGET
 * when actual === desired) or stay RECONCILING; it NEVER mints an ADJUST
 * successor. (SET can safely mint a successor because it reasserts an absolute.)
 */
async function executeInventoryAdjustQuantities(
  admin: AdminGraphqlClient,
  key: string,
  change: AdjustQuantitiesChange,
  ledger: OutboundLedgerContext & { variantLinkId: string | null },
): Promise<IdempotentInventoryResolution> {
  const input: AdjustQuantitiesInput = {
    name: "available",
    reason: "correction",
    changes: [
      {
        delta: change.delta,
        inventoryItemId: change.inventoryItemId,
        locationId: change.locationGid,
        changeFromQuantity: null,
      },
    ],
  };
  const verification: VerificationContext = {
    authority: "ADJUST",
    items: [
      {
        variantLinkId: ledger.variantLinkId,
        inventoryItemId: change.inventoryItemId,
        locationId: change.locationGid,
        // NULL, never the staged watermark — a delta successor could double-apply
        // (see the function doc). Only the absolute target can VERIFY landing.
        base: null,
        target: change.target,
      },
    ],
  };
  const adapter = createShopifyInventoryAdapter(
    admin,
    "inventoryAdjustQuantities",
  );

  return runIdempotentInventoryMutation(
    {
      provider: "SHOPIFY",
      direction: ledger.direction,
      operation: "inventoryAdjustQuantities",
      idempotencyKey: key,
      sourceEventId: ledger.sourceEventId,
      shop: ledger.shop,
      variantLinkId: ledger.variantLinkId,
      requestBody: JSON.stringify({ key, input }),
      verification,
    },
    {
      send: adapter.send,
      verify: adapter.verify,
      replaceBodyKey: adapter.replaceBodyKey,
      // Real timer in production; the only sleeping path is the bounded
      // IDEMPOTENCY_CONCURRENT_REQUEST backoff, exercised with a fake sleeper in
      // the runner's own unit tests.
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
  );
}

async function applySquareCountToShopifyLink(
  shop: string,
  admin: AdminGraphqlClient,
  eventId: string,
  config: SyncConfig,
  locationGid: string,
  link: {
    id: string;
    squareVariationId: string;
    measurementPrecision: number | null;
  },
  count: InventoryCountPayload,
): Promise<void> {
  const calcAtMs = count.calculated_at
    ? Date.parse(count.calculated_at)
    : Number.NaN;
  const eventAt = Number.isFinite(calcAtMs) ? new Date(calcAtMs) : null;

  // Fully mutex-held, read through write through watermark commit — this
  // path has no CAS (changeFromQuantity is null by design), so unlike
  // pushBatch's write-outside-lock shape, nothing here may interleave with
  // another watermark writer.
  await withLinkLock(link.id, async () => {
    // `status: "ACTIVE"` is re-asserted here, not just on the caller's read of
    // the link set. That read happened before the lock, and a link-verification
    // sweep, a products/delete webhook or a merchant disconnect can tombstone
    // the link while this count queues behind another writer for the same
    // grain. Without the predicate the row still comes back and we mint a
    // Shopify adjustment against a pairing that no longer exists. A miss
    // returns null and falls into the existing bail below: no adjustment, no
    // watermark advanced, no SUCCESS logged, exactly as if the caller had never
    // selected this link.
    const row = await prisma.variantLink.findUnique({
      where: { id: link.id, shop, status: "ACTIVE" },
      select: {
        id: true,
        squareVariationId: true,
        inventoryItemId: true,
        lastSyncedQty: true,
        lastCountEventAt: true,
      },
    });
    if (!row || !row.inventoryItemId) return;

    // Out-of-order delivery guard, Square-side twin of lastLevelEventAt:
    // counts become deltas here, and a stale count replayed against a newer
    // watermark would mint a phantom adjustment (two POS sales delivered
    // out of order would otherwise fabricate a restock). Strictly-older
    // only, so a redelivery with the same calculated_at still passes and
    // resolves through the idempotent replay instead.
    if (
      eventAt &&
      row.lastCountEventAt &&
      eventAt.getTime() < row.lastCountEventAt.getTime()
    ) {
      return;
    }
    const eventStamp = eventAt ? { lastCountEventAt: eventAt } : {};

    // Our own Square write's echo (a reverse-path adjustment or a reconcile
    // PHYSICAL_COUNT) arriving before its watermark commit: absorb under
    // the staging-base guard, write nothing to Shopify — the change CAME
    // from Shopify.
    const parsed = Number(count.quantity ?? "0");
    // A fractional variation's count is never our own echo — we only ever write
    // whole units back to Square — so it must not adopt a ROUNDED watermark
    // here (to-do.md P1-5.2). Skipping the echo block routes it to the planner,
    // which returns null for the same classification: nothing is written, the
    // watermark stays put, and the CONFLICT telemetry records the refusal.
    // Precision counts as well as the live value, so a variation switched to a
    // fraction-capable unit stops adopting watermarks immediately rather than
    // waiting for its first non-integral count.
    if (
      Number.isFinite(parsed) &&
      classifyFractionalSupport({
        squareQty: parsed,
        measurementPrecision: link.measurementPrecision,
      }) === UNSUPPORTED_FRACTIONAL_INVENTORY
    ) {
      await logSyncEvent(prisma, {
        shop,
        direction: "SQUARE_TO_SHOPIFY",
        status: "CONFLICT",
        variantLinkId: row.id,
        squareVariationId: row.squareVariationId,
        inventoryItemId: row.inventoryItemId,
        error: fractionalSkipMessage(1),
      });
      if (eventAt) {
        await prisma.variantLink.update({
          where: { id: row.id },
          data: eventStamp,
        });
      }
      return;
    }
    if (Number.isFinite(parsed)) {
      const echo = matchRecentPush("SQUARE", row.id, roundQty(parsed));
      if (echo) {
        const adopted = await prisma.variantLink.updateMany({
          where: { id: row.id, lastSyncedQty: echo.base },
          data: {
            lastSyncedQty: roundQty(parsed),
            lastSyncedAt: new Date(),
            ...eventStamp,
          },
        });
        if (adopted.count === 0 && eventAt) {
          await prisma.variantLink.update({
            where: { id: row.id },
            data: eventStamp,
          });
        }
        return;
      }
    }

    const plan = planSquareToShopifyAdjustment(count, config, {
      lastSyncedQty: row.lastSyncedQty,
      measurementPrecision: link.measurementPrecision,
    });
    if (plan === null) {
      if (eventAt) {
        await prisma.variantLink.update({
          where: { id: row.id },
          data: eventStamp,
        });
      }
      return;
    }

    // Pre-registered Shopify-echo expectation: absent concurrent Shopify
    // movement the adjust's echo carries exactly `desired`; with one, the
    // mismatch forward-pushes the merged total to Square, which is correct.
    registerRecentPush("SHOPIFY", [
      {
        variantLinkId: row.id,
        quantity: plan.desired,
        changeFromQuantity: row.lastSyncedQty,
      },
    ]);

    // An event id is always present in real deliveries; the fallback only
    // exists so a defensive caller can't crash us, at the cost of
    // redelivery dedupe for that one event.
    const key = eventId
      ? adjustmentIdempotencyKey(shop, eventId, row.squareVariationId)
      : crypto.randomUUID();
    const result = await executeInventoryAdjustQuantities(
      admin,
      key,
      {
        delta: plan.delta,
        inventoryItemId: row.inventoryItemId,
        locationGid,
        target: plan.desired,
      },
      {
        shop,
        direction: "SQUARE_TO_SHOPIFY",
        sourceEventId: eventId || null,
        variantLinkId: row.id,
      },
    );

    // ONLY a committed success — a clean mutation (MUTATION_SUCCESS) or a durable
    // verify that the intended target is present (VERIFIED_TARGET) — may advance
    // the watermark. There is NO
    // substring "replay = success" inference: a landed prior attempt is proven by
    // the runner's verify read, never guessed from a userError's message.
    if (result.authorizesWatermark) {
      await prisma.variantLink.update({
        where: { id: row.id },
        data: {
          lastSyncedQty: plan.desired,
          lastSyncedAt: new Date(),
          ...eventStamp,
        },
      });
      await logSyncEvent(prisma, {
        shop,
        direction: "SQUARE_TO_SHOPIFY",
        status: "SUCCESS",
        variantLinkId: row.id,
        squareVariationId: row.squareVariationId,
        inventoryItemId: row.inventoryItemId,
        fromQty: row.lastSyncedQty,
        toQty: plan.desired,
        delta: plan.delta,
      });
      return;
    }

    // A RECONCILING ADJUST may still have landed, so KEEP its echo registration
    // (the reverse path must absorb the echo, not replay it into Square) and let
    // it TTL-expire; a definite non-landed outcome (definitive / inconsistent /
    // CAS) unregisters. Either way the watermark and stamp stay put: Square
    // redelivers the event (same derived key), or the next count event self-heals.
    if (!outcomeMayHaveLanded(result)) {
      unregisterRecentPush("SHOPIFY", [{ variantLinkId: row.id }]);
    }
    await logSyncEvent(prisma, {
      shop,
      direction: "SQUARE_TO_SHOPIFY",
      status: "ERROR",
      variantLinkId: row.id,
      squareVariationId: row.squareVariationId,
      inventoryItemId: row.inventoryItemId,
      error: describeInventoryResolution(result),
    });
  });
}

/** IO entry point for Square inventory.count.updated under SHOPIFY
 *  authority: each relevant count becomes a per-link delta into Shopify. */
export async function applySquareCountsToShopify(
  shop: string,
  eventId: string,
  counts: InventoryCountPayload[],
): Promise<void> {
  const config = await getSyncConfig(shop);
  if (!config.enabled || config.authority !== "SHOPIFY") return;

  // Same cheap pre-filter as the absolute push: other shops' locations and
  // per-state noise cost nothing beyond the cached config read.
  const relevant = counts.filter(
    (count) =>
      count.state === "IN_STOCK" &&
      count.location_id === config.squareLocationId &&
      count.catalog_object_id,
  );
  if (relevant.length === 0) return;
  if (await refuseSquareToShopifyWithoutGrant(shop, config)) return;

  // Last-one-wins dedupe per variation, timestamp-aware: one event can
  // carry several counts for a variation, and only the newest calculated_at
  // may drive a delta (an older sibling would then be dropped by the
  // ordering guard anyway; deduping first saves the round trips).
  const byVariation = new Map<string, InventoryCountPayload>();
  for (const count of relevant) {
    const id = count.catalog_object_id as string;
    const previous = byVariation.get(id);
    if (!previous) {
      byVariation.set(id, count);
      continue;
    }
    const previousAt = Date.parse(previous.calculated_at ?? "");
    const nextAt = Date.parse(count.calculated_at ?? "");
    if (
      !Number.isFinite(previousAt) ||
      !Number.isFinite(nextAt) ||
      nextAt >= previousAt
    ) {
      byVariation.set(id, count);
    }
  }

  const [links, precisionByVariationId] = await Promise.all([
    prisma.variantLink.findMany({
      // Non-ACTIVE links are tombstones, not live identities: a Square count
      // whose counterpart is gone must not mint a Shopify adjustment.
      where: {
        shop,
        status: "ACTIVE",
        squareVariationId: { in: [...byVariation.keys()] },
      },
      select: { id: true, squareVariationId: true, inventoryItemId: true },
    }),
    // Same reason as the absolute push: the unit's precision is the half of the
    // fractional guard the count alone cannot reveal.
    loadMeasurementPrecision(shop, [...byVariation.keys()]),
  ]);

  // Same heal-detached trigger as the absolute push: a link without an
  // InventoryItem id can't be covered by the next reviewed reconcile, which
  // is what brings these links into sync.
  if (links.some((link) => !link.inventoryItemId)) {
    void (async () => {
      const { admin } = await unauthenticated.admin(shop);
      await backfillInventoryItemIds(admin, shop);
    })().catch((error) => {
      console.error(`Failed to backfill inventory item ids for ${shop}`, error);
    });
  }

  const actionable = links.filter((link) => link.inventoryItemId);
  if (actionable.length === 0) return;

  let admin: AdminGraphqlClient;
  try {
    ({ admin } = await unauthenticated.admin(shop));
  } catch (error) {
    await logSyncEvent(prisma, {
      shop,
      direction: "SQUARE_TO_SHOPIFY",
      status: "ERROR",
      delta: actionable.length,
      error: toErrorMessage(error),
    });
    return;
  }

  const locationGid = config.shopifyLocationGid as string; // non-null: config.enabled guarantees it
  for (const link of actionable) {
    const count = byVariation.get(link.squareVariationId);
    if (!count) continue;
    await applySquareCountToShopifyLink(
      shop,
      admin,
      eventId,
      config,
      locationGid,
      {
        ...link,
        measurementPrecision:
          precisionByVariationId.get(link.squareVariationId) ?? null,
      },
      count,
    );
  }
}

/** Router for the Square inventory.count.updated webhook: one (cached)
 *  config read decides which mode's consumer runs. Cheap to call
 *  unconditionally for every connected shop. */
export async function handleSquareCountEvent(
  shop: string,
  eventId: string,
  counts: InventoryCountPayload[],
): Promise<void> {
  const config = await getSyncConfig(shop);
  if (!config.enabled) return;
  // NOTE: the Shopify write-grant check (to-do.md P1-3.3) deliberately does
  // NOT live here. Both branches below write Shopify and both enforce it, but
  // each does so AFTER filtering to its own mapped location. See
  // refuseSquareToShopifyWithoutGrant for why an ERROR row per webhook
  // delivery, rather than per delivery this shop would have acted on, is the
  // wrong trade.
  //
  // Deliberately NOT a disable of the whole sync either: the Shopify -> Square
  // direction needs no Shopify write scope and keeps running, exactly as
  // canWriteSquareInventory degrades only the Square-writing direction.
  if (config.authority === "SHOPIFY") {
    await applySquareCountsToShopify(shop, eventId, counts);
  } else {
    await pushSquareCountsToShopify(shop, counts, eventId);
  }
}

// -----------------------------------------------------------------------
// Reconciliation — asserts the authoritative side's truth onto every linked
// variant, bypassing the echo skip: Square's counts onto Shopify under
// SQUARE authority, Shopify's per-location levels onto Square (as
// PHYSICAL_COUNTs) under SHOPIFY authority. Run on enable and from the
// Settings "Sync now" button; self-heals anything a missed webhook or a
// dropped write left out of sync.
// -----------------------------------------------------------------------

const INVENTORY_ITEM_TRACKED_QUERY = `#graphql
  query QuadruInventoryItemTracked($ids: [ID!]!) {
    nodes(ids: $ids) {
      id
      ... on InventoryItem {
        tracked
      }
    }
  }
`;

const INVENTORY_ITEM_TRACK_MUTATION = `#graphql
  mutation QuadruInventoryItemTrack($id: ID!) {
    inventoryItemUpdate(id: $id, input: { tracked: true }) {
      inventoryItem {
        id
        tracked
      }
      userErrors {
        field
        message
      }
    }
  }
`;

interface InventoryItemTrackedResponseBody {
  data?: {
    nodes?: Array<{
      id?: string | null;
      tracked?: boolean | null;
    } | null> | null;
  };
  errors?: Array<{ message?: string }>;
}

interface InventoryItemTrackResponseBody {
  data?: {
    inventoryItemUpdate?: {
      userErrors?: InventorySetQuantitiesUserError[];
    } | null;
  };
  errors?: Array<{ message?: string }>;
}

/** Pure send: sets tracked=true with the EXACT stored variables and classifies
 *  the response truthfully. Thrown transport/timeout or an unparseable response
 *  → AMBIGUOUS; a received non-2xx, top-level GraphQL error, or
 *  inventoryItemUpdate.userErrors → definitive; a clean response → success. A
 *  non-throwing HTTP response is NOT proof the mutation landed.
 *
 *  This is a MUTATION, so its retry decision is stated rather than assumed:
 *  NON_IDEMPOTENT selects "resend a THROTTLED, never an AMBIGUOUS" from the
 *  shared policy (to-do.md P2-9.3). A THROTTLED request was refused by the rate
 *  limiter before execution, so nothing landed and a resend cannot double-apply;
 *  an AMBIGUOUS outcome is deliberately NOT retried here, because the durable
 *  ProviderOperation ledger above (runLedgeredShopifyMutation) owns that
 *  recovery — it re-records the intent before every physical send and marks the
 *  row RECONCILING. Absorbing the throttle here does not bypass that contract:
 *  a request the rate limiter never executed is not an attempt the ledger needs
 *  to know about, and it stops a 200-level THROTTLED (which the real Shopify
 *  client THROWS) from being misfiled as an ambiguous outcome that drags the row
 *  into RECONCILING for a write that provably never happened. */
async function attemptInventoryItemTrack(
  admin: AdminGraphqlClient,
  variables: Record<string, unknown>,
): Promise<MutationOutcome> {
  const { result, last } = await runShopifyGraphql({
    admin,
    query: INVENTORY_ITEM_TRACK_MUTATION,
    variables,
    operation: "inventoryItemUpdateTracked",
    idempotency: "NON_IDEMPOTENT",
  });

  if (!last) {
    // No response at all. A THROTTLED or AUTH stop means the request was
    // REJECTED before execution, so nothing landed and this is definitive;
    // everything else keeps the old catch-all's conservative AMBIGUOUS, since
    // the mutation may have been applied before the failure.
    const rejectedBeforeExecution =
      !result.ok && (result.outcome === "THROTTLED" || result.outcome === "AUTH");
    return {
      userErrors: [],
      transportError: shopifyCallFailureMessage(result),
      ambiguous: !rejectedBeforeExecution,
    };
  }

  const providerRequestId = last.headers.get("x-request-id");
  if (!last.ok) {
    return {
      userErrors: [],
      transportError: `Shopify inventory item update failed (${last.status})`,
      ambiguous: false,
      providerRequestId,
    };
  }

  if (last.parseError) {
    return {
      userErrors: [],
      transportError: `unparseable Shopify response: ${last.parseError}`,
      ambiguous: true,
      providerRequestId,
    };
  }
  const json = (last.json ?? {}) as InventoryItemTrackResponseBody;
  if (json.errors?.length) {
    return {
      userErrors: [],
      transportError:
        json.errors
          .map((error) => error.message)
          .filter(Boolean)
          .join("; ") || "Shopify inventory item update failed",
      ambiguous: false,
      providerRequestId,
    };
  }

  return {
    userErrors: json.data?.inventoryItemUpdate?.userErrors ?? [],
    providerRequestId,
  };
}

// inventorySetQuantities rejects untracked inventory items, and every variant
// imported BEFORE sync was enabled (plus auto/confirmed links to merchant-
// created products) is untracked. Reconciliation flips those to tracked
// first, or the very flow the feature exists for — bulk import, then enable
// sync — would error on its first run. Individual mutation failures are left
// to surface through the subsequent push's userErrors rather than aborting
// the whole reconciliation here.
//
// Callers must pass ONLY the links they are about to write. The flip is not
// free and not undoable: it initializes Shopify's available to 0, so tracking
// a link this run has no count for makes a sellable variant unsellable on the
// strength of a location mapping that may itself be the mistake.
async function ensureItemsTracked(
  admin: AdminGraphqlClient,
  shop: string,
  links: Array<{ variantLinkId: string; inventoryItemId: string }>,
): Promise<void> {
  // Map each inventory item back to its link so a tracked-flag ledger row can
  // name the single link it belongs to.
  const linkByItemId = new Map(
    links.map((link) => [link.inventoryItemId, link.variantLinkId] as const),
  );
  const inventoryItemIds = links.map((link) => link.inventoryItemId);

  for (const batch of chunk(inventoryItemIds, CHUNK_SIZE)) {
    const json = await runShopifyGraphqlRead<InventoryItemTrackedResponseBody>({
      admin,
      query: INVENTORY_ITEM_TRACKED_QUERY,
      variables: { ids: batch },
      operation: "inventoryItemsTracked",
      shop,
      failureLabel: "Shopify inventory item lookup",
    });
    const untracked = (json.data?.nodes ?? [])
      .filter((node) => node?.id && node.tracked === false)
      .map((node) => node?.id as string);

    for (const id of untracked) {
      // inventoryItemUpdate takes no provider idempotency key (setting
      // tracked=true is naturally idempotent), so BOTH the ledger key and the
      // source identity are a DETERMINISTIC per-(shop, item) value — never the
      // reconcile runId. The operation is the same logical thing on every run
      // ("keep item X tracked"), so a later reconciliation that still sees this
      // item untracked must load the same row and resend the stored variables.
      // Using runId as sourceEventId would make beginProviderOperation's stable-
      // intent guard reject the second run (same key, different source event).
      // maxAttempts 1 — tracking has no immediate retry; an ambiguous outcome
      // records RECONCILING and we CONTINUE so the subsequent
      // inventorySetQuantities push surfaces its own error rather than the
      // reconciliation aborting here.
      const source = `inventoryItemUpdateTracked:${shop}:${id}`;
      const outcome = await runLedgeredShopifyMutation(
        admin,
        {
          provider: "SHOPIFY",
          direction: "RECONCILE",
          operation: "inventoryItemUpdateTracked",
          idempotencyKey: uuidV5(source),
          sourceEventId: source,
          shop,
          variantLinkId: linkByItemId.get(id) ?? null,
          requestBody: JSON.stringify({ id }),
        },
        attemptInventoryItemTrack,
        finalizeShopifyMutationOutcome,
        1,
      );
      if (outcome.transportError || outcome.userErrors.length > 0) {
        console.error(
          `Failed to enable tracking for ${id}: ${
            outcome.transportError ?? describeUserErrors(outcome.userErrors)
          }`,
        );
      }
    }
  }
}

/**
 * The three ways a reconcile can fail before or around the lock, as ONE JSON
 * line each. These are the sites the error-rate alert and the containment
 * procedure read (docs/monitoring.md, L12 and L9): a free-text console.error
 * cannot be selected on by level or shop, and the shipper would carry it as an
 * opaque string. `message` is intentionally the described message only — the raw
 * thrown value can carry a provider body.
 *
 * The stack rides along because of what these three sites are: the outermost
 * catch on the reconcile path, where "reconciliation-failed" says only that
 * something inside a thousand lines threw. The message names the symptom; the
 * stack is the only thing that names the line. It is a developer artefact, not
 * a provider payload, so it carries nothing the message did not already.
 */
function logReconcileFailure(
  event: string,
  shop: string,
  error: unknown,
): void {
  console.error(
    JSON.stringify({
      type: "inventory-reconcile",
      level: "error",
      event,
      shop,
      message: toErrorMessage(error),
      stack: error instanceof Error ? error.stack : undefined,
    }),
  );
}

class SyncLockLostError extends Error {
  constructor() {
    super("The sync lock was taken by another process");
    this.name = "SyncLockLostError";
  }
}

// `runId` has no backing table row (unlike RefreshLock's refreshLogId, which
// points at a RefreshLog): reconciliation doesn't need a persisted per-run
// log, so this is just a fresh token that identifies which in-flight call
// owns the lock.
async function acquireSyncLock(shop: string, runId: string): Promise<boolean> {
  try {
    await prisma.syncLock.create({ data: { shop, syncLogId: runId } });
    return true;
  } catch (error) {
    if (
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== "P2002"
    ) {
      throw error;
    }
  }

  const existingLock = await prisma.syncLock.findUnique({ where: { shop } });
  const isStale =
    existingLock !== null &&
    Date.now() - existingLock.lockedAt.getTime() > STALE_SYNC_LOCK_MS;
  if (!existingLock || !isStale) return false;

  await prisma.syncLock.delete({ where: { shop } }).catch(() => {});

  try {
    await prisma.syncLock.create({ data: { shop, syncLogId: runId } });
    return true;
  } catch {
    return false;
  }
}

async function assertOwnsSyncLock(shop: string, runId: string): Promise<void> {
  const lock = await prisma.syncLock.findUnique({ where: { shop } });
  if (!lock || lock.syncLogId !== runId) throw new SyncLockLostError();
  // Heartbeat. `lockedAt` was written once at acquisition and never touched
  // again, which made a long sweep look dead twice over: the containment
  // runbook's "is a sweep still running" query filters on a lockedAt inside the
  // last 20 minutes (docs/deployment.md), and STALE_SYNC_LOCK_MS lets a later
  // run STEAL a lock that old — from a run still writing stock. Stamping it at
  // every ownership check makes the age mean what both readers assume.
  // Guarded on (shop, syncLogId): a lock already stolen between the read above
  // and this write matches no row rather than being refreshed under its new
  // owner.
  await prisma.syncLock.updateMany({
    where: { shop, syncLogId: runId },
    data: { lockedAt: new Date() },
  });
}

async function releaseSyncLock(shop: string, runId: string): Promise<void> {
  await prisma.syncLock
    .deleteMany({ where: { shop, syncLogId: runId } })
    .catch(() => {});
}

const INVENTORY_LEVELS_AT_LOCATION_QUERY = `#graphql
  query QuadruInventoryLevelsAtLocation($ids: [ID!]!, $locationId: ID!) {
    nodes(ids: $ids) {
      id
      ... on InventoryItem {
        tracked
        inventoryLevel(locationId: $locationId) {
          quantities(names: ["available"]) {
            name
            quantity
          }
        }
      }
    }
  }
`;

interface InventoryLevelsAtLocationResponseBody {
  data?: {
    nodes?: Array<{
      id?: string | null;
      tracked?: boolean | null;
      inventoryLevel?: {
        quantities?: Array<{ name?: string | null; quantity?: number | null }>;
      } | null;
    } | null> | null;
  };
  errors?: Array<{ message?: string }>;
}

/** Shopify's available quantity per inventory item at ONE location — the
 *  per-location read the aggregate catalog sweep never needed. Untracked
 *  items and items with no level at the location are simply absent from the
 *  result: the Shopify-authoritative reconcile treats absence as "not
 *  stocked here" and must not assert anything for them. Exported for the
 *  location-scoped drift check in catalog-compare and the reconcile
 *  preview, which need the same per-location truth. */
export async function fetchShopifyAvailableAtLocation(
  admin: AdminGraphqlClient,
  inventoryItemIds: string[],
  locationGid: string,
  // Callers on a request path (the Compare page's location-scoped drift check)
  // pass INTERACTIVE so a throttled read can never hold a loader open for a
  // worker-length backoff; the reconciliation paths take the WORKER default.
  surface: ProviderCallSurface = "WORKER",
): Promise<Map<string, number>> {
  const byItemId = new Map<string, number>();
  for (const batch of chunk(inventoryItemIds, CHUNK_SIZE)) {
    const json =
      await runShopifyGraphqlRead<InventoryLevelsAtLocationResponseBody>({
        admin,
        query: INVENTORY_LEVELS_AT_LOCATION_QUERY,
        variables: { ids: batch, locationId: locationGid },
        operation: "inventoryLevelsAtLocation",
        surface,
        failureLabel: "Shopify inventory levels lookup",
      });
    if (json.errors?.length) {
      throw new Error(
        json.errors
          .map((error) => error.message)
          .filter(Boolean)
          .join("; ") || "Shopify inventory levels lookup failed",
      );
    }
    for (const node of json.data?.nodes ?? []) {
      if (!node?.id || node.tracked !== true) continue;
      const quantities = node.inventoryLevel?.quantities ?? [];
      const available = quantities.find((entry) => entry.name === "available");
      if (available?.quantity == null) continue;
      byItemId.set(node.id, available.quantity);
    }
  }
  return byItemId;
}

// Square's batch-create accepts at most 100 changes per call.
const SQUARE_BATCH_SIZE = 100;

interface ShopifyAuthorityStagedEntry extends StagedInventoryEntry {
  squareVariationId: string;
}

/** Load cached Square measurement precision (SquareVariation
 *  .measurementPrecision) for a set of variations, keyed by squareVariationId.
 *  A variation with no cached row maps to null (precision unknown) — the
 *  fractional guard then falls back to the live count signal alone. */
async function loadMeasurementPrecision(
  shop: string,
  squareVariationIds: string[],
): Promise<Map<string, number | null>> {
  if (squareVariationIds.length === 0) return new Map();
  const rows = await prisma.squareVariation.findMany({
    where: { shop, squareVariationId: { in: squareVariationIds } },
    select: { squareVariationId: true, measurementPrecision: true },
  });
  return new Map(
    rows.map(
      (row) => [row.squareVariationId, row.measurementPrecision] as const,
    ),
  );
}

/** The CONFLICT SyncEvent message for links the reconcile refused to sync
 *  because Square permits a fractional count Shopify's integer stock can't
 *  represent (to-do.md P1-5.1). Left unbaselined (no watermark), so the live
 *  paths stay inert for them too. */
function fractionalSkipMessage(count: number): string {
  return `${count} linked ${
    count === 1 ? "product uses" : "products use"
  } a fractional Square unit Shopify can't track as whole numbers and ${
    count === 1 ? "was" : "were"
  } left unsynced. Switch ${
    count === 1 ? "it" : "them"
  } to whole-unit tracking in Square to include ${count === 1 ? "it" : "them"}.`;
}

/** The Shopify-authoritative reconcile proper. NOT to be called directly: the
 *  SyncLock it runs under only excludes ANOTHER reconciliation, while the live
 *  webhook consumers (applyShopifyLevelToSquare, applySquareCountToShopifyLink)
 *  serialize on the per-link locks instead. Those same locks must therefore be
 *  held from before the Shopify snapshot through the Square PHYSICAL_COUNT and
 *  the watermark commit, or a live delta landing in that window is overwritten
 *  by the absolute assert AND has its newer watermark replaced by the stale
 *  snapshot. runShopifyAuthorityReconciliation below is the entry point that
 *  holds them. */
async function runShopifyAuthorityReconciliationUnlocked(
  shop: string,
  runId: string,
  config: SyncConfig,
  admin: AdminGraphqlClient,
  links: Array<{
    id: string;
    squareVariationId: string;
    inventoryItemId: string | null;
  }>,
  onProgress?: ReconcileProgressReporter,
): Promise<ReconcileOutcome> {
  // This reconcile WRITES Square, so — unlike the Square-authoritative one,
  // which deliberately skips this gate — it cannot run without the write
  // scope, and failing quietly would read as a hollow success.
  if (!config.canWriteSquareInventory) {
    await logSyncEvent(prisma, {
      shop,
      direction: "RECONCILE",
      status: "ERROR",
      error:
        "Square inventory permissions are required to push Shopify stock to Square. Reconnect Square, then try again.",
    });
    return { status: "completed", pushed: 0, errors: links.length };
  }

  const squareLocationId = config.squareLocationId as string;
  const shopifyLocationGid = config.shopifyLocationGid as string;

  // Deliberately NO ensureItemsTracked here, though the Square-authoritative
  // reconcile flips untracked items on: enabling tracking initializes
  // Shopify's available to 0, and asserting that 0 into Square is exactly
  // the stock-wipe the skip-absent rule exists to prevent. Under Shopify
  // authority an untracked item means Shopify doesn't manage its stock, so
  // there is nothing to assert; the consequence — "import from Square, then
  // enable" syncs nothing until items are tracked in Shopify — is surfaced
  // as a CONFLICT event below instead of hidden.
  const baselineAt = new Date();
  const [availableByItemId, countsByVariation, precisionByVariationId] =
    await Promise.all([
      fetchShopifyAvailableAtLocation(
        admin,
        links.map((link) => link.inventoryItemId as string),
        shopifyLocationGid,
      ),
      // Read the live Square count too, so the write path honors signal #1
      // (a non-integral live count) exactly as previewReconciliation does.
      // Relying on cached precision ALONE would misclassify a genuinely
      // fractional variation as SUPPORTED whenever precision is null/stale
      // (e.g. every row before the next full refresh, or right after a unit
      // was switched to fractional), staging a rounded integer PHYSICAL_COUNT
      // that clobbers the fractional value the merchant was shown as blocked.
      fetchInventoryByLocation(
        shop,
        links.map((link) => link.squareVariationId),
      ),
      loadMeasurementPrecision(
        shop,
        links.map((link) => link.squareVariationId),
      ),
    ]);

  const staged: ShopifyAuthorityStagedEntry[] = [];
  const skipped: string[] = [];
  const unsupported: string[] = [];
  for (const link of links) {
    // Reject a fraction-permitting variation FIRST (mirrors the preview): its
    // count can't round-trip through Shopify's integer stock, so it is never
    // staged or baselined. Both signals are honored — the live Square count
    // (signal #1) and the cached measurement precision (signal #2) — so the
    // write path matches exactly what the merchant reviewed in the preview.
    const squareCount = countsByVariation
      .get(link.squareVariationId)
      ?.get(squareLocationId);
    if (
      classifyFractionalSupport({
        squareQty: squareCount,
        measurementPrecision:
          precisionByVariationId.get(link.squareVariationId) ?? null,
      }) === UNSUPPORTED_FRACTIONAL_INVENTORY
    ) {
      unsupported.push(link.id);
      continue;
    }
    const available = availableByItemId.get(link.inventoryItemId as string);
    if (available === undefined) {
      skipped.push(link.id);
      continue;
    }
    staged.push({
      variantLinkId: link.id,
      inventoryItemId: link.inventoryItemId as string,
      squareVariationId: link.squareVariationId,
      // Shopify allows negative available; Square counts cannot go below
      // zero, so the assert clamps and the watermark takes the clamped
      // value. The next Shopify event then re-sends the difference as a
      // delta, which Square composes as far as its floor allows.
      quantity: roundQty(available),
      changeFromQuantity: null,
    });
  }

  if (unsupported.length > 0) {
    // Reject fraction-permitting variations for good: never baseline them, and
    // clear any fossil watermark so the live paths stay inert (a null watermark
    // routes their first event to the adopt-only branch).
    await prisma.variantLink.updateMany({
      where: { id: { in: unsupported } },
      data: { lastSyncedQty: null, lastSyncedAt: null },
    });
    await logSyncEvent(prisma, {
      shop,
      direction: "RECONCILE",
      status: "CONFLICT",
      delta: unsupported.length,
      error: fractionalSkipMessage(unsupported.length),
    });
  }

  // Every link was rejected as fractional — a completed run that synced
  // nothing, distinct from the wrong-mapping tripwire below.
  if (staged.length === 0 && unsupported.length === links.length) {
    return { status: "completed", pushed: 0, errors: 0 };
  }

  // Wrong-mapping tripwire, mirrored from the Square-authoritative
  // reconcile: linked variants exist but Shopify stocks NONE of them at the
  // mapped location. The likeliest cause is the wrong Shopify location in
  // Settings; proceeding would do nothing useful.
  if (staged.length === 0) {
    await logSyncEvent(prisma, {
      shop,
      direction: "RECONCILE",
      status: "ERROR",
      delta: links.length,
      error:
        "No Shopify inventory found at the mapped location for any linked product. Check the Shopify location selected in Settings.",
    });
    return { status: "completed", pushed: 0, errors: links.length };
  }

  if (skipped.length > 0) {
    // A fossil watermark on a deliberately-skipped link is a live hazard:
    // when the merchant later flips tracking on, Shopify initializes
    // available to 0 and the forward path would compute 0 minus the fossil
    // as a huge phantom delta into Square. A null watermark routes that
    // first event to the adopt-only branch instead.
    await prisma.variantLink.updateMany({
      where: { id: { in: skipped } },
      data: { lastSyncedQty: null, lastSyncedAt: null },
    });
    await logSyncEvent(prisma, {
      shop,
      direction: "RECONCILE",
      status: "CONFLICT",
      delta: skipped.length,
      error: `${skipped.length} linked ${
        skipped.length === 1 ? "product isn't" : "products aren't"
      } stocked at the mapped Shopify location and ${
        skipped.length === 1 ? "was" : "were"
      } left untouched. Track ${
        skipped.length === 1 ? "its" : "their"
      } inventory in Shopify to include ${skipped.length === 1 ? "it" : "them"}.`,
    });
  }

  let pushed = 0;
  let errors = 0;

  await reportReconcileProgress(onProgress, 0, staged.length);
  for (const batch of chunk(staged, SQUARE_BATCH_SIZE)) {
    await assertOwnsSyncLock(shop, runId);
    // One report per iteration covers every outcome branch below; see the note
    // on the Square-authoritative loop.
    await reportReconcileProgress(onProgress, pushed + errors, staged.length);

    // Fresh key per batch is safe here, unlike the delta path: re-asserting an
    // absolute PHYSICAL_COUNT is idempotent by value. A batch spans many links,
    // so the row's variantLinkId is null and the affected variations live in
    // requestBody; sourceEventId is the reconcile run id.
    const idempotencyKey = crypto.randomUUID();
    const requestBody = JSON.stringify({
      idempotency_key: idempotencyKey,
      changes: batch.map((entry) => ({
        type: "PHYSICAL_COUNT",
        physical_count: {
          catalog_object_id: entry.squareVariationId,
          state: "IN_STOCK",
          location_id: squareLocationId,
          quantity: String(entry.quantity),
          occurred_at: new Date().toISOString(),
        },
      })),
    });

    // Ledgered send (to-do.md P1-1.2 + P1-1.4): records durable intent before
    // the send, sends the stored body/key, classifies truthfully, and verifies
    // an ambiguous outcome against Square using the STORED targets.
    const { result, message, targets } = await runLedgeredSquareInventoryChange(
      {
        provider: "SQUARE",
        direction: "RECONCILE",
        operation: "squareInventoryChangesBatchCreate",
        idempotencyKey,
        sourceEventId: runId,
        shop,
        variantLinkId: null,
        requestBody,
        // Immutable PHYSICAL_COUNT verification context, persisted at CREATE: an
        // absolute assert overwrites any prior value, so base is null (no
        // not-landed base) and target is each link's staged quantity. The Square
        // variation id travels in the provider inventory identity field. Read
        // back from the ledger to classify and commit.
        verification: {
          authority: "RECONCILE_SET",
          items: batch.map((entry) => ({
            variantLinkId: entry.variantLinkId,
            inventoryItemId: entry.squareVariationId,
            locationId: squareLocationId,
            base: null,
            target: entry.quantity,
          })),
        },
      },
      {
        // Bind the STORED context to THIS batch before any IO — authority,
        // count, and every link/variation/location must match (a bijection);
        // only the target quantities may differ on a replay.
        project: (stored) =>
          projectReconcileTargets(stored, batch, squareLocationId),
        onBeforeSend: (targets) => {
          // These writes fire Square count events; register the expected values
          // from the AUTHORITATIVE stored targets (after begin, before the send)
          // so the echoes absorb even when they outrun the watermark commit.
          // Reconcile mints a fresh key per batch, so it never replays and stored
          // == live, but we register from stored for the same invariant.
          registerRecentPush("SQUARE", storedTargetsToEchoEntries(targets));
        },
      },
    );

    if (result === "ambiguous") {
      // RECONCILING: the assert MAY have landed, so Square may still fire count
      // echoes. KEEP the registrations so those echoes are absorbed rather than
      // reversed into phantom deltas; do NOT commit the watermark. A P1-1.5
      // reconciliation resolves the durable RECONCILING rows.
      errors += batch.length;
      await logSyncEvent(prisma, {
        shop,
        direction: "RECONCILE",
        status: "ERROR",
        delta: batch.length,
        error: message ?? "Square inventory write unresolved",
      });
      continue;
    }

    if (result !== "success") {
      // A definitive rejection (or a read that proved the untouched base), the
      // fail-closed projection, or a failed durable record: nothing landed, so no
      // echo is coming — clear the echo registration and do NOT commit.
      unregisterRecentPush("SQUARE", batch);
      errors += batch.length;
      await logSyncEvent(prisma, {
        shop,
        direction: "RECONCILE",
        status: "ERROR",
        delta: batch.length,
        error: message ?? `Square inventory write ${result}`,
      });
      continue;
    }

    // Commit the AUTHORITATIVE stored targets, mapped to the batch by stable
    // VariantLink identity — never the live batch by array position. The
    // projector already proved the membership matches, so this should always
    // map; if a LANDED write's commit somehow cannot, RETAIN the echo
    // registration (a landed write's echo is coming — unregistering would let it
    // reverse into a phantom delta) and leave the row for a P1-1.5 reconcile.
    const committed = mapStoredTargetsToBatch(batch, targets);
    if (!committed) {
      errors += batch.length;
      await logSyncEvent(prisma, {
        shop,
        direction: "RECONCILE",
        status: "ERROR",
        delta: batch.length,
        error:
          "landed reconcile batch could not map stored verification targets for commit",
      });
      continue;
    }
    // linkLocksHeld: the wrapper below already holds every one of these links'
    // locks, and withLinkLock is non-reentrant.
    await commitPushSuccess(
      prisma,
      shop,
      committed,
      "RECONCILE",
      baselineAt,
      true,
    );
    pushed += batch.length;
  }

  await reportReconcileProgress(onProgress, pushed + errors, staged.length);
  return { status: "completed", pushed, errors };
}

/** Entry point for the Shopify-authoritative reconcile. The SyncLock only
 *  excludes another reconciliation; the live webhook consumers serialize on the
 *  per-link locks, so hold exactly those locks from before the Shopify snapshot
 *  through the Square PHYSICAL_COUNT and the watermark commit. Without this a
 *  webhook delta arriving after the snapshot is erased by the absolute assert
 *  and its newer watermark is replaced by the snapshot's stale value. */
async function runShopifyAuthorityReconciliation(
  shop: string,
  runId: string,
  config: SyncConfig,
  admin: AdminGraphqlClient,
  links: Array<{
    id: string;
    squareVariationId: string;
    inventoryItemId: string | null;
  }>,
  onProgress?: ReconcileProgressReporter,
): Promise<ReconcileOutcome> {
  return withLinkLocks(
    links.map((link) => link.id),
    () =>
      runShopifyAuthorityReconciliationUnlocked(
        shop,
        runId,
        config,
        admin,
        links,
        onProgress,
      ),
  );
}

/** Distinguishes "the reconcile ran" from "it never started". Callers that
 *  act on a clean run — the baseline stamp above all — must check for
 *  `completed`, not just zero errors: a busy lock, a missing mapping, an
 *  operator suspension or a confirmed billing denial also produce zero errors,
 *  and stamping a baseline that never ran would unlock automatic sync on
 *  nothing. */
export interface ReconcileOutcome {
  status:
    | "completed"
    | "busy"
    | "not_configured"
    | "suspended"
    /** A CONFIRMED App Pricing denial (never a merely unverifiable check) —
     *  the merchant has no active subscription, so no cross-platform write may
     *  run. Reached only through the allowUnenabled baseline path; the enabled
     *  paths see the same denial folded into config.enabled and report
     *  "not_configured". */
    | "billing_denied";
  pushed: number;
  errors: number;
}

/** Coarse progress of one reconcile run: how many staged links have been
 *  attempted (committed OR failed) out of the total staged. Reported around
 *  every batch so the durable reconcile job (to-do.md P2-8.2) can publish real
 *  numbers to the Settings modal instead of an open-ended spinner. */
interface ReconcileProgress {
  done: number;
  total: number;
}

export type ReconcileProgressReporter = (
  progress: ReconcileProgress,
) => void | Promise<void>;

/** Progress is TELEMETRY, never a control path: a reporter that throws (a lost
 *  job lease, a DB blip) must not abort a run that is part-way through writing
 *  stock, so failures are logged and swallowed. */
async function reportReconcileProgress(
  onProgress: ReconcileProgressReporter | undefined,
  done: number,
  total: number,
): Promise<void> {
  if (!onProgress) return;
  try {
    await onProgress({ done, total });
  } catch (error) {
    console.error("Reconcile progress reporter failed", error);
  }
}

async function runReconciliation(
  shop: string,
  runId: string,
  requireEnabled: boolean,
  baselinedOnly: boolean,
  onProgress?: ReconcileProgressReporter,
): Promise<ReconcileOutcome> {
  const config = await getSyncConfig(shop);
  // The Square-authoritative reconcile only writes Shopify, so it needs
  // `enabled` but not canWriteSquareInventory; the Shopify-authoritative
  // one writes Square and gates on the scope itself. The baseline-confirm
  // flow runs BEFORE the toggle is on (confirming is what unlocks it), so
  // it passes requireEnabled=false and gates on the mapping alone.
  if (requireEnabled) {
    if (!config.enabled) {
      return { status: "not_configured", pushed: 0, errors: 0 };
    }
  } else if (!config.squareLocationId || !config.shopifyLocationGid) {
    return { status: "not_configured", pushed: 0, errors: 0 };
  }

  const { admin } = await unauthenticated.admin(shop);
  await backfillInventoryItemIds(admin, shop);

  // Reconciliation writes stock, so it is bound to live identity: only ACTIVE
  // links participate — a tombstoned link (P1-4) is excluded so a reviewed
  // baseline never reconciles against a dead pair.
  const links = await prisma.variantLink.findMany({
    where: {
      shop,
      status: "ACTIVE",
      inventoryItemId: { not: null },
      // The scheduled repair may only touch links covered by a merchant-
      // reviewed baseline (lastSyncedQty is the watermark AND the consent
      // marker). Interactive confirmation deliberately includes new links so
      // it can establish their first watermark.
      ...(baselinedOnly ? { lastSyncedQty: { not: null } } : {}),
    },
    select: { id: true, squareVariationId: true, inventoryItemId: true },
  });
  // Zero links is a completed (vacuous) run, not a refusal — the preview
  // showed the merchant an empty diff and they confirmed it.
  if (links.length === 0) return { status: "completed", pushed: 0, errors: 0 };

  if (config.authority === "SHOPIFY") {
    return runShopifyAuthorityReconciliation(
      shop,
      runId,
      config,
      admin,
      links,
      onProgress,
    );
  }

  // Everything from here down WRITES Shopify — inventoryItemUpdate to turn
  // tracking on, then inventorySetQuantities — so it needs write_inventory the
  // way the Shopify-authoritative reconcile above needs the Square write scope
  // (to-do.md P1-3.3). Reported as errors on every link rather than a hollow
  // "completed, 0 pushed": a run that wrote nothing because it was not allowed
  // to must never be mistaken for a run that found nothing to do, because that
  // is precisely what would stamp a baseline and unlock automatic sync.
  if (!config.canWriteShopifyInventory) {
    await logSyncEvent(prisma, {
      shop,
      direction: "RECONCILE",
      status: "ERROR",
      error:
        "Shopify inventory write permission is required to push Square stock to Shopify. Open Quadru from the Shopify admin and approve the updated permissions.",
    });
    return { status: "completed", pushed: 0, errors: links.length };
  }

  const squareLocationId = config.squareLocationId as string;
  const shopifyLocationGid = config.shopifyLocationGid as string;

  // Captured BEFORE the source-side read: an event arriving after the read
  // carries a newer timestamp and keeps passing the ordering guard, while
  // anything older is already reflected in (or superseded by) the counts
  // fetched below and gets dropped by the baseline stamp in
  // commitPushSuccess.
  const baselineAt = new Date();
  const [countsByVariation, precisionByVariationId] = await Promise.all([
    fetchInventoryByLocation(
      shop,
      links.map((link) => link.squareVariationId),
    ),
    loadMeasurementPrecision(
      shop,
      links.map((link) => link.squareVariationId),
    ),
  ]);

  // Reconciliation asserts Square's truth — no echo skip, CAS disabled — but
  // ONLY for variations Square actually reports a count for at the mapped
  // location. An absent count means Square doesn't track that variation
  // there (inventory tracking off, or stocked at another location), and
  // asserting it as zero would wipe real Shopify stock the merchant
  // maintains outside Square. Explicit zero counts still push as zero.
  const staged: StagedInventoryEntry[] = [];
  const unsupported: string[] = [];
  for (const link of links) {
    const count = countsByVariation
      .get(link.squareVariationId)
      ?.get(squareLocationId);
    // Reject a fractional variation FIRST (mirrors the preview): a non-integral
    // count, or a fraction-permitting unit, can't be asserted onto Shopify's
    // integer stock without silently rounding on every event.
    if (
      classifyFractionalSupport({
        squareQty: count,
        measurementPrecision:
          precisionByVariationId.get(link.squareVariationId) ?? null,
      }) === UNSUPPORTED_FRACTIONAL_INVENTORY
    ) {
      unsupported.push(link.id);
      continue;
    }
    if (count === undefined) continue;
    staged.push({
      variantLinkId: link.id,
      inventoryItemId: link.inventoryItemId as string,
      quantity: roundQty(count),
      changeFromQuantity: null,
    });
  }

  if (unsupported.length > 0) {
    // Reject fractional variations for good: never baseline them, and clear any
    // fossil watermark so the live paths stay inert (a null watermark routes
    // their first event to the adopt-only branch).
    await prisma.variantLink.updateMany({
      where: { id: { in: unsupported } },
      data: { lastSyncedQty: null, lastSyncedAt: null },
    });
    await logSyncEvent(prisma, {
      shop,
      direction: "RECONCILE",
      status: "CONFLICT",
      delta: unsupported.length,
      error: fractionalSkipMessage(unsupported.length),
    });
  }

  // Every link was rejected as fractional — a completed run that synced
  // nothing, distinct from the wrong-mapping tripwire below.
  if (staged.length === 0 && unsupported.length === links.length) {
    return { status: "completed", pushed: 0, errors: 0 };
  }

  // Wrong-mapping tripwire: linked variants exist but Square reports no
  // inventory at the mapped location for ANY of them. The likeliest cause is
  // the wrong Square location selected in Settings, and proceeding would do
  // nothing useful; surface it instead of logging a hollow success.
  if (staged.length === 0) {
    await logSyncEvent(prisma, {
      shop,
      direction: "RECONCILE",
      status: "ERROR",
      delta: links.length,
      error:
        "No Square inventory found at the mapped location for any linked product. Check the Square location selected in Settings.",
    });
    return { status: "completed", pushed: 0, errors: links.length };
  }

  // Tracking is flipped LAST, and only over the STAGED set. Enabling tracking
  // initializes Shopify's available to 0, so doing it across every link before
  // Square's counts are even read turns a mis-picked Square location into a
  // catalog-wide unsellable flip with no undo — the same hazard the
  // Shopify-authoritative branch refuses outright. A staged link is one Square
  // reports a usable count for at the mapped location, i.e. exactly one this
  // run is about to write anyway.
  await ensureItemsTracked(
    admin,
    shop,
    staged.map((entry) => ({
      variantLinkId: entry.variantLinkId,
      inventoryItemId: entry.inventoryItemId,
    })),
  );

  let pushed = 0;
  let errors = 0;

  // Reported at the TOP of each batch (and once after the loop) rather than
  // after every outcome branch: the branches all `continue`, so a single
  // report per iteration covers every path without threading a call through
  // each one.
  await reportReconcileProgress(onProgress, 0, staged.length);
  for (const batch of chunk(staged, INVENTORY_BATCH_SIZE)) {
    await assertOwnsSyncLock(shop, runId);
    await reportReconcileProgress(onProgress, pushed + errors, staged.length);

    // Same echo pre-registration as pushBatch: these writes fire
    // inventory_levels/update webhooks too.
    registerRecentPush("SHOPIFY", batch);
    const result = await executeInventorySetQuantities(
      admin,
      batch,
      shopifyLocationGid,
      { shop, direction: "RECONCILE", sourceEventId: runId },
    );
    // A reconcile assert is non-CAS (base null): the runner never CAS-splits or
    // mints a successor here, so only a committed success advances the baseline.
    // Anything else fails closed and is logged — but a RECONCILING (may-have-
    // landed) outcome KEEPS its echo registration until it TTL-expires, so a landed
    // reconcile write is absorbed, not replayed into Square; a definite non-landed
    // outcome unregisters.
    if (!result.authorizesWatermark) {
      if (!outcomeMayHaveLanded(result)) {
        unregisterRecentPush("SHOPIFY", batch);
      }
      errors += batch.length;
      await logSyncEvent(prisma, {
        shop,
        direction: "RECONCILE",
        status: "ERROR",
        delta: batch.length,
        error: describeInventoryResolution(result),
      });
      continue;
    }

    await commitPushSuccess(prisma, shop, batch, "RECONCILE", baselineAt);
    pushed += batch.length;
  }

  await reportReconcileProgress(onProgress, pushed + errors, staged.length);
  return { status: "completed", pushed, errors };
}

/** IO entry point: pushes the authoritative side's current truth to every
 *  linked variant at the mapped locations. Resolves its own admin client —
 *  callers (Settings' enable toggle and confirm flow) may fire it detached.
 *  Never throws: every failure is recorded as a SyncEvent instead.
 *  `allowUnenabled` is for the baseline confirm, which runs before the
 *  toggle unlocks; live webhook paths stay gated on the toggle. */
export async function reconcileInventory(
  shop: string,
  options: {
    allowUnenabled?: boolean;
    /** Restricts an automatic repair to links already covered by a reviewed
     *  baseline: a null lastSyncedQty is the marker for a link the merchant has
     *  never confirmed, and the timer must not assert stock on one. The
     *  merchant-confirmed flow leaves this false, because establishing the
     *  first watermark for a newly linked variant is exactly its job. */
    baselinedOnly?: boolean;
    /** Optional progress sink (the durable reconcile job, P2-8.2). Purely
     *  observational — see reportReconcileProgress. */
    onProgress?: ReconcileProgressReporter;
  } = {},
): Promise<ReconcileOutcome> {
  // OPERATOR suspension, enforced HERE rather than only through config.enabled,
  // and deliberately ahead of the allowUnenabled branch below.
  //
  // This is the whole reason the column exists. allowUnenabled makes the
  // baseline path skip `enabled`, so folding the suspension into `enabled`
  // alone would leave the durable RECONCILE_INVENTORY job (the one carrying a
  // queue of confirmed baselines during an incident) writing stock after the
  // operator believed writes had stopped. The merchant's own toggle must NOT be
  // checked here for exactly the same reason it never was: a first baseline
  // legitimately runs while that toggle is off, because confirming it is what
  // unlocks it.
  //
  // A suspended reconcile writes nothing and never acquires the sync lock, so
  // it cannot block a run that becomes legitimate again the moment the hold is
  // cleared. Read-only preview (previewReconciliation) stays ungated: an
  // operator hold on writes is not a reason to stop a merchant seeing the diff.
  //
  // Read straight from the settings row rather than through getSyncConfig,
  // which caches for 30s and is kept warm by the webhook paths sharing this
  // process: a containment check must not answer from a snapshot taken before
  // the hold, or a baseline claimed inside that window sweeps the whole store
  // after the operator believed writes had stopped. Same rule as the import
  // path's pre-write read (import-from-square.ts). One uncached row read per
  // reconcile is nothing next to the sweep that follows.
  let suspendedAt: Date | null;
  try {
    suspendedAt = (await getShopSettings(shop)).inventorySyncSuspendedAt;
  } catch (error) {
    // Can't know whether a hold is in place — report busy, which no caller may
    // treat as a clean completed run, rather than throwing out of a function
    // documented (and fired detached) as never throwing. Guarded exactly like
    // acquireSyncLock below, and for the same reason: the raw error would
    // otherwise land in SyncJob.lastError and the merchant's banner.
    logReconcileFailure("suspension-read-failed", shop, error);
    return { status: "busy", pushed: 0, errors: 0 };
  }
  if (suspendedAt !== null) {
    return { status: "suspended", pushed: 0, errors: 0 };
  }

  // The ENTITLEMENT, checked here for the allowUnenabled path only — the same
  // shape of hole the suspension check above exists to close, one gate along.
  //
  // allowUnenabled exists so a first baseline can run before the merchant's
  // toggle unlocks (confirming it is what unlocks it), and that legitimately
  // skips config.enabled. But entitlement is NOT the merchant's toggle: it is
  // whether this store may use the app at all. A durable RECONCILE_INVENTORY
  // job can sit in the queue — or keep retrying — past a cancellation, and a
  // baseline that wrote stock cross-platform (and stamped the watermark that
  // unlocks automatic sync) after the subscription ended is a write nobody was
  // entitled to.
  //
  // The enabled paths need nothing here: for them the same denial is already
  // the fourth conjunct of getSyncConfig().enabled, so they stop below with
  // "not_configured".
  //
  // Same fail-open-on-unverified policy as confirmedBillingDenial itself: only
  // a resolved denial refuses, because a Partner API outage must not halt a
  // paying merchant's baseline. And refused BEFORE the sync lock, like the
  // suspension above, so a denied run leaves no lock behind to block the run it
  // is entitled to the moment a plan is chosen.
  if (options.allowUnenabled && (await confirmedBillingDenial(shop))) {
    return { status: "billing_denied", pushed: 0, errors: 0 };
  }

  const runId = crypto.randomUUID();

  let acquired: boolean;
  try {
    acquired = await acquireSyncLock(shop, runId);
  } catch (error) {
    logReconcileFailure("sync-lock-acquire-failed", shop, error);
    // Can't know whether another run holds the lock — report busy, which no
    // caller may treat as a clean completed run.
    return { status: "busy", pushed: 0, errors: 0 };
  }
  if (!acquired) return { status: "busy", pushed: 0, errors: 0 };

  try {
    return await runReconciliation(
      shop,
      runId,
      !options.allowUnenabled,
      options.baselinedOnly ?? false,
      options.onProgress,
    );
  } catch (error) {
    if (error instanceof SyncLockLostError) {
      return { status: "busy", pushed: 0, errors: 0 };
    }
    logReconcileFailure("reconciliation-failed", shop, error);
    await logSyncEvent(prisma, {
      shop,
      direction: "RECONCILE",
      status: "ERROR",
      error: toErrorMessage(error),
    }).catch(() => {});
    return { status: "completed", pushed: 0, errors: 1 };
  } finally {
    await releaseSyncLock(shop, runId);
  }
}

// -----------------------------------------------------------------------
// Reconcile preview — the dry-run half of the consent layer. Reads both
// sides exactly the way runReconciliation would, computes the same
// per-link outcomes, and writes NOTHING: no lock, no watermarks, no
// SyncEvents. The merchant confirms this diff before the first baseline
// sync ever touches stock.
// -----------------------------------------------------------------------

export interface ReconcilePreviewLinkInput {
  variantLinkId: string;
  /** Square's IN_STOCK count at the mapped location; undefined when Square
   *  doesn't track this variation there. */
  squareQty: number | undefined;
  /** Shopify's available at the mapped location; undefined when the item is
   *  untracked or has no level there. */
  shopifyQty: number | undefined;
  /** Cached Square measurement-unit precision (SquareVariation
   *  .measurementPrecision). > 0 marks the variation UNSUPPORTED_FRACTIONAL_-
   *  INVENTORY even when today's count is whole; null when there is no unit or
   *  it has not been cached yet. */
  measurementPrecision: number | null;
}

export interface ReconcilePreviewPlanEntry {
  variantLinkId: string;
  /** change: the baseline would write toQty over fromQty at the secondary
   *  platform. in_sync: both sides already agree. skipped: the authoritative
   *  side has no quantity here, and reconcile leaves the link untouched.
   *  unsupported_fractional: the variation holds (or its unit permits)
   *  fractional inventory Shopify's integer stock can't represent, so the
   *  baseline refuses to sync it — it is never staged or baselined. */
  outcome: "change" | "in_sync" | "skipped" | "unsupported_fractional";
  fromQty: number | null;
  toQty: number | null;
}

/** Pure: mirrors runReconciliation's per-link decisions without IO. Under
 *  SQUARE authority Square's count lands on Shopify; under SHOPIFY authority
 *  Shopify's level lands on Square (clamped at zero, same as the assert).
 *  A fractional-unsupported variation is rejected FIRST in either mode — its
 *  count can never round-trip through Shopify's integer stock, so it is never
 *  synced regardless of which side is authoritative.
 *  An absent authoritative quantity is a skip in both modes — asserting a
 *  fabricated zero is exactly the stock wipe reconcile refuses to do. An
 *  absent secondary quantity still changes (fromQty null): the write
 *  initializes stock the secondary side doesn't track yet. */
export function planReconcilePreview(
  authority: "SQUARE" | "SHOPIFY",
  links: ReconcilePreviewLinkInput[],
): ReconcilePreviewPlanEntry[] {
  return links.map((link) => {
    const sourceQty = authority === "SQUARE" ? link.squareQty : link.shopifyQty;
    const destQty = authority === "SQUARE" ? link.shopifyQty : link.squareQty;

    // Fractional support is keyed off Square's data (its count + the unit's
    // precision) and is independent of authority: a variation Shopify can't
    // represent must not be synced in EITHER direction.
    if (
      classifyFractionalSupport({
        squareQty: link.squareQty,
        measurementPrecision: link.measurementPrecision,
      }) === UNSUPPORTED_FRACTIONAL_INVENTORY
    ) {
      return {
        variantLinkId: link.variantLinkId,
        outcome: "unsupported_fractional" as const,
        fromQty: destQty === undefined ? null : roundQty(destQty),
        toQty: null,
      };
    }

    if (sourceQty === undefined) {
      return {
        variantLinkId: link.variantLinkId,
        outcome: "skipped" as const,
        fromQty: destQty === undefined ? null : roundQty(destQty),
        toQty: null,
      };
    }

    const target = roundQty(sourceQty);
    const from = destQty === undefined ? null : roundQty(destQty);
    return {
      variantLinkId: link.variantLinkId,
      outcome: from === target ? ("in_sync" as const) : ("change" as const),
      fromQty: from,
      toQty: target,
    };
  });
}

/** The link columns both plan builders read. Narrower than VariantLink so a
 *  caller can pass whatever select it already ran. */
export interface ReconcilePreviewLinkRow {
  id: string;
  squareVariationId: string;
  inventoryItemId: string | null;
}

/**
 * Pure: pair each link with the two platforms' quantities at the MAPPED
 * locations and its cached measurement precision — the exact input
 * planReconcilePreview expects.
 *
 * Written once because both callers (the merchant-facing preview here and the
 * scheduled drift detection in reconciliation-schedule.ts) have to read the
 * same three sources the same way; two copies of this mapping is two chances
 * for one of them to look up the wrong location or forget the precision (which
 * is what decides UNSUPPORTED_FRACTIONAL, P1-5).
 */
export function buildReconcilePreviewInputs(params: {
  links: ReconcilePreviewLinkRow[];
  /** Square IN_STOCK counts, keyed variation → location → quantity. */
  countsByVariation: Map<string, Map<string, number>>;
  /** Shopify available, keyed InventoryItem id. */
  availableByItemId: Map<string, number>;
  /** Cached SquareVariation.measurementPrecision, keyed variation id. */
  precisionByVariationId: Map<string, number | null>;
  squareLocationId: string;
}): ReconcilePreviewLinkInput[] {
  return params.links.map((link) => ({
    variantLinkId: link.id,
    squareQty: params.countsByVariation
      .get(link.squareVariationId)
      ?.get(params.squareLocationId),
    shopifyQty:
      link.inventoryItemId == null
        ? undefined
        : params.availableByItemId.get(link.inventoryItemId),
    measurementPrecision:
      params.precisionByVariationId.get(link.squareVariationId) ?? null,
  }));
}

/** The plan's outcomes, tallied. One counter per member of the outcome union —
 *  see summarizeReconcilePlan for why that matters. */
export interface ReconcilePlanSummary {
  total: number;
  willChange: number;
  inSync: number;
  skipped: number;
  unsupportedFractional: number;
}

/**
 * Pure: bucket a plan by outcome. The switch is EXHAUSTIVE over
 * ReconcilePreviewPlanEntry["outcome"] — a new member is a compile error here
 * rather than a silent reclassification at whichever consumer forgot it. That
 * is not hypothetical: the scheduled drift detector used to fold
 * `unsupported_fractional` into `skipped` with an `else` while the merchant's
 * preview counted it separately, so the same plan produced two different
 * stories depending on who asked.
 */
export function summarizeReconcilePlan(
  plan: ReconcilePreviewPlanEntry[],
): ReconcilePlanSummary {
  const summary: ReconcilePlanSummary = {
    total: plan.length,
    willChange: 0,
    inSync: 0,
    skipped: 0,
    unsupportedFractional: 0,
  };
  for (const entry of plan) {
    switch (entry.outcome) {
      case "change":
        summary.willChange += 1;
        break;
      case "in_sync":
        summary.inSync += 1;
        break;
      case "skipped":
        summary.skipped += 1;
        break;
      case "unsupported_fractional":
        summary.unsupportedFractional += 1;
        break;
      default: {
        const unhandled: never = entry.outcome;
        throw new Error(`unhandled reconcile outcome: ${String(unhandled)}`);
      }
    }
  }
  return summary;
}

/** The diff table stays reviewable; past this the summary counts carry the
 *  rest of the story. */
const PREVIEW_CHANGES_CAP = 100;

// -----------------------------------------------------------------------
// Preview→confirm binding. A confirm request must present the token its
// preview issued, and the token pins the regime (authority + location pair)
// the merchant reviewed. Confirming rejects when the token is missing,
// expired, already used, or the regime has changed since — so a bare
// confirm-sync request can never skip review, and a review can never
// authorize writes under settings it wasn't shown. Quantities are
// deliberately NOT pinned: a live store moves between review and click (a
// POS sale mid-review is normal), and the preview says so. In-process by
// design — single-process is a stated assumption of this app (see the
// sweep cache in catalog-compare.ts); a restart just asks for a re-review.
// -----------------------------------------------------------------------

const PREVIEW_TOKEN_TTL_MS = 10 * 60 * 1000;

interface PreviewTokenRecord {
  shop: string;
  authority: "SQUARE" | "SHOPIFY";
  squareLocationId: string;
  shopifyLocationGid: string;
  expiresAt: number;
}

const previewTokens = new Map<string, PreviewTokenRecord>();

function issuePreviewToken(
  record: Omit<PreviewTokenRecord, "expiresAt">,
): string {
  // Lazy prune keeps the map from accumulating abandoned reviews.
  for (const [token, entry] of previewTokens) {
    if (entry.expiresAt < Date.now()) previewTokens.delete(token);
  }
  const token = crypto.randomUUID();
  previewTokens.set(token, {
    ...record,
    expiresAt: Date.now() + PREVIEW_TOKEN_TTL_MS,
  });
  return token;
}

/** One-shot: a valid token is deleted on read, so a double-submitted
 *  confirm can't run the baseline twice off one review. */
export function consumePreviewToken(
  token: string,
  shop: string,
): Omit<PreviewTokenRecord, "expiresAt"> | null {
  const record = previewTokens.get(token);
  if (!record) return null;
  previewTokens.delete(token);
  if (record.shop !== shop) return null;
  if (record.expiresAt < Date.now()) return null;
  return {
    shop: record.shop,
    authority: record.authority,
    squareLocationId: record.squareLocationId,
    shopifyLocationGid: record.shopifyLocationGid,
  };
}

// -----------------------------------------------------------------------
// Bounded sweep of the process-local dedup / timer maps (P3-13.2).
//
// registerRecentPush adds one entry per outbound inventory write. A live
// entry is normally removed the moment its echo is absorbed (matchRecentPush)
// or the write definitively fails (unregisterRecentPush). But an entry whose
// echo never returns — the platform coalesced the change event, the merchant
// re-edited before the echo arrived, the process missed the delivery — is only
// dropped LAZILY, when that exact key is touched again by matchRecentPush. A
// link that pushes once and is never written again would leak its entry for the
// whole process lifetime; across many links that is unbounded growth. This
// sweep walks the maps on a timer and drops ONLY already-expired entries —
// precisely the ones matchRecentPush / consumePreviewToken would reject on
// access anyway. A live (unexpired) registration is ALWAYS retained, so echo
// suppression and the recent-push correctness are unchanged: the sweep can only
// remove state a lazy read would already have discarded. Single-process still
// holds (see the sweep cache in catalog-compare.ts); this only makes the
// in-process retention bounded, it does not make the state multi-instance.
// -----------------------------------------------------------------------

/** How often the worker runs sweepExpiredDedupState. One TTL of the shortest
 *  map (recent-push, 60s) bounds the worst-case retention of an expired entry
 *  to ~2x its TTL. */
export const DEDUP_SWEEP_INTERVAL_MS = 60_000;

export interface DedupSweepResult {
  recentPushesSwept: number;
  syncConfigsSwept: number;
  previewTokensSwept: number;
  /** Live entries still held after the sweep — surfaced so the worker can log
   *  unbounded growth if it ever appears. */
  recentPushesRemaining: number;
}

export function sweepExpiredDedupState(
  now: number = Date.now(),
): DedupSweepResult {
  let recentPushesSwept = 0;
  for (const [key, entry] of recentPushes) {
    if (entry.expiresAt < now) {
      recentPushes.delete(key);
      recentPushesSwept += 1;
    }
  }

  let syncConfigsSwept = 0;
  for (const [key, entry] of syncConfigCache) {
    if (entry.expiresAt < now) {
      syncConfigCache.delete(key);
      syncConfigsSwept += 1;
    }
  }

  let previewTokensSwept = 0;
  for (const [key, entry] of previewTokens) {
    if (entry.expiresAt < now) {
      previewTokens.delete(key);
      previewTokensSwept += 1;
    }
  }

  return {
    recentPushesSwept,
    syncConfigsSwept,
    previewTokensSwept,
    recentPushesRemaining: recentPushes.size,
  };
}

interface ReconcilePreviewChange {
  sku: string | null;
  name: string;
  fromQty: number | null;
  toQty: number;
}

interface ReconcilePreviewBlocked {
  sku: string | null;
  name: string;
  /** Always UNSUPPORTED_FRACTIONAL_INVENTORY today; a string field so the API
   *  result carries the machine-readable status the UI/consumers key off. */
  status: typeof UNSUPPORTED_FRACTIONAL_INVENTORY;
}

export interface ReconcilePreview {
  authority: "SQUARE" | "SHOPIFY";
  /** Linked variants the baseline would consider. */
  total: number;
  willChange: number;
  inSync: number;
  skipped: number;
  /** Linked variants rejected as UNSUPPORTED_FRACTIONAL_INVENTORY — fractional
   *  Square stock (or a fraction-permitting unit) Shopify can't represent, so
   *  the baseline never syncs or baselines them. */
  unsupportedFractional: number;
  changes: ReconcilePreviewChange[];
  /** The rejected variants (capped at PREVIEW_CHANGES_CAP), so the merchant can
   *  see exactly which products won't sync and why. */
  blocked: ReconcilePreviewBlocked[];
  /** True when `changes` was capped at PREVIEW_CHANGES_CAP rows. */
  truncated: boolean;
  /** True when `blocked` was capped at PREVIEW_CHANGES_CAP rows. */
  blockedTruncated: boolean;
  /** Presented back by the confirm request; see the binding note above. */
  confirmToken: string;
}

/** Read-only dry run of the baseline sync. Requires a mapped location pair
 *  (not the enable toggle — this is what unlocks it); throws on Shopify or
 *  Square read failures so the caller can show a real error instead of an
 *  empty diff. */
export async function previewReconciliation(
  shop: string,
): Promise<ReconcilePreview | null> {
  const config = await getSyncConfig(shop);
  if (!config.squareLocationId || !config.shopifyLocationGid) return null;

  const { admin } = await unauthenticated.admin(shop);
  // Same pre-step as the real reconcile, so the preview covers exactly the
  // links the confirm will (our-DB id backfill only; no stock writes).
  await backfillInventoryItemIds(admin, shop);

  const confirmToken = issuePreviewToken({
    shop,
    authority: config.authority,
    squareLocationId: config.squareLocationId,
    shopifyLocationGid: config.shopifyLocationGid,
  });

  // The preview must cover exactly the links the reconcile will act on, so it
  // applies the same ACTIVE gate: non-ACTIVE lifecycle states (P1-4) are not
  // live pairs and are kept out of the reviewed baseline.
  const links = await prisma.variantLink.findMany({
    where: { shop, status: "ACTIVE", inventoryItemId: { not: null } },
    select: { id: true, squareVariationId: true, inventoryItemId: true },
  });
  if (links.length === 0) {
    return {
      authority: config.authority,
      total: 0,
      willChange: 0,
      inSync: 0,
      skipped: 0,
      unsupportedFractional: 0,
      changes: [],
      blocked: [],
      truncated: false,
      blockedTruncated: false,
      confirmToken,
    };
  }

  const [countsByVariation, availableByItemId, variationRows] =
    await Promise.all([
      fetchInventoryByLocation(
        shop,
        links.map((link) => link.squareVariationId),
      ),
      fetchShopifyAvailableAtLocation(
        admin,
        links.map((link) => link.inventoryItemId as string),
        config.shopifyLocationGid,
      ),
      prisma.squareVariation.findMany({
        where: {
          shop,
          squareVariationId: {
            in: links.map((link) => link.squareVariationId),
          },
        },
        select: {
          squareVariationId: true,
          name: true,
          sku: true,
          measurementPrecision: true,
          item: { select: { name: true } },
        },
      }),
    ]);

  const precisionByVariationId = new Map(
    variationRows.map(
      (row) => [row.squareVariationId, row.measurementPrecision] as const,
    ),
  );

  const plan = planReconcilePreview(
    config.authority,
    buildReconcilePreviewInputs({
      links,
      countsByVariation,
      availableByItemId,
      precisionByVariationId,
      squareLocationId: config.squareLocationId,
    }),
  );

  const labelByVariationId = new Map(
    variationRows.map((row) => {
      const itemName = row.item.name;
      // "Item — Variation" unless the variation is Square's default single.
      const label =
        row.name && row.name !== "Regular"
          ? `${itemName} — ${row.name}`
          : itemName;
      return [row.squareVariationId, { label, sku: row.sku }] as const;
    }),
  );
  const variationIdByLinkId = new Map(
    links.map((link) => [link.id, link.squareVariationId]),
  );

  // Counts come from the shared tally; this loop only fills the two capped
  // display lists the merchant reads.
  const { willChange, inSync, skipped, unsupportedFractional } =
    summarizeReconcilePlan(plan);
  const changes: ReconcilePreviewChange[] = [];
  const blocked: ReconcilePreviewBlocked[] = [];
  const displayFor = (variantLinkId: string) => {
    const variationId = variationIdByLinkId.get(variantLinkId);
    return variationId ? labelByVariationId.get(variationId) : undefined;
  };
  for (const entry of plan) {
    if (entry.outcome === "unsupported_fractional") {
      if (blocked.length < PREVIEW_CHANGES_CAP) {
        const display = displayFor(entry.variantLinkId);
        blocked.push({
          sku: display?.sku ?? null,
          name: display?.label ?? "Linked product",
          status: UNSUPPORTED_FRACTIONAL_INVENTORY,
        });
      }
    } else if (entry.outcome === "change") {
      if (changes.length < PREVIEW_CHANGES_CAP) {
        const display = displayFor(entry.variantLinkId);
        changes.push({
          sku: display?.sku ?? null,
          name: display?.label ?? "Linked product",
          fromQty: entry.fromQty,
          toQty: entry.toQty as number,
        });
      }
    }
  }

  return {
    authority: config.authority,
    total: links.length,
    willChange,
    inSync,
    skipped,
    unsupportedFractional,
    changes,
    blocked,
    truncated: willChange > changes.length,
    blockedTruncated: unsupportedFractional > blocked.length,
    confirmToken,
  };
}

// -----------------------------------------------------------------------
// Backfill (pre-Phase-C groundwork, unchanged)
// -----------------------------------------------------------------------

const VARIANT_INVENTORY_ITEM_IDS_QUERY = `#graphql
  query QuadruVariantInventoryItemIds($ids: [ID!]!) {
    nodes(ids: $ids) {
      id
      ... on ProductVariant {
        inventoryItem {
          id
        }
      }
    }
  }
`;

interface VariantInventoryItemIdsResponseBody {
  data?: {
    nodes?: Array<{
      id?: string | null;
      inventoryItem?: { id?: string | null } | null;
    } | null> | null;
  };
  errors?: Array<{ message?: string }>;
}

/** Fill inventoryItemId on VariantLink rows that don't have it yet. Links
 *  created by import already carry it (recorded straight from the productSet
 *  response); auto and confirmed links come from the SKU sweep, which never
 *  saw an InventoryItem id. Called as a pre-sync step by reconcileInventory
 *  so every link is write-ready before Square's truth is pushed. */
export async function backfillInventoryItemIds(
  admin: AdminGraphqlClient,
  shop: string,
): Promise<number> {
  // Only ACTIVE links are worth healing: a tombstoned link (P1-4) never syncs,
  // so backfilling its InventoryItem id would spend Shopify reads on a dead
  // pair and could revive it into a later reconcile.
  const links = await prisma.variantLink.findMany({
    where: { shop, status: "ACTIVE", inventoryItemId: null },
    select: { id: true, shopifyVariantId: true },
  });
  if (links.length === 0) return 0;

  const linkIdByVariantId = new Map(
    links.map((link) => [link.shopifyVariantId, link.id]),
  );

  let updated = 0;
  for (const batch of chunk(
    links.map((link) => link.shopifyVariantId),
    CHUNK_SIZE,
  )) {
    const json =
      await runShopifyGraphqlRead<VariantInventoryItemIdsResponseBody>({
        admin,
        query: VARIANT_INVENTORY_ITEM_IDS_QUERY,
        variables: { ids: batch },
        operation: "variantInventoryItemIds",
        shop,
        failureLabel: "Shopify variant lookup",
      });
    if (json.errors?.length) {
      throw new Error(
        `Shopify variant lookup failed: ${json.errors
          .map((error) => error.message)
          .filter(Boolean)
          .join("; ")}`,
      );
    }

    // Batched, not one awaited round trip per row: a large SKU-swept catalog
    // can have thousands of unfilled links, and this runs ahead of every
    // reconciliation.
    const updates: Array<{ linkId: string; inventoryItemId: string }> = [];
    for (const node of json.data?.nodes ?? []) {
      const variantId = node?.id;
      const inventoryItemId = node?.inventoryItem?.id;
      if (!variantId || !inventoryItemId) continue;
      const linkId = linkIdByVariantId.get(variantId);
      if (!linkId) continue;
      updates.push({ linkId, inventoryItemId });
    }
    await Promise.all(
      updates.map((update) =>
        prisma.variantLink.update({
          where: { id: update.linkId },
          data: { inventoryItemId: update.inventoryItemId },
        }),
      ),
    );
    updated += updates.length;
  }

  return updated;
}
