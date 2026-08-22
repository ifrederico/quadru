import { useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";

import type { PublishPreview } from "../.server/square/publish";
import { RECONNECT_BEFORE_MANAGING_ITEMS } from "../lib/constants";
import { SQUARE_ITEM_TYPE_OPTIONS } from "../lib/square-item-types";

type SquareProductExportActionData =
  | { ok: false }
  | { preview: PublishPreview }
  | { exported: true; itemName: string; imageWarning: string | null }
  | { writePermissionRequired: true }
  | { exportError: string };

export interface SquareProductExportItem {
  productId: string;
  legacyResourceId: string;
  title: string;
}

/**
 * The state behind ONE export modal, shared by every row that can open it.
 *
 * A table renders a single modal at the page level and each row's export
 * button calls `openFor(item)` to say which product the modal is about; the
 * subject is therefore state here, not a prop. (It used to be a prop, with one
 * modal element per row — which meant every Polaris warning the modal emits
 * was logged once per row, and a full page carried hundreds of dead modal
 * nodes.)
 */
export function useSquareProductExport(modalId: string) {
  const shopify = useAppBridge();
  const [item, setItem] = useState<SquareProductExportItem | null>(null);
  // One fetcher per product id. The per-row modals each had their own fetcher,
  // so a preview, an error, or an "exported" result could never be read as
  // another row's answer; keying by product id keeps that guarantee now that
  // the modal is shared. Without it, opening a second row would show the
  // first row's preview (or its error banner) for the length of the round
  // trip, under the second row's heading.
  const fetcher = useFetcher<SquareProductExportActionData>({
    key: `square-export-${item?.productId ?? "idle"}`,
  });
  const busy = fetcher.state !== "idle";
  const preview =
    fetcher.data && "preview" in fetcher.data ? fetcher.data.preview : null;
  const exported =
    fetcher.data && "exported" in fetcher.data ? fetcher.data.exported : false;
  const itemName =
    fetcher.data && "itemName" in fetcher.data
      ? fetcher.data.itemName
      : (item?.title ?? "");
  const imageWarning =
    fetcher.data && "imageWarning" in fetcher.data
      ? (fetcher.data.imageWarning ?? null)
      : null;
  const writePermissionRequired =
    fetcher.data && "writePermissionRequired" in fetcher.data
      ? fetcher.data.writePermissionRequired
      : false;
  const error =
    fetcher.data && "exportError" in fetcher.data
      ? fetcher.data.exportError
      : writePermissionRequired
        ? RECONNECT_BEFORE_MANAGING_ITEMS
        : null;

  // Preserve the preview while the export is running so the modal doesn't
  // collapse between submission and the success-close effect.
  const lastPreviewRef = useRef<PublishPreview | null>(null);
  // It belongs to one subject, though: a new row has to clear it, or the
  // shared modal paints the previous row's product under the new row's
  // heading for the length of the round trip.
  useEffect(() => {
    lastPreviewRef.current = null;
  }, [item]);
  useEffect(() => {
    if (preview) lastPreviewRef.current = preview;
  }, [preview]);
  const displayedPreview =
    preview ?? (busy || exported ? lastPreviewRef.current : null);
  // A subject with no answer yet counts as loading even before the request
  // leaves: the preview is submitted from an effect (see below), so `busy` is
  // still false on the render that opens the modal, and without this the body
  // would flash empty instead of showing the spinner.
  const loadingPreview =
    (busy || (item !== null && !fetcher.data)) && !displayedPreview;

  const [categoryId, setCategoryId] = useState("");
  const [taxId, setTaxId] = useState("");
  const [productType, setProductType] = useState("REGULAR");
  const [uploadImage, setUploadImage] = useState(true);

  useEffect(() => {
    if (!preview) return;
    setCategoryId(preview.suggestedCategoryIds[0] ?? "");
    setTaxId(preview.suggestedTaxIds[0] ?? "");
    setProductType(preview.suggestedProductType);
    setUploadImage(true);
  }, [preview]);

  useEffect(() => {
    if (!exported) return;

    shopify.toast.show(`${itemName} exported to Square`);
    if (imageWarning) shopify.toast.show(imageWarning, { isError: true });

    const modal = document.getElementById(modalId);
    if (modal && "hideOverlay" in modal) {
      (modal as unknown as { hideOverlay: () => void }).hideOverlay();
    }
  }, [exported, imageWarning, itemName, modalId, shopify]);

  // The preview request is fired from an effect rather than from the button's
  // click handler because the fetcher for this product only exists on the
  // render AFTER openFor: submitting inside the handler would post through the
  // previous subject's fetcher and file the answer there. Clicking the same
  // row twice re-runs it — setItem always stores a fresh object — which is
  // what the per-row modals did when their button was clicked again.
  //
  // The subject is the only dependency on purpose: `fetcher` is a new object
  // on every state change, so depending on it would resubmit in a loop.
  useEffect(() => {
    if (!item) return;
    fetcher.submit(
      { intent: "export-preview", productId: item.productId },
      { method: "post" },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item]);

  const openFor = (next: SquareProductExportItem) => setItem(next);

  const exportProduct = () => {
    if (!item) return;
    fetcher.submit(
      {
        intent: "export-item",
        productId: item.productId,
        productType,
        categoryId,
        taxId,
        uploadImage: uploadImage ? "true" : "false",
      },
      { method: "post" },
    );
  };

  return {
    item,
    busy,
    preview,
    displayedPreview,
    loadingPreview,
    error,
    categoryId,
    setCategoryId,
    taxId,
    setTaxId,
    productType,
    setProductType,
    uploadImage,
    setUploadImage,
    openFor,
    exportProduct,
  };
}

export type SquareProductExportController = ReturnType<
  typeof useSquareProductExport
>;

function displayVariationName(title: string): string {
  const trimmed = title.trim();
  return !trimmed || trimmed === "Default Title" ? "Regular" : trimmed;
}

function displayPrice(price: string, currencyCode: string): string {
  const amount = Number(price);
  if (!Number.isFinite(amount)) return price || "Invalid";
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currencyCode,
    }).format(amount);
  } catch {
    return `${price} ${currencyCode}`;
  }
}

function shortenedDescription(description: string | null): string | null {
  const normalized = description?.trim().replace(/\s+/g, " ");
  if (!normalized) return null;
  return normalized.length > 180
    ? `${normalized.slice(0, 177).trimEnd()}…`
    : normalized;
}

function statusLabel(status: string): string {
  const normalized = status.trim().toLowerCase();
  return normalized
    ? `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`
    : "Unknown";
}

function statusTone(status: string): "success" | "info" | "warning" {
  if (status === "ACTIVE") return "success";
  if (status === "DRAFT") return "info";
  return "warning";
}

/** The one export modal a page renders, describing whatever row the
 *  controller currently points at. It stays mounted with no subject so the
 *  row buttons' `commandFor` always has an element to open. */
export function SquareProductExportModal({
  modalId,
  adminProductsUrl,
  controller,
}: {
  modalId: string;
  adminProductsUrl: string;
  controller: SquareProductExportController;
}) {
  const item = controller.item;
  const displayedPreview = controller.displayedPreview;
  const description = shortenedDescription(
    displayedPreview?.product.description ?? null,
  );
  const enabledTaxes =
    displayedPreview?.taxes.filter((tax) => tax.enabled) ?? [];
  const productHref = item
    ? `${adminProductsUrl}/${item.legacyResourceId}`
    : adminProductsUrl;
  // Same sentence as the heading: accessibilityLabel REPLACES the heading for
  // screen readers, so the two must not drift. Polaris warns on every render
  // of a modal without one, which is the loudest single line in this page's
  // console.
  const heading = item
    ? `Export ${item.title} to Square?`
    : "Export to Square?";

  return (
    <s-modal
      id={modalId}
      heading={heading}
      accessibilityLabel={heading}
      size="large"
    >
      {controller.loadingPreview && (
        <s-spinner accessibilityLabel="Loading export preview" size="base" />
      )}

      {!controller.loadingPreview && controller.error && (
        <s-banner tone="critical">
          <s-paragraph>{controller.error}</s-paragraph>
        </s-banner>
      )}

      {!controller.loadingPreview && item && displayedPreview && (
        <s-stack direction="block" gap="base">
          <s-stack
            direction="inline"
            gap="base"
            alignItems="center"
            justifyContent="space-between"
          >
            <s-stack direction="inline" gap="base" alignItems="center">
              {displayedPreview.product.imageUrl && (
                <s-thumbnail
                  src={displayedPreview.product.imageUrl}
                  alt={item.title}
                  size="base"
                />
              )}
              <s-stack direction="block" gap="small-100">
                <s-heading>{item.title}</s-heading>
                <s-text color="subdued">
                  {displayedPreview.product.variantCount === 1
                    ? "1 variation"
                    : `${displayedPreview.product.variantCount} variations`}
                </s-text>
              </s-stack>
            </s-stack>
            <s-badge tone={statusTone(displayedPreview.product.status)}>
              {statusLabel(displayedPreview.product.status)}
            </s-badge>
          </s-stack>

          {description && (
            <s-paragraph color="subdued">{description}</s-paragraph>
          )}

          <s-banner tone="info" heading="Created as an active Square item">
            <s-paragraph>
              The item will be available at all Square locations. Inventory
              tracking stays off and no inventory counts are set.
            </s-paragraph>
          </s-banner>

          {displayedPreview.product.status !== "ACTIVE" && (
            <s-banner
              tone="warning"
              heading={`Shopify product is ${statusLabel(displayedPreview.product.status).toLowerCase()}`}
            >
              <s-paragraph>
                Shopify product status doesn&rsquo;t carry over. The new Square
                item will still be active.
              </s-paragraph>
            </s-banner>
          )}

          <s-stack direction="block" gap="small-200">
            <s-heading>Variations</s-heading>
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Variation</s-table-header>
                <s-table-header listSlot="secondary">SKU</s-table-header>
                <s-table-header listSlot="labeled" format="currency">
                  Price
                </s-table-header>
                <s-table-header listSlot="labeled">Status</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {displayedPreview.skuChecks.map((check) => (
                  <s-table-row key={check.variantId}>
                    <s-table-cell>
                      {displayVariationName(check.variantTitle)}
                    </s-table-cell>
                    <s-table-cell>
                      {check.sku?.trim() || "Missing"}
                    </s-table-cell>
                    <s-table-cell>
                      {displayPrice(
                        check.price,
                        displayedPreview.product.currencyCode,
                      )}
                    </s-table-cell>
                    <s-table-cell>
                      <s-stack direction="block" gap="small-100">
                        <s-badge
                          tone={
                            check.status === "ready" ? "success" : "critical"
                          }
                        >
                          {check.status === "ready"
                            ? "Ready"
                            : "Needs attention"}
                        </s-badge>
                        {check.status !== "ready" && (
                          <s-text tone="critical">{check.message}</s-text>
                        )}
                      </s-stack>
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </s-stack>

          {displayedPreview.blockers.length > 0 && (
            <s-stack direction="block" gap="small-200">
              <s-banner
                tone="critical"
                heading="This product isn’t ready to export"
              >
                <s-unordered-list>
                  {displayedPreview.blockers.map((blocker) => (
                    <s-list-item key={blocker}>{blocker}</s-list-item>
                  ))}
                </s-unordered-list>
              </s-banner>
              <s-button icon="edit" href={productHref} target="_top">
                Fix product details
              </s-button>
            </s-stack>
          )}

          <s-stack direction="block" gap="small-200">
            <s-heading>Square settings</s-heading>
            <s-select
              label="Item type"
              value={controller.productType}
              onChange={(event) =>
                controller.setProductType(event.currentTarget.value)
              }
            >
              {SQUARE_ITEM_TYPE_OPTIONS.map((option) => (
                <s-option key={option.value} value={option.value}>
                  {option.label}
                </s-option>
              ))}
            </s-select>
            {/* The s-query-container makes the grid's @container value live —
                without it the query silently never applies. */}
            <s-query-container>
              <s-grid
                gridTemplateColumns="@container (inline-size <= 640px) 1fr, 1fr 1fr"
                gap="base"
              >
                {displayedPreview.categories.length > 0 ? (
                  <s-select
                    label="Square category"
                    details="Optional"
                    value={controller.categoryId}
                    onChange={(event) =>
                      controller.setCategoryId(event.currentTarget.value)
                    }
                  >
                    <s-option value="">Not assigned</s-option>
                    {displayedPreview.categories.map((category) => (
                      <s-option key={category.id} value={category.id}>
                        {category.name}
                      </s-option>
                    ))}
                  </s-select>
                ) : (
                  <s-stack direction="block" gap="small-100">
                    <s-text type="strong">Square category</s-text>
                    <s-text color="subdued">
                      No Square categories are configured for this account.
                    </s-text>
                  </s-stack>
                )}

                {enabledTaxes.length > 0 ? (
                  <s-select
                    label="Square tax"
                    details="Optional"
                    value={controller.taxId}
                    onChange={(event) =>
                      controller.setTaxId(event.currentTarget.value)
                    }
                  >
                    <s-option value="">Not applied</s-option>
                    {enabledTaxes.map((tax) => (
                      <s-option key={tax.id} value={tax.id}>
                        {tax.percentage !== null
                          ? `${tax.name} (${tax.percentage}%)`
                          : tax.name}
                      </s-option>
                    ))}
                  </s-select>
                ) : (
                  <s-stack direction="block" gap="small-100">
                    <s-text type="strong">Square tax</s-text>
                    <s-text color="subdued">
                      No enabled Square taxes are available.
                    </s-text>
                  </s-stack>
                )}
              </s-grid>
            </s-query-container>
          </s-stack>

          <s-stack direction="block" gap="small-200">
            <s-heading>Options</s-heading>
            {displayedPreview.product.imageUrl ? (
              <s-checkbox
                label="Upload featured image"
                {...(controller.uploadImage ? { checked: true } : {})}
                onChange={(event) =>
                  controller.setUploadImage(event.currentTarget.checked)
                }
              />
            ) : (
              <s-text color="subdued">
                This product doesn&rsquo;t have a featured image to upload.
              </s-text>
            )}
          </s-stack>
        </s-stack>
      )}

      <s-button
        slot="primary-action"
        variant="primary"
        disabled={
          controller.busy ||
          !controller.preview ||
          controller.preview.blockers.length > 0
        }
        loading={controller.busy}
        onClick={controller.exportProduct}
      >
        Export to Square
      </s-button>
      <s-button
        slot="secondary-actions"
        disabled={controller.busy}
        commandFor={modalId}
        command="--hide"
      >
        Cancel
      </s-button>
    </s-modal>
  );
}
