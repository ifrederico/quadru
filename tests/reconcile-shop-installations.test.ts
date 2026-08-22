import { describe, expect, it } from "vitest";

import {
  latestLiveInstallations,
  nextEventsCursor,
} from "../scripts/reconcile-shop-installations.mjs";

function event(
  shop: string,
  type: string,
  occurredAt: string,
  name = shop,
) {
  return {
    type,
    occurredAt,
    shop: { myshopifyDomain: shop, name },
  };
}

describe("latestLiveInstallations", () => {
  it("keeps a shop whose latest relationship event is live", () => {
    const result = latestLiveInstallations([
      event(
        "SHOP-A.myshopify.com",
        "RELATIONSHIP_INSTALLED",
        "2026-07-01T00:00:00Z",
      ),
      event(
        "shop-a.myshopify.com",
        "RELATIONSHIP_REACTIVATED",
        "2026-07-03T00:00:00Z",
        "Shop A",
      ),
      event(
        "shop-a.myshopify.com",
        "RELATIONSHIP_UNINSTALLED",
        "2026-07-02T00:00:00Z",
      ),
    ]);

    expect(result).toEqual([
      {
        shop: "shop-a.myshopify.com",
        name: "Shop A",
        installedAt: new Date("2026-07-03T00:00:00Z"),
        eventType: "RELATIONSHIP_REACTIVATED",
      },
    ]);
  });

  it("excludes a shop whose latest relationship event is inactive", () => {
    expect(
      latestLiveInstallations([
        event(
          "gone.myshopify.com",
          "RELATIONSHIP_INSTALLED",
          "2026-07-01T00:00:00Z",
        ),
        event(
          "gone.myshopify.com",
          "RELATIONSHIP_UNINSTALLED",
          "2026-07-04T00:00:00Z",
        ),
      ]),
    ).toEqual([]);
  });

  it("sorts the live baseline by normalized shop domain", () => {
    const result = latestLiveInstallations([
      event(
        "z-shop.myshopify.com",
        "RELATIONSHIP_INSTALLED",
        "2026-07-01T00:00:00Z",
      ),
      event(
        "a-shop.myshopify.com",
        "RELATIONSHIP_INSTALLED",
        "2026-07-01T00:00:00Z",
      ),
    ]);

    expect(result.map((entry) => entry.shop)).toEqual([
      "a-shop.myshopify.com",
      "z-shop.myshopify.com",
    ]);
  });
});

describe("nextEventsCursor", () => {
  it("uses the final edge cursor when another page exists", () => {
    expect(
      nextEventsCursor({
        pageInfo: { hasNextPage: true },
        edges: [{ cursor: "first" }, { cursor: "second" }],
      }),
    ).toBe("second");
  });

  it("returns null on the final page", () => {
    expect(
      nextEventsCursor({
        pageInfo: { hasNextPage: false },
        edges: [{ cursor: "last" }],
      }),
    ).toBeNull();
  });

  it("fails if Shopify says another page exists without a cursor", () => {
    expect(() =>
      nextEventsCursor({ pageInfo: { hasNextPage: true }, edges: [] }),
    ).toThrow("without a cursor");
  });
});
