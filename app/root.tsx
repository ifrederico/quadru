import { useEffect, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import {
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  isRouteErrorResponse,
  useLoaderData,
  useLocation,
  useRouteError,
  useRouteLoaderData,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { appStoreUrl } from "./.server/marketing";
import {
  APP_BRIDGE_SRC,
  DEFAULT_APP_HANDLE,
  POLARIS_SRC,
  SELF_REPAIR_DELAY_MS,
  appBridgeBootstrapHtml,
  bootstrapRedirects,
  embeddedAdminAppUrl,
  errorMessageText,
  isEmbeddedAuthError,
  isEmbeddedPath,
  markSelfRepair,
  recallEmbeddedParams,
  recentSelfRepair,
  rememberEmbeddedParams,
  selfRepairUrl,
  storeHandleFromSearch,
  topWindowAdminRedirectScript,
} from "./lib/embedded-admin";

/** Public pages served on the marketing domain. They render outside the
 *  Shopify admin, so they load neither Polaris nor the admin's Inter face. */
const MARKETING_PATHS = new Set(["/", "/privacy", "/terms", "/changelog"]);

const GOOGLE_FONTS =
  "https://fonts.googleapis.com/css2" +
  "?family=Inter:opsz,wght@14..32,400..700" +
  "&display=swap";

// Runs on EVERY request, marketing pages included, so it stays a plain read of
// three environment variables: no database, no authentication, nothing that
// could add latency to a landing page or fail and take the document with it.
// The values have to come from a loader because the document needs them during
// SSR (the App Bridge script tag) and the error boundary needs them in the
// browser, where process.env does not exist.
//
// React Router serializes root loader data into the hydration payload of every
// document, so what this returns for `/` ships to anyone who loads the landing
// page. The API key is therefore returned only where the document actually
// renders it. It is the public client id, so this is hygiene rather than a
// secret being protected, but a marketing page has no reason to carry it. The
// app handle and listing URL stay unconditional: both are public constants the
// error boundary needs whichever path it fires on.
export const loader = ({ request }: LoaderFunctionArgs) => {
  const { pathname } = new URL(request.url);

  return {
    // eslint-disable-next-line no-undef
    appHandle: process.env.SHOPIFY_APP_HANDLE || DEFAULT_APP_HANDLE,
    listing: appStoreUrl(),
    // Needed by the <meta name="shopify-api-key"> App Bridge reads during SSR,
    // so it has to arrive from the server rather than from process.env in the
    // browser. Same variant split the document uses: embedded documents render
    // it, marketing documents have no App Bridge and get null.
    apiKey: MARKETING_PATHS.has(pathname)
      ? null
      : // eslint-disable-next-line no-undef
        process.env.SHOPIFY_API_KEY || null,
  };
};

// Thrown responses carry headers, and React Router only consults the `headers`
// export of the route that OWNS the boundary — root, for everything the app
// does not catch closer in. Without this export it copies Set-Cookie and drops
// the rest, including the X-Shopify-API-Request-Failure-Reauthorize-Url that
// Shopify's auth strategy puts on the 401 it throws from /auth/*. That header
// is the unambiguous "this session needs reauthorizing" signal the error
// boundary looks for; dropping it left body-sniffing as the only clue.
// (`headers` is a server-only export, so React Router strips it — and this
// import with it — from the client bundle.)
export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};

type DocumentVariant = "marketing" | "embedded" | "bare";

/** The one place the HTML document is assembled. Both the app and the error
 *  boundary render through it, because a root boundary has no parent layout to
 *  supply <html>/<head>/<body> for it: forget them there and React Router
 *  renders a second, differently broken blank page. */
function Document({
  variant,
  apiKey = null,
  children,
}: {
  variant: DocumentVariant;
  apiKey?: string | null;
  children: ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <link rel="icon" href="/favicon.ico" sizes="any" />
        {variant === "marketing" ? (
          <>
            <link rel="preconnect" href="https://fonts.googleapis.com" />
            <link
              rel="preconnect"
              href="https://fonts.gstatic.com"
              crossOrigin=""
            />
            <link rel="stylesheet" href={GOOGLE_FONTS} />
          </>
        ) : null}
        {variant === "embedded" ? (
          <>
            <link rel="preconnect" href="https://cdn.shopify.com/" />
            {/* Preload the latin Inter file the admin styles use. Its
                @font-face is font-display: swap, and s-table sizes columns
                with max-content grid tracks — so when Inter lands after
                first paint, every column re-measures and the table visibly
                jumps. Preloading lets the font win the race to first paint.
                Hash-pinned: if Shopify rotates the file this 404s harmlessly
                and the swap (with its jump) returns until the hash is
                updated. */}
            <link
              rel="preload"
              as="font"
              type="font/woff2"
              crossOrigin="anonymous"
              href="https://cdn.shopify.com/static/fonts/inter/v4/InterVariable-latin-1751944278923.woff2"
            />
            {/* App Bridge, first script in the document. This document owns
                the embedded bootstrap; app/routes/app.tsx deliberately does
                not render AppProvider, so neither CDN runtime is loaded twice.
                The App Store
                requires it in <head> ahead of every other script tag
                (https://shopify.dev/changelog/shopify-app-store-apps-require-the-latest-app-bridge),
                and the documented head is exactly this pair: the api-key meta
                App Bridge reads its configuration from, then the CDN script. */}
            {apiKey ? (
              <>
                <meta name="shopify-api-key" content={apiKey} />
                <script src={APP_BRIDGE_SRC}></script>
              </>
            ) : null}
            {/* Load Polaris before hydration so controlled inputs (e.g. the
                Report-type select) don't render blank. */}
            <script src={POLARIS_SRC}></script>
            <link
              rel="stylesheet"
              href="https://cdn.shopify.com/static/fonts/inter/v4/styles.css"
              crossOrigin=""
            />
          </>
        ) : null}
        <Meta />
        <Links />
      </head>
      <body className={variant === "marketing" ? "marketing" : undefined}>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  const { pathname, search } = useLocation();
  const { apiKey } = useLoaderData<typeof loader>();

  // Every embedded document that arrives with its shop/host params banks the
  // pair for this tab. The root boundary's self-repair reloads a stranded
  // iframe with it when the admin mounts the app without them; see
  // lib/embedded-admin.ts for the whole story.
  useEffect(() => {
    if (isEmbeddedPath(pathname)) rememberEmbeddedParams(search);
  }, [pathname, search]);

  return (
    <Document
      variant={MARKETING_PATHS.has(pathname) ? "marketing" : "embedded"}
      apiKey={apiKey}
    >
      <Outlet />
    </Document>
  );
}

/** Inline styles rather than Polaris: the boundary has to render when the CDN
 *  script never loaded, on the marketing domain as well as inside the admin,
 *  and with no stylesheet of its own. */
const PANEL: Record<string, CSSProperties> = {
  main: {
    minHeight: "100vh",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "2rem",
    fontFamily:
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
    color: "#202223",
    background: "#f6f6f7",
  },
  card: {
    maxWidth: "32rem",
    width: "100%",
    background: "#ffffff",
    border: "1px solid #e1e3e5",
    borderRadius: "0.75rem",
    padding: "2rem",
    boxShadow: "0 1px 3px rgba(0,0,0,0.08)",
  },
  title: { margin: "0 0 0.75rem", fontSize: "1.25rem", fontWeight: 650 },
  body: { margin: "0 0 1rem", lineHeight: 1.5, color: "#4a4a4a" },
  detail: { margin: 0, fontSize: "0.8125rem", color: "#6d7175" },
};

const RECOVERY: Record<string, CSSProperties> = {
  main: {
    minHeight: "100vh",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    background: "#f6f6f7",
  },
  visuallyHidden: {
    position: "absolute",
    width: "1px",
    height: "1px",
    padding: 0,
    margin: "-1px",
    overflow: "hidden",
    clip: "rect(0, 0, 0, 0)",
    whiteSpace: "nowrap",
    border: 0,
  },
};

/** The bare boundary cannot depend on Polaris, because its CDN script might
 *  not have loaded. This local spinner keeps the recovery state available. */
function RecoverySpinner() {
  return (
    <main style={RECOVERY.main}>
      <style>{`
        @keyframes quadru-auth-spinner {
          to { transform: rotate(360deg); }
        }

        .quadru-auth-spinner {
          display: block;
          width: 2rem;
          height: 2rem;
          box-sizing: border-box;
          border: 0.1875rem solid #c9cccf;
          border-top-color: #5c5f62;
          border-radius: 50%;
          animation: quadru-auth-spinner 700ms linear infinite;
        }

        @media (prefers-reduced-motion: reduce) {
          .quadru-auth-spinner {
            animation-duration: 1400ms;
          }
        }
      `}</style>
      <h1 style={RECOVERY.visuallyHidden}>Loading Quadru</h1>
      <div role="status" aria-label="Loading Quadru">
        <span className="quadru-auth-spinner" aria-hidden="true" />
      </div>
    </main>
  );
}

function Panel({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <main style={PANEL.main}>
      <div style={PANEL.card}>
        <h1 style={PANEL.title}>{title}</h1>
        {children}
      </div>
    </main>
  );
}

export function EmbeddedAuthFallback({
  escapeHatchUrl,
  listing,
}: {
  escapeHatchUrl: string | null;
  listing: string | null;
}) {
  return (
    <Panel title="Open Quadru from your Shopify admin">
      <p style={PANEL.body}>
        Quadru runs inside the Shopify admin and cannot load on its own. Open
        your admin, then choose Quadru under Apps.
      </p>
      {escapeHatchUrl ? (
        <p style={PANEL.detail}>
          <a href={escapeHatchUrl} target="_top">
            Open Quadru in your Shopify admin
          </a>
          .
        </p>
      ) : listing ? (
        <p style={PANEL.detail}>
          Not installed yet?{" "}
          <a href={listing}>Get Quadru on the Shopify App Store</a>.
        </p>
      ) : null}
    </Panel>
  );
}

/**
 * The root boundary. Without it React Router falls back to its built-in error
 * UI, which renders a bare <h1>{status}</h1>: the naked "200" merchants saw
 * when Shopify's reauthorize response bubbled up from app/routes/app.tsx.
 *
 * Two shapes of failure land here:
 *
 *  - "open this from the Shopify admin", recognised by the App Bridge
 *    bootstrap Shopify's renderAppBridge puts in the body (or a reauthorize
 *    header on a raw Response), never by a status alone. The app cannot
 *    bootstrap outside the admin iframe, and App Bridge cannot configure
 *    itself without a shop. When the shop is derivable from the URL, and
 *    Shopify's bootstrap has not already picked a destination of its own, we
 *    send the top window into the admin; otherwise we say so rather than guess
 *    a shop domain.
 *  - everything else, which gets a real page carrying whatever the route
 *    refused with, instead of a status code.
 */
export function ErrorBoundary() {
  const error = useRouteError();
  const { pathname, search } = useLocation();
  // Root's own loader data, when it ran. A child loader throwing (the common
  // case) leaves it available; root failing itself does not, hence the
  // fallbacks. It is never available via useLoaderData in a boundary.
  const rootData = useRouteLoaderData<typeof loader>("root");
  const appHandle = rootData?.appHandle || DEFAULT_APP_HANDLE;
  const listing = rootData?.listing ?? null;
  const embeddedAuth = isEmbeddedAuthError(error, pathname);
  const [failedRecovery, setFailedRecovery] = useState<{
    error: unknown;
  } | null>(null);
  // Both server and client start with the spinner. The client effect changes
  // the view only after it confirms that recovery cannot continue.
  const recoveryPending =
    embeddedAuth && failedRecovery?.error !== error;

  // Self-repair for a boundary stuck INSIDE the admin iframe, where the
  // panels below are dead ends: the injected bootstrap cannot execute in a
  // client render, and the escape-hatch link needs params the URL may not
  // have. Reloading as a document request, with the tab's banked shop/host
  // pair restored when the URL lacks its own, hands recovery back to the
  // server-rendered path (see lib/embedded-admin.ts). Delayed, so a bootstrap
  // that CAN recover navigates first and unmounts this effect; guarded, so a
  // repair that does not stick can never loop.
  useEffect(() => {
    if (!embeddedAuth) return;
    if (typeof window !== "undefined" && window.top !== window.self) {
      const target = selfRepairUrl(
        window.location.href,
        recallEmbeddedParams(),
      );
      if (target && !recentSelfRepair(pathname)) {
        const timer = window.setTimeout(() => {
          markSelfRepair(pathname);
          window.location.replace(target);
        }, SELF_REPAIR_DELAY_MS);

        return () => window.clearTimeout(timer);
      }
    }

    setFailedRecovery((current) =>
      current?.error === error ? current : { error },
    );
  }, [embeddedAuth, error, pathname]);

  if (embeddedAuth) {
    // Shopify's own bootstrap, when the thrown response carried one. Inside
    // the admin iframe this is what actually completes the reauthorization,
    // so it renders alongside the message below rather than instead of it,
    // and FIRST, ahead of anything we emit.
    const bootstrap = appBridgeBootstrapHtml(error);
    // Our automatic redirect is the fallback for a bootstrap that does not
    // redirect at all (the raw-Response reauthorize-header case brings no
    // body). When the bootstrap carries its own window.open the destination
    // there is the authoritative one, so our script stands down and cannot
    // preempt it. The user-activated escape-hatch link is different: a click
    // races nothing automatic, so it is derived unconditionally — otherwise a
    // stalled bootstrap navigation would leave the merchant with instructions
    // where a working link was promised.
    const escapeHatchHandle = storeHandleFromSearch(search);
    const escapeHatchUrl = escapeHatchHandle
      ? embeddedAdminAppUrl(escapeHatchHandle, appHandle)
      : null;
    const bootstrapHasRedirect = bootstrapRedirects(bootstrap);
    const adminUrl = bootstrapHasRedirect ? null : escapeHatchUrl;

    // No App Bridge tag of our own here, unlike the embedded variant. This
    // document exists for the failure where SHOPIFY'S bootstrap has to run, and
    // that bootstrap carries its own configured app-bridge.js tag; adding a
    // second, differently configured one to the head of the page whose whole
    // job is to complete a reauthorization is a risk with nothing to gain.
    // Root's loader data (hence the key) is also not guaranteed here.
    return (
      <Document variant="bare">
        {bootstrap ? (
          <div dangerouslySetInnerHTML={{ __html: bootstrap }} />
        ) : null}
        {adminUrl ? (
          <script
            dangerouslySetInnerHTML={{
              __html: topWindowAdminRedirectScript(adminUrl),
            }}
          />
        ) : null}
        {recoveryPending ? (
          <RecoverySpinner />
        ) : (
          <EmbeddedAuthFallback
            escapeHatchUrl={escapeHatchUrl}
            listing={listing}
          />
        )}
      </Document>
    );
  }

  const status = isRouteErrorResponse(error) ? error.status : null;
  // A route that refused the request wrote a sentence explaining why (the
  // missing-Shopify-permission gate on enabling inventory sync, the OAuth
  // session-binding check). Showing it beats a reference number: those two in
  // particular name an action the merchant must take and a security refusal,
  // and a merchant who cannot see either has no idea what to do next. Rendered
  // as text, never as HTML.
  const message = status === 404 ? null : errorMessageText(error);

  return (
    <Document variant="bare">
      <Panel title="Something went wrong">
        <p style={PANEL.body}>
          {message ??
            "Quadru could not finish loading this page. Nothing was changed. " +
              "Try again, and if it keeps happening let us know what you were doing."}
        </p>
        <p style={PANEL.detail}>
          {status === 404
            ? "That page does not exist."
            : `Reference: ${status ?? "application error"}`}
        </p>
      </Panel>
    </Document>
  );
}
