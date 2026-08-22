import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const SHOP = "shop-a.myshopify.com";
const authenticateAdmin = vi.fn(async () => ({
  admin: { graphql: vi.fn() },
  session: { shop: SHOP },
  cors: (response: Response) => response,
}));

// The endpoint authenticates WITHOUT the billing gate, because the gated
// authenticator refuses by throwing a redirect past the cors() wrapper and
// spends an Admin GraphQL round trip plus a Partner API call doing it — seven
// times this endpoint's whole 650 ms budget.
vi.mock("../app/shopify.server", () => ({
  authenticateBeforeBilling: () => authenticateAdmin(),
}));

const billingDecision = vi.fn(
  () => "allowed" as "allowed" | "denied" | "unverified",
);
const detachedBillingVerification = vi.fn(async () => "allowed");

vi.mock("../app/.server/shopify/api-billing-gate", () => ({
  cachedApiBillingDecision: () => billingDecision(),
  apiBillingDecision: () => detachedBillingVerification(),
}));

// The catalog crawl and the durable rebuild are the two things this endpoint
// must never wait for, so they are stubbed to prove it does not.
vi.mock("../app/.server/catalog-compare", () => ({
  getComparisonContext: vi.fn(async () => ({})),
}));

import prisma from "../app/db.server";
import { getComparisonContext } from "../app/.server/catalog-compare";
import {
  SIDEKICK_DEADLINE_MS,
  SIDEKICK_RESPONSE_BYTE_LIMIT,
  SIDEKICK_RESPONSE_TOKEN_LIMIT,
} from "../app/.server/sidekick-read-model";
import { estimateTokens } from "../app/lib/token-budget";
import { action, loader } from "../app/routes/api.sidekick";
import {
  largeAsciiCatalog,
  largeCjkCatalog,
  largeEmojiCatalog,
  largeHighEntropyCatalog,
  stubSidekickSkuEntries,
} from "./helpers/sidekick-fixtures";

function post(body: unknown): ActionFunctionArgs {
  return {
    request: new Request("https://example.test/api/sidekick", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    params: {},
    context: {},
  } as ActionFunctionArgs;
}

function freshState() {
  const now = new Date();
  return {
    shop: SHOP,
    shopifyDataAt: now,
    shopifySweptAt: now,
    shopifyComplete: true,
    squareDataAt: now,
    squareConnected: true,
    squareComplete: true,
    catalogCounts: null,
    catalogCountsDataAt: null,
  };
}

beforeEach(() => {
  billingDecision.mockReturnValue("allowed");
  detachedBillingVerification.mockClear();
  vi.mocked(getComparisonContext).mockClear();
  authenticateAdmin.mockImplementation(async () => ({
    admin: { graphql: vi.fn() },
    session: { shop: SHOP },
    cors: (response: Response) => response,
  }));
  vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
    freshState() as never,
  );
});

describe("api.sidekick action", () => {
  it("answers a real recommendation request end to end", async () => {
    stubSidekickSkuEntries([
      ...["001", "002", "003"].map((suffix) => ({
        source: "SHOPIFY",
        sourceId: `variant-TEA-${suffix}`,
        sku: `TEA-${suffix}`,
        normalizedSku: `TEA-${suffix}`,
        name: "Taiwanese Black Tea",
        variant: "100g",
        category: "Tea",
        status: "ACTIVE",
        inventory: 3,
        priceCents: 1_000,
        currency: null,
      })),
    ]);

    const response = await action(
      post({
        tool: "get_sku_recommendation",
        productName: "Taiwanese black tea",
        productType: "Tea",
        variantName: "100g",
      }),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      sample_scope: string;
      recommendation?: { sku: string };
    };
    expect(body.status).toBe("ok");
    expect(body.recommendation?.sku).toBe("TEA-004");
    expect(body.sample_scope).toBe("category");
  });

  const catalogs = {
    ASCII: largeAsciiCatalog,
    CJK: largeCjkCatalog,
    emoji: largeEmojiCatalog,
    "high-entropy": largeHighEntropyCatalog,
  };

  for (const [label, build] of Object.entries(catalogs)) {
    it(`keeps a 2,500-row ${label} catalog under both caps at the route`, async () => {
      // The same fixtures the read model is tested against, driven through the
      // real endpoint: one bound, proven at both layers, so a producer that
      // regresses cannot be masked by a test that only measures the producer.
      stubSidekickSkuEntries(build());

      const startedAt = performance.now();
      const response = await action(
        post({
          tool: "get_sku_recommendation",
          productName: "New product",
        }),
      );
      const elapsed = performance.now() - startedAt;

      // The design's whole claim is that the heaviest request answers inside
      // SIDEKICK_DEADLINE_MS from real work rather than from the fallback, so
      // that has to be measured somewhere and this is the heaviest case there
      // is. The bound is the deadline itself: anything tighter would be a
      // machine-speed assertion dressed up as a design one, and anything
      // looser would not be the design's number.
      expect(elapsed).toBeLessThan(SIDEKICK_DEADLINE_MS);

      const serialized = JSON.stringify(await response.json());
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(
        SIDEKICK_RESPONSE_BYTE_LIMIT,
      );
      expect(estimateTokens(serialized)).toBeLessThan(
        SIDEKICK_RESPONSE_TOKEN_LIMIT,
      );
    });
  }

  it("degrades to temporarily_unavailable instead of exceeding a cap", async () => {
    // The one field no producer may shorten is the SKU — a truncated SKU is a
    // different SKU — so an absurdly long one is exactly the payload the
    // shape-aware fitters cannot rescue, and the route's job is to refuse it
    // rather than hand Shopify something over the limit.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hugeSku = `SKU-${"9".repeat(SIDEKICK_RESPONSE_BYTE_LIMIT * 2)}`;
    stubSidekickSkuEntries([
      {
        source: "SHOPIFY",
        sourceId: "variant-huge",
        sku: hugeSku,
        normalizedSku: hugeSku,
        name: "Huge",
        variant: "100g",
        category: "Tea",
        status: "ACTIVE",
        inventory: 1,
        priceCents: 100,
        currency: null,
      },
    ]);

    const response = await action(post({ tool: "lookup_sku", sku: hugeSku }));

    const body = (await response.json()) as { status: string; error?: string };
    expect(body.status).toBe("temporarily_unavailable");
    expect(body.error).toMatch(/temporarily unavailable/i);
    // Silent degradation is indistinguishable from working, so it says so.
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("sidekick_response_over_budget"),
    );
    warn.mockRestore();
  });

  it("refuses on the TOKEN clause, on a payload the byte ceiling would pass", async () => {
    // The gate has two clauses and only one of them was ever exercised: the
    // 16,000-byte SKU above trips bytes first, so deleting the token clause
    // left the suite green. This SKU sits deliberately between the two limits
    // — comfortably over 3,600 estimated tokens, comfortably under the 8,000
    // byte ceiling — so only the token clause can refuse it.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sku = `SKU-${"9".repeat(4_500)}`;
    stubSidekickSkuEntries([
      {
        source: "SHOPIFY",
        sourceId: "variant-between",
        sku,
        normalizedSku: sku,
        name: "Between the two limits",
        variant: "100g",
        category: "Tea",
        status: "ACTIVE",
        inventory: 1,
        priceCents: 100,
        currency: null,
      },
    ]);

    const response = await action(post({ tool: "lookup_sku", sku }));

    const body = (await response.json()) as { status: string };
    expect(body.status).toBe("temporarily_unavailable");
    const logged = warn.mock.calls
      .map(([line]) => String(line))
      .find((line) => line.includes("sidekick_response_over_budget"));
    expect(logged).toBeDefined();
    const parsed = JSON.parse(String(logged)) as {
      response_bytes: number;
      estimated_tokens: number;
    };
    // The premise of the test, asserted rather than assumed: had the SKU been
    // long enough to trip the byte ceiling too, this would prove nothing.
    expect(parsed.response_bytes).toBeLessThanOrEqual(
      SIDEKICK_RESPONSE_BYTE_LIMIT,
    );
    expect(parsed.estimated_tokens).toBeGreaterThanOrEqual(
      SIDEKICK_RESPONSE_TOKEN_LIMIT,
    );
    warn.mockRestore();
  });

  it("logs an estimated token count next to the byte count", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    stubSidekickSkuEntries([]);

    await action(post({ tool: "catalog_overview" }));

    const logged = info.mock.calls
      .map(([line]) => String(line))
      .find((line) => line.includes('"event":"sidekick_tool"'));
    expect(logged).toBeDefined();
    const parsed = JSON.parse(String(logged)) as {
      response_bytes: number;
      estimated_tokens: number;
    };
    expect(parsed.response_bytes).toBeGreaterThan(0);
    expect(parsed.estimated_tokens).toBeGreaterThan(0);
    info.mockRestore();
  });

  it("lets a CORS preflight response propagate instead of answering it", async () => {
    // authenticate.admin THROWS the 204 for an OPTIONS preflight. Catching it
    // here would answer the preflight with a 200 JSON body and the browser
    // would refuse the real request (see the /api/sidekick loader note).
    const preflight = new Response(null, { status: 204 });
    authenticateAdmin.mockImplementation(async () => {
      throw preflight;
    });

    await expect(action(post({ tool: "catalog_overview" }))).rejects.toBe(
      preflight,
    );
  });

  it("answers GET with 405 through cors", async () => {
    const response = await loader({
      request: new Request("https://example.test/api/sidekick"),
      params: {},
      context: {},
    } as LoaderFunctionArgs);

    expect(response.status).toBe(405);
  });

  it("refuses a shop with no contract in JSON, through cors", async () => {
    // The gated authenticator would throw a top-level redirect here, which for
    // a session-token request is a bodyless 401 that never reaches cors(). What
    // Sidekick needs is a structured status it can read out loud.
    billingDecision.mockReturnValue("denied");

    const response = await action(post({ tool: "catalog_overview" }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "unavailable",
      reason: "access_unavailable",
      error:
        "Quadru's Sidekick tools are not available for this shop. Open Quadru " +
        "in your Shopify admin to review access.",
    });
    // Refused before the read model is touched: the answer does not depend on
    // the tool, so an unpaid shop should spend nothing.
    expect(prisma.sidekickReadState.findUnique).not.toHaveBeenCalled();
  });

  it("serves a shop whose subscription cannot be verified", async () => {
    // A restart or expired cache is not a lapsed contract. The merchant is
    // served now; the detached check warms the cache so the next request gets
    // a definitive answer.
    billingDecision.mockReturnValue("unverified");

    const response = await action(post({ tool: "catalog_overview" }));

    expect(response.status).toBe(200);
    const body = (await response.json()) as { reason?: string };
    expect(body.reason).not.toBe("access_unavailable");
    expect(prisma.sidekickReadState.findUnique).toHaveBeenCalled();
    expect(detachedBillingVerification).toHaveBeenCalled();
  });

  it("starts no Shopify repair when billing cannot be verified", async () => {
    billingDecision.mockReturnValue("unverified");

    const response = await action(post({ tool: "catalog_overview" }));

    expect(response.status).toBe(200);
    expect(getComparisonContext).not.toHaveBeenCalled();
  });

  it("rejects an unknown tool and a missing product name", async () => {
    expect((await action(post({ tool: "nope" }))).status).toBe(400);
    expect(
      (await action(post({ tool: "get_sku_recommendation" }))).status,
    ).toBe(400);
  });
});
