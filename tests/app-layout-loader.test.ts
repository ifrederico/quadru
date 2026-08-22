import type { LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The layout authenticates before billing. It must not use the Admin API or
// queue provider work. Paid child routes apply billing and queue rebuilds.
const { authenticateBeforeBillingMock, graphqlMock } = vi.hoisted(() => {
  const graphql = vi.fn(async () => {
    throw new Error("the /app loader must not call the Admin API");
  });
  return {
    graphqlMock: graphql,
    authenticateBeforeBillingMock: vi.fn(async () => ({
      admin: { graphql },
      session: { shop: "shop-a.myshopify.com" },
    })),
  };
});
vi.mock("../app/shopify.server", () => ({
  authenticateBeforeBilling: authenticateBeforeBillingMock,
}));

// Imported by the route module for its component; irrelevant to the loader.
vi.mock("@shopify/app-bridge-react", () => ({ NavMenu: () => null }));
vi.mock("@shopify/shopify-app-react-router/react", () => ({
  AppProvider: () => null,
}));
vi.mock("@shopify/shopify-app-react-router/server", () => ({
  boundary: { error: vi.fn(), headers: vi.fn() },
}));

import { loader } from "../app/routes/app";

const SHOP = "shop-a.myshopify.com";

function request(): LoaderFunctionArgs {
  return {
    request: new Request("https://quadru.test/app/catalog"),
    params: {},
    context: {},
  } as unknown as LoaderFunctionArgs;
}

beforeEach(() => {
  vi.resetAllMocks();
  authenticateBeforeBillingMock.mockResolvedValue({
    admin: { graphql: graphqlMock },
    session: { shop: SHOP },
  });
});

describe("/app pre-billing layout loader", () => {
  it("authenticates without reading Shopify or queuing a rebuild", async () => {
    await loader(request());

    expect(authenticateBeforeBillingMock).toHaveBeenCalledTimes(1);
    expect(graphqlMock).not.toHaveBeenCalled();
  });

  it("performs no provider work across repeated page loads", async () => {
    await loader(request());
    await loader(request());
    await loader(request());

    expect(authenticateBeforeBillingMock).toHaveBeenCalledTimes(3);
    expect(graphqlMock).not.toHaveBeenCalled();
  });

  it("propagates an authentication response", async () => {
    const redirect = new Response(null, { status: 302 });
    authenticateBeforeBillingMock.mockRejectedValueOnce(redirect);

    await expect(loader(request())).rejects.toBe(redirect);
  });
});
