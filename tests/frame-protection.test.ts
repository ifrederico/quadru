import { describe, expect, it } from "vitest";

import {
  FRAME_ANCESTORS_NONE,
  ensureFrameProtection,
} from "../app/lib/frame-protection";

describe("frame protection fallback", () => {
  // Shopify's addDocumentResponseHeaders sets a CSP only when the request
  // carries a valid shop param, and an embedded app has no else branch there.
  // Quadru serves /, /privacy, /terms and its error panel from the same origin
  // with no shop, and those went out embeddable by anyone.
  const req = (path: string) => new Request(`https://app.example.com${path}`);

  it("adds frame-ancestors 'none' when nothing set a policy", () => {
    const headers = new Headers();

    ensureFrameProtection(req("/privacy"), headers);

    expect(headers.get("Content-Security-Policy")).toBe(FRAME_ANCESTORS_NONE);
    expect(FRAME_ANCESTORS_NONE).toContain("frame-ancestors 'none'");
  });

  // The admin's own policy is the one that lets Quadru render inside the
  // Shopify iframe at all. Overwriting it with 'none' would blank the app for
  // every merchant, so the header is only ever ADDED, never replaced.
  it("leaves the admin's own policy exactly as the library computed it", () => {
    const admin =
      "frame-ancestors https://demo.myshopify.com https://admin.shopify.com;";
    const headers = new Headers({ "Content-Security-Policy": admin });

    ensureFrameProtection(req("/app"), headers);

    expect(headers.get("Content-Security-Policy")).toBe(admin);
  });

  it("does not disturb the other headers on the response", () => {
    const headers = new Headers({ "Cache-Control": "no-store" });

    ensureFrameProtection(req("/terms"), headers);

    expect(headers.get("Cache-Control")).toBe("no-store");
  });

  // Query-less embedded documents are a NORMAL state, not an anomaly: the
  // admin's client-side nav produces /app/catalog URLs whose refresh carries
  // no shop param, and the library then sets no CSP at all. Emitting 'none'
  // there would blank the embedded app inside the admin iframe, so the
  // fallback must skip the embedded surface entirely.
  it("never applies 'none' to embedded /app or /auth documents, even without a shop param", () => {
    for (const path of ["/app", "/app/catalog", "/auth", "/auth/login"]) {
      const headers = new Headers();
      ensureFrameProtection(req(path), headers);
      expect(headers.get("Content-Security-Policy")).toBeNull();
    }
  });
});
