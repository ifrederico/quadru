// Proves that uninstall/shop-redact teardown actually removes everything this
// app stores for a shop — including the durable background state added by the
// P1-2 webhook inbox work. app/routes/privacy.tsx tells merchants that removing
// the app deletes their data, and WebhookInbox rows hold the RAW Shopify webhook
// payloads (titles, SKUs, prices, inventory) verbatim, so a miss here is a
// privacy-statement violation, not just untidy bookkeeping.
import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));
vi.mock("../app/.server/square/client", () => ({
  getSquareConnection: vi.fn(async () => null),
}));
vi.mock("../app/.server/square/oauth", () => ({
  revokeAccess: vi.fn(async () => {}),
}));

import prisma from "../app/db.server";
import {
  disconnectSquareData,
  teardownShop,
  wipeSquareCache,
} from "../app/.server/teardown.server";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";
const MERCHANT_ID = "MERCHANT1";
// A redact with no trigger time: the V9.1 guard reads that as "a reinstall
// cannot be proven" and performs the mandatory GDPR wipe, which is the path
// these teardown-content assertions are about. The guard's own skip/proceed
// truth table is covered in tests/webhooks.test.ts.
const REDACT_TRIGGER = { reason: "redact" as const, triggeredAt: null };

describe("teardownShop", () => {
  it("deletes the durable P1-2 background rows for the shop", async () => {
    await teardownShop(SHOP, REDACT_TRIGGER);

    // The inbox rows are the raw provider payloads; Shopify rows are keyed by
    // the shop domain.
    expect(db.webhookInbox.deleteMany).toHaveBeenCalledWith({
      where: { shopOrMerchantId: SHOP },
    });
    // Otherwise an uninstalled shop stays in the due scan forever.
    expect(db.squareRefreshTrigger.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
    expect(db.reconciliationSchedule.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
    // Durable jobs (P2-8.1) and their per-link results, for the same reason: a
    // queued job for an uninstalled shop must not survive the wipe, and the
    // link results name the shop's products.
    expect(db.syncJobLinkResult.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
    expect(db.syncJob.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
    // The inventory-sync mutex. Its only other reclaim is the steal inside
    // acquireSyncLock, which an uninstalled shop never reaches, so a row left
    // here outlives the install and holds L9 above zero forever.
    expect(db.syncLock.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
  });

  it("still deletes the pre-existing shop-owned rows", async () => {
    await teardownShop(SHOP, REDACT_TRIGGER);

    for (const model of [
      db.squareConnection,
      db.squareItem,
      db.squareVariation,
      db.squareLocation,
      db.productLink,
      db.variantLink,
      db.platformRule,
      db.shopSettings,
      db.session,
    ]) {
      expect(model.deleteMany).toHaveBeenCalledWith({ where: { shop: SHOP } });
    }
  });

  it("deletes the Sidekick staging rows — every generation, both sources", async () => {
    await teardownShop(SHOP, REDACT_TRIGGER);

    // SidekickStage holds the same SKUs, names and prices as the published
    // index. Its only reclaim paths are the per-build discardStage and an
    // orphan sweep that runs when the NEXT build for that shop+source starts —
    // which an uninstalled shop never reaches, so crash-orphaned rows would
    // outlive the install forever. privacy.tsx promises the SKU index is gone.
    expect(db.sidekickStage.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
  });

  it("deletes the gift-card transfer audit rows", async () => {
    await teardownShop(SHOP, REDACT_TRIGGER);

    // GiftCardTransfer holds the masked Shopify code, the encrypted Square card
    // number and the amounts moved. The retention sweep deliberately leaves it
    // alone (it is the idempotency anchor a resume reads), so teardown is its
    // only deleter — and app/lib/data-practices.ts promises the rows are gone
    // once the app is removed.
    expect(db.giftCardTransfer.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
  });

  it("retains OPEN customer data requests until their obligation is fulfilled", async () => {
    await teardownShop(SHOP, REDACT_TRIGGER);

    expect(db.complianceDataRequest.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, status: "FULFILLED" },
    });
  });

  // Square deliveries are stored under the MERCHANT id, never the shop domain,
  // so the shop-domain delete above cannot reach them — and since the retention
  // sweep stopped pruning WebhookInbox (its (provider, deliveryId) key is
  // anti-replay state), teardown is the only deleter left. A miss here keeps raw
  // Square payloads forever, against what RETAINED_SAFETY_RECORDS_DESCRIPTION
  // tells merchants ("deleted when you uninstall").
  describe("merchant-keyed Square inbox rows", () => {
    it("deletes them when this shop was the merchant's only install", async () => {
      db.squareConnection.findUnique.mockResolvedValue({
        merchantId: MERCHANT_ID,
      });
      db.squareConnection.findFirst.mockResolvedValue(null);

      await teardownShop(SHOP, REDACT_TRIGGER);

      // The probe excludes this shop's own row, so it holds whether or not the
      // connection delete has landed yet.
      expect(db.squareConnection.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { merchantId: MERCHANT_ID, shop: { not: SHOP } },
        }),
      );
      expect(db.webhookInbox.deleteMany).toHaveBeenCalledWith({
        where: { shopOrMerchantId: MERCHANT_ID },
      });
      // The shop-domain rows (Shopify deliveries) still go, exactly as before.
      expect(db.webhookInbox.deleteMany).toHaveBeenCalledWith({
        where: { shopOrMerchantId: SHOP },
      });
    });

    it("KEEPS them while another shop still holds a live connection to that merchant", async () => {
      // One Square merchant can be connected to several shops. While any of
      // those installs is live, these rows are its ACTIVE anti-replay state:
      // deleting them would let a redelivered Square event reprocess there.
      db.squareConnection.findUnique.mockResolvedValue({
        merchantId: MERCHANT_ID,
      });
      db.squareConnection.findFirst.mockResolvedValue({
        shop: "shop-b.myshopify.com",
      });

      await teardownShop(SHOP, REDACT_TRIGGER);

      expect(db.webhookInbox.deleteMany).not.toHaveBeenCalledWith({
        where: { shopOrMerchantId: MERCHANT_ID },
      });
      expect(db.webhookInbox.deleteMany).toHaveBeenCalledWith({
        where: { shopOrMerchantId: SHOP },
      });
    });

    it("issues no merchant delete for a shop that never connected Square", async () => {
      // No connection row means no merchant id to key on — and nothing to
      // probe for either.
      await teardownShop(SHOP, REDACT_TRIGGER);

      expect(db.squareConnection.findFirst).not.toHaveBeenCalled();
      expect(db.webhookInbox.deleteMany).toHaveBeenCalledTimes(1);
      expect(db.webhookInbox.deleteMany).toHaveBeenCalledWith({
        where: { shopOrMerchantId: SHOP },
      });
    });
  });

  it("scopes EVERY delete it issues to this one shop", async () => {
    // With a Square connection, so the merchant-keyed inbox delete is part of
    // the walk rather than skipped.
    db.squareConnection.findUnique.mockResolvedValue({
      merchantId: MERCHANT_ID,
    });

    await teardownShop(SHOP, REDACT_TRIGGER);

    // Walk the whole mock: no teardown delete may run unscoped, or one shop's
    // uninstall would wipe another tenant's rows. The two accepted tenant
    // identities are this shop's domain and — for the Square inbox rows only —
    // the merchant id this shop was connected to.
    for (const [name, model] of Object.entries(
      db as Record<string, { deleteMany?: { mock: { calls: unknown[][] } } }>,
    )) {
      const deleteMany = model?.deleteMany;
      if (!deleteMany?.mock) continue;
      for (const [args] of deleteMany.mock.calls) {
        const where = (args as { where?: Record<string, unknown> })?.where ?? {};
        expect(
          where.shop === SHOP ||
            where.shopOrMerchantId === SHOP ||
            where.shopOrMerchantId === MERCHANT_ID,
          `${name}.deleteMany ran unscoped: ${JSON.stringify(args)}`,
        ).toBe(true);
      }
    }
  });

  it("is idempotent — a second run is another set of no-op deletes", async () => {
    await teardownShop(SHOP, REDACT_TRIGGER);
    await expect(teardownShop(SHOP, REDACT_TRIGGER)).resolves.toEqual({
      tornDown: true,
    });
    expect(db.webhookInbox.deleteMany).toHaveBeenCalledTimes(2);
  });
});

describe("disconnectSquareData", () => {
  it("clears the durable Square-derived background state too", async () => {
    await disconnectSquareData(SHOP);

    // Both rows are seeded from SquareConnection and keyed by shop, so once
    // the connection is gone nothing else would ever remove them: the schedule
    // would sit in the due scan forever, re-arming a pointless catalog-refresh
    // trigger every interval for a shop with no Square merchant.
    expect(db.squareRefreshTrigger.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
    expect(db.reconciliationSchedule.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
    expect(db.squareConnection.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
  });

  it("clears the cached Sidekick catalog counts along with the Square index", async () => {
    await disconnectSquareData(SHOP);

    // The counts were computed against the Square catalog this disconnect just
    // deleted. freshness() treats squareConnected !== true as satisfying its
    // Square half, so leaving them behind lets getSidekickCatalogOverview serve
    // the gone connection's numbers as status "ok" for a full SHOPIFY_FRESH_MS.
    const call = db.sidekickReadState.updateMany.mock.calls.at(-1)?.[0];
    expect(call?.where).toEqual({ shop: SHOP });
    expect(call?.data).toMatchObject({
      squareConnected: false,
      squareComplete: false,
      squareDataAt: null,
      squareVerifiedAt: null,
      catalogCountsDataAt: null,
    });
    // Identity, not toEqual: Prisma.DbNull is a class instance with no
    // enumerable properties, so toEqual({}) against it passes vacuously.
    expect(call?.data.catalogCounts).toBe(Prisma.DbNull);
  });

  it("drops the Square staging rows too", async () => {
    await disconnectSquareData(SHOP);

    // Source-scoped exactly like the sidekickSkuEntry delete beside it: the
    // Shopify half of the read model survives a disconnect.
    expect(db.sidekickStage.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, source: "SQUARE" },
    });
  });

  it("still keeps what a disconnect must keep — the merchant is using the app", async () => {
    await disconnectSquareData(SHOP);

    // Disconnect ≠ uninstall: sessions, rules, count history and the Shopify
    // webhook inbox all survive.
    expect(db.session.deleteMany).not.toHaveBeenCalled();
    expect(db.platformRule.deleteMany).not.toHaveBeenCalled();
    expect(db.catalogCountsDay.deleteMany).not.toHaveBeenCalled();
    expect(db.webhookInbox.deleteMany).not.toHaveBeenCalled();
    // Gift-card transfers too: they are financial audit records keyed to the
    // shop, not cached Square data, so a reconnect must still find the history
    // of every transfer the merchant ran.
    expect(db.giftCardTransfer.deleteMany).not.toHaveBeenCalled();
  });
});

describe("wipeSquareCache", () => {
  it("keeps the reconciliation schedule — the shop is still connected", async () => {
    // Reconnecting as a DIFFERENT Square merchant drops the previous merchant's
    // cache, but the shop stays connected, so its periodic safety net must not
    // be torn down with it.
    await wipeSquareCache(SHOP);

    expect(db.reconciliationSchedule.deleteMany).not.toHaveBeenCalled();
    expect(db.squareRefreshTrigger.deleteMany).not.toHaveBeenCalled();
    expect(db.squareConnection.deleteMany).not.toHaveBeenCalled();
  });

  it("clears the previous merchant's catalog counts", async () => {
    // The worst case for finding 17: the shop stays CONNECTED across this wipe,
    // so nothing else would ever clear the counts, and getSidekickCatalogOverview
    // would report the previous merchant's totals (square_only included) to the
    // new one as status "ok" until catalogCountsDataAt ages out.
    await wipeSquareCache(SHOP);

    const call = db.sidekickReadState.updateMany.mock.calls.at(-1)?.[0];
    expect(call?.where).toEqual({ shop: SHOP });
    expect(call?.data).toMatchObject({ catalogCountsDataAt: null });
    expect(call?.data.catalogCounts).toBe(Prisma.DbNull);
  });

  it("re-stamps the connection generation — this is a new merchant", async () => {
    // persistTokens UPDATES this row rather than recreating it, so createdAt
    // still points at the previous merchant. Without a fresh connectedAt the
    // webhook-inbox worker would keep treating queued deliveries for the new
    // merchant as if this shop had been connected to it all along.
    await wipeSquareCache(SHOP);

    const call = db.squareConnection.updateMany.mock.calls.at(-1)?.[0];
    expect(call?.where).toEqual({ shop: SHOP });
    expect(call?.data.catalogSyncedAt).toBeNull();
    expect(call?.data.connectedAt).toBeInstanceOf(Date);
  });
});
