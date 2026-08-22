import type { SkuEvidence } from "../lib/sku-evidence";
import {
  recommendSkuFromCatalog,
  type CatalogRecommendationRefusal,
} from "../lib/sku-catalog-recommendation";
import type { SkuSuggestion, SkuSuggestionInput } from "../lib/sku-suggest";
import {
  QwenSkuConfigurationError,
  QwenSkuResponseError,
  suggestSkuWithQwen,
} from "./qwen-sku";
import { loadSkuSuggestionContext } from "./sku-suggestion-context";

// Quadru's Catalog page uses this private Qwen-backed generator. Sidekick
// intentionally does not call this module or its request-time catalog sweep.

export interface SkuSuggestionResult {
  candidate: SkuSuggestion;
  evidence: SkuEvidence;
  engine: "qwen" | "catalog_fallback";
}

export class SkuSuggestionUnavailableError extends Error {
  readonly evidence: SkuEvidence;
  /** The deterministic engine's whole refusal, when it is what refused. Null
   * when the model failed and the engine never named a reason, so the caller
   * can tell "we know what is missing" from "we do not".
   *
   * The refusal object rather than its reason alone, because a tie between the
   * store's own labels carries WHICH labels tied, and a message that cannot
   * name them sends the merchant round the same loop. */
  readonly refusal: CatalogRecommendationRefusal | null;

  constructor(
    evidence: SkuEvidence,
    cause: unknown,
    refusal: CatalogRecommendationRefusal | null = null,
  ) {
    super("The SKU suggestion engine did not return a usable result.");
    this.name = "SkuSuggestionUnavailableError";
    this.evidence = evidence;
    this.refusal = refusal;
    this.cause = cause;
  }
}

export async function suggestSkuForShop(
  shop: string,
  input: SkuSuggestionInput,
): Promise<SkuSuggestionResult> {
  // The context loader rejects general-purpose prompts before loading either
  // catalog. suggestSkuWithQwen repeats that check for any future direct call.
  const { existing, evidence } = await loadSkuSuggestionContext(shop, input);
  let candidate: SkuSuggestion;
  let engine: SkuSuggestionResult["engine"] = "qwen";
  try {
    ({ candidate } = await suggestSkuWithQwen(input, existing, evidence));
  } catch (error) {
    if (
      error instanceof QwenSkuResponseError ||
      error instanceof QwenSkuConfigurationError
    ) {
      const fallback = recommendSkuFromCatalog(existing, {
        name: input.name,
        productType: input.productType,
        variant: input.variant,
      });
      // The Catalog UI only accepts assignment-ready fallbacks. Never erase a
      // requested variant to manufacture a product-level match, and never
      // discard the deterministic engine's refusal.
      if (fallback.outcome !== "recommended" || !fallback.assignmentReady) {
        throw new SkuSuggestionUnavailableError(
          evidence,
          error,
          fallback.outcome === "refused" ? fallback : null,
        );
      }
      candidate = fallback.candidate;
      engine = "catalog_fallback";
      console.warn(
        JSON.stringify({
          type: "qwen_sku_catalog_fallback",
          reason: error instanceof Error ? error.message : String(error),
          catalogRows: existing.length,
        }),
      );
    } else {
      throw error;
    }
  }

  return {
    candidate,
    evidence,
    engine,
  };
}
