import { describe, expect, it, vi } from "vitest";

import {
  ShopifyInventoryScopeError,
  fetchShopifyLocations,
} from "../app/.server/shopify/locations";

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });
}

function locationsBody(
  nodes: Array<{
    id: string;
    name: string;
    isActive: boolean;
    fulfillsOnlineOrders: boolean;
  }>,
) {
  return { data: { locations: { nodes } } };
}

describe("fetchShopifyLocations", () => {
  it("filters out inactive locations and sorts fulfilling-online first, then by name", async () => {
    const admin = {
      graphql: vi.fn(async () =>
        response(
          locationsBody([
            {
              id: "gid://shopify/Location/1",
              name: "Warehouse",
              isActive: true,
              fulfillsOnlineOrders: false,
            },
            {
              id: "gid://shopify/Location/2",
              name: "Closed Pop-up",
              isActive: false,
              fulfillsOnlineOrders: true,
            },
            {
              id: "gid://shopify/Location/3",
              name: "Downtown Store",
              isActive: true,
              fulfillsOnlineOrders: true,
            },
            {
              id: "gid://shopify/Location/4",
              name: "Airport Kiosk",
              isActive: true,
              fulfillsOnlineOrders: true,
            },
          ]),
        ),
      ),
    };

    const locations = await fetchShopifyLocations(admin);

    expect(locations.map((location) => location.id)).toEqual([
      "gid://shopify/Location/4", // Airport Kiosk: fulfills online, "A" < "D"
      "gid://shopify/Location/3", // Downtown Store: fulfills online
      "gid://shopify/Location/1", // Warehouse: doesn't fulfill online
    ]);
  });

  it("returns an empty list when Shopify has no locations", async () => {
    const admin = {
      graphql: vi.fn(async () => response(locationsBody([]))),
    };

    await expect(fetchShopifyLocations(admin)).resolves.toEqual([]);
  });

  it("throws ShopifyInventoryScopeError when Shopify denies access", async () => {
    const admin = {
      graphql: vi.fn(async () =>
        response({
          data: null,
          errors: [
            {
              message: "Access denied for locations field.",
              extensions: { code: "ACCESS_DENIED" },
            },
          ],
        }),
      ),
    };

    await expect(fetchShopifyLocations(admin)).rejects.toBeInstanceOf(
      ShopifyInventoryScopeError,
    );
  });

  it("reschedules a top-level THROTTLED over an HTTP 200 and resends", async () => {
    // Settings is a request-bound read on the INTERACTIVE budget: the shared
    // policy (to-do.md P2-9.3) absorbs the throttle inside the request rather
    // than showing the merchant a location list that failed to load, and the
    // budget's own invariants stop it sitting through a worker-length backoff.
    vi.useFakeTimers();
    try {
      const graphql = vi
        .fn()
        .mockResolvedValueOnce(
          response({
            errors: [
              { message: "Throttled", extensions: { code: "THROTTLED" } },
            ],
          }),
        )
        .mockResolvedValueOnce(
          response(
            locationsBody([
              {
                id: "gid://shopify/Location/1",
                name: "Warehouse",
                isActive: true,
                fulfillsOnlineOrders: true,
              },
            ]),
          ),
        );

      const promise = fetchShopifyLocations({ graphql });
      // INTERACTIVE backoff is sub-second; advancing past its ceiling drains it.
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(promise).resolves.toEqual([
        {
          id: "gid://shopify/Location/1",
          name: "Warehouse",
          isActive: true,
          fulfillsOnlineOrders: true,
        },
      ]);
      expect(graphql).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws a plain error for any other GraphQL failure", async () => {
    const admin = {
      graphql: vi.fn(async () =>
        response({
          data: null,
          errors: [{ message: "Something else went wrong" }],
        }),
      ),
    };

    await expect(fetchShopifyLocations(admin)).rejects.toThrow(
      /Something else went wrong/,
    );
  });
});
