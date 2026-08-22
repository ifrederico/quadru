import { describe, expect, it, vi } from "vitest";
import {
  GraphqlQueryError,
  HttpInternalError,
  HttpResponseError,
  HttpThrottlingError,
} from "@shopify/shopify-api";

import {
  ShopifyReadError,
  isShopifyAccessDenied,
  readShopifyResponse,
  runShopifyGraphql,
  runShopifyGraphqlRead,
  shopifyCallFailureMessage,
  shopifyCostSignal,
  shopifyThrottleSignal,
  signalFromShopifyThrown,
  topLevelGraphqlErrorCodes,
  type ShopifyGraphqlAttempt,
} from "../app/.server/shopify/call";
import {
  throttleWaitMs,
  type ProviderCallBudget,
} from "../app/.server/provider-call-policy";

// A JSON Response, defaulting to HTTP 200. Used for the RESOLVED (clean success)
// path only — the real @shopify client NEVER resolves a 200 body carrying
// top-level errors; it throws (see faithful-error helpers below).
function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

// The RAW Shopify body shape (top-level `errors` is the array directly) — the
// shape the pure extraction helpers read.
function throttledBody(cost?: {
  requestedQueryCost?: number;
  currentlyAvailable?: number;
  restoreRate?: number;
}) {
  return {
    errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
    extensions: cost
      ? {
          cost: {
            requestedQueryCost: cost.requestedQueryCost,
            throttleStatus: {
              maximumAvailable: 1000,
              currentlyAvailable: cost.currentlyAvailable,
              restoreRate: cost.restoreRate,
            },
          },
        }
      : undefined,
  };
}

// -----------------------------------------------------------------------
// Faithful thrown-error fixtures: these mirror EXACTLY what the production
// client throws. @shopify/shopify-app-react-router's admin.graphql() delegates
// to @shopify/shopify-api GraphqlClient.request, which calls throwFailedRequest
// whenever the response carries errors — a GraphqlQueryError for a top-level
// error over an HTTP 200 (including THROTTLED), an HttpThrottlingError for a
// 429, an HttpInternalError for a 5xx. The @shopify client's PROCESSED body
// nests the raw GraphQL errors under `errors.graphQLErrors`.
// -----------------------------------------------------------------------
function processedThrottleBody(cost?: {
  requestedQueryCost?: number;
  currentlyAvailable?: number;
  restoreRate?: number;
}) {
  return {
    extensions: cost
      ? {
          cost: {
            requestedQueryCost: cost.requestedQueryCost,
            throttleStatus: {
              maximumAvailable: 1000,
              currentlyAvailable: cost.currentlyAvailable,
              restoreRate: cost.restoreRate,
            },
          },
        }
      : undefined,
    errors: {
      networkStatusCode: 200,
      message: "GraphQL Client: Throttled",
      graphQLErrors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
    },
  };
}

// A top-level THROTTLED over HTTP 200 → GraphqlQueryError (thrown, never
// resolved).
function throttledError(cost?: {
  requestedQueryCost?: number;
  currentlyAvailable?: number;
  restoreRate?: number;
}): GraphqlQueryError {
  return new GraphqlQueryError({
    message: "Throttled",
    // The real client passes the raw fetch Response (status 200); its typed
    // param is a Record, so cast the faithful Response to match.
    response: new Response(null, {
      status: 200,
      headers: { "x-request-id": "req-throttle" },
    }) as unknown as Record<string, unknown>,
    headers: { "X-Request-Id": ["req-throttle"] },
    body: processedThrottleBody(cost),
  });
}

// HTTP 429 → HttpThrottlingError, carrying a numeric Retry-After (seconds).
function throttling429(retryAfter = 1): HttpThrottlingError {
  return new HttpThrottlingError({
    message: "Shopify is throttling requests",
    code: 429,
    statusText: "Too Many Requests",
    body: { errors: { networkStatusCode: 429, message: "Throttled" } },
    headers: {
      "Retry-After": [String(retryAfter)],
      "X-Request-Id": ["req-429"],
    },
    retryAfter,
  });
}

// HTTP 500 → HttpInternalError.
function internal500(): HttpInternalError {
  return new HttpInternalError({
    message: "Shopify internal error",
    code: 500,
    statusText: "Internal Server Error",
    body: { errors: { networkStatusCode: 500 } },
    headers: {},
  });
}

const OK_BODY = { data: { thing: { id: "gid://shopify/Thing/1" } } };

// The clean-success Response the react-router wrapper resolves.
function okResponse(): Response {
  return new Response(JSON.stringify(OK_BODY));
}

// A WORKER-shaped budget whose maxWait is large enough that a throttleStatus
// hint is honoured verbatim (so the scheduling assertion is exact), with a
// frozen clock + no-op sleep injected per test.
function budget(overrides: Partial<ProviderCallBudget> = {}): Partial<ProviderCallBudget> {
  return {
    attemptTimeoutMs: 1_000,
    operationTimeoutMs: 60_000,
    maxAttempts: 2,
    backoffBaseMs: 100,
    backoffMaxMs: 1_000,
    maxWaitMs: 5_000,
    ...overrides,
  };
}

function fixedClock() {
  return { now: () => 0 };
}

describe("readShopifyResponse", () => {
  it("drains and parses a JSON body", async () => {
    const attempt = await readShopifyResponse(jsonResponse(OK_BODY));
    expect(attempt).toMatchObject({ status: 200, ok: true, parseError: null });
    expect(attempt.json).toEqual(OK_BODY);
  });

  it("surfaces a parse error instead of throwing on a non-JSON body", async () => {
    const attempt = await readShopifyResponse(
      new Response("<<not json>>", { status: 200 }),
    );
    expect(attempt.json).toBeUndefined();
    expect(attempt.parseError).toBeTruthy();
  });

  it("marks an empty body as a parse error", async () => {
    const attempt = await readShopifyResponse(new Response("", { status: 200 }));
    expect(attempt.parseError).toBe("empty response body");
  });
});

describe("top-level extraction", () => {
  it("reads error codes even over an HTTP 200", () => {
    expect(topLevelGraphqlErrorCodes(throttledBody())).toEqual(["THROTTLED"]);
  });

  it("projects extensions.cost.throttleStatus", () => {
    const { throttleStatus, requestedQueryCost } = shopifyCostSignal(
      throttledBody({ requestedQueryCost: 60, currentlyAvailable: 10, restoreRate: 50 }),
    );
    expect(requestedQueryCost).toBe(60);
    expect(throttleStatus).toEqual({
      maximumAvailable: 1000,
      currentlyAvailable: 10,
      restoreRate: 50,
    });
  });

  it("ignores absent/malformed cost extensions", () => {
    expect(shopifyCostSignal({ data: {} })).toEqual({
      throttleStatus: null,
      requestedQueryCost: null,
    });
  });
});

describe("shopifyThrottleSignal (resolved-path guard)", () => {
  const attempt = (over: Partial<ShopifyGraphqlAttempt>): ShopifyGraphqlAttempt => ({
    status: 200,
    ok: true,
    headers: new Headers(),
    bodyText: "",
    json: undefined,
    parseError: null,
    ...over,
  });

  // The production client throws top-level errors rather than resolving them,
  // but this classifier still defends the resolved path: a hypothetical resolved
  // non-2xx, and a clean 200, must classify correctly.
  it("intercepts a resolved non-2xx HTTP status", () => {
    const signal = shopifyThrottleSignal(attempt({ ok: false, status: 500 }));
    expect(signal?.httpStatus).toBe(500);
  });

  it("passes a clean 200 through as success (null)", () => {
    expect(shopifyThrottleSignal(attempt({ json: OK_BODY }))).toBeNull();
  });

  it("passes a 200 with NON-throttle top-level errors through (caller classifies)", () => {
    const body = { errors: [{ extensions: { code: "SHOP_INACTIVE" } }] };
    expect(shopifyThrottleSignal(attempt({ json: body }))).toBeNull();
  });
});

describe("signalFromShopifyThrown (the production classification path)", () => {
  it("classifies a thrown GraphqlQueryError (THROTTLED over HTTP 200)", () => {
    const signal = signalFromShopifyThrown(
      throttledError({ requestedQueryCost: 60, currentlyAvailable: 10, restoreRate: 50 }),
    );
    expect(signal.httpStatus).toBe(200);
    expect(signal.graphqlErrorCodes).toEqual(["THROTTLED"]);
    expect(signal.throttleStatus).toMatchObject({
      currentlyAvailable: 10,
      restoreRate: 50,
    });
    expect(signal.requestedQueryCost).toBe(60);
    expect(signal.providerRequestId).toBe("req-throttle");
  });

  it("classifies a thrown HttpThrottlingError (429) with its Retry-After", () => {
    const signal = signalFromShopifyThrown(throttling429(2));
    expect(signal.httpStatus).toBe(429);
    expect(signal.retryAfterSeconds).toBe(2);
    expect(signal.providerRequestId).toBe("req-429");
  });

  it("classifies a thrown HttpInternalError (500) by its HTTP status", () => {
    const signal = signalFromShopifyThrown(internal500());
    expect(signal.httpStatus).toBe(500);
  });

  it("classifies a thrown HttpResponseError (403) by its HTTP status", () => {
    const denied = new HttpResponseError({
      message: "Received an error response (403 Forbidden) from Shopify",
      code: 403,
      statusText: "Forbidden",
      body: { errors: { networkStatusCode: 403 } },
      headers: {},
    });
    expect(signalFromShopifyThrown(denied).httpStatus).toBe(403);
  });

  it("classifies a thrown Response (INTERACTIVE handleClientError path) by status", () => {
    const thrown = new Response("", {
      status: 503,
      headers: { "x-request-id": "req-503" },
    });
    const signal = signalFromShopifyThrown(thrown);
    expect(signal.httpStatus).toBe(503);
    expect(signal.providerRequestId).toBe("req-503");
  });

  it("falls back to a transport signal for an AbortError", () => {
    const error = new Error("aborted");
    error.name = "AbortError";
    expect(signalFromShopifyThrown(error).transport).toBe("ABORTED");
  });

  it("falls back to NETWORK for a socket error", () => {
    expect(signalFromShopifyThrown(new Error("ECONNRESET")).transport).toBe(
      "NETWORK",
    );
  });
});

describe("runShopifyGraphql — THROTTLED detection + rescheduling (thrown error)", () => {
  it("retries a thrown top-level THROTTLED over HTTP 200 and then succeeds", async () => {
    const graphql = vi
      .fn()
      .mockRejectedValueOnce(throttledError())
      .mockResolvedValueOnce(okResponse());
    const sleep = vi.fn(async () => {});

    const { result, last } = await runShopifyGraphql({
      admin: { graphql },
      query: "query { thing { id } }",
      operation: "thing",
      idempotency: "IDEMPOTENT",
      budget: budget(),
      sleep,
      random: () => 0,
      ...fixedClock(),
    });

    expect(result.ok).toBe(true);
    expect(graphql).toHaveBeenCalledTimes(2);
    expect(last?.json).toEqual(OK_BODY);
  });

  it("schedules the backoff from the thrown error's extensions.cost.throttleStatus", async () => {
    const waits: number[] = [];
    const graphql = vi
      .fn()
      .mockRejectedValueOnce(
        throttledError({ requestedQueryCost: 60, currentlyAvailable: 10, restoreRate: 50 }),
      )
      .mockResolvedValueOnce(okResponse());

    const { result } = await runShopifyGraphql({
      admin: { graphql },
      query: "query { thing { id } }",
      operation: "thing",
      idempotency: "READ",
      budget: budget(),
      sleep: async (ms) => {
        waits.push(ms);
      },
      random: () => 0,
      ...fixedClock(),
    });

    expect(result.ok).toBe(true);
    // deficit = 60 - 10 = 50 points, restore 50/s => 1000ms, and maxWait (5s)
    // does not clamp it, so the wait equals the throttleStatus-derived hint.
    const expected = throttleWaitMs(
      { maximumAvailable: 1000, currentlyAvailable: 10, restoreRate: 50 },
      60,
    );
    expect(expected).toBe(1000);
    expect(waits).toEqual([1000]);
  });

  it("honours a thrown 429's Retry-After when scheduling the resend", async () => {
    const waits: number[] = [];
    const graphql = vi
      .fn()
      .mockRejectedValueOnce(throttling429(1))
      .mockResolvedValueOnce(okResponse());

    const { result } = await runShopifyGraphql({
      admin: { graphql },
      query: "query { thing { id } }",
      operation: "thing",
      idempotency: "READ",
      budget: budget(),
      sleep: async (ms) => {
        waits.push(ms);
      },
      random: () => 0,
      ...fixedClock(),
    });

    expect(result.ok).toBe(true);
    expect(graphql).toHaveBeenCalledTimes(2);
    // Retry-After of 1s raises the floor over the tiny jittered base.
    expect(waits).toEqual([1000]);
  });
});

describe("runShopifyGraphql — idempotency gates ambiguous retry, THROTTLED is always safe", () => {
  it("does NOT retry an ambiguous 5xx for a NON_IDEMPOTENT call", async () => {
    const graphql = vi
      .fn()
      .mockRejectedValueOnce(internal500())
      .mockResolvedValueOnce(okResponse());
    const { result } = await runShopifyGraphql({
      admin: { graphql },
      query: "mutation { m { id } }",
      operation: "m",
      idempotency: "NON_IDEMPOTENT",
      budget: budget(),
      sleep: async () => {},
      ...fixedClock(),
    });
    expect(result.ok).toBe(false);
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it("DOES retry an ambiguous 5xx for an IDEMPOTENT call", async () => {
    const graphql = vi
      .fn()
      .mockRejectedValueOnce(internal500())
      .mockResolvedValueOnce(okResponse());
    const { result } = await runShopifyGraphql({
      admin: { graphql },
      query: "mutation { m { id } }",
      operation: "m",
      idempotency: "IDEMPOTENT",
      budget: budget(),
      sleep: async () => {},
      random: () => 0,
      ...fixedClock(),
    });
    expect(result.ok).toBe(true);
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  it("retries a thrown THROTTLED even for a NON_IDEMPOTENT call (a rejected request never landed)", async () => {
    const graphql = vi
      .fn()
      .mockRejectedValueOnce(throttledError())
      .mockResolvedValueOnce(okResponse());
    const { result } = await runShopifyGraphql({
      admin: { graphql },
      query: "mutation { m { id } }",
      operation: "m",
      idempotency: "NON_IDEMPOTENT",
      budget: budget(),
      sleep: async () => {},
      random: () => 0,
      ...fixedClock(),
    });
    expect(result.ok).toBe(true);
    expect(graphql).toHaveBeenCalledTimes(2);
  });
});

// -----------------------------------------------------------------------
// The read-only entry point every non-mutating Admin call site uses (P2-9.3).
// It fixes idempotency at READ and collapses "never produced a parseable body"
// into ONE thrown Error, so a read site can keep failing closed.
// -----------------------------------------------------------------------
describe("runShopifyGraphqlRead — READ idempotency + fail-closed errors", () => {
  it("returns the parsed body on a clean response", async () => {
    const graphql = vi.fn().mockResolvedValueOnce(okResponse());
    const body = await runShopifyGraphqlRead<typeof OK_BODY>({
      admin: { graphql },
      query: "query { thing { id } }",
      operation: "thing",
      failureLabel: "Shopify thing lookup",
      budget: budget(),
      sleep: async () => {},
      ...fixedClock(),
    });
    expect(body).toEqual(OK_BODY);
  });

  it("resends a THROTTLED that arrived over an HTTP 200", async () => {
    const graphql = vi
      .fn()
      .mockRejectedValueOnce(throttledError())
      .mockResolvedValueOnce(okResponse());
    const body = await runShopifyGraphqlRead<typeof OK_BODY>({
      admin: { graphql },
      query: "query { thing { id } }",
      operation: "thing",
      failureLabel: "Shopify thing lookup",
      budget: budget(),
      sleep: async () => {},
      random: () => 0,
      ...fixedClock(),
    });
    expect(body).toEqual(OK_BODY);
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  it("resends an ambiguous 5xx, because a repeated READ cannot double-apply", async () => {
    const graphql = vi
      .fn()
      .mockRejectedValueOnce(internal500())
      .mockResolvedValueOnce(okResponse());
    const body = await runShopifyGraphqlRead<typeof OK_BODY>({
      admin: { graphql },
      query: "query { thing { id } }",
      operation: "thing",
      failureLabel: "Shopify thing lookup",
      budget: budget(),
      sleep: async () => {},
      random: () => 0,
      ...fixedClock(),
    });
    expect(body).toEqual(OK_BODY);
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  it("throws the labelled error when no attempt ever produced a response", async () => {
    const graphql = vi.fn().mockRejectedValue(internal500());
    await expect(
      runShopifyGraphqlRead({
        admin: { graphql },
        query: "query { thing { id } }",
        operation: "thing",
        failureLabel: "Shopify thing lookup",
        budget: budget(),
        sleep: async () => {},
        random: () => 0,
        ...fixedClock(),
      }),
    ).rejects.toThrow(/^Shopify thing lookup failed \(/);
  });

  it("throws the labelled error carrying the HTTP status AND the body detail on a resolved non-2xx", async () => {
    // The status on its own does not tell an operator reading a report line
    // whether the shop's token is dead or the query was rejected, so the body's
    // GraphQL error messages travel with it.
    const graphql = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ errors: [{ message: "Invalid API key or access token" }] }),
        { status: 401 },
      ),
    );
    await expect(
      runShopifyGraphqlRead({
        admin: { graphql },
        query: "query { thing { id } }",
        operation: "thing",
        failureLabel: "Shopify thing lookup",
        budget: budget({ maxAttempts: 1 }),
        sleep: async () => {},
        ...fixedClock(),
      }),
    ).rejects.toThrow(
      "Shopify thing lookup failed (HTTP 401: Invalid API key or access token)",
    );
  });

  it("keeps a non-JSON error body in the message rather than dropping it", async () => {
    const graphql = vi
      .fn()
      .mockResolvedValue(new Response("nope", { status: 503 }));
    await expect(
      runShopifyGraphqlRead({
        admin: { graphql },
        query: "query { thing { id } }",
        operation: "thing",
        failureLabel: "Shopify thing lookup",
        budget: budget({ maxAttempts: 1 }),
        sleep: async () => {},
        ...fixedClock(),
      }),
    ).rejects.toThrow("Shopify thing lookup failed (HTTP 503: nope)");
  });

  it("throws the labelled error on an unparseable body rather than returning nothing", async () => {
    const graphql = vi.fn().mockResolvedValue(new Response("<html>"));
    await expect(
      runShopifyGraphqlRead({
        admin: { graphql },
        query: "query { thing { id } }",
        operation: "thing",
        failureLabel: "Shopify thing lookup",
        budget: budget({ maxAttempts: 1 }),
        sleep: async () => {},
        ...fixedClock(),
      }),
    ).rejects.toThrow(/^Shopify thing lookup failed \(/);
  });

  it("leaves NON-throttle top-level GraphQL errors in the body for the caller to classify", async () => {
    // The read helper never usurps a caller's body semantics: an ACCESS_DENIED
    // (or any other top-level error) is handed back so the call site can raise
    // its own scopes banner instead of a generic transport failure.
    const errorBody = {
      errors: [{ message: "Access denied", extensions: { code: "ACCESS_DENIED" } }],
    };
    const graphql = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify(errorBody)));
    const body = await runShopifyGraphqlRead<typeof errorBody>({
      admin: { graphql },
      query: "query { thing { id } }",
      operation: "thing",
      failureLabel: "Shopify thing lookup",
      budget: budget(),
      sleep: async () => {},
      ...fixedClock(),
    });
    expect(body).toEqual(errorBody);
    expect(graphql).toHaveBeenCalledTimes(1);
  });
});

describe("shopifyCallFailureMessage", () => {
  it("describes a failed call without leaking a payload", async () => {
    const graphql = vi.fn().mockRejectedValue(internal500());
    const { result } = await runShopifyGraphql({
      admin: { graphql },
      query: "query { thing { id } }",
      operation: "thing",
      idempotency: "NON_IDEMPOTENT",
      budget: budget({ maxAttempts: 1 }),
      sleep: async () => {},
      ...fixedClock(),
    });
    expect(result.ok).toBe(false);
    expect(shopifyCallFailureMessage(result)).toContain("Shopify internal error");
  });
});

// -----------------------------------------------------------------------
// ShopifyReadError / isShopifyAccessDenied — the STRUCTURED classification
// surface. The thrown message now embeds a slice of the error response's body,
// which makes it useful to a human and useless as a branch condition: the old
// /access denied|access scope|permission/i regex in app.catalog.tsx could never
// match a bare "failed (403)" and could newly match an unrelated 5xx whose body
// happens to mention a permission. These tests pin the intended classification.
// -----------------------------------------------------------------------

async function readAndCatch(response: Response): Promise<unknown> {
  const graphql = vi.fn().mockResolvedValue(response);
  try {
    await runShopifyGraphqlRead({
      admin: { graphql },
      query: "query { thing { id } }",
      operation: "thing",
      failureLabel: "Shopify product list",
      budget: budget({ maxAttempts: 1 }),
      sleep: async () => {},
      ...fixedClock(),
    });
  } catch (error) {
    return error;
  }
  throw new Error("expected the read to fail");
}

describe("isShopifyAccessDenied", () => {
  it("classifies an HTTP 403 as access denied even though the message never says so", async () => {
    // The regression the message-regex missed entirely: "Shopify product list
    // failed (403)" contains none of "access denied", "access scope" or
    // "permission", so the catalog page raised a generic crash instead of the
    // reapprove-permissions banner.
    const error = await readAndCatch(new Response("", { status: 403 }));
    expect(error).toBeInstanceOf(ShopifyReadError);
    expect((error as ShopifyReadError).httpStatus).toBe(403);
    expect(isShopifyAccessDenied(error)).toBe(true);
  });

  it("classifies a top-level ACCESS_DENIED code as access denied", async () => {
    const error = await readAndCatch(
      new Response(
        JSON.stringify({
          errors: [
            { message: "not allowed", extensions: { code: "ACCESS_DENIED" } },
          ],
        }),
        { status: 401 },
      ),
    );
    expect((error as ShopifyReadError).graphqlErrorCodes).toEqual([
      "ACCESS_DENIED",
    ]);
    expect(isShopifyAccessDenied(error)).toBe(true);
  });

  it("does NOT classify an unrelated 5xx whose BODY mentions a permission", async () => {
    // The regression the widened message introduced: the body travels in the
    // message now, so a prose match would flip a Shopify outage into a
    // "reapprove your permissions" banner and send the merchant hunting for a
    // setting that is not the problem.
    const error = await readAndCatch(
      new Response(
        JSON.stringify({
          errors: [{ message: "permission service unavailable" }],
        }),
        { status: 503 },
      ),
    );
    expect((error as Error).message).toContain("permission");
    expect(isShopifyAccessDenied(error)).toBe(false);
  });

  it("does NOT classify a 401, which is a dead token rather than a missing scope", async () => {
    const error = await readAndCatch(
      new Response(JSON.stringify({ errors: [{ message: "bad token" }] }), {
        status: 401,
      }),
    );
    expect((error as ShopifyReadError).httpStatus).toBe(401);
    expect(isShopifyAccessDenied(error)).toBe(false);
  });

  it("does NOT classify a plain Error whose text happens to say access denied", async () => {
    // Only a ShopifyReadError carries the structured facts; anything else is
    // some other module's failure and must not be silently rebranded.
    expect(isShopifyAccessDenied(new Error("access denied"))).toBe(false);
    expect(isShopifyAccessDenied("access scope")).toBe(false);
  });

  it("carries the thrown error's codes when no attempt ever produced a body", async () => {
    // A top-level ACCESS_DENIED over an HTTP 200 does not RESOLVE in production:
    // the @shopify client throws a GraphqlQueryError, so the codes reach the
    // read helper only through the policy's signal.
    const graphql = vi.fn().mockRejectedValue(
      new GraphqlQueryError({
        message: "Access denied",
        response: new Response(null, { status: 200 }) as unknown as Record<
          string,
          unknown
        >,
        headers: {},
        body: {
          errors: {
            networkStatusCode: 200,
            message: "GraphQL Client: Access denied",
            graphQLErrors: [
              {
                message: "Access denied for productVariants field",
                extensions: { code: "ACCESS_DENIED" },
              },
            ],
          },
        },
      }),
    );

    let thrown: unknown;
    try {
      await runShopifyGraphqlRead({
        admin: { graphql },
        query: "query { thing { id } }",
        operation: "thing",
        failureLabel: "Shopify variant sweep",
        budget: budget({ maxAttempts: 1 }),
        sleep: async () => {},
        ...fixedClock(),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShopifyReadError);
    expect((thrown as ShopifyReadError).graphqlErrorCodes).toContain(
      "ACCESS_DENIED",
    );
    expect(isShopifyAccessDenied(thrown)).toBe(true);
  });
});
