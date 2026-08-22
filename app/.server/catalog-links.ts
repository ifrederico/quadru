import type { LinkStatus as LinkStatusEnum, Prisma } from "@prisma/client";

import prisma from "../db.server";
import {
  clearComparisonContextCache,
  getComparisonContext,
  pairUnambiguousSkus,
  type ComparisonContext,
} from "./catalog-compare";
import type { AdminGraphqlClient } from "./shopify-products";

// Durable identity links between the two catalogs (see ProductLink /
// VariantLink in prisma/schema.prisma). Links are written by the flows that
// *know* the pairing: import and export create the counterpart themselves,
// confirmSuggestedLink records a merchant's decision, and the automatic flow
// below admits only complete, globally unique one-to-one SKU sets.

export type ProductLinkSource = "IMPORT" | "EXPORT" | "CONFIRMED" | "AUTO";

// The link lifecycle itself is the Prisma LinkStatus enum, imported above as
// LinkStatusEnum. Values: ACTIVE | SOURCE_DELETED | TARGET_DELETED | BROKEN |
// DISCONNECTED (see LinkStatus in prisma/schema.prisma). It is not re-exported
// from here: every caller that needs the enum takes it from @prisma/client.

// The two catalog platforms a link spans. "SHOPIFY"/"SQUARE" match the strings
// used elsewhere (inventoryAuthority, SyncEvent.direction halves).
export type LinkPlatform = "SHOPIFY" | "SQUARE";

/** Which platform is the SOURCE and which is the TARGET of a link, keyed by how
 *  the link was created. This is the single code-side source of truth for the
 *  convention documented on ProductLink in prisma/schema.prisma; the lifecycle
 *  statuses SOURCE_DELETED / TARGET_DELETED are meaningless without it.
 *
 *  - IMPORT:    Quadru read a Square item and CREATED the Shopify product, so
 *               the Square item is the origin (SOURCE) and Shopify the created
 *               counterpart (TARGET).
 *  - EXPORT:    the mirror image — Quadru read a Shopify product and CREATED the
 *               Square item, so Shopify is SOURCE and Square is TARGET.
 *  - CONFIRMED: both objects pre-existed and a merchant matched them; there is
 *               no creation direction, so by convention SOURCE = Shopify (the
 *               shop we authenticate as, the merchant's primary catalog) and
 *               TARGET = Square.
 *  - AUTO:      same convention as CONFIRMED — pre-existing on both sides,
 *               SOURCE = Shopify, TARGET = Square.
 *
 *  Only IMPORT inverts the default (Shopify-source) orientation. */
export function linkSidesForSource(source: ProductLinkSource): {
  source: LinkPlatform;
  target: LinkPlatform;
} {
  return source === "IMPORT"
    ? { source: "SQUARE", target: "SHOPIFY" }
    : { source: "SHOPIFY", target: "SQUARE" };
}

/** Map an observed platform-side deletion to the lifecycle status that records
 *  it, honoring the per-source source/target convention above. Deleting the
 *  Square item of an IMPORT link is a SOURCE_DELETED; deleting the Square item
 *  of an EXPORT/CONFIRMED/AUTO link is a TARGET_DELETED. */
export function lifecycleStatusForDeletedPlatform(
  source: ProductLinkSource,
  deletedPlatform: LinkPlatform,
): "SOURCE_DELETED" | "TARGET_DELETED" {
  return linkSidesForSource(source).source === deletedPlatform
    ? "SOURCE_DELETED"
    : "TARGET_DELETED";
}

export interface DeletedObjectsTombstone {
  shop: string;
  /** Which platform's catalog objects were observed gone. */
  platform: LinkPlatform;
  /** Ids of the vanished objects on `platform`: Square catalog-item ids when
   *  platform === "SQUARE", Shopify product gids when platform === "SHOPIFY". */
  objectIds: string[];
  /** Audit detail recorded on every tombstoned link (statusReason) — WHY the
   *  object went away (which sweep/webhook observed it). */
  reason: string;
}

export interface TombstoneOutcome {
  /** SquareItem cache rows removed (0 for a Shopify-side deletion — Shopify
   *  has no per-object catalog cache table in this DB). */
  cacheItemsDeleted: number;
  productLinksTombstoned: number;
  variantLinksTombstoned: number;
}

// Prisma's default interactive-transaction budget is 5s. The Square full
// refresh feeds this every item that vanished since the last snapshot, which on
// a first sweep after a big catalog cleanup is thousands of rows across four
// statements — a P2028 there fails the whole refresh, where the pre-P1-4.2
// unbatched delete simply took as long as it took. Generous, not unbounded: a
// transaction that genuinely wedges still gives the connection back.
const TOMBSTONE_TRANSACTION_OPTIONS = {
  maxWait: 15_000,
  timeout: 120_000,
} as const;

async function runObjectTombstone(
  tx: Prisma.TransactionClient,
  { shop, platform, objectIds, reason }: DeletedObjectsTombstone,
): Promise<TombstoneOutcome> {
  // 1. Cache rows. Only Square is cached per-object here; deleting a SquareItem
  //    cascades its SquareVariation rows. A deleteMany over already-absent ids
  //    is a no-op, which is what makes a replayed delta window / webhook safe.
  let cacheItemsDeleted = 0;
  if (platform === "SQUARE") {
    const deleted = await tx.squareItem.deleteMany({
      where: { shop, squareItemId: { in: objectIds } },
    });
    cacheItemsDeleted = deleted.count;
  }

  // 2. Links. Transition every still-ACTIVE link that references a vanished
  //    object out of ACTIVE, keyed by the link's source orientation so the
  //    status distinguishes "the origin went away" (SOURCE_DELETED) from "the
  //    counterpart we created went away" (TARGET_DELETED). Only ACTIVE rows are
  //    touched: a link already tombstoned (an earlier sweep, or the other side
  //    disappearing first) keeps its original reason and timestamps, so the
  //    whole operation is idempotent.
  const idField = platform === "SQUARE" ? "squareItemId" : "shopifyProductId";
  const links = await tx.productLink.findMany({
    where: { shop, status: "ACTIVE", [idField]: { in: objectIds } },
    select: { id: true, source: true },
  });

  let productLinksTombstoned = 0;
  let variantLinksTombstoned = 0;
  if (links.length > 0) {
    const now = new Date();
    const idsByStatus = new Map<"SOURCE_DELETED" | "TARGET_DELETED", string[]>();
    for (const link of links) {
      const status = lifecycleStatusForDeletedPlatform(
        link.source as ProductLinkSource,
        platform,
      );
      const bucket = idsByStatus.get(status);
      if (bucket) bucket.push(link.id);
      else idsByStatus.set(status, [link.id]);
    }

    for (const [status, linkIds] of idsByStatus) {
      const stamp =
        status === "SOURCE_DELETED"
          ? { sourceDeletedAt: now }
          : { targetDeletedAt: now };
      // The `status: "ACTIVE"` predicate is repeated from the read above, and
      // that repetition is load-bearing. Prisma's interactive transactions run
      // at Postgres' default READ COMMITTED, so between the findMany and this
      // write another transaction (a second sweep observing the same deletion
      // from the other platform, a Shopify product-delete webhook, or a
      // merchant's disconnectProductLink) can commit a new status for the same
      // row. Keyed by id alone, this update would then overwrite that row's
      // status/statusReason/deletion side with whichever tombstone happened to
      // finish last — exactly the non-idempotent clobber the ACTIVE-only
      // contract documented above exists to prevent. With the predicate the
      // write matches zero rows instead and the first observation stands.
      // `shop` is repeated for the same defense-in-depth reason as the grain
      // write below.
      const product = await tx.productLink.updateMany({
        where: { shop, id: { in: linkIds }, status: "ACTIVE" },
        data: { status, statusReason: reason, ...stamp },
      });
      productLinksTombstoned += product.count;
      // The whole object disappeared, so every variant grain under it dies with
      // it — mark them with the parent's status. Variation-level divergence
      // while both parents survive (BROKEN) is a separate verification pass.
      // Its own `status: "ACTIVE"` guard is enough to make it race-safe: every
      // writer that moves a ProductLink out of ACTIVE moves its ACTIVE grains
      // in the SAME transaction (this function, disconnectProductLink), so a
      // parent that lost the race has no ACTIVE grains left for this to touch.
      const variant = await tx.variantLink.updateMany({
        where: { shop, productLinkId: { in: linkIds }, status: "ACTIVE" },
        data: { status, statusReason: reason, ...stamp },
      });
      variantLinksTombstoned += variant.count;
    }
  }

  return { cacheItemsDeleted, productLinksTombstoned, variantLinksTombstoned };
}

/** The single idempotent transaction P1-4.2 routes every "a catalog object
 *  disappeared" path through (Square full-sweep, Square delta, Shopify product
 *  deletion). In ONE transaction it deletes the local Square cache rows for the
 *  vanished ids (Square side only) and tombstones every ACTIVE ProductLink /
 *  VariantLink that referenced them — status SOURCE_DELETED / TARGET_DELETED per
 *  the link's orientation, with the deletion time and an audit `reason` — rather
 *  than leaving a dangling ACTIVE link or hard-deleting the audit trail.
 *
 *  Read-model invalidation (the Sidekick index rebuild and the in-memory
 *  comparison cache) is the caller's follow-up: those are heavy reads / process
 *  memory, not transactional DB writes, and every call site already performs
 *  them after the cache mutation. Pass `tx` to enlist in a caller's existing
 *  transaction; otherwise the writes run in their own. */
export function tombstoneDeletedObjects(
  input: DeletedObjectsTombstone,
  tx?: Prisma.TransactionClient,
): Promise<TombstoneOutcome> {
  if (input.objectIds.length === 0) {
    return Promise.resolve({
      cacheItemsDeleted: 0,
      productLinksTombstoned: 0,
      variantLinksTombstoned: 0,
    });
  }
  return tx
    ? runObjectTombstone(tx, input)
    : prisma.$transaction(
        (client) => runObjectTombstone(client, input),
        TOMBSTONE_TRANSACTION_OPTIONS,
      );
}

export interface VariantLinkPair {
  shopifyVariantId: string;
  squareVariationId: string;
  // Shopify's InventoryItem id for this variant, when the caller already has
  // it (import reads it straight off the productSet response). Auto/confirmed
  // links come from the SKU sweep, which has no InventoryItem ids; the Phase C
  // backfill fills those in later.
  inventoryItemId?: string | null;
  // Initial sync watermark, when the caller just wrote a known quantity to
  // Shopify (a seeded import). Both sides agree on that value at creation,
  // and recording it keeps the seed's own webhook echo from reading as a
  // real change.
  lastSyncedQty?: number | null;
}

export interface AutomaticProductLinkCandidate {
  shopifyProductId: string;
  squareItemId: string;
  variants: VariantLinkPair[];
}

function incrementSkuCount(
  counts: Map<string, number>,
  sku: string | null,
): void {
  if (sku) counts.set(sku, (counts.get(sku) ?? 0) + 1);
}

/** Find SKU suggestions that are safe to turn into durable links without a
 *  merchant decision. Product names, prices, and stock are deliberately not
 *  identity signals: after the link is established, the comparison layer
 *  reports price or stock drift normally.
 *
 *  Eligibility is intentionally strict:
 *  - the Shopify sweep must cover the whole catalog;
 *  - no platform rule may have changed the suggestion into a conflict;
 *  - every variant on both sides must have exactly one counterpart; and
 *  - each participating SKU must occur once in each entire catalog.
 *
 *  The global uniqueness check prevents two products with the same SKU from
 *  silently competing for the same Square item. */
export function findAutomaticProductLinkCandidates(
  context: ComparisonContext,
): AutomaticProductLinkCandidate[] {
  if (context.stats.sweepPartial) return [];

  const shopifySkuCounts = new Map<string, number>();
  for (const product of context.summaries.values()) {
    for (const variant of product.variants) {
      incrementSkuCount(shopifySkuCounts, variant.sku);
    }
  }

  const squareSkuCounts = new Map<string, number>();
  for (const item of context.squareItems) {
    for (const variation of item.variations) {
      incrementSkuCount(squareSkuCounts, variation.sku);
    }
  }

  const candidates: AutomaticProductLinkCandidate[] = [];
  for (const [shopifyProductId, comparison] of context.comparisons) {
    if (
      comparison.kind !== "suggested" ||
      comparison.linked ||
      comparison.matchCount !== 1 ||
      comparison.ruleViolation !== null ||
      !comparison.squareItem
    ) {
      continue;
    }

    const product = context.summaries.get(shopifyProductId);
    const squareItem = comparison.squareItem;
    if (
      !product ||
      product.variants.length === 0 ||
      product.variants.length !== squareItem.variations.length
    ) {
      continue;
    }

    const variants = pairUnambiguousSkus(
      product.variants,
      squareItem.variations,
    );
    if (
      variants.length !== product.variants.length ||
      product.variants.some(
        (variant) => !variant.sku || shopifySkuCounts.get(variant.sku) !== 1,
      ) ||
      squareItem.variations.some(
        (variation) =>
          !variation.sku || squareSkuCounts.get(variation.sku) !== 1,
      )
    ) {
      continue;
    }

    candidates.push({
      shopifyProductId,
      squareItemId: squareItem.squareItemId,
      variants,
    });
  }
  return candidates;
}

/** Insert only links whose 1:1 slots are still free. `skipDuplicates` makes
 *  this race-safe against a manual, import, or export link that wins first:
 *  such a link is ACTIVE, and an ACTIVE link is never deleted or overwritten
 *  here. Variant rows are inserted only for parent links this call actually
 *  made.
 *
 *  A TOMBSTONED link occupying one of the slots is a different case and must be
 *  handled deliberately. `@@unique([shop, squareItemId])` /
 *  `@@unique([shop, shopifyProductId])` are full-table uniques that cannot
 *  carry a status predicate, so a SOURCE_DELETED/TARGET_DELETED/BROKEN row
 *  still owns its slot — while the comparison, which reads ACTIVE links only,
 *  happily re-suggests the pair. Left to `skipDuplicates` that collision is
 *  swallowed silently and the pair can NEVER be auto-linked again (recreate a
 *  deleted Shopify product with the same SKUs and you are stuck), and because
 *  the candidate keeps reappearing, buildAutomaticComparison rebuilds the whole
 *  comparison context on every Home/Catalog load forever. So the involuntary
 *  tombstones for admitted candidates are dropped in the same transaction that
 *  inserts the replacement — exactly what recordProductLink does for
 *  import/export/confirm.
 *
 *  DISCONNECTED is deliberately NOT reclaimed: it is a merchant's explicit
 *  "stop pairing these", and silently re-linking would overrule them. Those
 *  candidates are dropped from the batch instead of colliding, so they also
 *  stop driving the repeated-rebuild loop. */
export async function createAutomaticProductLinks(
  shop: string,
  candidates: AutomaticProductLinkCandidate[],
): Promise<number> {
  if (candidates.length === 0) return 0;

  // A link created here is ACTIVE and verified by construction (its 1:1 SKU
  // set was just checked); stamp lastVerifiedAt so the first verification
  // sweep has a baseline instead of treating it as never-checked.
  const verifiedAt = new Date();
  return prisma.$transaction(async (tx) => {
    // Every non-ACTIVE row holding a slot one of these candidates needs.
    const occupied = await tx.productLink.findMany({
      where: {
        shop,
        status: { not: "ACTIVE" },
        OR: [
          {
            shopifyProductId: {
              in: candidates.map((candidate) => candidate.shopifyProductId),
            },
          },
          {
            squareItemId: {
              in: candidates.map((candidate) => candidate.squareItemId),
            },
          },
        ],
      },
      select: {
        id: true,
        shopifyProductId: true,
        squareItemId: true,
        status: true,
      },
    });

    const severedProducts = new Set<string>();
    const severedItems = new Set<string>();
    for (const row of occupied) {
      if (row.status !== "DISCONNECTED") continue;
      severedProducts.add(row.shopifyProductId);
      severedItems.add(row.squareItemId);
    }
    const admitted = candidates.filter(
      (candidate) =>
        !severedProducts.has(candidate.shopifyProductId) &&
        !severedItems.has(candidate.squareItemId),
    );
    if (admitted.length === 0) return 0;

    // Only tombstones standing in the way of an ADMITTED candidate are
    // released — a tombstone whose partner candidate was dropped above keeps
    // its audit row.
    const admittedProducts = new Set(
      admitted.map((candidate) => candidate.shopifyProductId),
    );
    const admittedItems = new Set(
      admitted.map((candidate) => candidate.squareItemId),
    );
    const reclaimIds = occupied
      .filter(
        (row) =>
          row.status !== "DISCONNECTED" &&
          (admittedProducts.has(row.shopifyProductId) ||
            admittedItems.has(row.squareItemId)),
      )
      .map((row) => row.id);
    if (reclaimIds.length > 0) {
      // status guard repeated so a link that turned ACTIVE between the read and
      // this delete (another request re-linked it) is never torn down.
      await tx.productLink.deleteMany({
        where: { shop, id: { in: reclaimIds }, status: { not: "ACTIVE" } },
      });
    }

    const created = await tx.productLink.createManyAndReturn({
      data: admitted.map((candidate) => ({
        shop,
        shopifyProductId: candidate.shopifyProductId,
        squareItemId: candidate.squareItemId,
        source: "AUTO",
        lastVerifiedAt: verifiedAt,
      })),
      skipDuplicates: true,
      select: { id: true, shopifyProductId: true },
    });

    const candidateByProductId = new Map(
      admitted.map((candidate) => [candidate.shopifyProductId, candidate]),
    );
    const variantRows = created.flatMap((link) =>
      (candidateByProductId.get(link.shopifyProductId)?.variants ?? []).map(
        (variant) => ({
          shop,
          productLinkId: link.id,
          shopifyVariantId: variant.shopifyVariantId,
          squareVariationId: variant.squareVariationId,
          // The SKU sweep has no InventoryItem ids; the Phase C backfill
          // fills these in.
          inventoryItemId: null,
          lastVerifiedAt: verifiedAt,
        }),
      ),
    );
    if (variantRows.length > 0) {
      // VariantLink has the same full-table uniques as its parent, so a
      // tombstoned grain left under some OTHER product link can still own a
      // slot these rows need. (The reclaimed parent's own grains already went
      // with it — VariantLink cascades from ProductLink.) Release those the
      // same way, ACTIVE always excluded, so the insert below can't P2002 the
      // whole batch on a dead row.
      await tx.variantLink.deleteMany({
        where: {
          shop,
          // DISCONNECTED is a merchant decision, not a reclaimable tombstone.
          status: { notIn: ["ACTIVE", "DISCONNECTED"] },
          OR: [
            {
              shopifyVariantId: {
                in: variantRows.map((row) => row.shopifyVariantId),
              },
            },
            {
              squareVariationId: {
                in: variantRows.map((row) => row.squareVariationId),
              },
            },
          ],
        },
      });
      await tx.variantLink.createMany({ data: variantRows });
    }
    return created.length;
  });
}

export interface AutomaticComparisonResult {
  context: ComparisonContext;
  linkedCount: number;
}

const automaticLinkInFlight = new Map<
  string,
  Promise<AutomaticComparisonResult>
>();

async function buildAutomaticComparison(
  admin: AdminGraphqlClient,
  shop: string,
): Promise<AutomaticComparisonResult> {
  const context = await getComparisonContext(admin, shop);
  const candidates = findAutomaticProductLinkCandidates(context);
  if (candidates.length === 0) return { context, linkedCount: 0 };

  let linkedCount: number;
  try {
    linkedCount = await createAutomaticProductLinks(shop, candidates);
  } catch (error) {
    // Comparison should remain usable if an automatic convenience write
    // fails. The suggestions stay in Review and can still be confirmed.
    console.error(`Automatic SKU linking failed for shop ${shop}`, error);
    return { context, linkedCount: 0 };
  }

  // Only when rows actually landed. Rebuilding on zero used to cover "another
  // request won the unique constraint", but it also meant any candidate that
  // can never be inserted (a slot held by a link this call refuses to reclaim,
  // e.g. a merchant's DISCONNECTED pair) made EVERY Home/Catalog load pay two
  // full context builds — Shopify product sweep included — for good. A link
  // won by a concurrent request simply shows up on the next load instead.
  if (linkedCount === 0) return { context, linkedCount: 0 };

  clearComparisonContextCache(shop);
  return {
    context: await getComparisonContext(admin, shop),
    linkedCount,
  };
}

/** Read the comparison and materialize any high-confidence SKU identities in
 *  one operation. Concurrent Home/Catalog loads share the same promise so a
 *  shop is evaluated only once per in-flight request burst. */
export async function getComparisonContextWithAutomaticLinks(
  admin: AdminGraphqlClient,
  shop: string,
  automaticLinkingEnabled: boolean,
): Promise<AutomaticComparisonResult> {
  if (!automaticLinkingEnabled) {
    return {
      context: await getComparisonContext(admin, shop),
      linkedCount: 0,
    };
  }

  const running = automaticLinkInFlight.get(shop);
  if (running) return running;

  const promise = buildAutomaticComparison(admin, shop);
  automaticLinkInFlight.set(shop, promise);
  try {
    return await promise;
  } finally {
    if (automaticLinkInFlight.get(shop) === promise) {
      automaticLinkInFlight.delete(shop);
    }
  }
}

/** Record a product link with its variant pairs, replacing any existing
 *  link touching either side first. The per-side unique constraints keep
 *  links 1:1, so a re-import after a delete-and-recreate takes over the
 *  slot instead of failing on the constraint. */
export async function recordProductLink(
  shop: string,
  source: ProductLinkSource,
  shopifyProductId: string,
  squareItemId: string,
  variants: VariantLinkPair[],
): Promise<void> {
  // A just-written link is ACTIVE (the schema default) and verified by
  // construction — import/export created the counterpart, confirm validated a
  // live suggestion — so stamp lastVerifiedAt on both grains.
  const verifiedAt = new Date();
  await prisma.$transaction([
    prisma.productLink.deleteMany({
      where: { shop, OR: [{ shopifyProductId }, { squareItemId }] },
    }),
    prisma.productLink.create({
      data: {
        shop,
        shopifyProductId,
        squareItemId,
        source,
        lastVerifiedAt: verifiedAt,
        variantLinks: {
          create: variants.map((pair) => ({
            shop,
            shopifyVariantId: pair.shopifyVariantId,
            squareVariationId: pair.squareVariationId,
            inventoryItemId: pair.inventoryItemId ?? null,
            lastSyncedQty: pair.lastSyncedQty ?? null,
            lastVerifiedAt: verifiedAt,
            ...(pair.lastSyncedQty != null
              ? { lastSyncedAt: new Date() }
              : {}),
          })),
        },
      },
    }),
  ]);
}

/** The ACTIVE link for a Square item, if any. "Already imported" and every
 *  other identity decision keys off ACTIVE only: a tombstoned link (P1-4 — the
 *  Shopify counterpart was deleted, say) is history, not a live pairing that
 *  should block re-import. findFirst because the shop_squareItemId unique index
 *  cannot carry a status predicate; it still matches at most one row. */
export function findProductLinkBySquareItem(
  shop: string,
  squareItemId: string,
) {
  return prisma.productLink.findFirst({
    where: { shop, squareItemId, status: "ACTIVE" },
  });
}

/** The linked Shopify product is gone (merchant deleted it); drop the link
 *  so the Square item can be imported again. VariantLink rows cascade. */
export async function deleteProductLink(id: string): Promise<void> {
  await prisma.productLink.delete({ where: { id } });
}

// deleteProductLinkForSquareItem used to live here: a bare deleteMany that
// deleteSquareItem ran as a second, independent statement after dropping the
// cache row. Both call sites now go through tombstoneDeletedObjects, which does
// the two writes in ONE transaction and preserves the audit trail, so the
// non-atomic helper is gone rather than left as a footgun.

// A link surfaced to the merchant for repair. The lifecycle (P1-4) tombstones
// links rather than deleting them, so a link whose counterpart disappeared sits
// here as a broken pairing until the merchant repairs, unlinks or relinks it.
//
// Two shapes appear in this list:
//  - PRODUCT-grain break: the ProductLink itself is non-ACTIVE, because one of
//    the two catalog objects is gone.
//  - VARIANT-grain break: the ProductLink is still ACTIVE but at least one
//    VariantLink under it is not (link-verification's VARIANT_BREAKS — a
//    variation/variant/inventory item vanished while both parents survived).
//    That grain is excluded from every inventory write, so the pair is silently
//    half-synced; worse, verifyLinkedProduct re-pairs by SKU, so a variant
//    recreated with the same SKU makes the Catalog read "matched" while the
//    grain is still dead. It has to be visible, hence `status: "ACTIVE"` rows
//    with a non-zero variantIssues count.
//
// DISCONNECTED is excluded at both grains: it is a terminal merchant choice,
// not an unresolved break.
type BrokenLinkStatus =
  | "ACTIVE"
  | "SOURCE_DELETED"
  | "TARGET_DELETED"
  | "BROKEN";

// Statuses that mean "the ProductLink row itself is broken". Kept as a named
// constant because both the query and the repair actions key off it.
//
// BROKEN is included even though nothing writes ProductLink.status = "BROKEN"
// today: the verifier only concludes a PRODUCT-grain break from a vanished
// object (SOURCE_DELETED / TARGET_DELETED) and reports "both sides exist but no
// longer correspond" at the variant grain, where the evidence actually is. The
// enum arm is deliberately kept — the value is documented in schema.prisma,
// applyLinkVerificationRepairs already accepts it, and a future product-grain
// divergence rule (or a manual operator fix) has somewhere to land. Listing it
// here means such a row is surfaced rather than silently invisible.
const PRODUCT_BREAK_STATUSES: LinkStatusEnum[] = [
  "SOURCE_DELETED",
  "TARGET_DELETED",
  "BROKEN",
];

/** A VariantLink that stopped syncing without the merchant asking for it.
 *  Returns a fresh object each call — Prisma's generated where types take
 *  mutable arrays, so a shared literal can't be reused safely. */
function brokenVariantWhere(): { status: { notIn: LinkStatusEnum[] } } {
  return { status: { notIn: ["ACTIVE", "DISCONNECTED"] } };
}

export interface BrokenProductLink {
  id: string;
  shopifyProductId: string;
  squareItemId: string;
  source: string;
  /** "ACTIVE" means the product pairing is intact and only variant grains
   *  broke — see variantIssues. */
  status: BrokenLinkStatus;
  statusReason: string | null;
  sourceDeletedAt: string | null;
  targetDeletedAt: string | null;
  updatedAt: string;
  /** How many variant grains under this link are non-ACTIVE (DISCONNECTED
   *  excluded) and therefore excluded from inventory sync. */
  variantIssues: number;
  /** The reason recorded on the first such grain, for merchant-readable
   *  context when the parent itself carries none. */
  variantIssueReason: string | null;
}

/** Links needing attention for a shop, newest first — every involuntarily
 *  broken ProductLink, PLUS every still-ACTIVE link carrying broken variant
 *  grains. Read-only; the correctness paths already exclude these rows (they
 *  filter status: "ACTIVE" at whichever grain they read). */
export async function listBrokenProductLinks(
  shop: string,
): Promise<BrokenProductLink[]> {
  const links = await prisma.productLink.findMany({
    where: {
      shop,
      OR: [
        { status: { in: PRODUCT_BREAK_STATUSES } },
        // Parent still live, grains not: invisible to the merchant before
        // P1-4 fixes, and unrepairable because every repair action was scoped
        // to non-ACTIVE parents.
        { status: "ACTIVE", variantLinks: { some: brokenVariantWhere() } },
      ],
    },
    orderBy: { updatedAt: "desc" },
    select: {
      id: true,
      shopifyProductId: true,
      squareItemId: true,
      source: true,
      status: true,
      statusReason: true,
      sourceDeletedAt: true,
      targetDeletedAt: true,
      updatedAt: true,
      variantLinks: {
        where: brokenVariantWhere(),
        select: { id: true, statusReason: true },
      },
    },
  });
  return links.map((link) => ({
    id: link.id,
    shopifyProductId: link.shopifyProductId,
    squareItemId: link.squareItemId,
    source: link.source,
    status: link.status as BrokenLinkStatus,
    statusReason: link.statusReason,
    sourceDeletedAt: link.sourceDeletedAt?.toISOString() ?? null,
    targetDeletedAt: link.targetDeletedAt?.toISOString() ?? null,
    updatedAt: link.updatedAt.toISOString(),
    variantIssues: link.variantLinks?.length ?? 0,
    variantIssueReason: link.variantLinks?.[0]?.statusReason ?? null,
  }));
}

/** Outcome of a merchant "repair variants" on an ACTIVE link whose variant
 *  grains broke. `ok: false` never mutates anything. */
export type VariantRepairResult =
  | {
      ok: true;
      repaired: number;
      cleared: number;
      /** Broken grains the current SKU pairing could NOT replace, and which
       *  were therefore left in place. Non-zero means the link stays in
       *  listBrokenProductLinks and the merchant still has work to do. */
      unresolved: number;
    }
  /** No such link for this shop. */
  | { ok: false; reason: "not_found" }
  /** The ProductLink itself is broken — relink/unlink is the right action. */
  | { ok: false; reason: "not_active" }
  /** A catalog object behind the pair is gone; verification, not repair. */
  | { ok: false; reason: "objects_missing" }
  /** Nothing to repair, or the SKUs no longer pair 1:1 so no replacement grain
   *  can be derived. Deliberately leaves the broken grains in place instead of
   *  clearing them: dropping them would hide an unresolved divergence. */
  | { ok: false; reason: "no_pairs" }
  /** A replacement needs the shop-wide unique slot held by a grain that has to
   *  stay visible (its other side is a live object with no mapping). Repairing
   *  and preserving are mutually exclusive there, so nothing is written — a
   *  partial repair would delete the merchant's only signal that part of the
   *  pair stopped syncing. */
  | { ok: false; reason: "would_hide" };

/** Merchant "repair variants": re-derive the variant grains of a still-ACTIVE
 *  ProductLink from the current unambiguous SKU pairing, replacing the grains
 *  that broke. Healthy ACTIVE grains are never touched — their lastSyncedQty
 *  and event watermarks are live sync state — so only pairs that no surviving
 *  grain already covers are (re)created, and only the non-ACTIVE grains a
 *  replacement actually takes over are released. Scoped to the shop throughout.
 *
 *  A PARTIAL repair is the interesting case: a link can carry several broken
 *  grains while the SKUs only support re-deriving some of them. Clearing all of
 *  them anyway would leave the parent ACTIVE with zero variantIssues — it would
 *  vanish from listBrokenProductLinks and from the merchant's broken-links
 *  modal — while the unrepaired variants stayed permanently out of inventory
 *  sync. That is precisely the "silently stops syncing with no visible issue"
 *  failure the lifecycle exists to prevent, so an unreplaceable grain is kept
 *  and reported as `unresolved`. */
export async function repairProductLinkVariants(
  admin: AdminGraphqlClient,
  shop: string,
  id: string,
): Promise<VariantRepairResult> {
  const link = await prisma.productLink.findFirst({
    where: { id, shop },
    select: {
      id: true,
      shopifyProductId: true,
      squareItemId: true,
      status: true,
    },
  });
  if (!link) return { ok: false, reason: "not_found" };
  if (link.status !== "ACTIVE") return { ok: false, reason: "not_active" };

  const context = await getComparisonContext(admin, shop);
  const product = context.summaries.get(link.shopifyProductId);
  const squareItem = context.squareItems.find(
    (item) => item.squareItemId === link.squareItemId,
  );
  if (!product || !squareItem) return { ok: false, reason: "objects_missing" };

  const pairs = pairUnambiguousSkus(product.variants, squareItem.variations);
  const verifiedAt = new Date();

  const outcome = await prisma.$transaction(async (tx) => {
    const existing = await tx.variantLink.findMany({
      where: { shop, productLinkId: id },
      select: {
        id: true,
        shopifyVariantId: true,
        squareVariationId: true,
        status: true,
      },
    });
    const dead = existing.filter(
      (row) => row.status !== "ACTIVE" && row.status !== "DISCONNECTED",
    );
    const liveShopify = new Set(
      existing
        .filter((row) => row.status === "ACTIVE")
        .map((row) => row.shopifyVariantId),
    );
    const liveSquare = new Set(
      existing
        .filter((row) => row.status === "ACTIVE")
        .map((row) => row.squareVariationId),
    );
    const disconnectedShopify = new Set(
      existing
        .filter((row) => row.status === "DISCONNECTED")
        .map((row) => row.shopifyVariantId),
    );
    const disconnectedSquare = new Set(
      existing
        .filter((row) => row.status === "DISCONNECTED")
        .map((row) => row.squareVariationId),
    );
    // A pair either side of which a healthy grain already owns is left alone.
    // A DISCONNECTED grain is also left alone: it is the merchant's explicit
    // choice to stop pairing that identity, not a tombstone repair may reclaim.
    const replacements = pairs.filter(
      (pair) =>
        !liveShopify.has(pair.shopifyVariantId) &&
        !liveSquare.has(pair.squareVariationId) &&
        !disconnectedShopify.has(pair.shopifyVariantId) &&
        !disconnectedSquare.has(pair.squareVariationId),
    );
    if (dead.length === 0 || replacements.length === 0) return null;

    // Everything that will hold a mapping once this repair commits: the healthy
    // grains, the merchant's DISCONNECTED choices, and the rows about to be
    // created.
    const mappedShopify = new Set([
      ...liveShopify,
      ...disconnectedShopify,
      ...replacements.map((pair) => pair.shopifyVariantId),
    ]);
    const mappedSquare = new Set([
      ...liveSquare,
      ...disconnectedSquare,
      ...replacements.map((pair) => pair.squareVariationId),
    ]);
    // Objects that still exist in the two catalogs right now. A dead grain
    // whose ids are BOTH gone (a variant deleted and recreated, so the pairing
    // moved to fresh ids) is pure history — clearing it hides nothing.
    const liveVariantIds = new Set(
      product.variants.map((variant) => variant.variantId),
    );
    const liveVariationIds = new Set(
      squareItem.variations.map((variation) => variation.squareVariationId),
    );

    // A dead grain is only safe to clear when neither of its two objects is
    // left STRANDED — still present in its catalog, but with no grain to sync
    // through once this repair commits. Clearing a stranded grain is what the
    // pre-fix code did for every dead row indiscriminately: the parent stayed
    // ACTIVE with zero variantIssues, dropped out of listBrokenProductLinks,
    // and the merchant lost every signal that part of the pair had stopped
    // syncing. So stranded rows are preserved, and reported as `unresolved`.
    const isStranded = (row: {
      shopifyVariantId: string;
      squareVariationId: string;
    }) =>
      (liveVariantIds.has(row.shopifyVariantId) &&
        !mappedShopify.has(row.shopifyVariantId)) ||
      (liveVariationIds.has(row.squareVariationId) &&
        !mappedSquare.has(row.squareVariationId));
    const preserved = dead.filter(isStranded);
    const replaced = dead.filter((row) => !isStranded(row));

    // Both sides of a VariantLink are shop-wide uniques, so a preserved row can
    // occupy a slot one of the replacements needs (its OTHER side is what makes
    // it stranded). Preserving and inserting are then mutually exclusive, and
    // inserting anyway would P2002 the batch — or, worse, the slot-release
    // sweep below would silently delete the row we set out to preserve. Refuse
    // the whole repair instead: nothing is written, the break stays visible,
    // and the merchant is told which SKUs to fix.
    const preservedShopify = new Set(
      preserved.map((row) => row.shopifyVariantId),
    );
    const preservedSquare = new Set(
      preserved.map((row) => row.squareVariationId),
    );
    if (
      replacements.some(
        (pair) =>
          preservedShopify.has(pair.shopifyVariantId) ||
          preservedSquare.has(pair.squareVariationId),
      )
    ) {
      return { kind: "would_hide" as const };
    }

    // Re-check and lock the parent inside the same transaction before touching
    // any grains. It may have been tombstoned/disconnected while the provider
    // comparison above was running; creating ACTIVE grains beneath that parent
    // would silently resume inventory sync for a dead pairing.
    const parent = await tx.productLink.updateMany({
      where: { id, shop, status: "ACTIVE" },
      data: { lastVerifiedAt: verifiedAt },
    });
    if (parent.count !== 1) {
      return { kind: "not_active" as const };
    }

    if (replaced.length > 0) {
      await tx.variantLink.deleteMany({
        where: { shop, id: { in: replaced.map((row) => row.id) } },
      });
    }
    // Slots the replacements need may still be held by dead grains under other
    // links (both sides are shop-wide uniques). ACTIVE is never released, and
    // neither is a preserved unresolved grain: by construction its identities
    // are absent from the replacement set, so this OR cannot match it.
    await tx.variantLink.deleteMany({
      where: {
        shop,
        status: { notIn: ["ACTIVE", "DISCONNECTED"] },
        OR: [
          {
            shopifyVariantId: {
              in: replacements.map((pair) => pair.shopifyVariantId),
            },
          },
          {
            squareVariationId: {
              in: replacements.map((pair) => pair.squareVariationId),
            },
          },
        ],
      },
    });
    await tx.variantLink.createMany({
      data: replacements.map((pair) => ({
        shop,
        productLinkId: id,
        shopifyVariantId: pair.shopifyVariantId,
        squareVariationId: pair.squareVariationId,
        // Re-derived from SKUs, so no InventoryItem id yet — the Phase C
        // backfill fills it in before the first write.
        inventoryItemId: null,
        lastVerifiedAt: verifiedAt,
      })),
    });
    return {
      kind: "repaired" as const,
      repaired: replacements.length,
      cleared: replaced.length,
      unresolved: preserved.length,
    };
  });

  if (!outcome) return { ok: false, reason: "no_pairs" };
  if (outcome.kind === "not_active") {
    return { ok: false, reason: "not_active" };
  }
  if (outcome.kind === "would_hide") {
    return { ok: false, reason: "would_hide" };
  }
  clearComparisonContextCache(shop);
  return {
    ok: true,
    repaired: outcome.repaired,
    cleared: outcome.cleared,
    unresolved: outcome.unresolved,
  };
}

export interface DisconnectProductLinkOptions {
  reason?: string;
  /** Allow severing a link whose ProductLink row is still ACTIVE. Only the
   *  merchant's own unlink of a variant-level break sets this: that row is
   *  listed as broken (its grains don't sync), so the merchant must be able to
   *  retire the whole pairing when the grains can't be re-derived. Every
   *  automated caller leaves it false so a live link is never severed. */
  includeActive?: boolean;
}

/** Merchant "unlink": deliberately sever a pairing into DISCONNECTED, keeping
 *  the row (and its variant grains) as an audit record rather than
 *  hard-deleting. Scoped to the shop, and by default to non-ACTIVE rows so it
 *  can never tear down a live link. Idempotent: re-running on an
 *  already-DISCONNECTED link is a no-op. Returns whether a row was
 *  transitioned. */
export async function disconnectProductLink(
  shop: string,
  id: string,
  options: DisconnectProductLinkOptions = {},
): Promise<boolean> {
  const reason = options.reason ?? "Unlinked by merchant";
  // DISCONNECTED is always excluded, so a repeat click preserves the original
  // sever reason. ACTIVE is excluded unless the caller opted in — and even then
  // only for a link that is genuinely broken at one grain or the other, so a
  // forged link id can never sever a healthy pairing.
  const where: Prisma.ProductLinkWhereInput = options.includeActive
    ? {
        id,
        shop,
        status: { not: "DISCONNECTED" },
        OR: [
          { status: { in: PRODUCT_BREAK_STATUSES } },
          { variantLinks: { some: brokenVariantWhere() } },
        ],
      }
    : { id, shop, status: { notIn: ["ACTIVE", "DISCONNECTED"] } };
  return prisma.$transaction(async (tx) => {
    const updated = await tx.productLink.updateMany({
      where,
      data: { status: "DISCONNECTED", statusReason: reason },
    });
    if (updated.count === 0) return false;
    // Sever EVERY grain, healthy ones included. Nothing joins a VariantLink to
    // its parent's status — the inventory paths filter `variantLink.status ===
    // "ACTIVE"` and never look up — so an ACTIVE grain left under a
    // DISCONNECTED parent keeps syncing inventory for a pair the merchant just
    // unlinked. The invariant "ACTIVE VariantLink ⟹ ACTIVE parent" is
    // load-bearing and unenforced by the schema; this writer must not be the
    // one to break it.
    await tx.variantLink.updateMany({
      where: {
        shop,
        productLinkId: id,
        status: { not: "DISCONNECTED" },
      },
      data: { status: "DISCONNECTED", statusReason: reason },
    });
    return true;
  });
}

/** Merchant "relink": release a broken pairing so both catalog objects return
 *  to their normal lanes and can be linked afresh (re-import, re-export, or a
 *  confirmed SKU match). The tombstoned ProductLink row (and its VariantLink
 *  grains) is removed; the SyncEvent / ProviderOperation ledgers keyed loosely
 *  by variantLinkId carry no foreign key and are NOT touched, so the sync audit
 *  history survives. Scoped to the shop and to non-ACTIVE rows so a live link
 *  is never deleted. Returns whether a row was released.
 *
 *  The row's own status / statusReason / deletion timestamps DO go with it, and
 *  that is a deliberate trade, not an oversight. `@@unique([shop, squareItemId])`
 *  and `@@unique([shop, shopifyProductId])` are full-table uniques that cannot
 *  carry a status predicate, so a retained row keeps owning the slot and the
 *  pair can never be linked again — which is the whole point of the button.
 *  Keeping the audit fields as well would need either a Postgres partial unique
 *  index Prisma cannot model or a separate archive table; both are schema work
 *  beyond this milestone. Until then the durable record of the break is the
 *  sync ledger, which survives, and "Unlink" is offered alongside for merchants
 *  who want the row itself kept. */
export async function relinkProductLink(
  shop: string,
  id: string,
): Promise<boolean> {
  const deleted = await prisma.productLink.deleteMany({
    where: { id, shop, status: { not: "ACTIVE" } },
  });
  return deleted.count > 0;
}

// A single status transition the link verifier (P1-4.4) applies. Types are
// defined here — not imported from link-verification.ts — so this durable-link
// module has no dependency back on the verifier (which imports from here).
interface VerificationRepairTransition {
  grain: "product" | "variant";
  id: string;
  toStatus: "SOURCE_DELETED" | "TARGET_DELETED" | "BROKEN";
  statusReason: string;
  /** Which deletion timestamp to stamp; null for BROKEN (no object-deletion
   *  time to record — a variant grain diverged while both parents survived). */
  stamp: "source" | "target" | null;
}

export interface VerificationRepairInput {
  shop: string;
  transitions: VerificationRepairTransition[];
  /** ProductLink ids that verified healthy — advance lastVerifiedAt. */
  verifiedProductLinkIds: string[];
  verifiedVariantLinkIds: string[];
  /** One timestamp for every stamp in this batch, injected for determinism. */
  now: Date;
}

export interface VerificationRepairOutcome {
  productLinksTransitioned: number;
  variantLinksTransitioned: number;
  productLinksVerified: number;
  variantLinksVerified: number;
}

function stampData(
  stamp: "source" | "target" | null,
  now: Date,
): { sourceDeletedAt?: Date; targetDeletedAt?: Date } {
  if (stamp === "source") return { sourceDeletedAt: now };
  if (stamp === "target") return { targetDeletedAt: now };
  return {};
}

/** Apply a verified repair plan for one shop in a single transaction (P1-4.4).
 *  Transitions the named ProductLinks / VariantLinks out of ACTIVE and advances
 *  lastVerifiedAt on the ones that verified healthy. Every write is guarded by
 *  `status: "ACTIVE"`, so it is idempotent and can never re-transition a link an
 *  earlier sweep already tombstoned, clobber its original reason/timestamps, or
 *  race a concurrent tombstone. A transitioned link is NOT stamped
 *  lastVerifiedAt — it did not verify healthy. Transitions are grouped by their
 *  mutable payload so identical rows share one updateMany. */
export async function applyLinkVerificationRepairs(
  input: VerificationRepairInput,
): Promise<VerificationRepairOutcome> {
  const { shop, transitions, now } = input;

  // Group by (grain, status, reason, stamp) so rows that receive an identical
  // update are transitioned in one call. Ids within a group are de-duplicated.
  const groups = new Map<
    string,
    {
      grain: "product" | "variant";
      status: "SOURCE_DELETED" | "TARGET_DELETED" | "BROKEN";
      reason: string;
      stamp: "source" | "target" | null;
      ids: Set<string>;
    }
  >();
  for (const t of transitions) {
    const key = `${t.grain}|${t.toStatus}|${t.stamp ?? ""}|${t.statusReason}`;
    const existing = groups.get(key);
    if (existing) existing.ids.add(t.id);
    else
      groups.set(key, {
        grain: t.grain,
        status: t.toStatus,
        reason: t.statusReason,
        stamp: t.stamp,
        ids: new Set([t.id]),
      });
  }

  return prisma.$transaction(async (tx) => {
    let productLinksTransitioned = 0;
    let variantLinksTransitioned = 0;

    for (const group of groups.values()) {
      const data = {
        status: group.status,
        statusReason: group.reason,
        ...stampData(group.stamp, now),
      };
      const where = {
        shop,
        id: { in: [...group.ids] },
        status: "ACTIVE" as const,
      };
      if (group.grain === "product") {
        const updated = await tx.productLink.updateMany({ where, data });
        productLinksTransitioned += updated.count;
      } else {
        const updated = await tx.variantLink.updateMany({ where, data });
        variantLinksTransitioned += updated.count;
      }
    }

    let productLinksVerified = 0;
    if (input.verifiedProductLinkIds.length > 0) {
      const verified = await tx.productLink.updateMany({
        where: {
          shop,
          id: { in: input.verifiedProductLinkIds },
          status: "ACTIVE",
        },
        data: { lastVerifiedAt: now },
      });
      productLinksVerified = verified.count;
    }

    let variantLinksVerified = 0;
    if (input.verifiedVariantLinkIds.length > 0) {
      const verified = await tx.variantLink.updateMany({
        where: {
          shop,
          id: { in: input.verifiedVariantLinkIds },
          status: "ACTIVE",
        },
        data: { lastVerifiedAt: now },
      });
      variantLinksVerified = verified.count;
    }

    return {
      productLinksTransitioned,
      variantLinksTransitioned,
      productLinksVerified,
      variantLinksVerified,
    };
  });
}

/** Turn the comparison's SKU suggestion into a permanent CONFIRMED link.
 *  Variant pairs come from SKUs that are unambiguous on both sides; anything
 *  left unpaired stays visible as variant drift for the merchant to fix.
 *  Validates against the current comparison so a stale confirm (the
 *  suggestion changed since the page rendered) fails instead of linking the
 *  wrong pair. */
export async function confirmSuggestedLink(
  admin: AdminGraphqlClient,
  shop: string,
  shopifyProductId: string,
  squareItemId: string,
): Promise<void> {
  const context = await getComparisonContext(admin, shop);
  const product = context.summaries.get(shopifyProductId);
  const comparison = context.comparisons.get(shopifyProductId);
  const squareItem = comparison?.squareItem;

  if (
    !product ||
    comparison?.kind !== "suggested" ||
    comparison.matchCount !== 1 ||
    !squareItem ||
    squareItem.squareItemId !== squareItemId
  ) {
    throw new Error("This suggestion is no longer current");
  }

  await recordProductLink(
    shop,
    "CONFIRMED",
    shopifyProductId,
    squareItemId,
    pairUnambiguousSkus(product.variants, squareItem.variations),
  );
}
