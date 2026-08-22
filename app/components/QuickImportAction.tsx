import { useEffect } from "react";
import { useFetcher } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";

import type { SquareItemImportActionData } from "./SquareItemImport";

export interface QuickImportItem {
  id: string;
  squareItemId: string;
  name: string;
  inShopify: boolean;
}

/** The Action column's import affordance, shared by the Square Products and
 *  Catalog tables: one-click import for items not yet in Shopify, a quiet
 *  check once they are. Quick import shares the bulk import's defaults
 *  (draft product, image included); the preview-first flow still lives on
 *  the item detail page. Submits to the host route's action, which must
 *  implement the import-item intent. */
export function QuickImportAction({ item }: { item: QuickImportItem }) {
  const shopify = useAppBridge();
  const fetcher = useFetcher<SquareItemImportActionData>();
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    const data = fetcher.data;
    if (!data) return;
    if ("imported" in data && data.imported) {
      shopify.toast.show(`${data.productTitle} imported to Shopify as a draft`);
      if (data.imageWarning) {
        shopify.toast.show(data.imageWarning, { isError: true });
      }
    } else if ("shopifyWritePermissionRequired" in data) {
      shopify.toast.show(
        "Quadru needs permission to create Shopify products. Reopen the app to approve.",
        { isError: true },
      );
    } else if ("importError" in data && data.importError) {
      shopify.toast.show(data.importError, { isError: true });
    }
  }, [fetcher.data, shopify]);

  if (item.inShopify) {
    const tooltipId = `in-shopify-${item.id}`;
    return (
      <s-box inlineSize="32px" paddingInlineStart="small-400">
        <s-icon type="check" color="subdued" interestFor={tooltipId} />
        <s-tooltip id={tooltipId}>In Shopify</s-tooltip>
      </s-box>
    );
  }

  const importTooltipId = `quick-import-${item.id}`;
  return (
    <s-box inlineSize="32px">
      <s-tooltip id={importTooltipId}>Import to Shopify</s-tooltip>
      <s-button
        icon="import"
        variant="tertiary"
        accessibilityLabel={`Import ${item.name} to Shopify`}
        interestFor={importTooltipId}
        disabled={busy}
        loading={busy}
        onClick={() =>
          fetcher.submit(
            {
              intent: "import-item",
              squareItemId: item.squareItemId,
              uploadImage: "true",
            },
            { method: "post" },
          )
        }
      />
    </s-box>
  );
}
