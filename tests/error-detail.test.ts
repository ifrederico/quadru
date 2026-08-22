// error-detail — turning a thrown value into a line an operator can act on.
//
// Two properties are pinned here, and both were real production defects:
//  1. A thrown bare `Response` (what @shopify/shopify-app-react-router's
//     offline-session helper throws when a shop's token cannot be refreshed)
//     must never serialize as the literal "[object Response]". The async
//     describeThrown adds the body detail; the SYNCHRONOUS describeThrownSync,
//     which the write-path serializers use, keeps at least the status.
//  2. The body drain in describeThrown is on a deadline. A thrown Response can
//     carry a live network stream whose `text()` never settles, and an
//     unbounded await there hangs the run inside its own error path.
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  RESPONSE_BODY_DRAIN_TIMEOUT_MS,
  describeResponseBody,
  describeThrown,
  describeThrownSync,
} from "../app/.server/error-detail";
import { queueErrorMessage } from "../app/.server/durable-queue";

afterEach(() => {
  vi.useRealTimers();
});

describe("describeThrownSync", () => {
  it("keeps the status of a thrown Response instead of [object Response]", () => {
    // The exact value refresh-token.ts throws for an unrefreshable session.
    const thrown = new Response(undefined, {
      status: 500,
      statusText: "Internal Server Error",
    });

    expect(String(thrown)).toContain("[object Response]");
    expect(describeThrownSync(thrown)).toBe("HTTP 500 Internal Server Error");
  });

  it("does not drain the body, so the response stays readable", async () => {
    const thrown = new Response(JSON.stringify({ errors: [{ message: "x" }] }), {
      status: 401,
    });

    expect(describeThrownSync(thrown)).toBe("HTTP 401");
    // A synchronous describer must not consume what a caller may still need.
    expect(thrown.bodyUsed).toBe(false);
    await expect(thrown.text()).resolves.toContain("errors");
  });

  it("keeps an Error's message, and falls back to its name when it has none", () => {
    expect(describeThrownSync(new Error("boom"))).toBe("boom");
    const nameless = new Error("");
    nameless.name = "WeirdError";
    expect(describeThrownSync(nameless)).toBe("WeirdError");
  });

  it("reads a message off a non-Error rejection rather than [object Object]", () => {
    expect(describeThrownSync({ message: "serialized failure" })).toBe(
      "serialized failure",
    );
    expect(describeThrownSync("plain string")).toBe("plain string");
  });
});

describe("queueErrorMessage", () => {
  it("records the status of a thrown Response in a queue's lastError", () => {
    // The durable queues write this straight into the row an operator reads
    // days later; "[object Response]" there hides an expired offline token.
    const message = queueErrorMessage(
      new Response(undefined, { status: 500, statusText: "Server Error" }),
    );
    expect(message).not.toContain("[object Response]");
    expect(message).toBe("HTTP 500 Server Error");
  });
});

describe("describeThrown", () => {
  it("adds the body's GraphQL error messages to the status", async () => {
    const thrown = new Response(
      JSON.stringify({ errors: [{ message: "Invalid access token" }] }),
      { status: 401, statusText: "Unauthorized" },
    );
    await expect(describeThrown(thrown)).resolves.toBe(
      "HTTP 401 Unauthorized: Invalid access token",
    );
  });

  it("gives up on a body that never arrives and returns the status alone", async () => {
    vi.useFakeTimers();
    // A body stream that is never enqueued to and never closed: exactly what a
    // live network body whose server stopped sending looks like. `text()` on it
    // never settles, so without the deadline this await would hang forever, and
    // it would hang INSIDE the error path where nothing reports it.
    const stalled = new Response(
      new ReadableStream({
        start() {
          // Intentionally empty: no enqueue, no close.
        },
      }),
      { status: 502, statusText: "Bad Gateway" },
    );

    const described = describeThrown(stalled);
    let settled = false;
    void described.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(RESPONSE_BODY_DRAIN_TIMEOUT_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(2);
    await expect(described).resolves.toBe("HTTP 502 Bad Gateway");
  });

  it("delegates every non-Response value to the synchronous describer", async () => {
    await expect(describeThrown(new Error("boom"))).resolves.toBe("boom");
    await expect(describeThrown({ message: "shape" })).resolves.toBe("shape");
  });
});

describe("describeResponseBody", () => {
  it("prefers GraphQL messages, then the OAuth pair, then the raw text", () => {
    expect(
      describeResponseBody(
        JSON.stringify({ errors: [{ message: "a" }, { message: "b" }] }),
      ),
    ).toBe("a; b");
    expect(
      describeResponseBody(
        JSON.stringify({ error: "invalid_grant", error_description: "expired" }),
      ),
    ).toBe("invalid_grant: expired");
    expect(describeResponseBody("<html>down</html>")).toBe("<html>down</html>");
    expect(describeResponseBody("   ")).toBeNull();
  });
});
