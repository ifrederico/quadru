// Quadru's Sidekick data tools. Each tool POSTs to the app backend; the
// sandbox resolves the relative URL against the app's application_url and
// attaches the session token automatically. Backend and transport failures
// are returned as typed tool data so Sidekick can explain them accurately.
async function callBackend(tool, params) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 900);
  try {
    const response = await fetch("/api/sidekick", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool, ...params }),
      signal: controller.signal,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || typeof data !== "object") {
      return {
        status: "temporarily_unavailable",
        error:
          data && typeof data.error === "string"
            ? data.error
            : "Quadru could not complete this request.",
      };
    }
    return data;
  } catch {
    return {
      status: "temporarily_unavailable",
      error: "Quadru could not be reached within Sidekick's response window.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

export default async function extension() {
  shopify.tools.register("catalog_overview", () =>
    callBackend("catalog_overview", {}),
  );

  shopify.tools.register("lookup_sku", (params = {}) =>
    callBackend("lookup_sku", { sku: params.sku }),
  );

  shopify.tools.register(
    "get_sku_recommendation",
    (params = {}) =>
      callBackend("get_sku_recommendation", {
        productName: params.productName,
        productType: params.productType,
        variantName: params.variantName,
      }),
  );
}
