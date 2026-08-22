import path from "node:path";
import { pathToFileURL } from "node:url";

// Match react-router-serve's safe default before loading React, Shopify, or
// any other framework code that branches on NODE_ENV.
process.env.NODE_ENV ??= "production";

const LOG_BASE_URL = "http://request.invalid";

/**
 * Return only the pathname from an incoming request target. Never fall back to
 * the original value: it can contain OAuth codes, Shopify session tokens, or
 * other credentials in its query string.
 *
 * @param {string} originalUrl
 */
export function requestPathname(originalUrl) {
  try {
    return new URL(originalUrl, LOG_BASE_URL).pathname;
  } catch {
    return "[invalid-path]";
  }
}

/**
 * Build a structured access-log line from an allowlist of non-sensitive
 * fields. The raw URL, query string, headers, and cookies are intentionally
 * unavailable to the returned record.
 *
 * @param {{ method: string, originalUrl: string, status: number, durationMs: number }} entry
 */
export function formatAccessLog(entry) {
  return JSON.stringify({
    type: "http",
    // Derived from the status rather than fixed, so the catch-all error alert
    // (docs/monitoring.md, L12) counts a burst of 5xx responses without needing
    // a rule of its own. 4xx is `warn`, not `error`: a merchant hitting a route
    // they cannot reach is not the app failing.
    level: entry.status >= 500 ? "error" : entry.status >= 400 ? "warn" : "info",
    method: entry.method,
    path: requestPathname(entry.originalUrl),
    status: entry.status,
    durationMs: Math.round(entry.durationMs),
  });
}

/**
 * Express middleware that emits only the allowlisted access-log record above.
 * Accepting the writer as a dependency keeps the production wiring directly
 * testable without monkey-patching console.log.
 *
 * @param {(line: string) => void} [write]
 */
export function createRequestLogger(write = console.log) {
  return (request, response, next) => {
    const startedAt = performance.now();
    response.once("finish", () => {
      write(
        formatAccessLog({
          method: request.method,
          originalUrl: request.originalUrl,
          status: response.statusCode,
          durationMs: performance.now() - startedAt,
        }),
      );
    });
    next();
  };
}

async function startServer() {
  const [
    { createRequestHandler },
    { default: compression },
    { default: express },
    build,
  ] = await Promise.all([
    import("@react-router/express"),
    import("compression"),
    import("express"),
    import("./build/server/index.js"),
  ]);
  const clientDirectory = path.resolve("build/client");
  const app = express();

  app.disable("x-powered-by");
  app.use(compression());
  app.use(
    "/assets",
    express.static(path.join(clientDirectory, "assets"), {
      immutable: true,
      maxAge: "1y",
    }),
  );
  // Hashed /assets files are immutable; other build files intentionally keep
  // Express's no-max-age default so a same-name deploy cannot remain stale.
  app.use(express.static(clientDirectory));
  app.use(express.static("public", { maxAge: "1h" }));

  // Liveness (to-do.md P2-11.4). Answers "this process is up and its event loop
  // is turning" and nothing more: no database, no build, no React Router. It is
  // deliberately a plain Express route rather than a route module, because a
  // liveness probe that goes through the request handler would fail for reasons
  // that have nothing to do with liveness, and a supervisor that restarts on
  // those is a supervisor that restarts on database trouble.
  //
  // Registered BEFORE the access logger on purpose: a probe runs every few
  // seconds forever, and its lines would otherwise be most of the access log,
  // burying the requests an incident is actually about. /readyz is a route
  // module and IS logged, because it is called by deploys, not by a timer.
  app.get("/livez", (_request, response) => {
    response
      .status(200)
      .set("Cache-Control", "no-store")
      .type("application/json")
      .send(JSON.stringify({ status: "alive" }));
  });

  app.use(createRequestLogger());

  app.all(
    "*",
    createRequestHandler({
      build,
      mode: process.env.NODE_ENV ?? "production",
    }),
  );

  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "127.0.0.1";
  const server = app.listen(port, host, () => {
    console.log(
      JSON.stringify({
        type: "lifecycle",
        level: "info",
        event: "listening",
        host,
        port,
      }),
    );
  });

  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => {
      server.close((error) => {
        if (error) {
          console.error(
            JSON.stringify({
              type: "lifecycle",
              level: "error",
              event: "shutdown-error",
              signal,
              message: error.message,
              stack: error instanceof Error ? error.stack : undefined,
            }),
          );
          process.exitCode = 1;
        }
      });
    });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await startServer();
}
