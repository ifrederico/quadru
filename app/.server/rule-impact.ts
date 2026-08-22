import type {
  ComparisonContext,
  ProductComparison,
  ShopifyProductSummary,
  SquareItemSummary,
} from "./catalog-compare";
import { ruleCoversProduct, type RuleCondition } from "../lib/rules";

export const RULE_IMPACT_PAGE_SIZE = 25;

export interface RuleImpactCandidate {
  key: string;
  shopifyProductId: string | null;
  squareItemId: string | null;
  title: string;
  skus: string[];
  imageUrl: string | null;
  inShopify: boolean;
  inSquare: boolean;
}

type RuleImpactContext = Pick<
  ComparisonContext,
  "summaries" | "comparisons" | "onlySquare"
>;

function shopifyCandidate(
  summary: ShopifyProductSummary,
  comparison: ProductComparison | undefined,
): RuleImpactCandidate {
  return {
    key: `shopify:${summary.id}`,
    shopifyProductId: summary.id,
    squareItemId: null,
    title: summary.title,
    skus: summary.skus,
    imageUrl: null,
    inShopify: true,
    inSquare: Boolean(comparison?.squareItem),
  };
}

function squareCandidate(item: SquareItemSummary): RuleImpactCandidate {
  return {
    key: `square:${item.id}`,
    shopifyProductId: null,
    squareItemId: item.squareItemId,
    title: item.name,
    skus: item.skus,
    imageUrl: item.imageUrl,
    inShopify: false,
    inSquare: true,
  };
}

/** Every catalog product that satisfies this rule's AND conditions. Shopify
 *  products represent their linked or suggested Square counterpart too;
 *  only truly unmatched Square items are added separately. */
export function buildRuleImpactCandidates(
  context: RuleImpactContext,
  rule: { conditions: RuleCondition[] },
): RuleImpactCandidate[] {
  const candidates = [
    ...[...context.summaries.values()]
      .filter((summary) =>
        ruleCoversProduct(rule.conditions, {
          skus: summary.skus,
          title: summary.title,
          variants: summary.variants.map((variant) => ({
            sku: variant.sku,
            title: variant.title,
          })),
        }),
      )
      .map((summary) =>
        shopifyCandidate(summary, context.comparisons.get(summary.id)),
      ),
    ...context.onlySquare
      .filter((item) =>
        ruleCoversProduct(rule.conditions, {
          skus: item.skus,
          title: item.name,
          variants: item.variations.map((variation) => ({
            sku: variation.sku,
            title: variation.name,
          })),
        }),
      )
      .map(squareCandidate),
  ];

  return candidates.sort(
    (a, b) => a.title.localeCompare(b.title) || a.key.localeCompare(b.key),
  );
}

export function filterRuleImpactCandidates(
  candidates: RuleImpactCandidate[],
  query: string,
): RuleImpactCandidate[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return candidates;
  return candidates.filter(
    (candidate) =>
      candidate.title.toLowerCase().includes(needle) ||
      candidate.skus.some((sku) => sku.toLowerCase().includes(needle)),
  );
}

export function ruleImpactSkuLabel(skus: string[]): string | null {
  const [first, ...rest] = skus;
  if (!first) return null;
  return rest.length > 0 ? `${first} +${rest.length} more` : first;
}
