import { PassThrough } from "stream";
import { renderToPipeableStream } from "react-dom/server";
import { ServerRouter } from "react-router";
import { createReadableStreamFromReadable } from "@react-router/node";
import { type EntryContext } from "react-router";
import { isbot } from "isbot";
import { addDocumentResponseHeaders } from "./shopify.server";
import { ensureFrameProtection } from "./lib/frame-protection";
import { ensureWebhookInboxWorkerStarted } from "./.server/webhook-inbox-worker";

export const streamTimeout = 5000;

// Start durable worker coordination once at server boot. Every app process
// enters PostgreSQL-backed election standby; only the fenced leader starts the
// inbox and background-job loops. The call is idempotent and a no-op under test.
ensureWebhookInboxWorkerStarted();

export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  reactRouterContext: EntryContext
) {
  addDocumentResponseHeaders(request, responseHeaders);
  // Second, and only where the line above declined to act: it sets a CSP for
  // admin documents (those with a shop param) and nothing at all for the rest,
  // which is every marketing page and every error document this app serves.
  ensureFrameProtection(request, responseHeaders);
  responseHeaders.set("Cache-Control", "no-store, no-transform");

  const userAgent = request.headers.get("user-agent");
  const callbackName = isbot(userAgent ?? '')
    ? "onAllReady"
    : "onShellReady";

  return new Promise((resolve, reject) => {
    const { pipe, abort } = renderToPipeableStream(
      <ServerRouter
        context={reactRouterContext}
        url={request.url}
      />,
      {
        [callbackName]: () => {
          const body = new PassThrough();
          const stream = createReadableStreamFromReadable(body);

          responseHeaders.set("Content-Type", "text/html");
          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            })
          );
          pipe(body);
        },
        onShellError(error) {
          reject(error);
        },
        onError(error) {
          responseStatusCode = 500;
          console.error(error);
        },
      }
    );

    // Automatically timeout the React renderer after 6 seconds, which ensures
    // React has enough time to flush down the rejected boundary contents
    setTimeout(abort, streamTimeout + 1000);
  });
}
