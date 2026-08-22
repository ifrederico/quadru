import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";

export default async () => {
  render(<Extension />, document.body);
};

async function callExportApi(productId, operation, input = {}) {
  const response = await fetch("/api/export-to-square", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation, productId, ...input }),
  });
  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.ok !== true) {
    const failure = new Error(data.error || "Could not reach Quadru. Try again.");
    // A shop with no Quadru plan is refused in JSON, with the admin page that
    // fixes it (app/routes/api.export-to-square.ts). Carrying the URL on the
    // error is what lets the banner offer a way forward instead of leaving a
    // billing state looking like a failed network call.
    if (typeof data.planUrl === "string") {
      Object.assign(failure, { planUrl: data.planUrl });
    }
    throw failure;
  }

  return data;
}

function requestErrorMessage(error) {
  return error instanceof Error
    ? error.message
    : "Could not reach Quadru. Try again.";
}

function requestErrorLink(error) {
  if (!(error instanceof Error)) return "";
  const planUrl = Reflect.get(error, "planUrl");
  return typeof planUrl === "string" ? planUrl : "";
}

function Extension() {
  const { close, data } = shopify;
  const productId = data.selected?.[0]?.id;
  const [preview, setPreview] = useState(null);
  const [linked, setLinked] = useState(null);
  const [product, setProduct] = useState(null);
  const [categoryId, setCategoryId] = useState("");
  const [taxId, setTaxId] = useState("");
  const [uploadImage, setUploadImage] = useState(true);
  const [exported, setExported] = useState(null);
  const [error, setError] = useState("");
  const [errorLink, setErrorLink] = useState("");
  const [loading, setLoading] = useState(true);

  const loadPreview = useCallback(async () => {
    if (!productId) {
      setError("Shopify did not provide a product for this action.");
      setLoading(false);
      return;
    }

    setLoading(true);
    setError("");
    setErrorLink("");
    try {
      const result = await callExportApi(productId, "preview");
      setProduct(result.product);
      setLinked(result.linked);
      setPreview(result.preview);
      setCategoryId(result.preview?.suggestedCategoryIds?.[0] || "");
      setTaxId(result.preview?.suggestedTaxIds?.[0] || "");
      setUploadImage(true);
    } catch (requestError) {
      setError(requestErrorMessage(requestError));
      setErrorLink(requestErrorLink(requestError));
    } finally {
      setLoading(false);
    }
  }, [productId]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  const handleExport = async () => {
    if (!productId || !preview) return;

    setLoading(true);
    setError("");
    setErrorLink("");
    try {
      const result = await callExportApi(productId, "export", {
        categoryId,
        taxId,
        uploadImage,
      });
      setExported(result.exported);
    } catch (requestError) {
      setError(requestErrorMessage(requestError));
      setErrorLink(requestErrorLink(requestError));
    } finally {
      setLoading(false);
    }
  };

  const finished = Boolean(exported || linked);
  const hasBlockers = (preview?.blockers?.length || 0) > 0;
  const primaryLabel = finished
    ? "Close"
    : error && !preview
      ? "Try again"
      : "Export item";
  const handlePrimary = finished
    ? close
    : error && !preview
      ? loadPreview
      : handleExport;

  return (
    <s-admin-action heading="Export to Square">
      <s-stack direction="block" gap="base">
        {loading && !preview && !exported && !linked && (
          <s-spinner accessibilityLabel="Loading export details" />
        )}

        {error && (
          <s-banner heading="Export unavailable" tone="critical">
            <s-stack direction="block" gap="small-100">
              <s-text>{error}</s-text>
              {errorLink && (
                <s-link href={errorLink} target="_blank">
                  Choose a Quadru plan
                </s-link>
              )}
            </s-stack>
          </s-banner>
        )}

        {linked && (
          <s-banner heading="Already linked to Square" tone="info">
            <s-text>
              {product?.title || "This product"} already has a linked Square
              item, so Quadru will not create a duplicate.
            </s-text>
          </s-banner>
        )}

        {exported && (
          <>
            <s-banner heading="Export complete" tone="success">
              <s-text>
                {exported.itemName} was added to your Square Item Library.
              </s-text>
            </s-banner>
            {exported.image.warning && (
              <s-banner heading="Image not uploaded" tone="warning">
                <s-text>{exported.image.warning}</s-text>
              </s-banner>
            )}
          </>
        )}

        {preview && !exported && (
          <>
            <s-text>
              {preview.product.title} will be added to Square with{" "}
              {preview.product.variantCount === 1
                ? "1 variation"
                : `${preview.product.variantCount} variations`}
              . Inventory counts are not changed by this export.
            </s-text>

            {preview.notices.map((notice) => (
              <s-text key={notice} color="subdued">
                {notice}
              </s-text>
            ))}

            <s-stack direction="block" gap="small-100">
              {preview.skuChecks.map((check) => (
                <s-text
                  key={check.variantId}
                  color={check.status === "ready" ? "subdued" : undefined}
                  tone={check.status === "ready" ? undefined : "critical"}
                >
                  {check.status === "ready"
                    ? `${check.variantTitle} (${check.sku})`
                    : `${check.variantTitle}: ${check.message}`}
                </s-text>
              ))}
            </s-stack>

            {hasBlockers && (
              <s-banner
                heading="Resolve these product issues before exporting"
                tone="critical"
              >
                <s-stack direction="block" gap="small-100">
                  {preview.blockers.map((blocker) => (
                    <s-text key={blocker}>{blocker}</s-text>
                  ))}
                </s-stack>
              </s-banner>
            )}

            <s-select
              label="Square category"
              value={categoryId}
              onChange={(event) => setCategoryId(event.currentTarget.value)}
            >
              <s-option value="">No category</s-option>
              {preview.categories.map((category) => (
                <s-option key={category.id} value={category.id}>
                  {category.name}
                </s-option>
              ))}
            </s-select>

            <s-select
              label="Square tax"
              value={taxId}
              onChange={(event) => setTaxId(event.currentTarget.value)}
            >
              <s-option value="">No tax</s-option>
              {preview.taxes
                .filter((tax) => tax.enabled)
                .map((tax) => (
                  <s-option key={tax.id} value={tax.id}>
                    {tax.percentage !== null
                      ? `${tax.name} (${tax.percentage}%)`
                      : tax.name}
                  </s-option>
                ))}
            </s-select>

            {preview.product.imageUrl && (
              <s-checkbox
                label="Upload featured image"
                checked={uploadImage}
                onChange={(event) =>
                  setUploadImage(event.currentTarget.checked)
                }
              />
            )}
          </>
        )}
      </s-stack>

      <s-button
        slot="primary-action"
        variant="primary"
        disabled={loading || (!finished && !preview && !error) || hasBlockers}
        loading={loading}
        onClick={handlePrimary}
      >
        {primaryLabel}
      </s-button>
      {!finished && (
        <s-button slot="secondary-actions" disabled={loading} onClick={close}>
          Cancel
        </s-button>
      )}
    </s-admin-action>
  );
}
