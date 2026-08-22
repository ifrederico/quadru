/* Dev-store bench for the SKU suggestion engine. Not part of the app: runs
 * the same server path the Catalog modal and the Sidekick tool use
 * (suggestSkuForShop) against the dev shop, and dumps the deduped evidence
 * entries the engine actually learned from — the Chrome extension can't
 * reach into the app iframe, so this is how the flow is exercised end to
 * end from the CLI.
 *
 * Usage:  SHOPIFY_APP_URL=https://dev.your-app.example.com:3001 npx tsx scripts/suggest-bench.ts <name> [variant] [category]
 */

import "dotenv/config";

const SHOP = "example-store.myshopify.com";

async function main() {
  const [name, variant, category] = process.argv.slice(2);
  if (!name) {
    console.error("Usage: suggest-bench.ts <name> [variant] [category]");
    process.exit(1);
  }

  // Deferred imports: shopify.server.ts validates env at import time.
  // No Admin client is opened: this whole path reads the durable snapshot and
  // the local Square rows, never Shopify in-request.
  const { getVariantSweep } = await import("../app/.server/catalog-compare");
  const { loadSquareVariationRows } = await import("../app/.server/sku-rows");
  const { suggestSkuForShop } = await import("../app/.server/sku-suggestion");

  const [sweep, variations] = await Promise.all([
    getVariantSweep(SHOP),
    loadSquareVariationRows(SHOP),
  ]);
  const seen = new Set<string>();
  console.log("=== deduped evidence entries (sku | name | variant | category) ===");
  for (const row of [
    ...sweep.variants.map((v) => ({
      sku: v.sku,
      name: v.productTitle,
      variant: v.variantTitle,
      category: v.productType,
    })),
    ...variations.map((v) => ({
      sku: v.sku,
      name: v.itemName,
      variant: v.variationName,
      category: v.categoryName,
    })),
  ]) {
    const sku = row.sku?.trim();
    if (!sku || seen.has(sku.toLowerCase())) continue;
    seen.add(sku.toLowerCase());
    console.log(
      [sku, row.name, row.variant, row.category]
        .map((part) => part ?? "—")
        .join(" | "),
    );
  }

  console.log(`\n=== suggestion for name=${name} variant=${variant ?? "—"} category=${category ?? "—"} ===`);
  const result = await suggestSkuForShop(SHOP, {
    name,
    variant: variant ?? null,
    productType: category ?? null,
    salesChannel: "shopify",
    notes: null,
  });
  console.log("sku:       ", result.candidate.sku);
  console.log("convention:", result.candidate.convention);
  console.log("alternates:", result.candidate.alternates.join(", ") || "—");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
