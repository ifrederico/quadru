import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const SHOP = "demo.myshopify.com";
const PRODUCT = "gid://shopify/Product/1234";

const authenticateAdmin = vi.fn(async () => ({
  admin: { graphql: vi.fn() },
  session: { shop: SHOP },
  cors: (response: Response) => response,
}));

// The endpoint authenticates BEFORE billing on purpose: the gated authenticator
// refuses an unpaid shop by throwing a redirect (a bodyless 401 for the
// extension's session-token request), thrown from inside the authenticator and
// therefore never wrapped in cors(). The extension reads that as "Could not
// reach Quadru" — a network error for what is a billing state.
vi.mock("../app/shopify.server", () => ({
  authenticateBeforeBilling: () => authenticateAdmin(),
}));

const billingDecision = vi.fn(
  async () => "allowed" as "allowed" | "denied" | "unverified",
);

vi.mock("../app/.server/shopify/api-billing-gate", () => ({
  apiBillingDecision: () => billingDecision(),
}));

const buildAdminExportPreview = vi.fn(async () => ({
  product: { title: "Bai Hao Oolong" },
  linked: null,
  preview: { blockers: [] },
}));

vi.mock("../app/.server/square/admin-export", () => ({
  buildAdminExportPreview: (...args: unknown[]) =>
    buildAdminExportPreview(...(args as [])),
  exportAdminProductToSquare: vi.fn(async () => ({ itemName: "Bai Hao" })),
}));

const { action } = await import("../app/routes/api.export-to-square");

function post(body: unknown): ActionFunctionArgs {
  return {
    request: new Request("https://app.quadruapp.com/api/export-to-square", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    params: {},
    context: {},
  } as ActionFunctionArgs;
}

beforeEach(() => {
  vi.unstubAllEnvs();
  billingDecision.mockResolvedValue("allowed");
  authenticateAdmin.mockImplementation(async () => ({
    admin: { graphql: vi.fn() },
    session: { shop: SHOP },
    cors: (response: Response) => response,
  }));
});

describe("/api/export-to-square billing refusal", () => {
  it("refuses a shop with no contract in JSON the extension can render", async () => {
    vi.stubEnv("SHOPIFY_APP_HANDLE", "quadru");
    billingDecision.mockResolvedValue("denied");

    const response = await action(post({ operation: "preview", productId: PRODUCT }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      status: "unavailable",
      reason: "subscription_required",
      error: expect.stringContaining("active plan"),
      // The extension turns this into a link, so a merchant who is told they
      // need a plan is one click from choosing one.
      planUrl:
        "https://admin.shopify.com/store/demo/charges/quadru/pricing_plans",
    });
    // Refused before any Shopify or Square work is done.
    expect(buildAdminExportPreview).not.toHaveBeenCalled();
  });

  it("still refuses when the plan URL cannot be built", async () => {
    // A shop domain Shopify would not accept is not worth failing the refusal
    // over: the merchant still gets the sentence, just without the link.
    authenticateAdmin.mockImplementation(async () => ({
      admin: { graphql: vi.fn() },
      session: { shop: "not-a-shop.example" },
      cors: (response: Response) => response,
    }));
    billingDecision.mockResolvedValue("denied");

    const response = await action(post({ operation: "preview", productId: PRODUCT }));
    const body = (await response.json()) as { planUrl: string | null };

    expect(response.status).toBe(403);
    expect(body.planUrl).toBeNull();
  });

  it("lets a paying shop through to the export", async () => {
    const response = await action(post({ operation: "preview", productId: PRODUCT }));

    expect(response.status).toBe(200);
    expect(buildAdminExportPreview).toHaveBeenCalled();
  });

  it("serves the export when the subscription cannot be verified", async () => {
    // Only a confirmed lapsed contract refuses. A verification outage or
    // timeout is Shopify's problem, not the merchant's.
    billingDecision.mockResolvedValue("unverified");

    const response = await action(post({ operation: "preview", productId: PRODUCT }));

    expect(response.status).toBe(200);
    expect(buildAdminExportPreview).toHaveBeenCalled();
  });
});
