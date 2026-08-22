import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// The Catalog modal's own defaults ("No product type") make the deterministic
// engine refuse for a REASON, and the merchant used to get "Could not build a
// suggestion. Try again." — a loop with no way out, because retrying the same
// inputs refuses the same way. The action has to say what is missing.
const { authenticateMock, suggestSkuForShopMock } = vi.hoisted(() => ({
  authenticateMock: vi.fn(),
  suggestSkuForShopMock: vi.fn(),
}));

vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: authenticateMock },
}));
vi.mock("../app/.server/sku-suggestion", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/sku-suggestion")>();
  return { ...actual, suggestSkuForShop: suggestSkuForShopMock };
});

// Imported by the route module for its components; irrelevant to the action.
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: () => ({}) }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({
  boundary: { error: vi.fn(), headers: vi.fn() },
}));

import { SkuSuggestionUnavailableError } from "../app/.server/sku-suggestion";
import { CATALOG_REFUSAL_MESSAGES } from "../app/lib/sku-catalog-recommendation";
import type { SkuEvidence } from "../app/lib/sku-evidence";
import { action as catalogAction } from "../app/routes/app.catalog";

const SHOP = "shop-a.myshopify.com";

const EVIDENCE: SkuEvidence = {
  total_skus: 3,
  category_examples: [],
  similar_name_examples: [],
  neighboring_code_examples: [],
  other_examples: [],
};

function suggestRequest(): ActionFunctionArgs {
  const body = new FormData();
  body.set("intent", "suggest-sku");
  body.set("name", "Taiwanese black tea");
  // What the modal posts when the merchant leaves "No product type" selected.
  body.set("productType", "");
  body.set("variant", "");
  body.set("salesChannel", "shopify");
  return {
    request: new Request("https://quadru.test/app/catalog", {
      method: "POST",
      body,
    }),
    params: {},
    context: {},
  } as unknown as ActionFunctionArgs;
}

beforeEach(() => {
  vi.resetAllMocks();
  authenticateMock.mockResolvedValue({
    admin: { graphql: vi.fn() },
    session: { shop: SHOP },
  });
});

describe("Catalog suggest-sku reports the engine's refusal", () => {
  it("asks for a product type when the SKU family was not proven", async () => {
    suggestSkuForShopMock.mockRejectedValue(
      new SkuSuggestionUnavailableError(
        EVIDENCE,
        new Error("qwen unavailable"),
        { outcome: "refused", reason: "ambiguous_scope" },
      ),
    );

    const result = await catalogAction(suggestRequest());

    expect(result).toEqual({
      suggestError: CATALOG_REFUSAL_MESSAGES.ambiguous_scope,
    });
    expect(result).toMatchObject({
      suggestError: expect.stringContaining("product type"),
    });
  });

  it("names the store's own labels when they tied", async () => {
    // The modal shares the engine's wording with Sidekick, so the tie has to
    // arrive here carrying the labels. Naming them is the whole point: "supply
    // a product type" is advice the merchant already followed.
    suggestSkuForShopMock.mockRejectedValue(
      new SkuSuggestionUnavailableError(
        EVIDENCE,
        new Error("qwen unavailable"),
        {
          outcome: "refused",
          reason: "tied_scope_labels",
          tiedLabels: ["Accessories", "Retail Accessories"],
        },
      ),
    );

    const result = await catalogAction(suggestRequest());

    expect(result).toMatchObject({
      suggestError: expect.stringContaining(
        "Tied categories: Accessories, Retail Accessories.",
      ),
    });
    expect(result).toMatchObject({
      suggestError: expect.stringContaining(
        CATALOG_REFUSAL_MESSAGES.tied_scope_labels,
      ),
    });
  });

  it("names the variant when the catalog has no row for it", async () => {
    suggestSkuForShopMock.mockRejectedValue(
      new SkuSuggestionUnavailableError(
        EVIDENCE,
        new Error("qwen unavailable"),
        { outcome: "refused", reason: "unsupported_variant" },
      ),
    );

    const result = await catalogAction(suggestRequest());

    expect(result).toEqual({
      suggestError: CATALOG_REFUSAL_MESSAGES.unsupported_variant,
    });
    expect(result).toMatchObject({
      suggestError: expect.stringContaining("variant"),
    });
  });

  it("still falls back to the generic error when nothing named a reason", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    suggestSkuForShopMock.mockRejectedValue(
      new SkuSuggestionUnavailableError(EVIDENCE, new Error("qwen unavailable")),
    );

    expect(await catalogAction(suggestRequest())).toEqual({
      suggestError: "Could not build a suggestion. Try again.",
    });
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
