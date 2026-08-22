import { describe, expect, it } from "vitest";
import { UNSAFE_ErrorResponseImpl as ErrorResponse } from "react-router";

import {
  DEFAULT_APP_HANDLE,
  appBridgeBootstrapHtml,
  embeddedParamsFromSearch,
  markSelfRepair,
  recallEmbeddedParams,
  recentSelfRepair,
  rememberEmbeddedParams,
  selfRepairUrl,
  bootstrapRedirects,
  embeddedAdminAppUrl,
  errorMessageText,
  isEmbeddedAuthError,
  isEmbeddedPath,
  reauthorizeUrlFromError,
  storeHandleFromHost,
  storeHandleFromSearch,
  storeHandleFromShop,
  topWindowAdminRedirectScript,
} from "../app/lib/embedded-admin";

// base64 of "admin.shopify.com/store/demo"
const HOST = "YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvZGVtbw==";
// base64 of "demo.myshopify.com/admin"
const LEGACY_HOST = "ZGVtby5teXNob3BpZnkuY29tL2FkbWlu";

// What @shopify/shopify-app-react-router's renderAppBridge throws, indentation
// and all: see dist/cjs/server/authenticate/admin/helpers/render-app-bridge.js.
const BOOTSTRAP =
  '\n      <script data-api-key="abc" ' +
  'src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>\n      \n    ';

describe("embeddedAdminAppUrl", () => {
  it("uses the app handle, not the API key (PR #20)", () => {
    expect(embeddedAdminAppUrl("demo", "quadru")).toBe(
      "https://admin.shopify.com/store/demo/apps/quadru",
    );
  });

  it("falls back to the shared default handle", () => {
    expect(DEFAULT_APP_HANDLE).toBe("quadru");
    expect(embeddedAdminAppUrl("demo")).toBe(
      "https://admin.shopify.com/store/demo/apps/quadru",
    );
    expect(embeddedAdminAppUrl("demo", "")).toBe(
      "https://admin.shopify.com/store/demo/apps/quadru",
    );
  });
});

describe("store handle derivation", () => {
  it("strips the myshopify suffix", () => {
    expect(storeHandleFromShop("demo.myshopify.com")).toBe("demo");
    expect(storeHandleFromShop("Demo.MyShopify.com")).toBe("demo");
    expect(storeHandleFromShop(" demo.myshopify.com ")).toBe("demo");
  });

  it("REQUIRES the myshopify suffix, so a bare token cannot pick the store", () => {
    // `?shop=someone-elses-store` used to yield a top-window redirect to that
    // store's app page. The host is always admin.shopify.com so it was never
    // an open redirect, but the destination was still attacker-chosen.
    expect(storeHandleFromShop("demo")).toBeNull();
    expect(storeHandleFromShop("someone-elses-store")).toBeNull();
    expect(storeHandleFromShop("demo.myshopify.com.evil.com")).toBeNull();
    expect(storeHandleFromShop("demo.myshopify.com/x")).toBeNull();
  });

  it("refuses anything that is not a bare store handle", () => {
    // A guessed or attacker-supplied domain must never reach a redirect.
    expect(storeHandleFromShop("evil.com/../x")).toBeNull();
    expect(storeHandleFromShop("a b.myshopify.com")).toBeNull();
    expect(storeHandleFromShop("")).toBeNull();
    expect(storeHandleFromShop("-lead.myshopify.com")).toBeNull();
  });

  it("decodes both host param shapes", () => {
    expect(storeHandleFromHost(HOST)).toBe("demo");
    expect(storeHandleFromHost(LEGACY_HOST)).toBe("demo");
  });

  it("tolerates the base64url alphabet the admin sometimes uses", () => {
    expect(storeHandleFromHost(HOST.replace(/=+$/, ""))).toBe("demo");
  });

  it("returns null for junk rather than throwing", () => {
    expect(storeHandleFromHost("not-base64!!!")).toBeNull();
    expect(storeHandleFromHost(btoa("example.com/store/demo"))).toBeNull();
  });

  it("prefers shop, then host, then gives up", () => {
    expect(storeHandleFromSearch("?shop=demo.myshopify.com")).toBe("demo");
    expect(storeHandleFromSearch(`?host=${HOST}`)).toBe("demo");
    expect(storeHandleFromSearch(`?shop=bad%20shop&host=${HOST}`)).toBe("demo");
    expect(storeHandleFromSearch("")).toBeNull();
    expect(storeHandleFromSearch("?embedded=1")).toBeNull();
  });
});

describe("isEmbeddedAuthError", () => {
  it("recognises Shopify's bootstrap response on embedded paths", () => {
    expect(
      isEmbeddedAuthError(new ErrorResponse(200, "", BOOTSTRAP), "/app/items/1"),
    ).toBe(true);
    expect(
      isEmbeddedAuthError(new ErrorResponse(200, "", BOOTSTRAP), "/auth/login"),
    ).toBe(true);
  });

  it("REFUSES the app's own 403s, which are not an admin problem", () => {
    // app/routes/app.settings.tsx: the Shopify inventory write-scope gate.
    expect(
      isEmbeddedAuthError(
        new ErrorResponse(
          403,
          "Forbidden",
          "Quadru doesn't have permission to update inventory in Shopify. Open Quadru from the Shopify admin and approve the updated permissions, then try again.",
        ),
        "/app/settings",
      ),
    ).toBe(false);
    // app/routes/app.square-auth-complete.tsx: the session-binding CSRF check.
    expect(
      isEmbeddedAuthError(
        new ErrorResponse(
          403,
          "Forbidden",
          "OAuth state does not match the current Shopify session",
        ),
        "/app/square-auth-complete",
      ),
    ).toBe(false);
  });

  it("refuses a bare status with no bootstrap to act on", () => {
    // Status alone is a number any route can throw. Only the body Shopify's
    // renderAppBridge writes says "App Bridge takes over from here".
    for (const status of [200, 401, 403, 410]) {
      expect(
        isEmbeddedAuthError(new ErrorResponse(status, "", ""), "/app/items/1"),
      ).toBe(false);
    }
  });

  it("leaves real application failures alone", () => {
    expect(isEmbeddedAuthError(new ErrorResponse(404, "", ""), "/app")).toBe(
      false,
    );
    expect(isEmbeddedAuthError(new ErrorResponse(500, "", ""), "/app")).toBe(
      false,
    );
    expect(isEmbeddedAuthError(new Error("boom"), "/app")).toBe(false);
    expect(isEmbeddedAuthError(null, "/app")).toBe(false);
  });

  it("ignores a bootstrap body raised off the embedded paths", () => {
    expect(isEmbeddedAuthError(new ErrorResponse(200, "", BOOTSTRAP), "/")).toBe(
      false,
    );
    expect(
      isEmbeddedAuthError(new ErrorResponse(200, "", BOOTSTRAP), "/privacy"),
    ).toBe(false);
  });

  it("accepts the reauthorize header whatever the status", () => {
    const response = new Response(undefined, {
      status: 500,
      headers: {
        "X-Shopify-API-Request-Failure-Reauthorize-Url": "/auth/login",
      },
    });

    expect(reauthorizeUrlFromError(response)).toBe("/auth/login");
    expect(isEmbeddedAuthError(response, "/")).toBe(true);
  });
});

describe("isEmbeddedPath", () => {
  it("covers the app and auth trees only", () => {
    expect(isEmbeddedPath("/app")).toBe(true);
    expect(isEmbeddedPath("/app/catalog")).toBe(true);
    expect(isEmbeddedPath("/auth/login")).toBe(true);
    expect(isEmbeddedPath("/")).toBe(false);
    expect(isEmbeddedPath("/privacy")).toBe(false);
    expect(isEmbeddedPath("/appointments")).toBe(false);
  });
});

describe("appBridgeBootstrapHtml", () => {
  it("returns Shopify's own bootstrap, trimmed of its template indentation", () => {
    expect(appBridgeBootstrapHtml(new ErrorResponse(200, "", BOOTSTRAP))).toBe(
      BOOTSTRAP.trim(),
    );
  });

  it("refuses a body that merely MENTIONS the App Bridge URL", () => {
    // Error bodies are not all first-party: throw sites propagate provider
    // text verbatim (Shopify GraphQL userErrors, for one), and this string
    // ends up in dangerouslySetInnerHTML. Matching the shape renderAppBridge
    // emits is what keeps quoted provider text out of the document.
    expect(
      appBridgeBootstrapHtml(
        new ErrorResponse(
          200,
          "",
          "<img src=x onerror=alert(1)> could not load " +
            "https://cdn.shopify.com/shopifycloud/app-bridge.js",
        ),
      ),
    ).toBeNull();
    expect(
      appBridgeBootstrapHtml(
        new ErrorResponse(
          200,
          "",
          'Failed: <script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>',
        ),
      ),
    ).toBeNull();
  });

  it("refuses anything else", () => {
    expect(
      appBridgeBootstrapHtml(new ErrorResponse(200, "", "<script>x()</script>")),
    ).toBeNull();
    // Right prefix, wrong script: the CDN URL still has to be there.
    expect(
      appBridgeBootstrapHtml(
        new ErrorResponse(200, "", '<script data-api-key="k" src="/evil.js"></script>'),
      ),
    ).toBeNull();
    expect(appBridgeBootstrapHtml(new ErrorResponse(200, "", {}))).toBeNull();
    expect(appBridgeBootstrapHtml(new Error("boom"))).toBeNull();
  });
});

describe("bootstrapRedirects", () => {
  it("spots the window.open renderAppBridge appends for a redirectTo", () => {
    const withRedirect =
      BOOTSTRAP.trim() +
      '\n<script>window.open("https://example.com/auth/callback", "_top")</script>';

    expect(bootstrapRedirects(withRedirect)).toBe(true);
    expect(bootstrapRedirects(BOOTSTRAP.trim())).toBe(false);
    expect(bootstrapRedirects(null)).toBe(false);
  });
});

describe("errorMessageText", () => {
  it("returns the sentence a route refused the request with", () => {
    expect(
      errorMessageText(
        new ErrorResponse(403, "Forbidden", "OAuth state does not match the current Shopify session"),
      ),
    ).toBe("OAuth state does not match the current Shopify session");
  });

  it("refuses markup, JSON and everything that is not a sentence", () => {
    expect(errorMessageText(new ErrorResponse(200, "", BOOTSTRAP))).toBeNull();
    expect(
      errorMessageText(new ErrorResponse(500, "", '{"errors":["boom"]}')),
    ).toBeNull();
    expect(errorMessageText(new ErrorResponse(403, "", "   "))).toBeNull();
    expect(errorMessageText(new ErrorResponse(500, "", "x".repeat(301)))).toBeNull();
    expect(errorMessageText(new Error("boom"))).toBeNull();
  });
});

describe("topWindowAdminRedirectScript", () => {
  it("only redirects the top window, so the iframe cannot loop", () => {
    const script = topWindowAdminRedirectScript(
      "https://admin.shopify.com/store/demo/apps/quadru",
    );

    expect(script).toContain("window.top===window.self");
    expect(script).toContain(
      'window.location.replace("https://admin.shopify.com/store/demo/apps/quadru")',
    );
  });

  it("cannot break out of its own script tag", () => {
    expect(
      topWindowAdminRedirectScript(embeddedAdminAppUrl("demo", "</script><x>")),
    ).not.toContain("</script>");
  });
});

// A Storage the tests own outright; sessionStorage does not exist in node.
function fakeStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));

  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    dump: () => Object.fromEntries(map),
  };
}

const SEARCH = `?embedded=1&shop=demo.myshopify.com&host=${HOST}`;

describe("embeddedParamsFromSearch", () => {
  it("returns the pair only when BOTH params are present and well-formed", () => {
    expect(embeddedParamsFromSearch(SEARCH)).toEqual({
      shop: "demo.myshopify.com",
      host: HOST,
    });
    expect(embeddedParamsFromSearch("?shop=demo.myshopify.com")).toBeNull();
    expect(embeddedParamsFromSearch(`?host=${HOST}`)).toBeNull();
    expect(
      embeddedParamsFromSearch(`?shop=evil.example.com&host=${HOST}`),
    ).toBeNull();
    expect(
      embeddedParamsFromSearch("?shop=demo.myshopify.com&host=!!!"),
    ).toBeNull();
  });
});

describe("remember/recallEmbeddedParams", () => {
  it("round-trips a valid pair through storage", () => {
    const storage = fakeStorage();
    rememberEmbeddedParams(SEARCH, storage);

    expect(recallEmbeddedParams(storage)).toEqual({
      shop: "demo.myshopify.com",
      host: HOST,
    });
  });

  it("stores nothing for a search that lacks a valid pair", () => {
    const storage = fakeStorage();
    rememberEmbeddedParams("?shop=demo.myshopify.com", storage);
    rememberEmbeddedParams("", storage);

    expect(recallEmbeddedParams(storage)).toBeNull();
  });

  it("re-validates on recall, because any same-origin code can write the slot", () => {
    const storage = fakeStorage({
      "quadru:embedded-params": JSON.stringify({
        shop: "evil.example.com",
        host: HOST,
      }),
    });

    expect(recallEmbeddedParams(storage)).toBeNull();
    expect(recallEmbeddedParams(fakeStorage({
      "quadru:embedded-params": "not json",
    }))).toBeNull();
    expect(recallEmbeddedParams(null)).toBeNull();
  });
});

describe("selfRepairUrl", () => {
  const stored = { shop: "demo.myshopify.com", host: HOST };

  it("arms a bare URL with the banked pair", () => {
    const url = new URL(
      selfRepairUrl("https://app.example.com/app/square", stored)!,
    );

    expect(url.searchParams.get("embedded")).toBe("1");
    expect(url.searchParams.get("shop")).toBe("demo.myshopify.com");
    expect(url.searchParams.get("host")).toBe(HOST);
  });

  it("keeps a URL that already carries a valid pair untouched", () => {
    const href = `https://app.example.com/app/square${SEARCH}`;

    expect(selfRepairUrl(href, null)).toBe(href);
  });

  it("returns null with nothing banked and nothing in the URL", () => {
    expect(selfRepairUrl("https://app.example.com/app/square", null)).toBeNull();
    expect(selfRepairUrl("not a url", stored)).toBeNull();
  });
});

describe("self-repair attempt guard", () => {
  it("reports an attempt only for the same pathname inside the window", () => {
    const storage = fakeStorage();
    markSelfRepair("/app/square", storage, 1_000);

    expect(recentSelfRepair("/app/square", storage, 2_000)).toBe(true);
    expect(recentSelfRepair("/app/catalog", storage, 2_000)).toBe(false);
    expect(recentSelfRepair("/app/square", storage, 1_000 + 30_001)).toBe(
      false,
    );
    expect(recentSelfRepair("/app/square", fakeStorage(), 2_000)).toBe(false);
    expect(recentSelfRepair("/app/square", null, 2_000)).toBe(false);
  });
});
