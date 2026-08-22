import { useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";

import type { ImportPreview } from "../.server/shopify/import-from-square";

export type SquareItemImportActionData =
  | { ok: false }
  | { importPreview: ImportPreview }
  | { imported: true; productTitle: string; imageWarning: string | null }
  | { shopifyWritePermissionRequired: true }
  // importBlocked marks blocker text (the item is not ready) as opposed to a
  // failed attempt; the bulk import summary reports the two separately.
  | { importBlocked?: true; importError: string };

export interface SquareItemImportItem {
  squareItemId: string;
  name: string;
}

export function useSquareItemImport(
  item: SquareItemImportItem,
  modalId: string,
) {
  const shopify = useAppBridge();
  const fetcher = useFetcher<SquareItemImportActionData>();
  const busy = fetcher.state !== "idle";
  const preview =
    fetcher.data && "importPreview" in fetcher.data
      ? fetcher.data.importPreview
      : null;
  const imported =
    fetcher.data && "imported" in fetcher.data
      ? fetcher.data.imported
      : false;
  const productTitle =
    fetcher.data && "productTitle" in fetcher.data
      ? fetcher.data.productTitle
      : item.name;
  const imageWarning =
    fetcher.data && "imageWarning" in fetcher.data
      ? (fetcher.data.imageWarning ?? null)
      : null;
  const writePermissionRequired =
    fetcher.data && "shopifyWritePermissionRequired" in fetcher.data
      ? fetcher.data.shopifyWritePermissionRequired
      : false;
  const error =
    fetcher.data && "importError" in fetcher.data
      ? fetcher.data.importError
      : null;

  // Keep the preview mounted while the import request runs. Otherwise the
  // modal collapses between submission and the success-close effect.
  const lastPreviewRef = useRef<ImportPreview | null>(null);
  useEffect(() => {
    if (preview) lastPreviewRef.current = preview;
  }, [preview]);
  const displayedPreview =
    preview ?? (busy || imported ? lastPreviewRef.current : null);
  const loadingPreview = busy && !displayedPreview;
  const [uploadItemImage, setUploadItemImage] = useState(true);

  useEffect(() => {
    if (preview) setUploadItemImage(true);
  }, [preview]);

  useEffect(() => {
    if (!imported) return;

    shopify.toast.show(`${productTitle} imported to Shopify as a draft`);
    if (imageWarning) shopify.toast.show(imageWarning, { isError: true });

    const modal = document.getElementById(modalId);
    if (modal && "hideOverlay" in modal) {
      (modal as unknown as { hideOverlay: () => void }).hideOverlay();
    }
  }, [imageWarning, imported, modalId, productTitle, shopify]);

  const loadPreview = () =>
    fetcher.submit(
      { intent: "import-preview", squareItemId: item.squareItemId },
      { method: "post" },
    );

  const importProduct = () =>
    fetcher.submit(
      {
        intent: "import-item",
        squareItemId: item.squareItemId,
        uploadImage: uploadItemImage ? "true" : "false",
      },
      { method: "post" },
    );

  return {
    busy,
    preview,
    displayedPreview,
    loadingPreview,
    writePermissionRequired,
    error,
    uploadItemImage,
    setUploadItemImage,
    loadPreview,
    importProduct,
  };
}

export type SquareItemImportController = ReturnType<
  typeof useSquareItemImport
>;

function shortenedDescription(description: string | null): string | null {
  const normalized = description?.trim().replace(/\s+/g, " ");
  if (!normalized) return null;
  return normalized.length > 180
    ? `${normalized.slice(0, 177).trimEnd()}…`
    : normalized;
}

export function SquareItemImportModal({
  item,
  modalId,
  detailHref,
  controller,
}: {
  item: SquareItemImportItem;
  modalId: string;
  detailHref?: string;
  controller: SquareItemImportController;
}) {
  const previewDescription = shortenedDescription(
    controller.displayedPreview?.item.description ?? null,
  );

  return (
    <s-modal
      id={modalId}
      heading={`Import ${item.name} to Shopify?`}
      size="large"
    >
      {controller.loadingPreview && (
        <s-spinner accessibilityLabel="Loading import preview" size="base" />
      )}

      {!controller.loadingPreview && controller.writePermissionRequired && (
        <s-banner tone="critical">
          <s-paragraph>
            Quadru needs permission to create Shopify products. Reopen the app
            to approve the updated permissions.
          </s-paragraph>
        </s-banner>
      )}

      {!controller.loadingPreview && controller.error && (
        <s-banner tone="critical">
          <s-paragraph>{controller.error}</s-paragraph>
        </s-banner>
      )}

      {!controller.loadingPreview && controller.displayedPreview && (
        <s-stack direction="block" gap="base">
          <s-stack
            direction="inline"
            gap="base"
            alignItems="center"
            justifyContent="space-between"
          >
            <s-stack direction="inline" gap="base" alignItems="center">
              {controller.displayedPreview.item.imageUrl && (
                <s-thumbnail
                  src={controller.displayedPreview.item.imageUrl}
                  alt={item.name}
                  size="base"
                />
              )}
              <s-stack direction="block" gap="small-100">
                <s-heading>{item.name}</s-heading>
                <s-text color="subdued">
                  {controller.displayedPreview.item.variationCount === 1
                    ? "1 variation"
                    : `${controller.displayedPreview.item.variationCount} variations`}
                </s-text>
              </s-stack>
            </s-stack>
            <s-badge tone="info">Draft</s-badge>
          </s-stack>

          {previewDescription && (
            <s-paragraph color="subdued">{previewDescription}</s-paragraph>
          )}

          <s-banner tone="info" heading="A safe Shopify draft">
            <s-paragraph>
              {controller.displayedPreview.seedingActive ? (
                "The draft arrives with inventory tracked and counts set to match Square, so nothing goes on sale until you review the new product in Shopify."
              ) : (
                <>
                  Inventory won&rsquo;t be set, so nothing goes on sale until
                  you review the new product in Shopify.
                </>
              )}
            </s-paragraph>
          </s-banner>

          <s-stack direction="block" gap="small-200">
            <s-heading>Variations</s-heading>
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Variation</s-table-header>
                <s-table-header listSlot="secondary">SKU</s-table-header>
                <s-table-header listSlot="labeled">Price</s-table-header>
                <s-table-header listSlot="labeled">Status</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {controller.displayedPreview.skuChecks.map((check) => (
                  <s-table-row key={check.variationId}>
                    <s-table-cell>{check.variationName}</s-table-cell>
                    <s-table-cell>{check.sku?.trim() || "Missing"}</s-table-cell>
                    <s-table-cell>{check.price ?? "Variable"}</s-table-cell>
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

          {controller.displayedPreview.blockers.length > 0 && (
            <s-stack direction="block" gap="small-200">
              <s-banner
                tone="critical"
                heading="This item isn’t ready to import"
              >
                <s-unordered-list>
                  {controller.displayedPreview.blockers.map((blocker) => (
                    <s-list-item key={blocker}>{blocker}</s-list-item>
                  ))}
                </s-unordered-list>
              </s-banner>
              {detailHref ? (
                <s-button icon="edit" href={detailHref}>
                  Fix item details
                </s-button>
              ) : (
                <s-text color="subdued">
                  Fix the fields on this page, save the item, then reopen this
                  import preview.
                </s-text>
              )}
            </s-stack>
          )}

          {controller.displayedPreview.item.imageUrl !== null && (
            <s-checkbox
              label="Upload item image"
              {...(controller.uploadItemImage ? { checked: true } : {})}
              onChange={(event) =>
                controller.setUploadItemImage(event.currentTarget.checked)
              }
            />
          )}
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
        onClick={controller.importProduct}
      >
        Import product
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
