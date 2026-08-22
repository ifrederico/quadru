import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The root route module is rendered directly, so react-router's router hooks
// have to be stubbed: there is no <RouterProvider> here and, more to the point,
// the boundary's whole job is to behave correctly for a specific thrown value.
// isRouteErrorResponse stays REAL (importActual) because the boundary's
// classification hangs off it, and a stubbed version would prove nothing.
const state = vi.hoisted(() => ({
  error: null as unknown,
  pathname: "/app/items/DWKYZNL2DVIOFZ3MHENDGDDH",
  search: "",
  rootData: null as unknown,
}));

vi.mock("react-router", async () => {
  const actual =
    await vi.importActual<typeof import("react-router")>("react-router");

  return {
    ...actual,
    Meta: () => React.createElement("meta", { "data-stub": "meta" }),
    Links: () => React.createElement("link", { "data-stub": "links" }),
    Scripts: () => React.createElement("script", { "data-stub": "scripts" }),
    ScrollRestoration: () => null,
    Outlet: () => React.createElement("div", { "data-stub": "outlet" }),
    useLocation: () => ({
      pathname: state.pathname,
      search: state.search,
      hash: "",
      state: null,
      key: "test",
    }),
    useRouteError: () => state.error,
    useLoaderData: () => state.rootData,
    useRouteLoaderData: () => state.rootData,
  };
});

const {
  EmbeddedAuthFallback,
  ErrorBoundary,
  default: App,
  headers,
  loader,
} = await import("../app/root");

// The real class React Router builds when a loader throws a Response, so the
// boundary is classified by the same duck type production uses.
const { UNSAFE_ErrorResponseImpl: ErrorResponse } =
  await vi.importActual<typeof import("react-router")>("react-router");
const { markSelfRepair, rememberEmbeddedParams } =
  await import("../app/lib/embedded-admin");

const ADMIN = "https://admin.shopify.com/store/demo/apps/quadru";

// What @shopify/shopify-app-react-router's renderAppBridge throws: the App
// Bridge tag first, then the window.open continuation when it was handed a
// redirectTo. The tag is what makes a thrown 200 an embedded-auth failure
// rather than an ordinary status, so almost every case below carries it.
const BOOTSTRAP =
  '\n      <script data-api-key="abc" ' +
  'src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>\n      ';

function render(): string {
  return renderToStaticMarkup(React.createElement(ErrorBoundary));
}

function renderInAdminIframe(recentRepair = false): string {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
  rememberEmbeddedParams(
    "?shop=demo.myshopify.com&host=YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvZGVtbw",
    storage,
  );
  if (recentRepair) markSelfRepair(state.pathname, storage);

  vi.stubGlobal("sessionStorage", storage);
  vi.stubGlobal("window", {
    top: {},
    self: {},
    location: {
      href: "https://app.quadruapp.com/app/square",
      replace: vi.fn(),
    },
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
  });

  return render();
}

// The root loader reads the request only to decide whether this document is one
// that renders App Bridge. The app handle and listing URL come back on every
// path, because the error boundary needs them wherever it fires; the API key
// comes back only for embedded documents, so the marketing hydration payload
// stays free of it.
function loadFor(pathname = "/app/catalog") {
  return loader({
    request: new Request(`https://app.quadruapp.com${pathname}`),
    params: {},
    context: {},
  } as unknown as Parameters<typeof loader>[0]);
}

beforeEach(() => {
  state.error = null;
  state.pathname = "/app/items/DWKYZNL2DVIOFZ3MHENDGDDH";
  state.search = "";
  state.rootData = { apiKey: "test-shopify-api-key", appHandle: "quadru", listing: null };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("root ErrorBoundary", () => {
  it("renders a COMPLETE document, because root has no parent layout to supply one", () => {
    // Shopify's reauthorize response: HTTP 200 carrying an App Bridge
    // bootstrap, which is what produced the bare "200" page in production.
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);

    const html = render();

    expect(html).toContain("<html");
    expect(html).toContain("<head>");
    expect(html).toContain("<body>");
    expect(html).toContain('data-stub="meta"');
    expect(html).toContain('data-stub="links"');
    expect(html).toContain('data-stub="scripts"');
  });

  it("sends the top window into the embedded admin when the shop is derivable", () => {
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);
    state.search = "?shop=demo.myshopify.com&host=YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvZGVtbw";

    const html = render();

    expect(html).toContain(ADMIN);
    // Only the top window redirects: a redirect from inside the admin's app
    // iframe would bounce the merchant between admin and app forever.
    expect(html).toContain("window.top===window.self");
    expect(html).toContain("window.location.replace");
  });

  it("stands down when Shopify's bootstrap already carries a destination", () => {
    // renderAppBridge appends window.open(<destination>, "_top") for the
    // exitIframe and reauthorize continuations. That destination resumes the
    // interrupted flow; ours only knows the app home. Two redirects racing
    // could drop the merchant on the dashboard mid-OAuth, so our script is
    // omitted.
    state.error = new ErrorResponse(
      200,
      "OK",
      BOOTSTRAP +
        '<script>window.open("https://quadru.app/auth/callback?shop=demo.myshopify.com", "_top")</script>',
    );
    state.search = "?shop=demo.myshopify.com";

    const html = render();

    expect(html).toContain("window.open(");
    expect(html).not.toContain("window.location.replace");
    expect(html).toContain('role="status"');
    expect(html).not.toContain("Taking you to your Shopify admin");
  });

  it("renders Shopify's bootstrap BEFORE anything of its own", () => {
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);
    state.search = "?shop=demo.myshopify.com";

    const html = render();
    const bootstrap = html.indexOf("app-bridge.js");
    const ours = html.indexOf("window.location.replace");

    expect(bootstrap).toBeGreaterThan(-1);
    expect(ours).toBeGreaterThan(-1);
    expect(bootstrap).toBeLessThan(ours);
  });

  it("derives the shop from the host param alone", () => {
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);
    // base64 of "admin.shopify.com/store/demo"
    state.search = "?host=YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvZGVtbw==";

    expect(render()).toContain(ADMIN);
  });

  it("shows only a spinner while a redirect is in flight", () => {
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);
    state.search = "?shop=demo.myshopify.com";
    state.rootData = {
      apiKey: "k",
      appHandle: "quadru",
      listing: "https://apps.shopify.com/quadru",
    };

    const html = render();

    expect(html).toContain("window.location.replace");
    expect(html).toContain('role="status"');
    expect(html).toContain("Loading Quadru");
    expect(html).not.toContain("Taking you to your Shopify admin");
    expect(html).not.toContain("Open Quadru from your Shopify admin");
    expect(html).toContain("<main");
    expect(html).toContain("<h1");
    expect(html).not.toMatch(/<main[^>]*role=/);
  });

  it("shows only a spinner while an in-frame self-repair is pending", () => {
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);
    state.search = "";

    const html = renderInAdminIframe();

    expect(html).toContain('role="status"');
    expect(html).toContain("Loading Quadru");
    expect(html).not.toContain("Taking you to your Shopify admin");
    expect(html).not.toContain("Open Quadru from your Shopify admin");
    expect(html).toContain("<main");
    expect(html).toContain("<h1");
  });

  it("keeps the first render stable after an in-frame repair has failed", () => {
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);
    state.search =
      "?shop=demo.myshopify.com&host=YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvZGVtbw";

    const serverHtml = render();
    const clientHtml = renderInAdminIframe(true);

    expect(clientHtml).toBe(serverHtml);
    expect(clientHtml).toContain('role="status"');
  });

  it("uses the app HANDLE in the admin path, never the API key", () => {
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);
    state.search = "?shop=demo.myshopify.com";
    state.rootData = {
      apiKey: "test-shopify-api-key",
      appHandle: "quadru",
      listing: null,
    };

    const html = render();

    expect(html).toContain("/apps/quadru");
    expect(html).not.toContain("/apps/test-shopify-api-key");
    expect(html).not.toContain("test-shopify-api-key");
  });

  it("honours a non-default SHOPIFY_APP_HANDLE from the root loader", () => {
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);
    state.search = "?shop=demo.myshopify.com";
    state.rootData = { apiKey: "k", appHandle: "quadru-staging", listing: null };

    expect(render()).toContain(
      "https://admin.shopify.com/store/demo/apps/quadru-staging",
    );
  });

  it("does not guess a shop while it checks whether recovery can run", () => {
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);
    state.search = "";

    const html = render();

    expect(html).toContain('role="status"');
    expect(html).not.toContain("window.location.replace");
    expect(html).not.toContain("admin.shopify.com/store/");
  });

  it("explains the problem after recovery cannot continue", () => {
    const html = renderToStaticMarkup(
      React.createElement(EmbeddedAuthFallback, {
        escapeHatchUrl: null,
        listing: "https://apps.shopify.com/quadru",
      }),
    );

    expect(html).toContain("Open Quadru from your Shopify admin");
    expect(html).toContain("https://apps.shopify.com/quadru");
  });

  it("keeps a top-level escape hatch after recovery cannot continue", () => {
    const html = renderToStaticMarkup(
      React.createElement(EmbeddedAuthFallback, {
        escapeHatchUrl: ADMIN,
        listing: null,
      }),
    );

    expect(html).toContain(`href="${ADMIN}"`);
    expect(html).toContain('target="_top"');
  });

  it("renders Shopify's App Bridge bootstrap so an in-frame reauthorization still completes", () => {
    // What @shopify/shopify-app-react-router's renderAppBridge throws.
    state.error = new ErrorResponse(
      200,
      "OK",
      '<script data-api-key="abc" src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>',
    );

    expect(render()).toContain(
      'src="https://cdn.shopify.com/shopifycloud/app-bridge.js"',
    );
  });

  it("refuses to inject error data that is not Shopify's bootstrap", () => {
    state.error = new ErrorResponse(200, "OK", "<script>alert(1)</script>");

    const html = render();

    expect(html).not.toContain("alert(1)");
    expect(html).toContain("Something went wrong");
  });

  it("refuses a body that merely mentions the App Bridge URL", () => {
    // Error bodies are not all first-party: import-from-square.ts joins
    // Shopify GraphQL userErrors messages into the text it throws. Injection
    // is gated on the SHAPE renderAppBridge emits, not on the URL appearing
    // somewhere in the body.
    state.error = new ErrorResponse(
      200,
      "OK",
      '<img src=x onerror="alert(1)"> could not load ' +
        "https://cdn.shopify.com/shopifycloud/app-bridge.js",
    );

    const html = render();

    expect(html).not.toContain("onerror");
    expect(html).toContain("Something went wrong");
  });

  it("shows the real message for the inventory-sync permission gate, not the admin panel", () => {
    // app/routes/app.settings.tsx throws this 403 when the shop has not
    // granted Shopify's inventory write scopes. A "open Quadru from your
    // Shopify admin" panel here would replace the one sentence that names the
    // merchant's actual next step with advice they cannot act on.
    const message =
      "Quadru doesn't have permission to update inventory in Shopify. Open Quadru from the Shopify admin and approve the updated permissions, then try again.";
    state.error = new ErrorResponse(403, "Forbidden", message);
    state.pathname = "/app/settings";
    state.search = "?shop=demo.myshopify.com";

    const html = render();

    expect(html).toContain("Something went wrong");
    expect(html).toContain(
      "Quadru doesn&#x27;t have permission to update inventory in Shopify",
    );
    expect(html).not.toContain("Open Quadru from your Shopify admin");
    expect(html).not.toContain(ADMIN);
    expect(html).not.toContain("window.location.replace");
  });

  it("shows the real message for the OAuth session-binding refusal", () => {
    // app/routes/app.square-auth-complete.tsx: a CSRF check. Rendering the
    // friendly panel instead would make a security refusal invisible.
    state.error = new ErrorResponse(
      403,
      "Forbidden",
      "OAuth state does not match the current Shopify session",
    );
    state.pathname = "/app/square-auth-complete";
    state.search = "?shop=demo.myshopify.com&state=forged";

    const html = render();

    expect(html).toContain("OAuth state does not match the current Shopify session");
    expect(html).not.toContain("Open Quadru from your Shopify admin");
    expect(html).not.toContain(ADMIN);
  });

  it("treats a reauthorize header as the embedded-auth case whatever the status", () => {
    // A raw Response can reach the boundary with its headers intact; the
    // ErrorResponse React Router usually builds drops them.
    state.error = new Response(undefined, {
      status: 500,
      headers: {
        "X-Shopify-API-Request-Failure-Reauthorize-Url": "/auth/login",
      },
    });
    state.search = "?shop=demo.myshopify.com";

    expect(render()).toContain(ADMIN);
  });

  it("renders a styled page, not a bare status code, for a generic error", () => {
    state.error = new Error("prisma exploded");
    state.pathname = "/app/catalog";

    const html = render();

    expect(html).toContain("Something went wrong");
    expect(html).toContain("<main");
    // React Router's built-in fallback is <h1>{status}</h1> and nothing else.
    expect(html).not.toMatch(/<h1[^>]*>\s*\d+\s*<\/h1>/);
    expect(html).not.toContain("window.location.replace");
  });

  it("does not mistake an app 404 for an auth failure", () => {
    state.error = new ErrorResponse(404, "Not Found", "");

    const html = render();

    expect(html).toContain("Something went wrong");
    expect(html).toContain("That page does not exist.");
    expect(html).not.toContain("admin.shopify.com");
  });

  it("does not treat a bootstrap on a marketing path as an embedded auth failure", () => {
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);
    state.pathname = "/privacy";
    state.search = "?shop=demo.myshopify.com";

    const html = render();

    expect(html).toContain("Something went wrong");
    expect(html).not.toContain("admin.shopify.com");
  });
});

describe("root document", () => {
  // The App Store requirement is positional, not just "App Bridge is present
  // somewhere": the tag has to be in <head>, ahead of every other script.
  // <AppProvider embedded> keeps injecting its own copy from the body — see the
  // comment in app/root.tsx for why that duplicate stays — so what this pins is
  // the HEAD copy and its order relative to polaris.js.
  it("emits App Bridge in the head, before polaris.js", () => {
    state.pathname = "/app/catalog";
    state.rootData = {
      apiKey: "abc123",
      appHandle: "quadru",
      listing: null,
    };

    const html = renderToStaticMarkup(React.createElement(App));
    const appBridge = html.indexOf("shopifycloud/app-bridge.js");
    const polaris = html.indexOf("shopifycloud/polaris.js");

    expect(appBridge).toBeGreaterThan(-1);
    expect(polaris).toBeGreaterThan(-1);
    expect(appBridge).toBeLessThan(polaris);
    // App Bridge reads its configuration from this meta tag; without it the
    // script has no client id and cannot configure itself.
    expect(html).toContain('name="shopify-api-key"');
    expect(html).toContain('content="abc123"');
    // Polaris is still emitted here and still blocking, because controlled
    // inputs render blank if it lands after hydration.
    expect(polaris).toBeGreaterThan(html.indexOf("<head>"));
  });

  it("emits no script at all when the key is missing", () => {
    // A key-less App Bridge tag configures nothing and only adds a request, so
    // the tag is tied to the key rather than to the variant.
    state.pathname = "/app/catalog";
    state.rootData = { apiKey: null, appHandle: "quadru", listing: null };

    const html = renderToStaticMarkup(React.createElement(App));

    expect(html).not.toContain("app-bridge.js");
    expect(html).not.toContain("shopify-api-key");
    expect(html).toContain("polaris.js");
  });

  // NOT a claim about the hydration payload: <Scripts/> is stubbed out above,
  // so this only proves the marketing document renders no App Bridge tag and
  // no key in <head>. The payload itself is the loader's business, asserted in
  // "root loader" below.
  it("renders no App Bridge tag and no key in the marketing document", () => {
    state.pathname = "/";
    state.rootData = { apiKey: "abc123", appHandle: "quadru", listing: null };

    const html = renderToStaticMarkup(React.createElement(App));

    expect(html).not.toContain("abc123");
    expect(html).not.toContain("app-bridge.js");
    expect(html).not.toContain("polaris.js");
  });

  it("keeps the bare error document free of an App Bridge tag of its own", () => {
    // The bare document renders SHOPIFY'S bootstrap, which carries its own
    // configured app-bridge.js tag. A second, differently configured one in the
    // head of the page whose job is to finish a reauthorization buys nothing.
    state.error = new ErrorResponse(200, "OK", BOOTSTRAP);
    state.search = "?shop=demo.myshopify.com";
    state.rootData = { apiKey: "abc123", appHandle: "quadru", listing: null };

    const html = render();

    expect(html).not.toContain('name="shopify-api-key"');
    expect(html).not.toContain("polaris.js");
    // Shopify's own tag is still there — that one is the point of the page.
    expect(html).toContain('data-api-key="abc"');
  });
});

describe("root loader", () => {
  it("reads the app handle without touching the database", () => {
    vi.stubEnv("SHOPIFY_API_KEY", "abc123");

    expect(loadFor()).toEqual({
      appHandle: "quadru",
      listing: null,
      apiKey: "abc123",
    });

    vi.unstubAllEnvs();
  });

  // The key is public (it is the client id), so this is hygiene rather than a
  // secret being kept — but root loader data is serialized into the hydration
  // payload of EVERY document, and a landing page has no App Bridge to
  // configure with it.
  it("serves no API key to a marketing document", () => {
    vi.stubEnv("SHOPIFY_API_KEY", "abc123");

    expect(loadFor("/").apiKey).toBeNull();
    expect(loadFor("/privacy").apiKey).toBeNull();
    expect(loadFor("/app").apiKey).toBe("abc123");

    vi.unstubAllEnvs();
  });

  it("still returns the app handle and listing everywhere, for the boundary", () => {
    expect(loadFor().appHandle).toBe("quadru");
    expect(loadFor()).toHaveProperty("listing");
    expect(loadFor("/").appHandle).toBe("quadru");
  });

  it("prefers an explicit SHOPIFY_APP_HANDLE", () => {
    vi.stubEnv("SHOPIFY_APP_HANDLE", "quadru-staging");

    expect(loadFor().appHandle).toBe("quadru-staging");

    vi.unstubAllEnvs();
  });
});

describe("root headers", () => {
  const REAUTHORIZE = "X-Shopify-API-Request-Failure-Reauthorize-Url";

  // Root owns the ErrorBoundary for everything the app does not catch closer
  // in, and React Router only consults the `headers` export of the route that
  // OWNS the boundary. With no export there it copies Set-Cookie off the thrown
  // response and discards the rest — including the header Shopify's auth
  // strategy uses to say "this session needs reauthorizing".
  it("re-emits a thrown response's headers", () => {
    const result = new Headers(
      headers({
        loaderHeaders: new Headers(),
        parentHeaders: new Headers(),
        actionHeaders: new Headers(),
        errorHeaders: new Headers({ [REAUTHORIZE]: "/auth/login" }),
      }),
    );

    expect(result.get(REAUTHORIZE)).toBe("/auth/login");
  });

  it("merges the ordinary headers when nothing was thrown", () => {
    const result = new Headers(
      headers({
        loaderHeaders: new Headers({ "X-Loader": "loader" }),
        parentHeaders: new Headers({ "X-Parent": "parent" }),
        actionHeaders: new Headers(),
        errorHeaders: undefined,
      }),
    );

    expect(result.get("X-Loader")).toBe("loader");
    expect(result.get("X-Parent")).toBe("parent");
  });
});
