// -----------------------------------------------------------------------
// error-detail — turning a thrown value into a line an operator can act on.
//
// The read-only CLIs (scripts/verify-catalog-links.ts and
// scripts/audit-inventory-exposure.ts) fold a failed provider read into one
// string inside their JSON report, and that string used to be built with
// `String(error)`. That is right for an Error and useless for anything else,
// because @shopify/shopify-app-react-router does not only throw Errors: its
// offline-session helper throws a BARE `Response` when a shop's offline token
// cannot be refreshed (refresh-token.ts turns a failed refresh into
// `new Response(undefined, { status: 500 })`), and the react-router admin
// client converts an HttpResponseError into a `Response` too. `String(response)`
// is the literal text "[object Response]", which is exactly what a production
// verification run reported:
//
//   "errors": ["shopify-existence: [object Response]"]
//
// From that the operator could not tell that the shop's Shopify session had
// expired. So this module serializes the parts of a Response that say what
// actually happened: the HTTP status, and the GraphQL error messages (or the
// body text) when the body carries any.
//
// Everything is truncated: a report line exists to point the operator at the
// failing shop, not to reproduce a provider payload, and an untruncated body
// would both bury the status and risk dumping catalog data into a file the
// operator may paste elsewhere.
//
// The CLIs are not the only victims. `unauthenticated.admin(shop)` is called on
// PRODUCTION sync paths too (inventory-sync.ts, catalog-rebuild-job.ts,
// reconciliation-schedule.ts), whose failure serializers were the same
// `String(error)` and whose output lands in a durable-queue attempt record or a
// ProviderOperation ledger row that an operator reads days later. Those
// serializers are synchronous, and a write path must not block on a provider
// socket just to render an error string, so they get describeThrownSync: the
// status only, no body drain. Same fix to the same bug, minus the await.
//
// This module depends on nothing. That is deliberate: the two audit cores
// (link-verification.ts, inventory-audit.ts) are provider-free by construction,
// so the helper they use to describe a failure must not drag a provider client
// (or anything that can write) into their import graph.
// -----------------------------------------------------------------------

/** Longest provider-supplied detail kept in a report line. */
const MAX_ERROR_DETAIL_LENGTH = 400;

function truncate(text: string, max = MAX_ERROR_DETAIL_LENGTH): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length <= max
    ? collapsed
    : `${collapsed.slice(0, max)} (truncated)`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The most informative one-liner a response body can yield, or null when the
 * body is empty. Prefers the GraphQL `errors[].message` list (Shopify reports
 * throttling, access-denied and query errors there, over an HTTP 200 as well as
 * a non-2xx), then the OAuth-style `error`/`error_description` pair every token
 * refresh failure uses, then the raw text. Never throws: an unparseable body
 * degrades to its own text.
 */
export function describeResponseBody(bodyText: string): string | null {
  const text = bodyText.trim();
  if (text.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return truncate(text);
  }

  if (isRecord(parsed)) {
    if (Array.isArray(parsed.errors)) {
      const messages = parsed.errors
        .map((entry) =>
          isRecord(entry) && typeof entry.message === "string"
            ? entry.message
            : null,
        )
        .filter((message): message is string => Boolean(message));
      if (messages.length > 0) return truncate(messages.join("; "));
    }
    const oauth = [parsed.error, parsed.error_description]
      .filter((value): value is string => typeof value === "string")
      .join(": ");
    if (oauth.length > 0) return truncate(oauth);
    if (typeof parsed.message === "string" && parsed.message.length > 0) {
      return truncate(parsed.message);
    }
  }

  return truncate(text);
}

/** How long describeThrown will wait for a thrown Response's body. See the
 *  deadline note on describeThrown. */
export const RESPONSE_BODY_DRAIN_TIMEOUT_MS = 2_000;

/** The status half of a Response description, which is available synchronously
 *  and is the fact an operator needs most. */
function responseStatusLine(response: Response): string {
  return `HTTP ${response.status}${
    response.statusText ? ` ${response.statusText}` : ""
  }`;
}

/**
 * Describe a thrown value WITHOUT reading a Response body.
 *
 * This is the version the production sync paths use. They serialize a failure
 * inside a catch block that runs on the write path (a durable-queue attempt
 * record, a ProviderOperation ledger row, a reconciliation report), where the
 * function doing the serializing is synchronous by construction and where
 * blocking on a provider socket to render an error message would be a far worse
 * failure than a slightly thinner message. They all used
 * `error instanceof Error ? error.message : String(error)`, and
 * `String(response)` is the literal text "[object Response]" — the exact string
 * a production run reported. `unauthenticated.admin(shop)` throws a bare
 * Response, and it is reachable from every one of those paths, so they all need
 * at least the status.
 *
 * Callers that can afford to await the body (the read-only audit CLIs) should
 * use describeThrown, which adds the GraphQL error messages.
 */
export function describeThrownSync(error: unknown): string {
  if (error instanceof Response) return responseStatusLine(error);

  if (error instanceof Error) {
    return error.message || error.name;
  }

  // A plain object with a message (a rejected non-Error, a serialized error
  // crossing a worker boundary) stringifies to "[object Object]" otherwise.
  if (isRecord(error) && typeof error.message === "string") {
    return truncate(error.message);
  }

  return truncate(String(error));
}

/**
 * Describe a thrown value for an operator-facing report line.
 *
 * Async because the interesting case, a thrown `Response`, only reveals why it
 * failed once its body is drained. The body is read from a clone so a caller
 * that still wants the original response is unaffected, and every step is
 * guarded: describing a failure must never itself throw and turn a recoverable
 * incomplete report into a crashed run.
 *
 * The drain is on a DEADLINE. A thrown Response can carry a live network stream
 * (an undici body whose server stopped sending), and `text()` on one of those
 * never settles — so an unbounded await here would hang the run INSIDE its own
 * error path, converting "the report ends with a bad message" into "the report
 * never ends", invisibly, because nothing downstream has been reached yet. The
 * status is already in hand, so the timeout costs only the detail.
 */
export async function describeThrown(error: unknown): Promise<string> {
  if (error instanceof Response) {
    const status = responseStatusLine(error);
    let detail: string | null = null;
    try {
      detail = await withDrainDeadline(error);
    } catch {
      // A consumed or unreadable body leaves the status, which is still the
      // fact the operator needs most.
      detail = null;
    }
    return detail ? `${status}: ${detail}` : status;
  }

  return describeThrownSync(error);
}

/** Drain a clone of the response, or give up. Resolves null on the deadline
 *  rather than rejecting, so the caller's catch stays reserved for a genuinely
 *  unreadable body. */
async function withDrainDeadline(response: Response): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<string | null>([
      response.clone().text().then(describeResponseBody),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), RESPONSE_BODY_DRAIN_TIMEOUT_MS);
        // Never hold the process open for a deadline that only exists to stop
        // waiting; the CLIs exit as soon as their report is written.
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
