// What the Catalog page's SERVER-RENDERED markup has to look like. Everything
// pinned here was a line in the embedded app's production console, and every
// one of them is invisible in review:
//
//  1. the page's modal set does not grow with the number of rows. It used to:
//     every product with no Square counterpart carried its own hidden export
//     modal, and Polaris re-runs its accessibility checks on every render of
//     every modal, so a full page logged the same warnings a hundred times
//     over and carried a hundred sets of dead modal nodes;
//  2. every modal carries an accessibilityLabel — Polaris warns on EVERY
//     render of a modal without one ("accessibilityLabel is recommended when
//     scroll-box is provided", the only site of that string in polaris.js),
//     so a missing label is a per-render console line, not a one-off;
//  3. the stale-snapshot banner's relative time server-renders real text
//     through the shared RelativeTime component, whose hydration-mismatch
//     suppression must stay INSIDE React rather than leaking into the markup
//     as an attribute. The component's own clock behavior is pinned by
//     tests/relative-time.test.ts; this file asserts only the markup shape.
//
// The page renders through renderToStaticMarkup: effects never run, so this
// asserts exactly the server-rendered structure, which is where all three
// problems came from.

import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: vi.fn() },
}));
vi.mock("@shopify/app-bridge-react", () => ({
  useAppBridge: () => ({ toast: { show: vi.fn() } }),
}));
vi.mock("@shopify/shopify-app-react-router/server", () => ({
  boundary: { error: vi.fn(), headers: vi.fn() },
}));

// The route's client hooks, stubbed at the module boundary: the component is
// rendered directly rather than through a router, and none of the loader,
// navigation, or fetcher state matters to the question being asked.
const { loaderData } = vi.hoisted(() => ({
  loaderData: { current: null as unknown },
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useLoaderData: () => loaderData.current,
    useSearchParams: () => [new URLSearchParams(), vi.fn()],
    useNavigation: () => ({ state: "idle", location: null }),
    useFetcher: () => ({
      state: "idle",
      data: undefined,
      submit: vi.fn(),
      reset: vi.fn(),
      Form: ({ children }: { children?: ReactNode }) =>
        createElement("form", null, children),
    }),
    useRouteError: () => null,
  };
});

import CompareCatalogs from "../app/routes/app.catalog";

/** A Shopify row with no Square counterpart: the one shape that offers the
 *  export action, and therefore the shape that used to bring a modal with it. */
function exportableRow(index: number) {
  return {
    kind: "shopify" as const,
    id: `gid://shopify/Product/${index}`,
    legacyResourceId: String(index),
    title: `Product ${index}`,
    status: "ACTIVE",
    totalInventory: 4,
    imageUrl: null,
    imageAlt: null,
    variantsCount: 1,
    priceLabel: "$10.00",
    variants: [
      {
        variantId: `gid://shopify/ProductVariant/${index}`,
        title: "Default Title",
        sku: `SKU-${index}`,
        inventoryQuantity: 4,
        priceCents: 1000,
      },
    ],
    match: {
      kind: "unmatched" as const,
      linked: false,
      matchCount: 0,
      drift: [],
      ruleViolation: null,
      square: null,
    },
  };
}

interface CatalogSnapshot {
  building: boolean;
  stale: boolean;
  rebuildFailed: boolean;
  snapshotAt: string | null;
}

const IDLE_SNAPSHOT: CatalogSnapshot = {
  building: false,
  stale: false,
  rebuildFailed: false,
  snapshotAt: null,
};

function renderCatalog(
  rowCount: number,
  overrides: {
    catalogSnapshot?: CatalogSnapshot;
  } = {},
): string {
  loaderData.current = {
    accessDenied: false,
    params: {
      q: null,
      status: null,
      after: null,
      before: null,
      view: "all",
      page: 0,
      sort: "name",
      dir: "asc",
      hideArchived: false,
    },
    adminProductsUrl: "https://admin.shopify.com/store/demo/products",
    automaticLinksCreated: 0,
    brokenLinks: [],
    syncPairLinked: false,
    stats: {
      sweepPartial: false,
      locationScoped: false,
      inventoryDrift: 0,
    },
    metrics: [],
    canWriteCatalog: true,
    shopCurrency: "USD",
    rows: Array.from({ length: rowCount }, (_unused, index) =>
      exportableRow(index + 1),
    ),
    pagination: {
      hasNextPage: false,
      hasPreviousPage: false,
      startCursor: null,
      endCursor: null,
    },
    skuProductTypes: [],
    catalogSnapshot: overrides.catalogSnapshot ?? IDLE_SNAPSHOT,
  };

  return renderToStaticMarkup(createElement(CompareCatalogs));
}

function modalTags(markup: string): string[] {
  return markup.match(/<s-modal\b[^>]*>/g) ?? [];
}

describe("Catalog modals", () => {
  it("renders the same modals whether the page holds one row or many", () => {
    const oneRow = modalTags(renderCatalog(1));
    const manyRows = modalTags(renderCatalog(40));

    // Not "some small number": the page's modal set must be identical, which
    // is only true when no modal belongs to a row.
    expect(manyRows).toEqual(oneRow);
    expect(oneRow.length).toBeGreaterThan(0);
  });

  it("gives every modal an accessibilityLabel", () => {
    const unlabelled = modalTags(renderCatalog(3)).filter(
      (tag) => !/accessibilityLabel="/i.test(tag),
    );

    expect(unlabelled).toEqual([]);
  });

  it("points every row's export button at the one shared modal", () => {
    const markup = renderCatalog(5);
    const openers = (
      markup.match(
        /<s-button\b[^>]*commandFor="catalog-square-export-modal"[^>]*>/g,
      ) ?? []
    ).filter((tag) => tag.includes('command="--show"'));

    // Five rows, five buttons, one modal element for all of them.
    expect(openers).toHaveLength(5);
    expect(markup.match(/id="catalog-square-export-modal"/g)).toHaveLength(1);
  });
});

describe("Catalog stale-snapshot banner", () => {
  it("renders real relative text on the server, with no leaked suppression attribute", () => {
    // The banner now uses the shared RelativeTime component (PR #77), which
    // renders the server's own answer as first-paint text and lets the
    // browser's clock take over on mount — the mount recompute and its
    // advancing cadence are pinned by tests/relative-time.test.ts, so what
    // this markup render can assert is that the years-old snapshot yields a
    // real relative phrase rather than nothing.
    const markup = renderCatalog(1, {
      catalogSnapshot: {
        building: false,
        stale: true,
        rebuildFailed: false,
        snapshotAt: "2020-01-01T10:00:00.000Z",
      },
    });

    expect(markup).toMatch(/days ago/);
    // React consumes suppressHydrationWarning rather than emitting it, so what
    // is assertable here is that it never leaked into the markup as an
    // attribute.
    expect(markup).not.toContain("suppressHydrationWarning");
  });
});
