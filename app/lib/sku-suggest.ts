/** Shared contracts for catalog-grounded SKU suggestions. Qwen is the primary
 * generator in Quadru's Catalog UI; a deterministic catalog fallback and the
 * separate Sidekick read path use the same output shape. */

export type SkuSalesChannel = "shopify" | "square";

export interface SkuSuggestionInput {
  name: string;
  productType: string | null;
  variant: string | null;
  salesChannel: SkuSalesChannel;
  notes: string | null;
}

export interface SkuContextEntry {
  sku: string | null | undefined;
  /** The product/item name the SKU belongs to, when known. */
  name?: string | null;
  /** The variant/variation descriptor (size, color…), when known. */
  variant?: string | null;
  /** Shopify product type or Square category. */
  category?: string | null;
  channel?: SkuSalesChannel;
}

export type SkuSuggestionConfidence = "high" | "medium" | "low";

export interface SkuSuggestion {
  /** Primary proposal, verified unused in the catalog snapshot. */
  sku: string;
  /** Concise explanation grounded in catalog examples. */
  convention: string;
  /** Other catalog-grounded proposals, filtered to unused values. */
  alternates: string[];
  confidence: SkuSuggestionConfidence;
}
