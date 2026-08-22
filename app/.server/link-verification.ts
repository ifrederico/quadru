// -----------------------------------------------------------------------
// Catalog-link verification — orphan detection and repair (to-do.md P1-4.4).
//
// This module is the pure, provider-free core of the link verifier. Like the
// inventory exposure audit (./inventory-audit.ts) it imports NOTHING that can
// mutate a provider: everything it reads arrives through the injected
// read-only `LinkVerificationSource` port, and the ONE write capability — the
// repair applier — is a separate optional port that the report (default) mode
// never constructs. A write is therefore structurally unreachable unless an
// operator explicitly asks for `--repair` and wires the applier in.
//
// For every ACTIVE ProductLink / VariantLink it checks whether the referenced
// Shopify product / variant / inventory item and Square item / variation still
// exist, then classifies each link:
//   - a vanished PRODUCT-grain object (Shopify product or Square item) tombstones
//     the ProductLink and every variant grain under it, as SOURCE_DELETED /
//     TARGET_DELETED per the link's source orientation (see catalog-links.ts);
//   - a vanished VARIANT-grain object (variant, inventory item, or variation)
//     while both parent objects survive marks that VariantLink BROKEN — the
//     "variation divergence while parents survive" case the atomic tombstone
//     (P1-4.2) deliberately left to this verification pass.
//
// It fails closed: if either provider existence read fails for a shop, that
// shop is marked incomplete and NO link is transitioned — an absence is only
// ever concluded from a read that positively succeeded and returned the set of
// surviving ids. A failed read is never treated as "the object is gone".
// -----------------------------------------------------------------------

import {
  lifecycleStatusForDeletedPlatform,
  linkSidesForSource,
  type LinkPlatform,
  type ProductLinkSource,
} from "./catalog-links";
import { describeThrown } from "./error-detail";

// -----------------------------------------------------------------------
// Injected read-only source rows. Plain data the adapter reads from Prisma /
// the providers; the core never sees a client.
// -----------------------------------------------------------------------

export interface VerificationProductLinkRow {
  id: string;
  shopifyProductId: string;
  squareItemId: string;
  source: string; // ProductLinkSource
}

export interface VerificationVariantLinkRow {
  id: string;
  productLinkId: string;
  shopifyVariantId: string;
  squareVariationId: string;
  inventoryItemId: string | null;
}

/**
 * The read-only port. Every method is a read; there is no write method here,
 * which is what keeps report mode structurally write-safe. The two existence
 * checks each return the SET of ids that still exist on that platform, so an
 * id absent from the returned set — and ONLY when the call resolved — is proof
 * the object is gone. A read that cannot be completed rejects; the orchestrator
 * turns that into a fail-closed incomplete shop.
 */
export interface LinkVerificationSource {
  /** Distinct shops that own at least one ACTIVE ProductLink. */
  listShopsWithActiveLinks(): Promise<string[]>;
  /** Every ACTIVE ProductLink for a shop. */
  listActiveProductLinks(shop: string): Promise<VerificationProductLinkRow[]>;
  /** Every ACTIVE VariantLink for a shop. */
  listActiveVariantLinks(shop: string): Promise<VerificationVariantLinkRow[]>;
  /** Which of these Shopify object gids (products, variants, inventory items)
   *  still resolve — Admin GraphQL `nodes` query, read only. */
  checkShopifyObjectsExist(shop: string, ids: string[]): Promise<Set<string>>;
  /** Which of these Square catalog object ids (items, variations) still exist —
   *  BatchRetrieveCatalogObjects, a non-mutating read. */
  checkSquareObjectsExist(shop: string, ids: string[]): Promise<Set<string>>;
}

/**
 * The optional repair port. Present ONLY in repair mode. Applies a shop's plan
 * transactionally (transitioning still-ACTIVE links out of ACTIVE and advancing
 * lastVerifiedAt on the healthy ones) and reports what actually changed.
 */
export interface LinkRepairApplier {
  applyShopRepairs(
    shop: string,
    plan: ShopVerificationPlan,
    now: Date,
  ): Promise<AppliedRepairOutcome>;
}

export interface AppliedRepairOutcome {
  productLinksTransitioned: number;
  variantLinksTransitioned: number;
  productLinksVerified: number;
  variantLinksVerified: number;
}

// -----------------------------------------------------------------------
// Report + plan shapes.
// -----------------------------------------------------------------------

/** The lifecycle status a broken link is transitioned to. A product-grain
 *  deletion uses the orientation-aware SOURCE/TARGET_DELETED; a variant-grain
 *  divergence while both parents survive uses BROKEN. */
type BreakStatus = "SOURCE_DELETED" | "TARGET_DELETED" | "BROKEN";

type ProductLinkVerdict =
  | "OK"
  | "SHOPIFY_PRODUCT_MISSING"
  | "SQUARE_ITEM_MISSING"
  | "BOTH_MISSING"
  | "VARIANT_BREAKS"
  | "SKIPPED"; // shop incomplete — existence unknown, nothing concluded

type VariantLinkVerdict =
  | "OK"
  | "SHOPIFY_VARIANT_MISSING"
  | "SQUARE_VARIATION_MISSING"
  | "INVENTORY_ITEM_MISSING"
  | "MULTIPLE_MISSING"
  | "PARENT_DELETED" // the parent ProductLink's own object vanished
  | "SKIPPED";

/** Human-readable audit reasons, centralized so the applier, the report, and
 *  any test reference one source of truth. */
export const VERIFICATION_REASONS = {
  shopifyProductMissing: "Link verification: Shopify product not found",
  squareItemMissing: "Link verification: Square item not found",
  bothMissing:
    "Link verification: neither the Shopify product nor the Square item was found",
  parentDeleted:
    "Link verification: parent product link's catalog object was deleted",
  shopifyVariantMissing: "Link verification: Shopify variant not found",
  squareVariationMissing: "Link verification: Square variation not found",
  inventoryItemMissing: "Link verification: Shopify inventory item not found",
  variantMultipleMissing:
    "Link verification: more than one variant counterpart was not found",
} as const;

/** One status transition the repair would (or did) apply. */
export interface LinkStatusTransition {
  grain: "product" | "variant";
  id: string;
  toStatus: BreakStatus;
  statusReason: string;
  /** Which lifecycle timestamp to stamp; null for BROKEN (no object deletion
   *  time to record). */
  stamp: "source" | "target" | null;
}

/** A shop's repair plan: transitions to apply plus the ids that verified
 *  healthy (their lastVerifiedAt should advance). Deterministic. */
export interface ShopVerificationPlan {
  shop: string;
  transitions: LinkStatusTransition[];
  verifiedProductLinkIds: string[];
  verifiedVariantLinkIds: string[];
}

interface VariantLinkEvidence {
  variantLinkId: string;
  shopifyVariantId: string;
  squareVariationId: string;
  inventoryItemId: string | null;
  shopifyVariantExists: boolean | null;
  inventoryItemExists: boolean | null; // null when unbackfilled or skipped
  squareVariationExists: boolean | null;
  verdict: VariantLinkVerdict;
  targetStatus: BreakStatus | null;
}

export interface ProductLinkEvidence {
  productLinkId: string;
  shopifyProductId: string;
  squareItemId: string;
  source: string;
  shopifyProductExists: boolean | null;
  squareItemExists: boolean | null;
  verdict: ProductLinkVerdict;
  targetStatus: BreakStatus | null;
  variants: VariantLinkEvidence[];
}

export interface ShopVerificationSummary {
  shop: string;
  complete: boolean;
  counts: {
    productLinks: number;
    variantLinks: number;
    shopifyProductsMissing: number;
    squareItemsMissing: number;
    shopifyVariantsMissing: number;
    squareVariationsMissing: number;
    inventoryItemsMissing: number;
    productLinksToTransition: number;
    variantLinksToTransition: number;
    productLinksHealthy: number;
    variantLinksHealthy: number;
  };
  productLinks: ProductLinkEvidence[];
  warnings: string[];
  errors: string[];
  /** Present only in repair mode — the outcome of applying this shop's plan. */
  applied?: AppliedRepairOutcome;
}

export interface LinkVerificationReport {
  version: 1;
  generatedAt: string | null; // injected; deterministic, never Date.now()
  apiVersion: string;
  mode: "report" | "repair";
  sources: { shopify: string; square: string; database: string };
  complete: boolean;
  totals: {
    shops: number;
    productLinks: number;
    variantLinks: number;
    productLinksToTransition: number;
    variantLinksToTransition: number;
    productLinksTransitioned: number;
    variantLinksTransitioned: number;
  };
  shops: ShopVerificationSummary[];
  errors: string[];
}

const SOURCE_PROVENANCE = {
  shopify:
    "Shopify Admin GraphQL: nodes(ids) existence check for products, variants, and inventory items (query only)",
  square:
    "Square BatchRetrieveCatalogObjects: existence check for items and variations (non-mutating retrieve)",
  database: "Prisma reads: ProductLink, VariantLink (ACTIVE only)",
} as const;

// -----------------------------------------------------------------------
// Gathered shape — what the orchestrator assembles from the port, existence
// sets resolved (null = the read failed / could not be completed).
// -----------------------------------------------------------------------

export interface GatheredShopVerification {
  shop: string;
  productLinks: VerificationProductLinkRow[];
  variantLinks: VerificationVariantLinkRow[];
  /** Surviving Shopify object gids; null when the read failed. */
  shopifyExisting: Set<string> | null;
  /** Surviving Square object ids; null when the read failed. */
  squareExisting: Set<string> | null;
  readErrors: string[];
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Describe a failed read for the report. Async because a thrown `Response` —
 *  which is how the Shopify react-router helpers report an unusable offline
 *  session — only says what went wrong once its body is drained; `String(error)`
 *  gave the operator the useless "[object Response]". See ./error-detail.ts. */
async function toMessage(error: unknown): Promise<string> {
  return describeThrown(error);
}

// -----------------------------------------------------------------------
// Pure classifiers — exported for direct unit testing.
// -----------------------------------------------------------------------

/** The break status + stamp for a product-grain deletion, honoring the link's
 *  source orientation. When BOTH objects are gone the SOURCE-side deletion
 *  dominates (SOURCE_DELETED); otherwise the vanished side decides. */
export function productBreakStatus(
  source: string,
  shopifyExists: boolean,
  squareExists: boolean,
): { status: "SOURCE_DELETED" | "TARGET_DELETED"; stamp: "source" | "target" } {
  const sides = linkSidesForSource(source as ProductLinkSource);
  const existsFor = (platform: LinkPlatform): boolean =>
    platform === "SHOPIFY" ? shopifyExists : squareExists;
  // Attribute to the SOURCE platform first: if the origin object is gone this
  // is a SOURCE_DELETED regardless of the target's state.
  const deletedPlatform: LinkPlatform = !existsFor(sides.source)
    ? sides.source
    : sides.target;
  const status = lifecycleStatusForDeletedPlatform(
    source as ProductLinkSource,
    deletedPlatform,
  );
  return {
    status,
    stamp: status === "SOURCE_DELETED" ? "source" : "target",
  };
}

interface ClassifyContext {
  shopifyExisting: Set<string>;
  squareExisting: Set<string>;
}

function classifyVariant(
  row: VerificationVariantLinkRow,
  ctx: ClassifyContext,
): {
  evidence: VariantLinkEvidence;
  transition: LinkStatusTransition | null;
  healthy: boolean;
} {
  const shopifyVariantExists = ctx.shopifyExisting.has(row.shopifyVariantId);
  const squareVariationExists = ctx.squareExisting.has(row.squareVariationId);
  const inventoryItemExists =
    row.inventoryItemId == null
      ? null
      : ctx.shopifyExisting.has(row.inventoryItemId);

  const missing: VariantLinkVerdict[] = [];
  if (!shopifyVariantExists) missing.push("SHOPIFY_VARIANT_MISSING");
  if (inventoryItemExists === false) missing.push("INVENTORY_ITEM_MISSING");
  if (!squareVariationExists) missing.push("SQUARE_VARIATION_MISSING");

  let verdict: VariantLinkVerdict;
  let statusReason: string | null = null;
  if (missing.length === 0) {
    verdict = "OK";
  } else if (missing.length > 1) {
    verdict = "MULTIPLE_MISSING";
    statusReason = VERIFICATION_REASONS.variantMultipleMissing;
  } else {
    verdict = missing[0];
    statusReason =
      verdict === "SHOPIFY_VARIANT_MISSING"
        ? VERIFICATION_REASONS.shopifyVariantMissing
        : verdict === "INVENTORY_ITEM_MISSING"
          ? VERIFICATION_REASONS.inventoryItemMissing
          : VERIFICATION_REASONS.squareVariationMissing;
  }

  const targetStatus: BreakStatus | null = verdict === "OK" ? null : "BROKEN";
  const evidence: VariantLinkEvidence = {
    variantLinkId: row.id,
    shopifyVariantId: row.shopifyVariantId,
    squareVariationId: row.squareVariationId,
    inventoryItemId: row.inventoryItemId,
    shopifyVariantExists,
    inventoryItemExists,
    squareVariationExists,
    verdict,
    targetStatus,
  };
  const transition: LinkStatusTransition | null =
    targetStatus === null || statusReason === null
      ? null
      : {
          grain: "variant",
          id: row.id,
          toStatus: targetStatus,
          statusReason,
          stamp: null,
        };
  return { evidence, transition, healthy: verdict === "OK" };
}

/** Pure: classify one product link and its variants against the resolved
 *  existence sets, producing report evidence and any transitions. */
export function classifyProductLink(
  productLink: VerificationProductLinkRow,
  variantRows: VerificationVariantLinkRow[],
  ctx: ClassifyContext,
): {
  evidence: ProductLinkEvidence;
  transitions: LinkStatusTransition[];
  verifiedProductLinkIds: string[];
  verifiedVariantLinkIds: string[];
} {
  const shopifyProductExists = ctx.shopifyExisting.has(
    productLink.shopifyProductId,
  );
  const squareItemExists = ctx.squareExisting.has(productLink.squareItemId);

  // Product-grain deletion: the whole object vanished on at least one side, so
  // the ProductLink and every variant grain under it tombstone with the parent
  // status (matching the atomic tombstone's whole-object behavior).
  if (!shopifyProductExists || !squareItemExists) {
    const verdict: ProductLinkVerdict =
      !shopifyProductExists && !squareItemExists
        ? "BOTH_MISSING"
        : !shopifyProductExists
          ? "SHOPIFY_PRODUCT_MISSING"
          : "SQUARE_ITEM_MISSING";
    const reason =
      verdict === "BOTH_MISSING"
        ? VERIFICATION_REASONS.bothMissing
        : verdict === "SHOPIFY_PRODUCT_MISSING"
          ? VERIFICATION_REASONS.shopifyProductMissing
          : VERIFICATION_REASONS.squareItemMissing;
    const { status, stamp } = productBreakStatus(
      productLink.source,
      shopifyProductExists,
      squareItemExists,
    );

    const transitions: LinkStatusTransition[] = [
      {
        grain: "product",
        id: productLink.id,
        toStatus: status,
        statusReason: reason,
        stamp,
      },
    ];
    const variants: VariantLinkEvidence[] = variantRows.map((row) => {
      transitions.push({
        grain: "variant",
        id: row.id,
        toStatus: status,
        statusReason: VERIFICATION_REASONS.parentDeleted,
        stamp,
      });
      return {
        variantLinkId: row.id,
        shopifyVariantId: row.shopifyVariantId,
        squareVariationId: row.squareVariationId,
        inventoryItemId: row.inventoryItemId,
        shopifyVariantExists: ctx.shopifyExisting.has(row.shopifyVariantId),
        inventoryItemExists:
          row.inventoryItemId == null
            ? null
            : ctx.shopifyExisting.has(row.inventoryItemId),
        squareVariationExists: ctx.squareExisting.has(row.squareVariationId),
        verdict: "PARENT_DELETED",
        targetStatus: status,
      };
    });

    return {
      evidence: {
        productLinkId: productLink.id,
        shopifyProductId: productLink.shopifyProductId,
        squareItemId: productLink.squareItemId,
        source: productLink.source,
        shopifyProductExists,
        squareItemExists,
        verdict,
        targetStatus: status,
        variants,
      },
      transitions,
      verifiedProductLinkIds: [],
      verifiedVariantLinkIds: [],
    };
  }

  // Both parent objects survive — evaluate each variant grain on its own.
  const transitions: LinkStatusTransition[] = [];
  const verifiedVariantLinkIds: string[] = [];
  let anyBroke = false;
  const variants: VariantLinkEvidence[] = variantRows.map((row) => {
    const { evidence, transition, healthy } = classifyVariant(row, ctx);
    if (transition) {
      transitions.push(transition);
      anyBroke = true;
    }
    if (healthy) verifiedVariantLinkIds.push(row.id);
    return evidence;
  });

  const verdict: ProductLinkVerdict = anyBroke ? "VARIANT_BREAKS" : "OK";
  // Advance the product's lastVerifiedAt only when the product objects AND
  // every variant grain matched — "both sides still exist and match."
  const verifiedProductLinkIds = anyBroke ? [] : [productLink.id];

  return {
    evidence: {
      productLinkId: productLink.id,
      shopifyProductId: productLink.shopifyProductId,
      squareItemId: productLink.squareItemId,
      source: productLink.source,
      shopifyProductExists,
      squareItemExists,
      verdict,
      targetStatus: null,
      variants,
    },
    transitions,
    verifiedProductLinkIds,
    verifiedVariantLinkIds,
  };
}

/** Pure: build a shop's summary + plan from gathered data. When the shop is
 *  incomplete (a provider read failed) every link is SKIPPED and the plan is
 *  empty — nothing is concluded from an unsuccessful read (fail closed). */
export function buildShopVerification(shop: GatheredShopVerification): {
  summary: ShopVerificationSummary;
  plan: ShopVerificationPlan;
} {
  const variantsByProduct = new Map<string, VerificationVariantLinkRow[]>();
  for (const row of shop.variantLinks) {
    const bucket = variantsByProduct.get(row.productLinkId);
    if (bucket) bucket.push(row);
    else variantsByProduct.set(row.productLinkId, [row]);
  }

  const productLinksSorted = [...shop.productLinks].sort((a, b) =>
    cmp(a.id, b.id),
  );

  const incomplete =
    shop.shopifyExisting === null || shop.squareExisting === null;

  if (incomplete) {
    const productLinks: ProductLinkEvidence[] = productLinksSorted.map(
      (link) => ({
        productLinkId: link.id,
        shopifyProductId: link.shopifyProductId,
        squareItemId: link.squareItemId,
        source: link.source,
        shopifyProductExists: null,
        squareItemExists: null,
        verdict: "SKIPPED",
        targetStatus: null,
        variants: (variantsByProduct.get(link.id) ?? [])
          .sort((a, b) => cmp(a.id, b.id))
          .map((row) => ({
            variantLinkId: row.id,
            shopifyVariantId: row.shopifyVariantId,
            squareVariationId: row.squareVariationId,
            inventoryItemId: row.inventoryItemId,
            shopifyVariantExists: null,
            inventoryItemExists: null,
            squareVariationExists: null,
            verdict: "SKIPPED",
            targetStatus: null,
          })),
      }),
    );
    return {
      summary: {
        shop: shop.shop,
        complete: false,
        counts: emptyCounts(
          productLinksSorted.length,
          shop.variantLinks.length,
        ),
        productLinks,
        warnings: [
          "existence read incomplete: no link was transitioned (fail closed)",
        ],
        errors: shop.readErrors,
      },
      plan: {
        shop: shop.shop,
        transitions: [],
        verifiedProductLinkIds: [],
        verifiedVariantLinkIds: [],
      },
    };
  }

  const ctx: ClassifyContext = {
    shopifyExisting: shop.shopifyExisting as Set<string>,
    squareExisting: shop.squareExisting as Set<string>,
  };

  const productLinks: ProductLinkEvidence[] = [];
  const transitions: LinkStatusTransition[] = [];
  const verifiedProductLinkIds: string[] = [];
  const verifiedVariantLinkIds: string[] = [];

  for (const link of productLinksSorted) {
    const variantRows = (variantsByProduct.get(link.id) ?? []).sort((a, b) =>
      cmp(a.id, b.id),
    );
    const result = classifyProductLink(link, variantRows, ctx);
    productLinks.push(result.evidence);
    transitions.push(...result.transitions);
    verifiedProductLinkIds.push(...result.verifiedProductLinkIds);
    verifiedVariantLinkIds.push(...result.verifiedVariantLinkIds);
  }

  const counts = tallyCounts(
    productLinksSorted.length,
    shop.variantLinks.length,
    productLinks,
    transitions,
    verifiedProductLinkIds.length,
    verifiedVariantLinkIds.length,
  );

  return {
    summary: {
      shop: shop.shop,
      complete: shop.readErrors.length === 0,
      counts,
      productLinks,
      warnings: [],
      errors: shop.readErrors,
    },
    plan: {
      shop: shop.shop,
      transitions,
      verifiedProductLinkIds,
      verifiedVariantLinkIds,
    },
  };
}

function emptyCounts(
  productLinks: number,
  variantLinks: number,
): ShopVerificationSummary["counts"] {
  return {
    productLinks,
    variantLinks,
    shopifyProductsMissing: 0,
    squareItemsMissing: 0,
    shopifyVariantsMissing: 0,
    squareVariationsMissing: 0,
    inventoryItemsMissing: 0,
    productLinksToTransition: 0,
    variantLinksToTransition: 0,
    productLinksHealthy: 0,
    variantLinksHealthy: 0,
  };
}

function tallyCounts(
  productLinks: number,
  variantLinks: number,
  evidence: ProductLinkEvidence[],
  transitions: LinkStatusTransition[],
  productLinksHealthy: number,
  variantLinksHealthy: number,
): ShopVerificationSummary["counts"] {
  let shopifyProductsMissing = 0;
  let squareItemsMissing = 0;
  let shopifyVariantsMissing = 0;
  let squareVariationsMissing = 0;
  let inventoryItemsMissing = 0;
  for (const product of evidence) {
    if (product.shopifyProductExists === false) shopifyProductsMissing += 1;
    if (product.squareItemExists === false) squareItemsMissing += 1;
    for (const variant of product.variants) {
      if (variant.shopifyVariantExists === false) shopifyVariantsMissing += 1;
      if (variant.squareVariationExists === false)
        squareVariationsMissing += 1;
      if (variant.inventoryItemExists === false) inventoryItemsMissing += 1;
    }
  }
  return {
    productLinks,
    variantLinks,
    shopifyProductsMissing,
    squareItemsMissing,
    shopifyVariantsMissing,
    squareVariationsMissing,
    inventoryItemsMissing,
    productLinksToTransition: transitions.filter((t) => t.grain === "product")
      .length,
    variantLinksToTransition: transitions.filter((t) => t.grain === "variant")
      .length,
    productLinksHealthy,
    variantLinksHealthy,
  };
}

/** Pure: assemble the whole deterministic report. */
export function buildLinkVerificationReport(input: {
  generatedAt: string | null;
  apiVersion: string;
  mode: "report" | "repair";
  shops: ShopVerificationSummary[];
  errors: string[];
}): LinkVerificationReport {
  const shops = [...input.shops].sort((a, b) => cmp(a.shop, b.shop));
  const totals = {
    shops: shops.length,
    productLinks: shops.reduce((sum, s) => sum + s.counts.productLinks, 0),
    variantLinks: shops.reduce((sum, s) => sum + s.counts.variantLinks, 0),
    productLinksToTransition: shops.reduce(
      (sum, s) => sum + s.counts.productLinksToTransition,
      0,
    ),
    variantLinksToTransition: shops.reduce(
      (sum, s) => sum + s.counts.variantLinksToTransition,
      0,
    ),
    productLinksTransitioned: shops.reduce(
      (sum, s) => sum + (s.applied?.productLinksTransitioned ?? 0),
      0,
    ),
    variantLinksTransitioned: shops.reduce(
      (sum, s) => sum + (s.applied?.variantLinksTransitioned ?? 0),
      0,
    ),
  };
  const complete =
    input.errors.length === 0 && shops.every((s) => s.complete);
  return {
    version: 1,
    generatedAt: input.generatedAt,
    apiVersion: input.apiVersion,
    mode: input.mode,
    sources: { ...SOURCE_PROVENANCE },
    complete,
    totals,
    shops,
    errors: input.errors,
  };
}

// -----------------------------------------------------------------------
// Orchestrator — the only impure part, and in report mode every effect is a
// READ through the injected port. Repair writes go through the separate
// applier, which report mode never supplies.
// -----------------------------------------------------------------------

async function gatherShop(
  source: LinkVerificationSource,
  shop: string,
): Promise<GatheredShopVerification> {
  const readErrors: string[] = [];

  let productLinks: VerificationProductLinkRow[] = [];
  try {
    productLinks = await source.listActiveProductLinks(shop);
  } catch (error) {
    readErrors.push(`product-links: ${await toMessage(error)}`);
  }

  let variantLinks: VerificationVariantLinkRow[] = [];
  try {
    variantLinks = await source.listActiveVariantLinks(shop);
  } catch (error) {
    readErrors.push(`variant-links: ${await toMessage(error)}`);
  }

  const shopifyIds = new Set<string>();
  const squareIds = new Set<string>();
  for (const link of productLinks) {
    shopifyIds.add(link.shopifyProductId);
    squareIds.add(link.squareItemId);
  }
  for (const link of variantLinks) {
    shopifyIds.add(link.shopifyVariantId);
    if (link.inventoryItemId) shopifyIds.add(link.inventoryItemId);
    squareIds.add(link.squareVariationId);
  }

  let shopifyExisting: Set<string> | null = null;
  try {
    shopifyExisting = await source.checkShopifyObjectsExist(shop, [
      ...shopifyIds,
    ]);
  } catch (error) {
    readErrors.push(`shopify-existence: ${await toMessage(error)}`);
  }

  let squareExisting: Set<string> | null = null;
  try {
    squareExisting = await source.checkSquareObjectsExist(shop, [...squareIds]);
  } catch (error) {
    readErrors.push(`square-existence: ${await toMessage(error)}`);
  }

  return {
    shop,
    productLinks,
    variantLinks,
    shopifyExisting,
    squareExisting,
    readErrors,
  };
}

/**
 * Run the verifier against an injected source. In report mode (no `repair`
 * applier) it never writes. In repair mode it applies each complete shop's
 * plan through the applier and records the outcome. Fails closed: a shop whose
 * existence reads did not both succeed is incomplete, its plan empty, and no
 * link is transitioned. `generatedAt` / `now` are injected for determinism.
 */
export async function runLinkVerification(
  source: LinkVerificationSource,
  options: {
    generatedAt?: string | null;
    apiVersion: string;
    now?: Date;
    repair?: LinkRepairApplier | null;
  },
): Promise<LinkVerificationReport> {
  const generatedAt = options.generatedAt ?? null;
  const now = options.now ?? new Date();
  const mode: "report" | "repair" = options.repair ? "repair" : "report";

  let shopList: string[];
  try {
    shopList = await source.listShopsWithActiveLinks();
  } catch (error) {
    return buildLinkVerificationReport({
      generatedAt,
      apiVersion: options.apiVersion,
      mode,
      shops: [],
      errors: [`list-shops: ${await toMessage(error)}`],
    });
  }

  const summaries: ShopVerificationSummary[] = [];
  for (const shop of shopList) {
    const gathered = await gatherShop(source, shop);
    const { summary, plan } = buildShopVerification(gathered);

    // Only apply when repairing AND the shop is complete: a plan derived from an
    // incomplete read is empty anyway, but guard explicitly so a future change
    // can never repair on partial existence knowledge.
    if (options.repair && summary.complete) {
      try {
        summary.applied = await options.repair.applyShopRepairs(
          shop,
          plan,
          now,
        );
      } catch (error) {
        summary.complete = false;
        summary.errors = [...summary.errors, `repair: ${await toMessage(error)}`];
      }
    }

    summaries.push(summary);
  }

  return buildLinkVerificationReport({
    generatedAt,
    apiVersion: options.apiVersion,
    mode,
    shops: summaries,
    errors: [],
  });
}

/** Exit code for a CLI wrapper: 0 for a complete report, 1 when incomplete
 *  (fail closed), so a partial run is detectable without parsing the JSON. */
export function verificationExitCode(report: LinkVerificationReport): 0 | 1 {
  return report.complete ? 0 : 1;
}
