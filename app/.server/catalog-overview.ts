import type { ComparisonContext } from "./catalog-compare";
import {
  trackCatalogHistory,
  type CatalogCounts,
  type MetricRange,
} from "./catalog-history";
import type { CompareView } from "./shopify-products";

/** Row counts per Catalog view. Home and the Catalog page both derive their
 *  metrics from this one function so the two never disagree. */
export function countCatalogViews(
  context: ComparisonContext,
): Record<CompareView, number> {
  const shopifyRuleCovered = [...context.comparisons.values()].filter(
    (comparison) => comparison.kind === "rule_covered",
  ).length;
  return {
    all: context.summaries.size + context.onlySquare.length,
    matched: context.stats.matched,
    // Review holds both real drift and suggestions awaiting confirmation.
    differences: context.stats.differences + context.stats.suggested,
    only_shopify: context.stats.onlyShopify + shopifyRuleCovered,
    // Rule-covered items stay visible in the view, so they count here
    // even though they are no longer discrepancies.
    only_square: context.stats.onlySquare + context.squareRuleCovered.size,
  };
}

export interface CatalogMetric {
  view: CompareView;
  label: string;
  definition: string;
  count: number;
  /** Change against each range's baseline; null (no history yet) renders
   *  as an em dash, same as no change. */
  deltas: Record<MetricRange, number | null>;
}

const METRIC_COPY: Array<{
  view: CompareView;
  label: string;
  definition: string;
}> = [
  {
    view: "all",
    label: "All",
    definition: "Everything from both catalogs, side by side",
  },
  {
    view: "matched",
    label: "Matched",
    definition: "Linked products whose variants agree on price and inventory",
  },
  {
    view: "differences",
    label: "Review",
    definition: "Differences and unresolved SKU matches that need a decision",
  },
  {
    view: "only_shopify",
    label: "Shopify only",
    definition: "Products without a Square counterpart",
  },
  {
    view: "only_square",
    label: "Square only",
    definition: "Square items without a Shopify counterpart",
  },
];

/** Counts plus the change against each range's baseline, ready for the
 *  metrics bar. Records today's counts as a side effect, so whichever page
 *  builds metrics first keeps the day's history current. */
export async function buildCatalogMetrics(
  shop: string,
  counts: Record<CompareView, number>,
  seedBaseline: boolean,
): Promise<CatalogMetric[]> {
  const baselines = await trackCatalogHistory(shop, counts, { seedBaseline });
  const deltaFor = (
    baseline: CatalogCounts | null,
    view: CompareView,
  ): number | null =>
    baseline === null ? null : counts[view] - (baseline[view] ?? 0);
  return METRIC_COPY.map(({ view, label, definition }) => ({
    view,
    label,
    definition,
    count: counts[view],
    deltas: {
      today: deltaFor(baselines.today, view),
      last7: deltaFor(baselines.last7, view),
      last30: deltaFor(baselines.last30, view),
    },
  }));
}
