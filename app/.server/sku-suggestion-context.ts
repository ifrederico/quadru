import { buildSkuEvidence, type SkuEvidence } from "../lib/sku-evidence";
import type {
  SkuContextEntry,
  SkuSuggestionInput,
} from "../lib/sku-suggest";
import { getVariantSweep } from "./catalog-compare";
import { assertSkuSuggestionScope } from "./sku-input-scope";
import { loadSquareVariationRows } from "./sku-rows";

export interface SkuSuggestionContext {
  existing: SkuContextEntry[];
  evidence: SkuEvidence;
}

/** Load the factual Shopify and Square catalog context used by Quadru's
 * private Qwen-backed Catalog UI. Sidekick has its own persisted,
 * deterministic read model and never imports this request-time sweep. */
export async function loadSkuSuggestionContext(
  shop: string,
  input: SkuSuggestionInput,
): Promise<SkuSuggestionContext> {
  assertSkuSuggestionScope(input);
  const [sweep, variations] = await Promise.all([
    getVariantSweep(shop),
    loadSquareVariationRows(shop),
  ]);
  const existing: SkuContextEntry[] = [
    ...sweep.variants.map((row) => ({
      sku: row.sku,
      name: row.productTitle,
      variant: row.variantTitle,
      category: row.productType,
      channel: "shopify" as const,
    })),
    ...variations.map((variation) => ({
      sku: variation.sku,
      name: variation.itemName,
      variant: variation.variationName,
      category: variation.categoryName,
      channel: "square" as const,
    })),
  ];

  return {
    existing,
    evidence: buildSkuEvidence(existing, input.name, input.productType),
  };
}
