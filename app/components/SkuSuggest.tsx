import { useState } from "react";
import { useFetcher } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";

import type { SkuSuggestionResult } from "../.server/sku-suggestion";
import type { SkuSalesChannel } from "../lib/sku-suggest";

// The Catalog page's private Qwen-backed SKU generator. Sidekick has a
// separate persisted deterministic read model. If Qwen is unavailable, this
// modal degrades to the same catalog-derived recommendation logic.

export const SKU_SUGGEST_MODAL_ID = "catalog-sku-suggest-modal";

export type SkuSuggestActionData =
  { suggestion: SkuSuggestionResult } | { suggestError: string };

interface SkuSuggestModalProps {
  productTypes: string[];
}

export function SkuSuggestModal({ productTypes }: SkuSuggestModalProps) {
  const shopify = useAppBridge();
  const fetcher = useFetcher<SkuSuggestActionData>();
  const [name, setName] = useState("");
  const [variant, setVariant] = useState("");
  const [productType, setProductType] = useState("");
  const [salesChannel, setSalesChannel] = useState<SkuSalesChannel>("shopify");
  const [notes, setNotes] = useState("");
  const [submittedKey, setSubmittedKey] = useState<string | null>(null);

  const busy = fetcher.state !== "idle";
  const requestKey = JSON.stringify([
    name,
    productType,
    variant,
    salesChannel,
    notes,
  ]);
  const responseMatchesForm = !busy && submittedKey === requestKey;
  const suggestion =
    responseMatchesForm && fetcher.data && "suggestion" in fetcher.data
      ? fetcher.data.suggestion
      : null;
  const error =
    responseMatchesForm && fetcher.data && "suggestError" in fetcher.data
      ? fetcher.data.suggestError
      : null;

  const reset = () => {
    fetcher.reset();
    setName("");
    setVariant("");
    setProductType("");
    setSalesChannel("shopify");
    setNotes("");
    setSubmittedKey(null);
  };

  const copySku = async (sku: string) => {
    try {
      await navigator.clipboard.writeText(sku);
      shopify.toast.show(`Copied ${sku}`);
    } catch {
      shopify.toast.show("Copying is blocked here. Select the SKU instead.");
    }
  };

  const prefix = suggestion?.evidence.category_prefix;

  return (
    <fetcher.Form method="post" onSubmit={() => setSubmittedKey(requestKey)}>
      <input type="hidden" name="intent" value="suggest-sku" />
      <s-modal
        id={SKU_SUGGEST_MODAL_ID}
        heading="Suggest a SKU"
        accessibilityLabel="Suggest an unused SKU"
        onAfterHide={reset}
      >
        <s-stack direction="block" gap="base">
          <s-text color="subdued">
            Quadru studies the product and SKU patterns in your Shopify and
            Square catalogs, then proposes an unused SKU in your store&rsquo;s
            style.
          </s-text>
          <s-text-field
            label="Product name"
            name="name"
            value={name}
            placeholder="Ceylon black tea"
            maxLength={200}
            required
            onInput={(event) => setName(event.currentTarget.value)}
          />
          <s-select
            label="Product type"
            name="productType"
            value={productType}
            details="Pulled from the product types currently used in Shopify."
            onChange={(event) => setProductType(event.currentTarget.value)}
          >
            <s-option value="">No product type</s-option>
            {productTypes.map((type) => (
              <s-option key={type} value={type}>
                {type}
              </s-option>
            ))}
          </s-select>
          <s-text-field
            label="Variant (optional)"
            name="variant"
            value={variant}
            placeholder="100 g"
            maxLength={200}
            onInput={(event) => setVariant(event.currentTarget.value)}
          />
          <s-select
            label="Sales channel"
            name="salesChannel"
            value={salesChannel}
            details="The suggestion prioritizes this channel&rsquo;s patterns while checking uniqueness across both catalogs."
            onChange={(event) =>
              setSalesChannel(event.currentTarget.value as SkuSalesChannel)
            }
          >
            <s-option value="shopify">Shopify</s-option>
            <s-option value="square">Square</s-option>
          </s-select>
          <s-text-area
            label="Extra notes (optional)"
            name="notes"
            value={notes}
            placeholder="For example: seasonal release, gift set, or a code family to consider."
            details="SKU-format guidance only. Unrelated questions and instructions are rejected."
            rows={3}
            maxLength={500}
            onInput={(event) => setNotes(event.currentTarget.value)}
          />

          {error && <s-banner tone="critical">{error}</s-banner>}

          {suggestion && (
            <s-stack direction="block" gap="small-200">
              {suggestion.engine === "catalog_fallback" && (
                <s-banner tone="info">
                  Qwen was temporarily unavailable, so Quadru used your
                  catalog&rsquo;s established SKU pattern instead.
                </s-banner>
              )}
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-text type="strong">{suggestion.candidate.sku}</s-text>
                <s-button
                  variant="tertiary"
                  accessibilityLabel={`Copy ${suggestion.candidate.sku}`}
                  onClick={() => copySku(suggestion.candidate.sku)}
                >
                  Copy
                </s-button>
              </s-stack>
              <s-text color="subdued">{suggestion.candidate.convention}</s-text>
              <s-text color="subdued">
                Confidence: {suggestion.candidate.confidence}.
              </s-text>
              {prefix && (
                <s-text color="subdued">
                  {prefix.matching} of {prefix.total} SKUs in this category
                  start with {prefix.token}.
                </s-text>
              )}
              {suggestion.evidence.category_highest_code && (
                <s-text color="subdued">
                  Highest code in this category:{" "}
                  {suggestion.evidence.category_highest_code}.
                </s-text>
              )}
              {suggestion.candidate.alternates.length > 0 && (
                <s-text color="subdued">
                  Alternates: {suggestion.candidate.alternates.join(", ")}
                </s-text>
              )}
            </s-stack>
          )}
        </s-stack>

        <s-button
          slot="primary-action"
          variant="primary"
          type="submit"
          disabled={busy || name.trim().length === 0}
          loading={busy}
        >
          Suggest
        </s-button>
        <s-button
          slot="secondary-actions"
          commandFor={SKU_SUGGEST_MODAL_ID}
          command="--hide"
        >
          Close
        </s-button>
      </s-modal>
    </fetcher.Form>
  );
}
