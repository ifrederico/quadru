/* Dev-store verification testbench. Not part of the app: a CLI harness that
 * drives the app's own server modules against the dev shop so the sync
 * engine can be exercised end to end without clicking through the embedded
 * admin (the Chrome extension can't reliably reach into the app iframe).
 *
 * Usage:
 *   npx tsx scripts/testbench.ts square-count <squareVariationId> <qty>
 *   npx tsx scripts/testbench.ts square-counts <squareVariationId>
 *   npx tsx scripts/testbench.ts import-item <squareItemId>
 *   npx tsx scripts/testbench.ts reconcile
 *   npx tsx scripts/testbench.ts gift-card-search <lastCharacters>
 *   npx tsx scripts/testbench.ts gift-card-transfer <shopifyGiftCardId> <gan>
 *   npx tsx scripts/testbench.ts gift-card-status <transferId>
 *   npx tsx scripts/testbench.ts gift-card-rollback <transferId>
 *
 * square-count writes a PHYSICAL_COUNT to the dev Square account (merchant
 * "Quadru", never the production Te Company account) — the same thing a
 * merchant editing stock in the Square Dashboard does, webhook included.
 *
 * The gift-card commands drive the transfer orchestrator the way the embedded
 * page does: search, validate + execute, read back, roll back. gift-card-transfer
 * MOVES REAL MONEY — it debits the Shopify card to zero and activates the Square
 * card — so run it against the dev shop and the dev Square merchant only. Square
 * Sandbox has no physical card stock and cannot verify this flow end to end;
 * use a physical test card assigned to the non-production dev merchant.
 *
 * Run with the app env sourced:  set -a; . ./.env; set +a; npx tsx scripts/testbench.ts ...
 */

const SHOP = "example-store.myshopify.com";

async function main() {
  const [cmd, ...args] = process.argv.slice(2);

  // Deferred imports: shopify.server.ts validates env at import time, so the
  // environment must already be populated when this resolves. This file has no
  // dotenv import to do that — see the header: source .env into the shell
  // first. Hoisting these to top-level imports would evaluate them before the
  // check below and fail on a bare shell with a validation error rather than a
  // usage message.
  const { squareFetch } = await import("../app/.server/square/client");

  if (cmd === "square-count") {
    const [variationId, qty] = args;
    const settings = await (
      await import("../app/.server/shop-settings")
    ).getShopSettings(SHOP);
    const locationId = settings.squareSyncLocationId ?? "LBNSNWEE6FW4M";
    const body = {
      idempotency_key: crypto.randomUUID(),
      changes: [
        {
          type: "PHYSICAL_COUNT",
          physical_count: {
            catalog_object_id: variationId,
            state: "IN_STOCK",
            location_id: locationId,
            quantity: String(qty),
            occurred_at: new Date().toISOString(),
          },
        },
      ],
    };
    const result = await squareFetch<{ counts?: unknown[] }>(
      SHOP,
      "/v2/inventory/changes/batch-create",
      { method: "POST", body: JSON.stringify(body) },
    );
    console.log(`Set ${variationId} to ${qty} at ${locationId}`);
    console.log(JSON.stringify(result));
    return;
  }

  if (cmd === "square-counts") {
    const [variationId] = args;
    const result = await squareFetch<{
      counts?: Array<{
        state?: string;
        location_id?: string;
        quantity?: string;
      }>;
    }>(SHOP, "/v2/inventory/counts/batch-retrieve", {
      method: "POST",
      body: JSON.stringify({ catalog_object_ids: [variationId] }),
    });
    console.log(JSON.stringify(result.counts ?? []));
    return;
  }

  if (cmd === "import-item") {
    const [squareItemId] = args;
    const { unauthenticated } = await import("../app/shopify.server");
    const { importSquareItemToShopify } =
      await import("../app/.server/shopify/import-from-square");
    const { admin } = await unauthenticated.admin(SHOP);
    const result = await importSquareItemToShopify(admin, SHOP, squareItemId, {
      uploadImage: false,
    });
    console.log(JSON.stringify(result));
    return;
  }

  if (cmd === "reconcile") {
    const { reconcileInventory } =
      await import("../app/.server/shopify/inventory-sync");
    const result = await reconcileInventory(SHOP);
    console.log(JSON.stringify(result));
    return;
  }

  if (cmd === "gift-card-search") {
    const [lastCharacters] = args;
    const { unauthenticated } = await import("../app/shopify.server");
    const { searchShopifyGiftCards } =
      await import("../app/.server/gift-card-transfer");
    const { admin } = await unauthenticated.admin(SHOP);
    const result = await searchShopifyGiftCards(admin, SHOP, lastCharacters);
    if (!result.ok) {
      console.error(result.message);
      process.exit(1);
    }
    console.log(JSON.stringify(result.cards));
    return;
  }

  if (cmd === "gift-card-transfer") {
    const [giftCardId, gan] = args;
    const { unauthenticated } = await import("../app/shopify.server");
    const { executeGiftCardTransfer, validateTransferPreconditions } =
      await import("../app/.server/gift-card-transfer");
    const { admin } = await unauthenticated.admin(SHOP);
    // Both steps print, because the interesting failures are refusals rather
    // than throws: a currency mismatch, the $2,000 cap, or a Square card that
    // is already active all come back as an ok:false with a message.
    const validation = await validateTransferPreconditions(admin, SHOP, {
      giftCardId,
      gan,
    });
    console.log(JSON.stringify(validation));
    if (!validation.ok) process.exit(1);
    // The clientToken the validation minted, exactly as the confirm step
    // carries it: re-running with the same token returns the existing transfer
    // instead of starting a second one.
    const result = await executeGiftCardTransfer(admin, SHOP, {
      giftCardId,
      gan,
      clientToken: validation.clientToken,
      initiatedBy: "testbench",
    });
    console.log(JSON.stringify(result));
    if (!result.ok) process.exit(1);
    return;
  }

  if (cmd === "gift-card-status") {
    const [transferId] = args;
    const { listAttentionTransfers, listRecentTransfers } =
      await import("../app/.server/gift-card-transfer");
    // The page's own two reads. A stuck row can be older than the recent
    // window, so the attention list is searched too.
    const [recent, attention] = await Promise.all([
      listRecentTransfers(SHOP, 50),
      listAttentionTransfers(SHOP),
    ]);
    const transfer = [...recent, ...attention].find(
      (row) => row.id === transferId,
    );
    if (!transfer) {
      console.error(`No transfer ${transferId} for ${SHOP}`);
      process.exit(1);
    }
    console.log(JSON.stringify(transfer));
    return;
  }

  if (cmd === "gift-card-rollback") {
    const [transferId] = args;
    const { unauthenticated } = await import("../app/shopify.server");
    const { rollbackGiftCardTransfer } =
      await import("../app/.server/gift-card-transfer");
    const { admin } = await unauthenticated.admin(SHOP);
    const result = await rollbackGiftCardTransfer(admin, SHOP, transferId);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exit(1);
    return;
  }

  console.error(
    "Unknown command. Use: square-count | square-counts | import-item | reconcile | gift-card-search | gift-card-transfer | gift-card-status | gift-card-rollback",
  );
  process.exit(1);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    if (error instanceof Response) {
      return error.text().then((text: string) => {
        console.error(`Response ${error.status}: ${text}`);
        process.exit(1);
      });
    }
    console.error(error);
    process.exit(1);
  });
