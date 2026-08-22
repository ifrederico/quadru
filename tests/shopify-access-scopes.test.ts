import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  CANONICAL_DEVELOPMENT_SHOPIFY_SCOPES,
  CANONICAL_SHOPIFY_SCOPES,
  DEVELOPMENT_SHOPIFY_SCOPES,
  REQUIRED_SHOPIFY_SCOPES,
  SHOPIFY_ALL_ORDERS_SCOPES,
  SHOPIFY_GIFT_CARD_SCOPES,
  SHOPIFY_GIFT_CARD_SCOPES_RELEASED,
  SHOPIFY_INVENTORY_SCOPES,
  SHOPIFY_INVENTORY_WRITE_SCOPES,
  SHOPIFY_ORDERS_READ_SCOPES,
  fetchGrantedShopifyScopes,
  getShopifyGrantedScopes,
  hasShopifyScopes,
  invalidateShopifyScopes,
  missingShopifyScopes,
  shopifyReauthorizeUrl,
  warnOnShopifyScopeDrift,
} from "../app/.server/shopify/access-scopes";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

function graphqlResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function adminReturning(handles: string[]) {
  const queries: string[] = [];
  const graphql = vi.fn(async (query: string) => {
    queries.push(query);
    return graphqlResponse({
      data: {
        currentAppInstallation: {
          accessScopes: handles.map((handle) => ({ handle })),
        },
      },
    });
  });
  return { admin: { graphql }, graphql, queries };
}

beforeEach(() => {
  invalidateShopifyScopes(SHOP);
});

describe("hasShopifyScopes — the Shopify grant parser", () => {
  it("splits on commas, not whitespace", () => {
    // Reusing the Square splitter (whitespace) on a Shopify string yields ONE
    // bogus scope that matches nothing, so the check would always fail.
    expect(
      hasShopifyScopes("read_products,write_inventory", ["write_inventory"]),
    ).toBe(true);
    expect(
      hasShopifyScopes("read_products write_inventory", ["write_inventory"]),
    ).toBe(false);
  });

  it("accepts the array form Shopify's accessScopes query returns", () => {
    expect(
      hasShopifyScopes(
        ["read_locations", "write_inventory"],
        ["write_inventory"],
      ),
    ).toBe(true);
  });

  it("tolerates padding around handles", () => {
    expect(
      hasShopifyScopes(" read_products , write_inventory ", [
        "read_products",
        "write_inventory",
      ]),
    ).toBe(true);
  });

  it("treats write_x as satisfying read_x, the way Shopify does", () => {
    expect(hasShopifyScopes("write_inventory", ["read_inventory"])).toBe(true);
    // But never the other way round: a read grant is not a write grant.
    expect(hasShopifyScopes("read_inventory", ["write_inventory"])).toBe(false);
  });

  it("fails closed on an unknown grant", () => {
    for (const granted of [null, undefined, "", "   ", [] as string[]]) {
      expect(hasShopifyScopes(granted, ["write_inventory"])).toBe(false);
    }
  });

  it("names what is missing, in canonical order", () => {
    expect(missingShopifyScopes("read_products,read_inventory")).toEqual([
      "write_products",
      "write_inventory",
      "read_locations",
      "read_orders",
      "read_all_orders",
      "read_gift_cards",
      "write_gift_cards",
      "write_gift_card_transactions",
    ]);
    expect(missingShopifyScopes(CANONICAL_SHOPIFY_SCOPES)).toEqual([]);
  });

  it("keeps the inventory and orders scope sets inside the requested set", () => {
    // A scope the app enforces but never asks for would be unsatisfiable.
    // The Analytics ingest gates on both order scopes.
    // The released app must request each required scope.
    for (const scope of [
      ...SHOPIFY_INVENTORY_SCOPES,
      ...SHOPIFY_INVENTORY_WRITE_SCOPES,
      ...SHOPIFY_ORDERS_READ_SCOPES,
      ...SHOPIFY_ALL_ORDERS_SCOPES,
    ]) {
      expect(REQUIRED_SHOPIFY_SCOPES).toContain(scope);
    }
  });

  it("gates order READINESS on read_orders alone", () => {
    // read_all_orders is a DEPTH question (60 days vs the full window), not
    // a readiness one: the Quadru Dev app never holds it and must still
    // ingest its 60 days.
    expect([...SHOPIFY_ORDERS_READ_SCOPES]).toEqual(["read_orders"]);
    expect([...SHOPIFY_ALL_ORDERS_SCOPES]).toEqual(["read_all_orders"]);
  });
});

describe("gift-card scopes — released", () => {
  it("names every handle the two transfer directions need", () => {
    expect([...SHOPIFY_GIFT_CARD_SCOPES]).toEqual([
      "read_gift_cards",
      "write_gift_cards",
      "write_gift_card_transactions",
    ]);
  });

  it("keeps each handle in the required set", () => {
    for (const scope of SHOPIFY_GIFT_CARD_SCOPES) {
      expect(REQUIRED_SHOPIFY_SCOPES as readonly string[]).toContain(scope);
    }
    expect(SHOPIFY_GIFT_CARD_SCOPES_RELEASED).toBe(true);
  });
});

describe("development scopes", () => {
  it("omits only the per-app read_all_orders approval", () => {
    expect(DEVELOPMENT_SHOPIFY_SCOPES).toEqual(
      REQUIRED_SHOPIFY_SCOPES.filter((scope) => scope !== "read_all_orders"),
    );
    expect(CANONICAL_DEVELOPMENT_SHOPIFY_SCOPES).not.toContain(
      "read_all_orders",
    );
  });
});

describe("fetchGrantedShopifyScopes", () => {
  it("returns the installation's handles", async () => {
    const { admin, graphql, queries } = adminReturning([
      "read_products",
      "write_inventory",
    ]);

    await expect(fetchGrantedShopifyScopes(admin)).resolves.toEqual([
      "read_products",
      "write_inventory",
    ]);
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(queries[0]).toContain("currentAppInstallation");
  });

  it("throws on a top-level GraphQL error instead of reporting an empty grant", async () => {
    // "We couldn't ask" must never be mistaken for "you granted nothing":
    // the caller decides what to do with an unanswerable question.
    const admin = {
      graphql: vi.fn(async () =>
        graphqlResponse({ errors: [{ message: "Internal error" }] }),
      ),
    };

    await expect(fetchGrantedShopifyScopes(admin)).rejects.toThrow(
      /access scope lookup failed/i,
    );
  });
});

describe("getShopifyGrantedScopes — cache and sources", () => {
  it("reads a complete, recently confirmed grant without touching Shopify", async () => {
    db.shopSettings.findUnique.mockResolvedValue({
      shopifyGrantedScopes: CANONICAL_SHOPIFY_SCOPES,
      shopifyScopesCheckedAt: new Date(),
    });
    const { admin, graphql } = adminReturning(["read_products"]);

    await expect(getShopifyGrantedScopes(SHOP, admin)).resolves.toEqual([
      ...REQUIRED_SHOPIFY_SCOPES,
    ]);
    expect(graphql).not.toHaveBeenCalled();
  });

  it("serves later reads from the cache, without a second database read", async () => {
    db.shopSettings.findUnique.mockResolvedValue({
      shopifyGrantedScopes: "write_inventory",
    });

    await getShopifyGrantedScopes(SHOP);
    await getShopifyGrantedScopes(SHOP);

    expect(db.shopSettings.findUnique).toHaveBeenCalledTimes(1);
  });

  it("re-reads after invalidation, so a scopes_update takes effect immediately", async () => {
    db.shopSettings.findUnique.mockResolvedValue({
      shopifyGrantedScopes: "write_inventory",
    });

    await getShopifyGrantedScopes(SHOP);
    invalidateShopifyScopes(SHOP);
    await getShopifyGrantedScopes(SHOP);

    expect(db.shopSettings.findUnique).toHaveBeenCalledTimes(2);
  });

  it("fetches and PERSISTS when nothing is recorded and an admin client is available", async () => {
    db.shopSettings.findUnique.mockResolvedValue({
      shopifyGrantedScopes: null,
    });
    const { admin, graphql } = adminReturning([
      "read_products",
      "write_inventory",
    ]);

    await expect(getShopifyGrantedScopes(SHOP, admin)).resolves.toEqual([
      "read_products",
      "write_inventory",
    ]);
    expect(graphql).toHaveBeenCalledTimes(1);
    // Persisted so the webhook hot path, which has no admin client, can read
    // a column instead of calling Shopify.
    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shop: SHOP },
        update: expect.objectContaining({
          shopifyGrantedScopes: "read_products,write_inventory",
        }),
      }),
    );
  });

  it("re-verifies a persisted grant that has not been confirmed in a long time", async () => {
    // The persisted copy is refreshed at afterAuth and by app/scopes_update.
    // A shop whose scopes_update delivery was missed (or that installed before
    // the scope release) carries a column nobody ever re-reads, which is the
    // exact staleness that disqualified Session.scope as the authority. The
    // timestamp is what bounds it, so it has to be READ somewhere.
    db.shopSettings.findUnique.mockResolvedValue({
      shopifyGrantedScopes: CANONICAL_SHOPIFY_SCOPES,
      shopifyScopesCheckedAt: new Date(Date.now() - 30 * 60 * 60 * 1000),
    });
    const { admin, graphql } = adminReturning(["read_products"]);

    await expect(getShopifyGrantedScopes(SHOP, admin)).resolves.toEqual([
      "read_products",
    ]);
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          shopifyGrantedScopes: "read_products",
        }),
      }),
    );
  });

  it("re-verifies a grant that is SHORT of the released set, however recently it was confirmed", async () => {
    // This merchant is mid-approval: they are looking at the reauthorize
    // banner. The moment they approve, the only thing between them and a
    // working toggle is this re-read. Waiting out a TTL would make the
    // approval look like it did nothing.
    db.shopSettings.findUnique.mockResolvedValue({
      shopifyGrantedScopes: "read_products,write_products,read_locations",
      shopifyScopesCheckedAt: new Date(),
    });
    const { admin, graphql } = adminReturning([...REQUIRED_SHOPIFY_SCOPES]);

    await expect(getShopifyGrantedScopes(SHOP, admin)).resolves.toEqual([
      ...REQUIRED_SHOPIFY_SCOPES,
    ]);
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it("never re-verifies without an admin client, so the hot path stays a column read", async () => {
    // A stale, short grant on the webhook/job path: still no provider round
    // trip, because a sync write must not depend on Shopify being reachable.
    db.shopSettings.findUnique.mockResolvedValue({
      shopifyGrantedScopes: "read_products",
      shopifyScopesCheckedAt: new Date(0),
    });

    await expect(getShopifyGrantedScopes(SHOP)).resolves.toEqual([
      "read_products",
    ]);
    expect(db.shopSettings.upsert).not.toHaveBeenCalled();
  });

  it("keeps the persisted grant when the re-verification itself fails", async () => {
    // "We couldn't re-ask" must not be worse than "we never asked": the
    // persisted answer is still one Shopify gave us, and a short grant stays
    // short, so every fail-closed gate downstream still refuses.
    db.shopSettings.findUnique.mockResolvedValue({
      shopifyGrantedScopes: CANONICAL_SHOPIFY_SCOPES,
      shopifyScopesCheckedAt: new Date(0),
    });
    const admin = {
      graphql: vi.fn(async () =>
        graphqlResponse({ errors: [{ message: "Internal error" }] }),
      ),
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(getShopifyGrantedScopes(SHOP, admin)).resolves.toEqual([
      ...REQUIRED_SHOPIFY_SCOPES,
    ]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("returns nothing for an unrecorded grant with no admin client — unknown is not granted", async () => {
    db.shopSettings.findUnique.mockResolvedValue({
      shopifyGrantedScopes: null,
    });

    await expect(getShopifyGrantedScopes(SHOP)).resolves.toEqual([]);
    expect(
      hasShopifyScopes(
        await getShopifyGrantedScopes(SHOP),
        SHOPIFY_INVENTORY_WRITE_SCOPES,
      ),
    ).toBe(false);
  });
});

describe("scope configuration drift", () => {
  it("warns when SCOPES disagrees with the canonical list", () => {
    const warn = vi.fn();

    expect(
      warnOnShopifyScopeDrift(
        { SCOPES: "read_products,read_publications" } as NodeJS.ProcessEnv,
        warn,
      ),
    ).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(CANONICAL_SHOPIFY_SCOPES);
  });

  it("stays quiet when SCOPES matches, or is unset for a deployment that relies on the release", () => {
    const warn = vi.fn();

    expect(
      warnOnShopifyScopeDrift(
        { SCOPES: CANONICAL_SHOPIFY_SCOPES } as NodeJS.ProcessEnv,
        warn,
      ),
    ).toBe(false);
    expect(warnOnShopifyScopeDrift({} as NodeJS.ProcessEnv, warn)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("accepts the approved development subset outside production", () => {
    const warn = vi.fn();

    expect(
      warnOnShopifyScopeDrift(
        {
          NODE_ENV: "development",
          SCOPES: CANONICAL_DEVELOPMENT_SHOPIFY_SCOPES,
        } as NodeJS.ProcessEnv,
        warn,
      ),
    ).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("rejects the development subset in production", () => {
    const warn = vi.fn();

    expect(
      warnOnShopifyScopeDrift(
        {
          NODE_ENV: "production",
          SCOPES: CANONICAL_DEVELOPMENT_SHOPIFY_SCOPES,
        } as NodeJS.ProcessEnv,
        warn,
      ),
    ).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("shopifyReauthorizeUrl", () => {
  it("points at the admin's embedded app path, by handle", () => {
    // /apps/<handle>, never /apps/<api key> — the API key 404s to a blank
    // page, which is the bug the billing returnUrl already hit once.
    expect(shopifyReauthorizeUrl(SHOP)).toBe(
      "https://admin.shopify.com/store/shop-a/apps/quadru",
    );
  });
});
