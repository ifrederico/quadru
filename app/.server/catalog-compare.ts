import prisma from "../db.server";
import {
  ruleCoversProduct,
  ruleCoversVariant,
  ruleHasVariantConditions,
  type RuleCondition,
  type RulePlatform,
} from "../lib/rules";
import { listPlatformRules } from "./platform-rules";
import { getShopSettings } from "./shop-settings";
import { persistSidekickCatalogCounts } from "./sidekick-read-model";
import { fetchShopifyAvailableAtLocation } from "./shopify/inventory-sync";
import { enqueueCatalogRebuild } from "./catalog-rebuild";
import { loadShopifyCatalogSnapshot } from "./catalog-snapshot";
import {
  type AdminGraphqlClient,
  type CompareView,
  type SweepVariantRow,
  type VariantSweep,
} from "./shopify-products";

/** SKUs are the join key between the two catalogs. Merchants retype them by
 *  hand on at least one side, so matching is trimmed and case-insensitive. */
export function normalizeSku(sku: string | null | undefined): string | null {
  if (!sku) return null;
  const normalized = sku.trim().toUpperCase();
  return normalized.length > 0 ? normalized : null;
}

export interface ShopifyProductVariantSummary {
  variantId: string;
  /** The variant's own title ("Small"); null or "Default Title" on
   *  single-variant products. */
  title: string | null;
  /** Normalized (see normalizeSku); null when the variant has none. */
  sku: string | null;
  priceCents: number | null;
  inventoryQuantity: number | null;
}

export interface ShopifyProductSummary {
  id: string;
  title: string;
  status: string;
  totalInventory: number;
  priceMinCents: number | null;
  priceMaxCents: number | null;
  skus: string[];
  variants: ShopifyProductVariantSummary[];
  /** Product createdAt as epoch ms; null when Shopify omits it. */
  createdAtMs: number | null;
  /** Shopify's own product updatedAt as epoch ms; null when omitted. */
  updatedAtMs: number | null;
}

export function buildShopifyProductSummaries(
  rows: SweepVariantRow[],
): Map<string, ShopifyProductSummary> {
  const summaries = new Map<string, ShopifyProductSummary>();
  for (const row of rows) {
    let summary = summaries.get(row.productId);
    if (!summary) {
      summary = {
        id: row.productId,
        title: row.productTitle,
        status: row.productStatus,
        totalInventory: row.productTotalInventory,
        priceMinCents: null,
        priceMaxCents: null,
        skus: [],
        variants: [],
        createdAtMs: row.productCreatedAtMs,
        updatedAtMs: row.productUpdatedAtMs,
      };
      summaries.set(row.productId, summary);
    }

    const sku = normalizeSku(row.sku);
    if (sku && !summary.skus.includes(sku)) summary.skus.push(sku);
    summary.variants.push({
      variantId: row.variantId,
      title: row.variantTitle,
      sku,
      priceCents: row.priceCents,
      inventoryQuantity: row.inventoryQuantity,
    });

    if (row.priceCents !== null) {
      summary.priceMinCents =
        summary.priceMinCents === null
          ? row.priceCents
          : Math.min(summary.priceMinCents, row.priceCents);
      summary.priceMaxCents =
        summary.priceMaxCents === null
          ? row.priceCents
          : Math.max(summary.priceMaxCents, row.priceCents);
    }
  }
  return summaries;
}

export interface SquareVariationSummary {
  squareVariationId: string;
  /** The variation's own name ("Large"); "Regular" is Square's default. */
  name: string | null;
  /** Normalized (see normalizeSku); null when the variation has none. */
  sku: string | null;
  pricingType: string | null;
  priceCents: number | null;
  currency: string | null;
  inventoryTotal: number | null;
  /** Per-Square-location IN_STOCK counts ({ [locationSquareId]: qty });
   *  null/absent when Square tracks no inventory for this variation.
   *  Optional so hand-built fixtures without location data stay valid;
   *  loadSquareItemSummaries always fills it. Feeds the location-scoped
   *  drift check when a sync pair is linked. */
  inventoryByLocation?: Record<string, number> | null;
}

export interface SquareItemSummary {
  /** Prisma row id — detail links use squareItemId, but this stays unique. */
  id: string;
  squareItemId: string;
  name: string;
  status: string;
  imageUrl: string | null;
  priceMinCents: number | null;
  priceMaxCents: number | null;
  hasVariablePrice: boolean;
  currency: string | null;
  /** Sum across tracked variations; null when Square tracks none of them. */
  inventoryTotal: number | null;
  skus: string[];
  variations: SquareVariationSummary[];
  /** When Quadru first saw the item (row createdAt), as epoch ms. */
  createdAtMs: number;
  /** Square's own CatalogObject.updated_at as epoch ms; null on rows synced
   *  before source revisions were recorded (populated by the next refresh). */
  sourceUpdatedAtMs: number | null;
}

async function loadSquareItemSummaries(
  shop: string,
): Promise<SquareItemSummary[]> {
  const items = await prisma.squareItem.findMany({
    where: { shop },
    orderBy: { name: "asc" },
    select: {
      id: true,
      squareItemId: true,
      name: true,
      status: true,
      imageUrl: true,
      priceMinCents: true,
      priceMaxCents: true,
      hasVariablePrice: true,
      currency: true,
      createdAt: true,
      sourceUpdatedAt: true,
      variations: {
        orderBy: { ordinal: "asc" },
        select: {
          squareVariationId: true,
          name: true,
          sku: true,
          pricingType: true,
          priceCents: true,
          currency: true,
          inventoryTotal: true,
          inventory: true,
        },
      },
    },
  });

  return items.map((item) => {
    const tracked = item.variations
      .map((variation) => variation.inventoryTotal)
      .filter((total): total is number => total !== null);
    const skus = new Set<string>();
    for (const variation of item.variations) {
      const sku = normalizeSku(variation.sku);
      if (sku) skus.add(sku);
    }
    return {
      id: item.id,
      squareItemId: item.squareItemId,
      name: item.name,
      status: item.status,
      imageUrl: item.imageUrl,
      priceMinCents: item.priceMinCents,
      priceMaxCents: item.priceMaxCents,
      hasVariablePrice: item.hasVariablePrice,
      currency: item.currency,
      inventoryTotal:
        tracked.length > 0
          ? tracked.reduce((sum, total) => sum + total, 0)
          : null,
      skus: [...skus],
      variations: item.variations.map((variation) => ({
        squareVariationId: variation.squareVariationId,
        name: variation.name,
        sku: normalizeSku(variation.sku),
        pricingType: variation.pricingType,
        priceCents: variation.priceCents,
        currency: variation.currency,
        inventoryTotal: variation.inventoryTotal,
        inventoryByLocation:
          variation.inventory &&
          typeof variation.inventory === "object" &&
          !Array.isArray(variation.inventory)
            ? (variation.inventory as Record<string, number>)
            : null,
      })),
      createdAtMs: item.createdAt.getTime(),
      sourceUpdatedAtMs: item.sourceUpdatedAt?.getTime() ?? null,
    };
  });
}

export function buildSquareSkuMap(
  items: SquareItemSummary[],
): Map<string, SquareItemSummary[]> {
  const map = new Map<string, SquareItemSummary[]>();
  for (const item of items) {
    for (const sku of item.skus) {
      const existing = map.get(sku);
      if (existing) {
        if (!existing.some((candidate) => candidate.id === item.id)) {
          existing.push(item);
        }
      } else {
        map.set(sku, [item]);
      }
    }
  }
  return map;
}

export type DriftField = "price" | "inventory" | "variants";
export type MatchKind =
  "matched" | "differences" | "suggested" | "only_shopify" | "rule_covered";

export function comparisonBelongsToView(
  kind: MatchKind | undefined,
  view: CompareView,
): boolean {
  // A Shopify rule explains the one-sided match; it does not stop the
  // product from being Shopify-only or remove it from that view.
  if (view === "only_shopify") {
    return kind === "only_shopify" || kind === "rule_covered";
  }
  // Suggested matches are decisions waiting on the merchant, which is
  // exactly what the Review view holds.
  if (view === "differences") {
    return kind === "differences" || kind === "suggested";
  }
  return kind === view;
}

export interface ProductComparison {
  kind: MatchKind;
  /** A ProductLink pins this product to its Square item. Linked rows never
   *  fall back to SKU guessing — problems surface as drift instead. */
  linked: boolean;
  /** For `suggested`: distinct unlinked Square items sharing this product's
   *  SKUs. >1 means the suggestion is ambiguous and can't be one-click
   *  confirmed. 1 for linked rows, 0 for one-sided ones. */
  matchCount: number;
  drift: DriftField[];
  squareItem: SquareItemSummary | null;
  /** Set when a platform rule and reality disagree: the rule says this
   *  product should live only on `ruleViolation`, but it was found on both
   *  sides anyway. Null otherwise, including when a rule intentionally
   *  explains an only_shopify/only_square absence. */
  ruleViolation: RulePlatform | null;
}

export interface VariantLinkInput {
  shopifyVariantId: string;
  squareVariationId: string;
}

/** Location-scoped quantities for the drift check, present only when a sync
 *  location pair is linked in Settings. Without it the check falls back to
 *  cross-location totals — the pre-pair behavior, and still the right one
 *  for merchants who never linked locations. A variant/variation absent from
 *  its map has no known quantity at the scoped location, and absence skips
 *  the inventory comparison exactly like a null total does. */
export interface InventoryScope {
  /** Which Square location the Square-side counts are read from. */
  squareLocationId: string;
  /** Shopify available at the linked Shopify location, by variant GID. */
  shopifyByVariantId: Map<string, number>;
}

export interface ProductLinkInput {
  shopifyProductId: string;
  squareItemId: string;
  variants: VariantLinkInput[];
}

function variantPriceComparable(
  variation: SquareVariationSummary,
  variant: ShopifyProductVariantSummary,
  shopCurrency: string | null,
): boolean {
  if (variation.pricingType === "VARIABLE_PRICING") return false;
  if (variation.priceCents === null || variant.priceCents === null)
    return false;
  if (
    variation.currency &&
    shopCurrency &&
    variation.currency !== shopCurrency
  ) {
    return false;
  }
  return true;
}

/** Pair variants and variations whose normalized SKU is unique on both
 *  sides of the given lists. Used to derive variant links at confirm time
 *  and to fill variant-grain gaps inside an already-linked product. */
export function pairUnambiguousSkus(
  variants: ShopifyProductVariantSummary[],
  variations: SquareVariationSummary[],
): VariantLinkInput[] {
  const variantsBySku = new Map<string, ShopifyProductVariantSummary[]>();
  for (const variant of variants) {
    if (!variant.sku) continue;
    const group = variantsBySku.get(variant.sku);
    if (group) group.push(variant);
    else variantsBySku.set(variant.sku, [variant]);
  }
  const variationsBySku = new Map<string, SquareVariationSummary[]>();
  for (const variation of variations) {
    if (!variation.sku) continue;
    const group = variationsBySku.get(variation.sku);
    if (group) group.push(variation);
    else variationsBySku.set(variation.sku, [variation]);
  }

  const pairs: VariantLinkInput[] = [];
  for (const [sku, skuVariants] of variantsBySku) {
    const skuVariations = variationsBySku.get(sku) ?? [];
    if (skuVariants.length === 1 && skuVariations.length === 1) {
      pairs.push({
        shopifyVariantId: skuVariants[0].variantId,
        squareVariationId: skuVariations[0].squareVariationId,
      });
    }
  }
  return pairs;
}

/** Verify a linked product at the variant grain: every variant and variation
 *  must have a counterpart, and each pair must agree on price and (when both
 *  sides track it) stock. Variant links pin pairs first; whatever they don't
 *  cover — legacy product-level links, variants added since linking — pairs
 *  by SKUs unambiguous among the remainder, since the *product* identity is
 *  already settled by the link. Anything left uncovered is a `differences`
 *  row; a link never downgrades back to being a suggestion. */
export function verifyLinkedProduct(
  product: ShopifyProductSummary,
  link: ProductLinkInput,
  squareItem: SquareItemSummary | undefined,
  shopCurrency: string | null,
  inventoryScope?: InventoryScope,
  rules: PlatformRuleInput[] = [],
): ProductComparison {
  if (!squareItem) {
    // The linked Square item is gone from the cache — deleted in Square or
    // not synced yet. The identity claim stands; there is nothing to verify.
    return {
      kind: "differences",
      linked: true,
      matchCount: 0,
      drift: ["variants"],
      squareItem: null,
      ruleViolation: null,
    };
  }

  const allVariantById = new Map(
    product.variants.map((variant) => [variant.variantId, variant]),
  );
  const allVariationById = new Map(
    squareItem.variations.map((variation) => [
      variation.squareVariationId,
      variation,
    ]),
  );

  // Resolve variant rules before pairing. A rule for the platform where the
  // variant exists removes that one-sided variant from completeness checks.
  // A rule for the other platform is a violation.
  const shopifyRuleByVariantId = new Map<string, PlatformRuleInput>();
  for (const variant of product.variants) {
    const rule = findCoveringVariantRule(rules, product.title, {
      sku: variant.sku,
      title: variant.title,
    });
    if (rule) shopifyRuleByVariantId.set(variant.variantId, rule);
  }
  const squareRuleByVariationId = new Map<string, PlatformRuleInput>();
  for (const variation of squareItem.variations) {
    const rule = findCoveringVariantRule(rules, squareItem.name, {
      sku: variation.sku,
      title: variation.name,
    });
    if (rule) squareRuleByVariationId.set(variation.squareVariationId, rule);
  }

  let ruleViolation: RulePlatform | null = null;
  for (const rule of shopifyRuleByVariantId.values()) {
    if (rule.platform === "SQUARE") {
      ruleViolation = "SQUARE";
      break;
    }
  }
  if (!ruleViolation) {
    for (const rule of squareRuleByVariationId.values()) {
      if (rule.platform === "SHOPIFY") {
        ruleViolation = "SHOPIFY";
        break;
      }
    }
  }

  // A stored variant link proves that the covered variant exists on both
  // channels, even when its title differs enough to match the rule on only
  // one side.
  if (!ruleViolation) {
    for (const pair of link.variants) {
      const shopifyRule = shopifyRuleByVariantId.get(pair.shopifyVariantId);
      const squareRule = squareRuleByVariationId.get(pair.squareVariationId);
      if (
        shopifyRule?.platform === "SHOPIFY" &&
        allVariationById.has(pair.squareVariationId)
      ) {
        ruleViolation = "SHOPIFY";
        break;
      }
      if (
        squareRule?.platform === "SQUARE" &&
        allVariantById.has(pair.shopifyVariantId)
      ) {
        ruleViolation = "SQUARE";
        break;
      }
    }
  }

  // An unambiguous SKU pair is the SAME both-channels proof for variants no
  // stored link covers — the legacy product-level link case, where a
  // title-matched rule on one side would otherwise just filter the variant
  // out and let its SKU-paired counterpart read as generic drift. Only
  // pairs a live stored link did not already consume participate, the same
  // remainder the comparison below would pair.
  if (!ruleViolation) {
    const pairedVariantIds = new Set<string>();
    const pairedVariationIds = new Set<string>();
    for (const pair of link.variants) {
      if (
        allVariantById.has(pair.shopifyVariantId) &&
        allVariationById.has(pair.squareVariationId)
      ) {
        pairedVariantIds.add(pair.shopifyVariantId);
        pairedVariationIds.add(pair.squareVariationId);
      }
    }
    for (const pair of pairUnambiguousSkus(
      product.variants.filter(
        (variant) => !pairedVariantIds.has(variant.variantId),
      ),
      squareItem.variations.filter(
        (variation) => !pairedVariationIds.has(variation.squareVariationId),
      ),
    )) {
      const shopifyRule = shopifyRuleByVariantId.get(pair.shopifyVariantId);
      const squareRule = squareRuleByVariationId.get(pair.squareVariationId);
      if (shopifyRule?.platform === "SHOPIFY") {
        ruleViolation = "SHOPIFY";
        break;
      }
      if (squareRule?.platform === "SQUARE") {
        ruleViolation = "SQUARE";
        break;
      }
    }
  }

  // When any rule is violated, compare the full linked pair. This preserves
  // price, inventory, and variant drift details beside the rule violation.
  const comparedVariants = ruleViolation
    ? product.variants
    : product.variants.filter(
        (variant) =>
          shopifyRuleByVariantId.get(variant.variantId)?.platform !== "SHOPIFY",
      );
  const comparedVariations = ruleViolation
    ? squareItem.variations
    : squareItem.variations.filter(
        (variation) =>
          squareRuleByVariationId.get(variation.squareVariationId)?.platform !==
          "SQUARE",
      );
  const variantById = new Map(
    comparedVariants.map((variant) => [variant.variantId, variant]),
  );
  const variationById = new Map(
    comparedVariations.map((variation) => [
      variation.squareVariationId,
      variation,
    ]),
  );

  const drift = new Set<DriftField>();
  const coveredVariantIds = new Set<string>();
  const coveredVariationIds = new Set<string>();

  const comparePair = (
    variant: ShopifyProductVariantSummary,
    variation: SquareVariationSummary,
  ) => {
    coveredVariantIds.add(variant.variantId);
    coveredVariationIds.add(variation.squareVariationId);
    if (
      variantPriceComparable(variation, variant, shopCurrency) &&
      variation.priceCents !== variant.priceCents
    ) {
      drift.add("price");
    }
    // With a linked location pair the drift check compares stock where sync
    // actually runs; a mismatch at some other warehouse is not drift. Both
    // sides fall back to skipping when the scoped value is unknown.
    const squareQty = inventoryScope
      ? (variation.inventoryByLocation?.[inventoryScope.squareLocationId] ??
        null)
      : variation.inventoryTotal;
    const shopifyQty = inventoryScope
      ? (inventoryScope.shopifyByVariantId.get(variant.variantId) ?? null)
      : variant.inventoryQuantity;
    if (squareQty !== null && shopifyQty !== null && squareQty !== shopifyQty) {
      drift.add("inventory");
    }
  };

  // Explicit variant links first. A dangling end (variant or variation
  // deleted/recreated since linking) is stale bookkeeping, not drift by
  // itself — what matters is whether the remainder still pairs up below.
  for (const pair of link.variants) {
    const variant = variantById.get(pair.shopifyVariantId);
    const variation = variationById.get(pair.squareVariationId);
    if (variant && variation) comparePair(variant, variation);
  }

  const remainingVariants = comparedVariants.filter(
    (variant) => !coveredVariantIds.has(variant.variantId),
  );
  const remainingVariations = comparedVariations.filter(
    (variation) => !coveredVariationIds.has(variation.squareVariationId),
  );
  for (const pair of pairUnambiguousSkus(
    remainingVariants,
    remainingVariations,
  )) {
    comparePair(
      variantById.get(pair.shopifyVariantId)!,
      variationById.get(pair.squareVariationId)!,
    );
  }

  // Completeness: a product is only truly matched when every physical
  // variant on both sides has an unambiguous counterpart.
  if (
    comparedVariants.some(
      (variant) => !coveredVariantIds.has(variant.variantId),
    ) ||
    comparedVariations.some(
      (variation) => !coveredVariationIds.has(variation.squareVariationId),
    )
  ) {
    drift.add("variants");
  }

  return {
    kind: drift.size > 0 || ruleViolation ? "differences" : "matched",
    linked: true,
    matchCount: 1,
    drift: [...drift],
    squareItem,
    ruleViolation,
  };
}

/** SKU only ever *suggests* a counterpart for an unlinked product; the
 *  merchant (or an import/export) turns a suggestion into a link. Items
 *  already linked elsewhere are never candidates. */
export function suggestSquareMatch(
  product: ShopifyProductSummary,
  squareSkuMap: Map<string, SquareItemSummary[]>,
  linkedSquareItemIds: ReadonlySet<string>,
): ProductComparison {
  const matches = new Map<string, SquareItemSummary>();
  for (const sku of product.skus) {
    for (const item of squareSkuMap.get(sku) ?? []) {
      if (linkedSquareItemIds.has(item.squareItemId)) continue;
      matches.set(item.id, item);
    }
  }

  if (matches.size === 0) {
    return {
      kind: "only_shopify",
      linked: false,
      matchCount: 0,
      drift: [],
      squareItem: null,
      ruleViolation: null,
    };
  }

  const sorted = [...matches.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  return {
    kind: "suggested",
    linked: false,
    matchCount: matches.size,
    drift: [],
    squareItem: sorted[0],
    ruleViolation: null,
  };
}

export interface PlatformRuleInput {
  platform: RulePlatform;
  conditions: RuleCondition[];
}

/** First whole-product rule whose conditions cover this product/item. */
function findCoveringProductRule(
  rules: PlatformRuleInput[],
  candidate: {
    skus: string[];
    title: string;
    variants: Array<{ sku: string | null; title: string | null }>;
  },
): PlatformRuleInput | undefined {
  return rules.find(
    (rule) =>
      !ruleHasVariantConditions(rule.conditions) &&
      ruleCoversProduct(rule.conditions, candidate),
  );
}

/** First rule that selects this exact variant. All variant conditions must
 *  match the same variant. */
function findCoveringVariantRule(
  rules: PlatformRuleInput[],
  productTitle: string,
  variant: { sku: string | null; title: string | null },
): PlatformRuleInput | undefined {
  return rules.find(
    (rule) =>
      ruleHasVariantConditions(rule.conditions) &&
      ruleCoversVariant(rule.conditions, productTitle, variant),
  );
}

/** Reconciles a Shopify-side comparison against the first platform rule that
 *  covers this product. A SHOPIFY rule explains (and silences) an
 *  only_shopify absence from Square, turning it into `rule_covered`; if the
 *  product shows up in Square anyway, or a SQUARE rule covers it at all,
 *  that's a violation — the product exists somewhere the rule forbids the
 *  merchant from selling it. Pure, so tests can drive it directly. */
export function applyPlatformRules(
  comparison: ProductComparison,
  product: ShopifyProductSummary,
  rules: PlatformRuleInput[],
): ProductComparison {
  if (comparison.ruleViolation) return comparison;

  const rule = findCoveringProductRule(rules, {
    skus: product.skus,
    title: product.title,
    variants: product.variants,
  });
  if (rule?.platform === "SHOPIFY") {
    if (comparison.kind === "only_shopify") {
      return { ...comparison, kind: "rule_covered" };
    }
    // A counterpart exists (linked, drifted, or suggested by SKU) even
    // though the rule says this product is Shopify-only.
    if (
      comparison.kind === "matched" ||
      comparison.kind === "differences" ||
      comparison.kind === "suggested"
    ) {
      return { ...comparison, kind: "differences", ruleViolation: "SHOPIFY" };
    }
    return comparison;
  }
  if (rule?.platform === "SQUARE") {
    // SQUARE rule: the product exists in Shopify at all, which the rule
    // forbids — even an only_shopify row is a violation here.
    return { ...comparison, kind: "differences", ruleViolation: "SQUARE" };
  }

  const shopifyVariantRules = product.variants.map((variant) =>
    findCoveringVariantRule(rules, product.title, variant),
  );
  const wrongShopifyRule = shopifyVariantRules.find(
    (variantRule) => variantRule?.platform === "SQUARE",
  );
  if (wrongShopifyRule) {
    return { ...comparison, kind: "differences", ruleViolation: "SQUARE" };
  }

  const squareVariantRules =
    comparison.squareItem?.variations.map((variation) =>
      findCoveringVariantRule(rules, comparison.squareItem!.name, {
        sku: variation.sku,
        title: variation.name,
      }),
    ) ?? [];
  const wrongSquareRule = squareVariantRules.find(
    (variantRule) => variantRule?.platform === "SHOPIFY",
  );
  if (wrongSquareRule) {
    return { ...comparison, kind: "differences", ruleViolation: "SHOPIFY" };
  }

  // The suggested-counterpart version of verifyLinkedProduct's SKU-pair
  // proof: a variant-titled rule can match on only ONE side when the
  // counterpart is titled differently, but an unambiguous SKU pair still
  // shows the covered variant living on both channels — a violation, not
  // a row left as "suggested".
  if (comparison.squareItem) {
    const shopifyRuleByVariantId = new Map(
      product.variants.map(
        (variant, index) => [variant.variantId, shopifyVariantRules[index]],
        // The two rule arrays above were built positionally from these
        // exact lists, so index pairing is safe.
      ),
    );
    const squareRuleByVariationId = new Map(
      comparison.squareItem.variations.map((variation, index) => [
        variation.squareVariationId,
        squareVariantRules[index],
      ]),
    );
    for (const pair of pairUnambiguousSkus(
      product.variants,
      comparison.squareItem.variations,
    )) {
      const shopifyRule = shopifyRuleByVariantId.get(pair.shopifyVariantId);
      const squareRule = squareRuleByVariationId.get(pair.squareVariationId);
      if (shopifyRule?.platform === "SHOPIFY") {
        return { ...comparison, kind: "differences", ruleViolation: "SHOPIFY" };
      }
      if (squareRule?.platform === "SQUARE") {
        return { ...comparison, kind: "differences", ruleViolation: "SQUARE" };
      }
    }
  }

  if (
    comparison.kind === "only_shopify" &&
    shopifyVariantRules.length > 0 &&
    shopifyVariantRules.every(
      (variantRule) => variantRule?.platform === "SHOPIFY",
    )
  ) {
    return { ...comparison, kind: "rule_covered" };
  }

  return comparison;
}

export function collectShopifySkus(
  summaries: Map<string, ShopifyProductSummary>,
): Set<string> {
  const skus = new Set<string>();
  for (const summary of summaries.values()) {
    for (const sku of summary.skus) skus.add(sku);
  }
  return skus;
}

/** Square items no Shopify variant SKU points at. Items with no SKUs at all
 *  can never match, so they belong here too. */
export function unmatchedSquareItems(
  items: SquareItemSummary[],
  shopifySkus: Set<string>,
): SquareItemSummary[] {
  return items.filter((item) => !item.skus.some((sku) => shopifySkus.has(sku)));
}

interface CompareStats {
  shopifyProducts: number;
  matched: number;
  differences: number;
  /** Unlinked products with a SKU-suggested counterpart awaiting the
   *  merchant's confirmation. Shown under Review alongside differences. */
  suggested: number;
  onlyShopify: number;
  onlySquare: number;
  /** Rows a platform rule explains away on either side — not counted under
   *  onlyShopify/onlySquare, and never a `differences` row either. */
  ruleCovered: number;
  /** Linked products whose stock disagrees between the platforms (location-
   *  scoped when a sync pair is linked). The discrepancy banner's count. */
  inventoryDrift: number;
  /** True when the drift above was computed at the linked location pair.
   *  False means totals were compared (no pair linked, or the per-location
   *  read failed) — the banners stay quiet then, because "different at your
   *  linked locations" would be a claim this comparison never checked. */
  locationScoped: boolean;
  sweepPartial: boolean;
}

export interface ComparisonContext {
  summaries: Map<string, ShopifyProductSummary>;
  /** The complete cached Square catalog used for this comparison. Automatic
   *  identity checks need the full list to prove that a SKU is globally
   *  unique, including on items that are already linked or otherwise absent
   *  from onlySquare. */
  squareItems: SquareItemSummary[];
  comparisons: Map<string, ProductComparison>;
  onlySquare: SquareItemSummary[];
  stats: CompareStats;
  shopCurrency: string | null;
  /** Prisma row ids (SquareItemSummary.id) of onlySquare items that a
   *  SHOPIFY-platform rule says shouldn't exist here — the UI upgrades their
   *  badge. Server-side only: a Set doesn't survive the loader boundary. */
  squareRuleViolations: Set<string>;
  /** Prisma row ids of onlySquare items a SQUARE-platform rule explains:
   *  silenced (not a discrepancy, not counted in stats.onlySquare) but kept
   *  visible with a covered marker — the same treatment rule_covered
   *  products get on the Shopify side. */
  squareRuleCovered: Set<string>;
  /** When the served Shopify sweep was crawled (P2-8.3); null when the sweep is
   *  an empty placeholder served while the first snapshot is still being built.
   *  Copied straight off the sweep so the Catalog page can date its data. */
  sweepSnapshotAt: Date | null;
  /** True when a durable rebuild is queued/running and the served sweep is
   *  provisional (empty) or a stale snapshot being refreshed. */
  sweepSyncing: boolean;
  /** True when the shop has no snapshot AND the rebuild that would build one was
   *  refused by the failure cooldown, so nothing is running. Carried separately
   *  from sweepSyncing because the two lead to opposite merchant-facing copy. */
  sweepRebuildDeferredByFailure: boolean;
}

/** Pure assembly, split from the fetching so tests can drive it directly.
 *  `rules` and `links` are optional and default to none, so callers that
 *  don't pass any behave as pure SKU suggestion. */
export function buildComparisonContext(
  sweep: VariantSweep,
  squareItems: SquareItemSummary[],
  rules: PlatformRuleInput[] = [],
  links: ProductLinkInput[] = [],
  inventoryScope?: InventoryScope,
): ComparisonContext {
  const summaries = buildShopifyProductSummaries(sweep.variants);
  const squareSkuMap = buildSquareSkuMap(squareItems);
  const squareByItemId = new Map(
    squareItems.map((item) => [item.squareItemId, item]),
  );
  const linkByProductId = new Map(
    links.map((link) => [link.shopifyProductId, link]),
  );
  // Only links whose Shopify product actually exists in the sweep claim
  // their Square item. An orphaned link (the merchant deleted the draft)
  // must not make the item vanish — it falls back to Square-only/suggested
  // until the link is replaced or lazily pruned by the import blocker.
  // On a partial sweep, "missing" may just mean "beyond the cap", so every
  // link keeps its claim; the partial banner explains the reduced coverage.
  const linkedSquareItemIds = new Set(
    links
      .filter((link) => sweep.partial || summaries.has(link.shopifyProductId))
      .map((link) => link.squareItemId),
  );

  const comparisons = new Map<string, ProductComparison>();
  const stats: CompareStats = {
    shopifyProducts: summaries.size,
    matched: 0,
    differences: 0,
    suggested: 0,
    onlyShopify: 0,
    onlySquare: 0,
    ruleCovered: 0,
    inventoryDrift: 0,
    locationScoped: Boolean(inventoryScope),
    sweepPartial: sweep.partial,
  };

  for (const summary of summaries.values()) {
    const link = linkByProductId.get(summary.id);
    const rawComparison = link
      ? verifyLinkedProduct(
          summary,
          link,
          squareByItemId.get(link.squareItemId),
          sweep.shopCurrency,
          inventoryScope,
          rules,
        )
      : suggestSquareMatch(summary, squareSkuMap, linkedSquareItemIds);
    const comparison = applyPlatformRules(rawComparison, summary, rules);
    comparisons.set(summary.id, comparison);
    if (comparison.linked && comparison.drift.includes("inventory")) {
      stats.inventoryDrift += 1;
    }
    if (comparison.kind === "matched") stats.matched += 1;
    else if (comparison.kind === "differences") stats.differences += 1;
    else if (comparison.kind === "suggested") stats.suggested += 1;
    else if (comparison.kind === "rule_covered") stats.ruleCovered += 1;
    else stats.onlyShopify += 1;
  }

  // A syncing placeholder (P2-8.3) is served with NO Shopify data yet — an
  // empty sweep that was never crawled (snapshotAt null), not a genuinely empty
  // store. Classifying Square items against it would falsely surface EVERY
  // Square item as Square-only, so leave the Square-only lane empty until a real
  // snapshot exists. A crawled-but-empty store (snapshotAt set, syncing false)
  // still classifies normally.
  const catalogLoaded = !(sweep.syncing && (sweep.snapshotAt ?? null) === null);

  // Square-side rules: a SQUARE rule explains the absence from Shopify —
  // the item is silenced (no longer a discrepancy) but stays visible in
  // the Square-only view wearing a covered marker, mirroring how
  // rule_covered products stay visible on the Shopify side. A SHOPIFY rule
  // means the item shouldn't be in Square at all — it stays in onlySquare
  // (still a discrepancy) flagged via squareRuleViolations. Linked items
  // are some product's counterpart by definition, so they can never be
  // Square-only regardless of what their SKUs say.
  const unmatched = catalogLoaded
    ? unmatchedSquareItems(
        squareItems.filter(
          (item) => !linkedSquareItemIds.has(item.squareItemId),
        ),
        collectShopifySkus(summaries),
      )
    : [];
  const onlySquare: SquareItemSummary[] = [];
  const squareRuleViolations = new Set<string>();
  const squareRuleCovered = new Set<string>();
  for (const item of unmatched) {
    const rule = findCoveringProductRule(rules, {
      skus: item.skus,
      title: item.name,
      variants: item.variations.map((variation) => ({
        sku: variation.sku,
        title: variation.name,
      })),
    });
    if (rule?.platform === "SQUARE") {
      stats.ruleCovered += 1;
      squareRuleCovered.add(item.id);
    } else if (rule?.platform === "SHOPIFY") {
      squareRuleViolations.add(item.id);
    } else {
      const variationRules = item.variations.map((variation) =>
        findCoveringVariantRule(rules, item.name, {
          sku: variation.sku,
          title: variation.name,
        }),
      );
      if (
        variationRules.some(
          (variantRule) => variantRule?.platform === "SHOPIFY",
        )
      ) {
        squareRuleViolations.add(item.id);
      } else if (
        variationRules.length > 0 &&
        variationRules.every(
          (variantRule) => variantRule?.platform === "SQUARE",
        )
      ) {
        stats.ruleCovered += 1;
        squareRuleCovered.add(item.id);
      }
    }
    onlySquare.push(item);
  }
  // Covered rows are visible but no longer count as discrepancies.
  stats.onlySquare = onlySquare.length - squareRuleCovered.size;

  return {
    summaries,
    squareItems,
    comparisons,
    onlySquare,
    stats,
    shopCurrency: sweep.shopCurrency,
    squareRuleViolations,
    squareRuleCovered,
    sweepSnapshotAt: sweep.snapshotAt ?? null,
    sweepSyncing: sweep.syncing ?? false,
    sweepRebuildDeferredByFailure: sweep.rebuildDeferredByFailure ?? false,
  };
}

/** The sweep is a whole-store crawl of a handful-to-twenty paginated Admin API
 *  calls, and every visit to the Compare page needs it. NO page request ever
 *  runs that crawl any more (P2-8.3): a request serves the freshest sweep it
 *  can WITHOUT calling Shopify, and hands the crawl to a durable CATALOG_REBUILD
 *  job on the worker instead — so a cold load right after a deploy no longer
 *  blocks on, or spends the interactive process's provider budget on, a
 *  multi-page sweep that webhook ingestion and inventory sync also need.
 *
 *  Freshness tiers, none of which call Shopify in-request:
 *   - in-memory sweep younger than the TTL: served as-is.
 *   - in-memory sweep older than the TTL: served, marked syncing, rebuild queued.
 *   - no in-memory sweep but a durable snapshot exists: primed and served (fresh
 *     or stale-and-syncing by the snapshot's own age); rebuild queued if stale.
 *   - nothing yet (fresh install / post-restart with no snapshot): an empty,
 *     syncing placeholder is served and a rebuild queued.
 *  Single-process deploy, so the worker's rebuild writes straight back into this
 *  module-level map via storeFreshSweep. */
const SWEEP_TTL_MS = 60_000;
type SweepCacheEntry = {
  fetchedAt: number;
  sweep: VariantSweep;
  refreshing: boolean;
};
const sweepCache = new Map<string, SweepCacheEntry>();

// -----------------------------------------------------------------------
// Bounding the sweep cache (to-do.md P2-10.5)
//
// SWEEP_TTL_MS decides FRESHNESS, never RESIDENCY. Entries are overwritten by a
// later sweep for the same shop and are dropped on uninstall, but an untouched
// shop's entry is never dropped, so before this cap the resident cost of this
// map was:
//
//   (every shop that has loaded Catalog since the last boot)
//     x (that shop's ENTIRE sweep, held as live JS objects)
//
// for the life of the process. That is not a cache, it is a leak with a
// freshness field. It matters here specifically because of the deploy shape:
// ONE process under systemd MemoryMax=512M runs the embedded app, the webhook
// inbox drain and inventory sync together, so the failure mode is not a slow
// Catalog page, it is an OOM restart that takes webhook ingestion down for every
// merchant on the box.
//
// LRU BY LAST USE, not by age. A Map iterates in insertion order, so deleting
// and re-inserting an entry on every read makes the first key the
// least-recently-used one, and eviction is `keys().next()`. Age is the wrong
// axis: an entry older than the TTL is still the cheapest thing to serve to the
// shop that is actively looking at it, and it is refreshed in the background
// anyway.
//
// EIGHT SHOPS, and the derivation matters more than the number. A serialized
// SweepVariantRow runs 500-700 bytes (two GIDs, two CDN URLs); as live objects
// with UTF-16 strings and per-object overhead, call it 1.5-2 KB, so a full
// SWEEP_VARIANT_CEILING sweep is roughly 7-10 MB resident. Eight of those is
// 60-80 MB, which is a real but survivable share of 512 MB alongside everything
// else in the process. This is a WORKING-SET bound (how many shops are looking
// at Catalog in the same minute), not a capacity target.
//
// AN EVICTION IS CHEAP, WHICH IS WHY A CAP THIS SMALL IS SAFE. A miss does not
// crawl Shopify: getVariantSweep falls through to loadShopifyCatalogSnapshot and
// re-primes from the durable snapshot at the snapshot's real age. The one thing
// lost is any graftProductIntoSweep amendment that had not yet been re-crawled,
// which is exactly what a deploy restart already discards.
//
// peakRssBytes on `catalog-rebuild-completed` reports the process's memory; the
// stats below report what THIS map is retaining, logged on the same line so the
// next revision of SWEEP_MAX_PAGES can read both from one place.
const SWEEP_CACHE_MAX_SHOPS = 8;

/** Read an entry and mark it most-recently-used. Every reader goes through
 *  this, including the webhook-path peeks: a shop whose products are being
 *  edited is a shop in use, and evicting it would throw away the grafts those
 *  edits just applied. */
function readSweepEntry(shop: string): SweepCacheEntry | undefined {
  const entry = sweepCache.get(shop);
  if (!entry) return undefined;
  sweepCache.delete(shop);
  sweepCache.set(shop, entry);
  return entry;
}

/** Insert or replace an entry, then evict the least-recently-used entries until
 *  the map is back inside its cap. A loop rather than a single delete so the cap
 *  still holds if it is ever lowered at runtime or in a test. */
function writeSweepEntry(shop: string, entry: SweepCacheEntry): void {
  sweepCache.delete(shop);
  sweepCache.set(shop, entry);
  while (sweepCache.size > SWEEP_CACHE_MAX_SHOPS) {
    const oldest = sweepCache.keys().next();
    if (oldest.done) break;
    sweepCache.delete(oldest.value);
    // The derived comparison context for an evicted shop is dead weight too, and
    // rebuilding it needs the sweep that just went away. This is an optimisation,
    // NOT the context map's bound: it is a no-op for any shop whose context has
    // not been written yet, which is every shop with a Catalog load in flight.
    // See COMPARISON_CONTEXT_MAX_SHOPS for the bound that actually holds.
    comparisonContextCache.delete(oldest.value);
  }
}

/** What this map is currently retaining, for the rebuild job's telemetry. The
 *  variant total is what actually converts to bytes; the shop count on its own
 *  cannot, because one shop at the ceiling costs more than seven tiny ones. */
export function sweepCacheRetention(): { shops: number; variants: number } {
  let variants = 0;
  for (const entry of sweepCache.values()) {
    variants += entry.sweep.variants.length;
  }
  return { shops: sweepCache.size, variants };
}

/** Tab changes arrive in short bursts and all need the same assembled view of
 *  Shopify, Square, and platform rules. Keep that immutable comparison
 *  context briefly so navigating between views does not repeat the DB reads
 *  and full comparison pass. This remains deliberately shorter than the
 *  Shopify sweep cache so catalog changes become visible quickly.
 *
 *  RESIDENCY IS NOT THE TTL's JOB (to-do.md P2-10.5), AND IT IS NOT ANOTHER
 *  MAP's JOB EITHER. This map used to be bounded only by riding along with
 *  sweepCache: writeSweepEntry drops a shop's context when it evicts that shop's
 *  sweep, so a cap on one was argued to cap both. That argument holds WITHIN one
 *  request and fails ACROSS concurrent ones, which is the only way this map is
 *  ever written:
 *
 *    shop A's load writes A's sweep entry, then awaits hundreds of milliseconds
 *    of I/O (loadSquareItemSummaries, listPlatformRules, productLink.findMany,
 *    loadInventoryScope). During that window SWEEP_CACHE_MAX_SHOPS other shops
 *    load Catalog and push A out of sweepCache. Their writeSweepEntry calls
 *    comparisonContextCache.delete(A), which does NOTHING, because A's context
 *    has not been written yet. Then A's set() runs. A now holds a context with
 *    no sweep behind it: it can never be an LRU victim, and the TTL makes it
 *    stale rather than absent.
 *
 *  Eight concurrent Catalog loads is not an exotic amount of traffic, and each
 *  orphan is megabytes: a real context carries a summary per Shopify variant up
 *  to the full SWEEP_VARIANT_CEILING. So the map carries its OWN cap, rather than
 *  deriving one from a map it is not written in step with. The cross-eviction in
 *  writeSweepEntry stays: a context whose sweep is gone is dead weight and
 *  rebuilding it needs the sweep that just went away. It is now an optimisation
 *  on top of a real bound instead of being the bound.
 *
 *  THE PLACEHOLDER RULE IN getComparisonContext STAYS TOO, on its other reason.
 *  Residency was one of the two arguments for refusing to cache a placeholder
 *  context and is now handled here; the counts-correctness argument is untouched
 *  and is what keeps the rule: an all-zero comparison must not be published to
 *  Sidekick over the shop's last real overview, because those zeros mean
 *  "unknown", not "empty". Keeping the cache rule keyed on the same condition
 *  also keeps a completed rebuild visible on the very next load: storeFreshSweep
 *  is the only thing that clears this map mid-TTL, and a rebuild that loses the
 *  snapshotAt fence never calls it. */
const COMPARISON_CONTEXT_TTL_MS = 30_000;
const comparisonContextCache = new Map<
  string,
  { fetchedAt: number; context: ComparisonContext }
>();

/** Sized to match SWEEP_CACHE_MAX_SHOPS because the two answer the same
 *  question (how many shops are looking at Catalog in the same minute), not
 *  because one is derived from the other. A context is roughly the size of the
 *  sweep it was built from, so this is the same 60-80 MB working-set judgement
 *  made twice, and both maps must be able to move independently. */
const COMPARISON_CONTEXT_MAX_SHOPS = SWEEP_CACHE_MAX_SHOPS;

type ComparisonContextEntry = { fetchedAt: number; context: ComparisonContext };

/** Read and mark most-recently-used, the same LRU discipline readSweepEntry
 *  applies: the shop actively paging through Catalog is the last one that should
 *  be evicted. */
function readComparisonContext(
  shop: string,
): ComparisonContextEntry | undefined {
  const entry = comparisonContextCache.get(shop);
  if (!entry) return undefined;
  comparisonContextCache.delete(shop);
  comparisonContextCache.set(shop, entry);
  return entry;
}

/** Insert or replace, then evict least-recently-used entries until the map is
 *  back inside its own cap. A loop rather than one delete so the cap still holds
 *  if it is lowered at runtime or in a test. */
function writeComparisonContext(
  shop: string,
  entry: ComparisonContextEntry,
): void {
  comparisonContextCache.delete(shop);
  comparisonContextCache.set(shop, entry);
  while (comparisonContextCache.size > COMPARISON_CONTEXT_MAX_SHOPS) {
    const oldest = comparisonContextCache.keys().next();
    if (oldest.done) break;
    comparisonContextCache.delete(oldest.value);
  }
}

/** How many shops the comparison-context map is currently retaining. Exported
 *  so the "this map cannot grow without bound" property is assertable rather
 *  than merely argued. */
export function comparisonContextRetention(): { shops: number } {
  return { shops: comparisonContextCache.size };
}

export function clearComparisonContextCache(shop?: string): void {
  if (shop) comparisonContextCache.delete(shop);
  else comparisonContextCache.clear();
}

export function clearVariantSweepCache(shop?: string): void {
  if (shop) {
    sweepCache.delete(shop);
    clearComparisonContextCache(shop);
  } else {
    sweepCache.clear();
    clearComparisonContextCache();
  }
}

/** Replace one product's rows inside the cached sweep; the comparison
 *  context rebuilds from the amended sweep on the next request. Two writers
 *  know the product's state better than the cache does: the importer (its
 *  just-created product is invisible to the search-indexed variant listing
 *  for a while) and the products/update webhook (its payload carries the
 *  post-edit state). The fresh TTL window keeps the graft authoritative
 *  while Shopify's index catches up, so a background resweep against a
 *  lagging index cannot immediately overwrite newer truth. With no cached
 *  sweep there is nothing to graft, and the next real sweep picks the
 *  product up. */
export function graftProductIntoSweep(
  shop: string,
  rows: SweepVariantRow[],
): void {
  if (rows.length > 0) {
    const cached = readSweepEntry(shop);
    if (cached) {
      const productId = rows[0].productId;
      const existing = cached.sweep.variants.filter(
        (row) => row.productId === productId,
      );
      // Neither Shopify webhooks nor the durable inbox guarantee ordering, so
      // a delayed products/update can arrive carrying an OLDER revision than
      // what the cache already holds (an earlier graft, or a fresh resweep).
      // Compare Shopify's own product `updatedAt`: when both the incoming and
      // the cached rows carry one and the incoming is strictly older, refuse
      // the graft rather than let stale fields overwrite newer truth
      // (to-do.md P2-6.4). A missing stamp on either side cannot be ordered,
      // so it falls through to the prior last-writer-wins behaviour.
      const incomingUpdatedAtMs = rows[0].productUpdatedAtMs;
      const cachedUpdatedAtMs =
        existing.length > 0 ? existing[0].productUpdatedAtMs : null;
      if (
        incomingUpdatedAtMs !== null &&
        cachedUpdatedAtMs !== null &&
        incomingUpdatedAtMs < cachedUpdatedAtMs
      ) {
        return;
      }
      cached.sweep.variants = [
        ...cached.sweep.variants.filter((row) => row.productId !== productId),
        ...rows,
      ];
      // A fresh TTL window keeps the graft alive while Shopify indexes.
      cached.fetchedAt = Date.now();
    }
  }
  clearComparisonContextCache(shop);
}

/** Read-only view of one product's rows in the cached sweep (empty when the
 *  shop has no cached sweep or the product isn't in it). Lets the webhook
 *  graft carry fields forward when a payload omits them entirely. */
export function peekSweepProductRows(
  shop: string,
  productId: string,
): SweepVariantRow[] {
  const cached = readSweepEntry(shop);
  if (!cached) return [];
  return cached.sweep.variants.filter((row) => row.productId === productId);
}

/** Products the Catalog's display fetch discovered deleted since the sweep:
 *  drop their rows from the cached sweep and the comparison context so the
 *  counts stop counting ghosts. No-op without a cached sweep — the next
 *  real sweep won't see the products anyway. */
export function evictProductsFromSweep(
  shop: string,
  productIds: string[],
): void {
  if (productIds.length === 0) return;
  const cached = readSweepEntry(shop);
  if (cached) {
    const ids = new Set(productIds);
    cached.sweep.variants = cached.sweep.variants.filter(
      (row) => !ids.has(row.productId),
    );
  }
  clearComparisonContextCache(shop);
}

/** Same-shape helper for every non-fresh return: annotate the sweep with the
 *  syncing flag the UI reads, without mutating the cached object. */
function withSyncing(sweep: VariantSweep, syncing: boolean): VariantSweep {
  return { ...sweep, syncing };
}

/** Log a rebuild that the failure cooldown refused to queue, naming the dead
 *  job that caused it.
 *
 *  WITHOUT THIS LINE THE COOLDOWN IS INVISIBLE, and its worst case is a shop
 *  that looks broken with nothing in the logs pointing at the cause: a
 *  first-ever rebuild that dead-letters leaves no snapshot, so Catalog is empty,
 *  the placeholder says a rebuild is under way, and nothing is queued for an
 *  hour. Every part of that is intended, but from the outside it is
 *  indistinguishable from a hung page. The dead job id is the whole point of the
 *  line: it is the one handle that leads from the empty page to the failure that
 *  produced it, and it is already carried on the enqueue result.
 *
 *  console.warn rather than error: a deferral is the gate working. */
function logRebuildDeferral(
  shop: string,
  callSite: string,
  deadJobId: string,
): void {
  console.warn(
    `Catalog rebuild for shop ${shop} deferred by the failure cooldown ` +
      `(${callSite}); the last rebuild dead-lettered as job ${deadJobId} and ` +
      `nothing will be queued for CATALOG_REBUILD_FAILURE_COOLDOWN_MS after it`,
  );
}

/** Fire-and-forget a durable rebuild without letting the queue write add
 *  latency to, or take down, a page load. The active-job guard inside
 *  enqueueCatalogRebuild dedupes, so firing this on every cold request still
 *  queues at most one crawl.
 *
 *  Dedup alone is not enough here, and this call site is why the gate also
 *  carries CATALOG_REBUILD_FAILURE_COOLDOWN_MS: a crawl that FAILS never writes
 *  a ShopifyCatalogSnapshot, so `persisted` below stays null (or stale) and this
 *  fires again on the very next Catalog page load, with no active job left to
 *  dedupe against. The cooldown is what turns that into a bounded retry instead
 *  of a loop. */
function queueRebuild(shop: string): void {
  void enqueueCatalogRebuild(shop)
    .then((result) => {
      if (result.deferredByRecentFailure) {
        logRebuildDeferral(shop, "catalog page load", result.id);
      }
    })
    .catch((error) => {
      console.error(`Failed to queue catalog rebuild for shop ${shop}`, error);
    });
}

/**
 * Write a freshly crawled sweep straight into the in-memory cache and drop the
 * derived comparison context. Called BY THE WORKER's CATALOG_REBUILD handler,
 * which shares this process (single-process deploy), so the next page load
 * serves the new sweep from memory with no Admin API call of its own. The
 * snapshotAt is stamped onto the sweep so a served copy can date its data.
 */
export function storeFreshSweep(
  shop: string,
  sweep: VariantSweep,
  snapshotAt: Date,
): void {
  const annotated: VariantSweep = {
    ...sweep,
    snapshotAt,
    syncing: false,
  };
  writeSweepEntry(shop, {
    fetchedAt: Date.now(),
    sweep: annotated,
    refreshing: false,
  });
  clearComparisonContextCache(shop);
}

/**
 * The whole-store variant sweep for the Catalog comparison and the SKUs page.
 * NEVER crawls Shopify in-request (P2-8.3): it serves the freshest sweep it can
 * reach without an Admin API call and queues a durable rebuild for anything
 * stale or missing. See the sweepCache comment for the freshness tiers.
 *
 * It takes no Admin client, and that absence is the point: "never crawls
 * Shopify in-request" is a property of the signature now, not something a
 * throwing stub has to assert per test.
 */
export async function getVariantSweep(shop: string): Promise<VariantSweep> {
  const cached = readSweepEntry(shop);
  if (cached) {
    const age = Date.now() - cached.fetchedAt;
    if (age < SWEEP_TTL_MS) return cached.sweep;
    // Stale but present: serve immediately, refresh on the worker.
    queueRebuild(shop);
    return withSyncing(cached.sweep, true);
  }

  // Cold in-memory (fresh process, or evicted). Serve the durable snapshot.
  const persisted = await loadShopifyCatalogSnapshot(shop);
  if (persisted) {
    const stale = Date.now() - persisted.snapshotAt.getTime() >= SWEEP_TTL_MS;
    // Prime the in-memory cache at the snapshot's REAL age, so a genuinely stale
    // snapshot keeps re-entering this path (re-queuing a deduped rebuild) rather
    // than masquerading as fresh for a full TTL window.
    const primed: VariantSweep = {
      variants: persisted.variants,
      shopCurrency: persisted.shopCurrency,
      partial: persisted.partial,
      snapshotAt: persisted.snapshotAt,
    };
    writeSweepEntry(shop, {
      fetchedAt: persisted.snapshotAt.getTime(),
      sweep: primed,
      refreshing: false,
    });
    if (stale) queueRebuild(shop);
    return withSyncing(primed, stale);
  }

  // Nothing yet: queue the first rebuild and serve an empty placeholder so the
  // page renders instead of blocking on a first-ever crawl.
  //
  // AWAITED, unlike every other queueRebuild call above, and only on this
  // branch. This is the one path where the answer changes what the merchant is
  // shown: with no snapshot at all, "Quadru is building your catalog" is either
  // true or a lie, and which one it is depends entirely on whether the gate
  // admitted this enqueue. The other branches already have real rows on screen,
  // so the distinction is not worth a round trip there. The cost here is one
  // queue transaction on a page that was already awaiting a snapshot read and
  // has nothing to render either way, and a failure is swallowed exactly as the
  // fire-and-forget path swallows it: a page load must never fail because the
  // queue write did.
  let rebuildDeferredByFailure = false;
  try {
    const queued = await enqueueCatalogRebuild(shop);
    rebuildDeferredByFailure = queued.deferredByRecentFailure;
    if (queued.deferredByRecentFailure) {
      logRebuildDeferral(shop, "catalog page load, no snapshot yet", queued.id);
    }
  } catch (error) {
    console.error(`Failed to queue catalog rebuild for shop ${shop}`, error);
  }
  return {
    variants: [],
    shopCurrency: null,
    partial: false,
    snapshotAt: null,
    // Not syncing when the gate refused: nothing is running, and saying
    // otherwise is the untrue banner this flag exists to prevent.
    syncing: !rebuildDeferredByFailure,
    rebuildDeferredByFailure,
  };
}

/** The location-scoped quantities for the drift check, when (and only when)
 *  a sync location pair is linked in Settings. One batched Admin API read
 *  per context rebuild covers every linked variant; on failure the compare
 *  falls back to cross-location totals rather than taking the page down. */
async function loadInventoryScope(
  admin: AdminGraphqlClient,
  shop: string,
): Promise<InventoryScope | undefined> {
  const settings = await getShopSettings(shop);
  if (!settings.squareSyncLocationId || !settings.shopifyLocationGid) {
    return undefined;
  }

  // Only variants the backfill has resolved can be read per-location; the
  // rest skip the inventory comparison until the next backfill heals them.
  // Only ACTIVE links are live identity facts — a link marked non-ACTIVE by the
  // lifecycle (P1-4.1) no longer describes a valid pair to compare across.
  const links = await prisma.variantLink.findMany({
    where: { shop, status: "ACTIVE", inventoryItemId: { not: null } },
    select: { shopifyVariantId: true, inventoryItemId: true },
  });

  const shopifyByVariantId = new Map<string, number>();
  if (links.length > 0) {
    try {
      const availableByItemId = await fetchShopifyAvailableAtLocation(
        admin,
        links.map((link) => link.inventoryItemId as string),
        settings.shopifyLocationGid,
        // A loader is waiting on this, so it runs on the INTERACTIVE budget: a
        // throttled read is rescheduled within the request's own deadline, and
        // anything longer falls through to the totals comparison below rather
        // than holding the Compare page open.
        "INTERACTIVE",
      );
      for (const link of links) {
        const available = availableByItemId.get(link.inventoryItemId as string);
        if (available !== undefined) {
          shopifyByVariantId.set(link.shopifyVariantId, available);
        }
      }
    } catch (error) {
      console.error(
        `Location-scoped inventory read failed for shop ${shop}; comparing totals instead`,
        error,
      );
      return undefined;
    }
  }

  return {
    squareLocationId: settings.squareSyncLocationId,
    shopifyByVariantId,
  };
}

export async function getComparisonContext(
  admin: AdminGraphqlClient,
  shop: string,
): Promise<ComparisonContext> {
  const cachedContext = readComparisonContext(shop);
  if (
    cachedContext &&
    Date.now() - cachedContext.fetchedAt < COMPARISON_CONTEXT_TTL_MS
  ) {
    return cachedContext.context;
  }

  const sweep = await getVariantSweep(shop);

  // Independent reads — no dependency between them.
  const [squareItems, rules, links, inventoryScope] = await Promise.all([
    loadSquareItemSummaries(shop),
    listPlatformRules(shop),
    // Only ACTIVE links represent a live 1:1 identity the comparison should
    // treat as "linked"; non-ACTIVE lifecycle states (P1-4.1) are kept for
    // audit but no longer suppress a product from the Review/Differences lanes.
    prisma.productLink.findMany({
      where: { shop, status: "ACTIVE" },
      select: {
        shopifyProductId: true,
        squareItemId: true,
        variantLinks: {
          where: { status: "ACTIVE" },
          select: { shopifyVariantId: true, squareVariationId: true },
        },
      },
    }),
    loadInventoryScope(admin, shop),
  ]);
  const context = buildComparisonContext(
    sweep,
    squareItems,
    rules
      .filter((rule) => rule.enabled)
      .map((rule) => ({
        platform: rule.platform,
        conditions: rule.conditions,
      })),
    links.map((link) => ({
      shopifyProductId: link.shopifyProductId,
      squareItemId: link.squareItemId,
      variants: link.variantLinks,
    })),
    inventoryScope,
  );
  // A PLACEHOLDER CONTEXT (no Shopify snapshot yet, so the sweep behind it is
  // empty and syncing or cooling down) is neither cached nor published. Two
  // separate reasons, both keyed on the same condition:
  //
  //   CORRECTNESS OF THE COUNTS, which is the reason that carries the rule.
  //   All-zero counts must not overwrite Sidekick's last real overview: those
  //   zeros are "unknown", not "empty". The next rebuild's comparison publishes
  //   the true counts.
  //
  //   FRESHNESS. storeFreshSweep is the only thing that drops this shop's cached
  //   context inside the TTL window, and a rebuild that loses the durable
  //   snapshotAt fence never calls it. Caching a placeholder would then keep
  //   "Quadru is building your catalog" on screen for a full
  //   COMPARISON_CONTEXT_TTL_MS after the catalog was, in fact, built.
  //
  //   RESIDENCY USED TO BE A THIRD REASON AND NO LONGER IS. The argument was that
  //   comparisonContextCache is bounded only by riding along with sweepCache's
  //   LRU, and the cold placeholder branch of getVariantSweep is the one path
  //   that returns WITHOUT calling writeSweepEntry, so a context cached from it
  //   had nothing able to evict it. That map now carries its own cap
  //   (COMPARISON_CONTEXT_MAX_SHOPS), which also closes the case this rule never
  //   covered: a NON-placeholder context whose sweep was evicted by concurrent
  //   loads while its own load was still awaiting I/O. The cost of keeping the
  //   rule is now purely that a shop parked in the rebuild failure cooldown
  //   re-derives its context on every Catalog load. That is four reads on a page
  //   showing no Shopify rows, and it buys the two reasons above.
  //
  // BOTH placeholder shapes have to be excluded, not just the syncing one. A
  // placeholder served while the failure cooldown is holding the rebuild off
  // reports syncing: false precisely because nothing is running, and keying this
  // guard on syncing alone would let exactly the shop with the WORST data (a
  // rebuild that dead-lettered) both leak a context and overwrite Sidekick's
  // last good counts with zeroes. That shop is also the one that takes this
  // branch over and over: it is on the placeholder path for a whole cooldown
  // window at a time, indefinitely if the failure is permanent.
  const placeholder =
    context.sweepSnapshotAt === null &&
    (context.sweepSyncing || context.sweepRebuildDeferredByFailure);
  if (!placeholder) {
    writeComparisonContext(shop, { fetchedAt: Date.now(), context });
    const shopifyRuleCovered = [...context.comparisons.values()].filter(
      (comparison) => comparison.kind === "rule_covered",
    ).length;
    void persistSidekickCatalogCounts(shop, {
      all: context.summaries.size + context.onlySquare.length,
      synced: context.stats.matched,
      needs_review: context.stats.differences + context.stats.suggested,
      shopify_only: context.stats.onlyShopify + shopifyRuleCovered,
      square_only: context.stats.onlySquare + context.squareRuleCovered.size,
    }).catch((error) => {
      console.error(
        `Sidekick catalog-count snapshot failed for ${shop}`,
        error,
      );
    });
  }
  return context;
}
