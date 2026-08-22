import type { LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loader } from "../app/routes/auth.login";

function get(url: string): LoaderFunctionArgs {
  return {
    request: new Request(url),
    params: {},
    context: {},
  } as LoaderFunctionArgs;
}

async function statusAndLocation(url: string) {
  try {
    await loader(get(url));
  } catch (thrown) {
    if (thrown instanceof Response) {
      return { status: thrown.status, location: thrown.headers.get("Location") };
    }
    throw thrown;
  }
  throw new Error("expected the loader to throw a redirect");
}

beforeEach(() => {
  vi.unstubAllEnvs();
});

describe("/auth/login", () => {
  // authPathPrefix: "/auth" makes this the library's configured login path, and
  // the auth.$ splat used to match it: calling authenticate.admin there throws
  // a 500 whose body is a message addressed to the app's developer, which the
  // root panel then showed to whoever loaded the URL. Quadru has no login form
  // at all (managed installation), so the path must redirect, not authenticate.
  it("redirects to the App Store listing instead of 500ing", async () => {
    vi.stubEnv("SHOPIFY_APP_STORE_URL", "https://apps.shopify.com/quadru");

    await expect(statusAndLocation("https://app.quadruapp.com/auth/login")).resolves.toEqual({
      status: 302,
      location: "https://apps.shopify.com/quadru",
    });
  });

  // Before the listing is published there is nowhere on the App Store to send
  // anyone: apps.shopify.com/<handle> 404s. The marketing page is the honest
  // fallback, the same one app/routes/_index applies.
  it("falls back to the marketing page when no listing is published", async () => {
    await expect(statusAndLocation("https://app.quadruapp.com/auth/login")).resolves.toEqual({
      status: 302,
      location: "/",
    });
  });

  // A shop in hand means there is something to authenticate after all; /app
  // starts the managed install flow when that shop has no session yet.
  it("hands a shop-bearing visit to the app with its params intact", async () => {
    const { status, location } = await statusAndLocation(
      "https://app.quadruapp.com/auth/login?shop=demo.myshopify.com&host=abc",
    );

    expect(status).toBe(302);
    expect(location).toContain("/app?");
    expect(location).toContain("shop=demo.myshopify.com");
    expect(location).toContain("host=abc");
  });
});
