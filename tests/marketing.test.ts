import { afterEach, describe, expect, it } from "vitest";

import { loader as indexLoader } from "../app/routes/_index/route";
import { loader as robotsLoader } from "../app/routes/[robots.txt]";

// tests/setup.ts pins SHOPIFY_APP_URL to this origin.
const APP = "https://example-app.myshopify.io";
const MARKETING = "https://quadruapp.com";
const LISTING = "https://apps.shopify.com/quadru";

function get(url: string) {
  return { request: new Request(url) } as Parameters<typeof indexLoader>[0];
}

/** The loader throws a Response for every redirect, so catch rather than
 *  inspect a return value. */
async function redirectFrom(url: string): Promise<Response | null> {
  try {
    await indexLoader(get(url));
    return null;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

afterEach(() => {
  delete process.env.SHOPIFY_APP_STORE_URL;
});

describe("landing page loader", () => {
  it("sends a request carrying a shop param into the embedded app", async () => {
    const response = await redirectFrom(`${APP}/?shop=demo.myshopify.com&host=abc`);

    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toBe(
      "/app?shop=demo.myshopify.com&host=abc",
    );
  });

  it("redirects the app hostname to the App Store listing", async () => {
    process.env.SHOPIFY_APP_STORE_URL = LISTING;

    const response = await redirectFrom(`${APP}/`);

    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toBe(LISTING);
  });

  it("renders the marketing page on the app hostname while the listing is unpublished", async () => {
    const response = await redirectFrom(`${APP}/`);

    expect(response).toBeNull();
    await expect(indexLoader(get(`${APP}/`))).resolves.toEqual({
      listing: null,
    });
  });

  it("never redirects the marketing hostname, listing or not", async () => {
    process.env.SHOPIFY_APP_STORE_URL = LISTING;

    await expect(indexLoader(get(`${MARKETING}/`))).resolves.toEqual({
      listing: LISTING,
    });
  });
});

describe("robots.txt", () => {
  it("hides the app hostname from crawlers", async () => {
    const body = await robotsLoader(get(`${APP}/robots.txt`)).text();

    expect(body).toContain("Disallow: /");
    expect(body).not.toContain("Allow: /");
  });

  it("lets crawlers index the marketing hostname but not the app routes", async () => {
    const body = await robotsLoader(get(`${MARKETING}/robots.txt`)).text();

    expect(body).toContain("Allow: /");
    expect(body).toContain("Disallow: /app");
  });

  it("keeps the deployment probes out of the index (to-do.md P2-11.4)", async () => {
    const body = await robotsLoader(get(`${MARKETING}/robots.txt`)).text();

    expect(body).toContain("Disallow: /readyz");
    expect(body).toContain("Disallow: /livez");
  });
});
