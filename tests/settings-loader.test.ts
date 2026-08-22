// -----------------------------------------------------------------------
// The Settings LOADER is the merchant-facing half of the scope verification
// (to-do.md P1-3.3): it decides whether the "Approve updated permissions"
// banner shows and whether the inventory toggle may unlock at all.
//
// The case that matters is the one the old reactive probe could never see. A
// shop granted read_locations and read_inventory but NOT write_inventory
// answers a locations query perfectly happily. fetchShopifyLocations here
// SUCCEEDS, exactly as it does in production for that shop, and the page used
// to unlock the toggle on the strength of that. Reading a scope you don't have
// and writing a scope you don't have fail at different call sites, so only a
// positive read of the grant can tell those two shops apart.
//
// tests/settings-action.test.ts covers the server-side gates the same grant
// drives; this file covers what the merchant is shown.
// -----------------------------------------------------------------------
import type { LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const SHOP = "shop-a.myshopify.com";

const { adminGraphqlMock, fetchShopifyLocationsMock } = vi.hoisted(() => ({
  adminGraphqlMock: vi.fn(),
  fetchShopifyLocationsMock: vi.fn(),
}));

vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: vi.fn(async () => ({
      admin: { graphql: adminGraphqlMock },
      session: { shop: SHOP },
    })),
  },
}));

// Only fetchShopifyLocations is driven here; the error class has to keep its
// identity because the loader branches on `instanceof`.
vi.mock("../app/.server/shopify/locations", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/shopify/locations")>();
  return { ...actual, fetchShopifyLocations: fetchShopifyLocationsMock };
});

// Same reasoning as tests/settings-action.test.ts: the route imports the sync
// engine for the preview/confirm path, and none of it belongs in a loader test.
vi.mock("../app/.server/shopify/inventory-sync", () => ({
  invalidateSyncConfig: vi.fn(),
  reconcileInventory: vi.fn(),
  previewReconciliation: vi.fn(async () => null),
  consumePreviewToken: vi.fn(() => null),
  fetchShopifyAvailableAtLocation: vi.fn(async () => new Map()),
}));

vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: vi.fn() }));

import prisma from "../app/db.server";
import { invalidateShopifyScopes } from "../app/.server/shopify/access-scopes";
import { loader } from "../app/routes/app.settings";

const db = prisma as unknown as PrismaMock;

const SHOPIFY_SCOPES_WITHOUT_WRITE =
  "read_products,write_products,read_inventory,read_locations";
const SHOPIFY_GRANTED_SCOPES =
  "read_products,write_products,read_inventory,write_inventory,read_locations";

function settingsRow(overrides: Record<string, unknown> = {}) {
  return {
    autoRefreshEnabled: true,
    autoLinkEnabled: true,
    squareSyncLocationId: "LOC1",
    shopifyLocationGid: "gid://shopify/Location/1",
    inventorySyncEnabled: false,
    inventoryAuthority: "SQUARE",
    baselineConfirmedAt: null,
    shopifyGrantedScopes: SHOPIFY_GRANTED_SCOPES,
    // Confirmed just now, so the grant is served from the column and the
    // re-verification path is out of the picture unless a test wants it.
    shopifyScopesCheckedAt: new Date(),
    ...overrides,
  };
}

function get(): LoaderFunctionArgs {
  return {
    request: new Request("https://example-app.myshopify.io/app/settings"),
    params: {},
    context: {},
  } as LoaderFunctionArgs;
}

/** What Shopify answers when asked for the installation's own grant. */
function accessScopesResponse(handles: string[]): Response {
  return new Response(
    JSON.stringify({
      data: {
        currentAppInstallation: {
          accessScopes: handles.map((handle) => ({ handle })),
        },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

beforeEach(() => {
  invalidateShopifyScopes(SHOP);
  db.squareConnection.findUnique.mockResolvedValue({
    scopes:
      "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ",
  });
  db.shopSettings.findUnique.mockResolvedValue(settingsRow());
  // The locations probe SUCCEEDS in every test here. That is the whole point:
  // it is the state the old check read as "scopes fine".
  fetchShopifyLocationsMock.mockResolvedValue([
    { id: "gid://shopify/Location/1", name: "Warehouse" },
  ]);
  adminGraphqlMock.mockResolvedValue(
    accessScopesResponse(SHOPIFY_GRANTED_SCOPES.split(",")),
  );
});

describe("app.settings loader: Shopify scope verification (P1-3.3)", () => {
  it("reports missing scopes for a shop whose grant has no write_inventory, though locations load fine", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({ shopifyGrantedScopes: SHOPIFY_SCOPES_WITHOUT_WRITE }),
    );
    // The shop has not approved the new permissions yet, so the live grant
    // agrees with the persisted one.
    adminGraphqlMock.mockResolvedValue(
      accessScopesResponse(SHOPIFY_SCOPES_WITHOUT_WRITE.split(",")),
    );

    const data = await loader(get());

    // The locations query answered normally, so the reactive probe is blind.
    expect(fetchShopifyLocationsMock).toHaveBeenCalled();
    expect(data.shopifyLocations).toHaveLength(1);
    expect(data.shopifyScopesMissing).toBe(true);
    expect(data.shopifyScopesUnavailable).toBe(false);
    // And a real destination, not an instruction: managed installation shows
    // the permission request when the app is opened FROM the admin.
    expect(data.reauthorizeUrl).toBe(
      "https://admin.shopify.com/store/shop-a/apps/quadru",
    );
  });

  it("clears the banner once the grant carries the whole inventory scope set", async () => {
    const data = await loader(get());

    expect(data.shopifyScopesMissing).toBe(false);
    expect(data.shopifyScopesUnavailable).toBe(false);
  });

  it("re-asks Shopify for a shop whose grant was recorded before the scope release", async () => {
    // The merchant approved in the admin; the app finds out here, because the
    // Settings page is the surface that holds an admin client. Without this
    // the persisted column would keep the banner up until a scopes_update
    // delivery that may never come.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        shopifyGrantedScopes: SHOPIFY_SCOPES_WITHOUT_WRITE,
        shopifyScopesCheckedAt: new Date("2026-01-01T00:00:00.000Z"),
      }),
    );

    const data = await loader(get());

    expect(adminGraphqlMock).toHaveBeenCalled();
    expect(data.shopifyScopesMissing).toBe(false);
    // Persisted, so the webhook hot path sees the new grant too.
    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          shopifyGrantedScopes: SHOPIFY_GRANTED_SCOPES,
        }),
      }),
    );
  });

  it("says 'couldn't check' rather than 'you didn't grant it' when the grant is unreadable", async () => {
    // Telling a fully authorized merchant to reauthorize because Shopify was
    // briefly unreachable is its own bug. Nothing recorded and nothing
    // answerable: enabling waits, no accusation.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({ shopifyGrantedScopes: null, shopifyScopesCheckedAt: null }),
    );
    adminGraphqlMock.mockResolvedValue(
      new Response(JSON.stringify({ errors: [{ message: "Internal error" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const data = await loader(get());

    expect(data.shopifyScopesUnavailable).toBe(true);
    expect(data.shopifyScopesMissing).toBe(false);
    error.mockRestore();
  });
});
