import { describe, expect, it } from "vitest";

import type { ProviderCallLogRecord } from "../app/.server/provider-call-policy";
import {
  PROVIDER_CALL_TELEMETRY_FIELDS,
  PROVIDER_CALL_TELEMETRY_TYPE,
  emitProviderCallTelemetry,
  isRoutineFirstAttempt,
  redactProviderCallRecord,
} from "../app/.server/provider-telemetry";

/** A fully-populated record with every field the item asks telemetry to
 *  carry: provider, operation, latency, deadline, attempt, wait, HTTP status,
 *  GraphQL code, throttle state, provider request id, and terminal result. */
function makeRecord(
  overrides: Partial<ProviderCallLogRecord> = {},
): ProviderCallLogRecord {
  return {
    provider: "SHOPIFY",
    operation: "inventorySetQuantities",
    surface: "WORKER",
    shop: "acme.myshopify.com",
    attempt: 2,
    maxAttempts: 5,
    outcome: "THROTTLED",
    reason: "graphql THROTTLED",
    latencyMs: 42,
    elapsedMs: 1_042,
    remainingMs: 118_958,
    attemptDeadlineMs: 20_000,
    operationDeadlineMs: 120_000,
    waitMs: 800,
    httpStatus: 200,
    graphqlErrorCodes: ["THROTTLED"],
    providerRequestId: "req-abc-123",
    throttleAvailable: 12,
    throttleRestoreRate: 100,
    terminal: false,
    ...overrides,
  };
}

function collect(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line) => lines.push(line) };
}

describe("redactProviderCallRecord", () => {
  it("carries every required telemetry field plus the type tag", () => {
    const line = redactProviderCallRecord(makeRecord());
    expect(line.type).toBe(PROVIDER_CALL_TELEMETRY_TYPE);
    // The item's required columns, all present.
    expect(line).toMatchObject({
      provider: "SHOPIFY",
      operation: "inventorySetQuantities",
      latencyMs: 42,
      attemptDeadlineMs: 20_000,
      operationDeadlineMs: 120_000,
      attempt: 2,
      waitMs: 800,
      httpStatus: 200,
      graphqlErrorCodes: ["THROTTLED"],
      throttleAvailable: 12,
      throttleRestoreRate: 100,
      providerRequestId: "req-abc-123",
      outcome: "THROTTLED",
      terminal: false,
    });
    for (const field of PROVIDER_CALL_TELEMETRY_FIELDS) {
      expect(line).toHaveProperty(field);
    }
  });

  it("DROPS any field outside the allowlist (a token can never ride along)", () => {
    // Simulate a future record — or a caller — that widens the object with a
    // sensitive field. The allowlist projection must strip it. A naive
    // `{ ...record }` spread sink would leak it; this is the regression guard.
    const tainted = {
      ...makeRecord(),
      accessToken: "shpat_supersecret",
      requestBody: { sku: "TEA-001", qty: 5 },
      authorization: "Bearer shpat_supersecret",
    } as unknown as ProviderCallLogRecord;

    const line = redactProviderCallRecord(tainted);
    const serialized = JSON.stringify(line);

    expect(line).not.toHaveProperty("accessToken");
    expect(line).not.toHaveProperty("requestBody");
    expect(line).not.toHaveProperty("authorization");
    expect(serialized).not.toMatch(/token|Bearer|supersecret|requestBody/i);
    // The safe columns still survive the projection.
    expect(line.providerRequestId).toBe("req-abc-123");
  });

  it("omits undefined but preserves an explicit null absence marker", () => {
    const line = redactProviderCallRecord(
      makeRecord({ shop: undefined, httpStatus: null, providerRequestId: null }),
    );
    expect(line).not.toHaveProperty("shop");
    expect(line.httpStatus).toBeNull();
    expect(line.providerRequestId).toBeNull();
  });
});

describe("emitProviderCallTelemetry", () => {
  it("suppresses a clean first attempt by default", () => {
    const { lines, write } = collect();
    emitProviderCallTelemetry(
      makeRecord({ attempt: 1, outcome: "SUCCESS", terminal: true }),
      { write },
    );
    expect(lines).toHaveLength(0);
  });

  it("emits a first-attempt SUCCESS when verbose (the policy default)", () => {
    const { lines, write } = collect();
    emitProviderCallTelemetry(
      makeRecord({ attempt: 1, outcome: "SUCCESS", terminal: true }),
      { write, verbose: true },
    );
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).type).toBe(PROVIDER_CALL_TELEMETRY_TYPE);
  });

  it("emits a retry, a later success, and any non-success", () => {
    const { lines, write } = collect();
    emitProviderCallTelemetry(makeRecord({ attempt: 2, outcome: "THROTTLED" }), {
      write,
    });
    emitProviderCallTelemetry(
      makeRecord({ attempt: 2, outcome: "SUCCESS", terminal: true }),
      { write },
    );
    emitProviderCallTelemetry(
      makeRecord({ attempt: 1, outcome: "AMBIGUOUS", terminal: true }),
      { write },
    );
    expect(lines).toHaveLength(3);
  });

  it("never serializes a token even when one is smuggled onto the record", () => {
    const { lines, write } = collect();
    const tainted = {
      ...makeRecord({ attempt: 2 }),
      squareAccessToken: "EAAA-secret",
    } as unknown as ProviderCallLogRecord;
    emitProviderCallTelemetry(tainted, { write });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/EAAA-secret|AccessToken/i);
  });
});

describe("severity", () => {
  // Derived from the outcome, never passed in: AUTH is the one provider
  // outcome that pages (docs/monitoring.md, L5) because it will not self-heal,
  // and THROTTLED is the provider pacing us, which will.
  it("grades every outcome class", () => {
    const levelOf = (outcome: ProviderCallLogRecord["outcome"]) =>
      redactProviderCallRecord(makeRecord({ outcome })).level;

    expect(levelOf("SUCCESS")).toBe("info");
    expect(levelOf("THROTTLED")).toBe("warn");
    expect(levelOf("AUTH")).toBe("error");
    expect(levelOf("TERMINAL")).toBe("error");
    expect(levelOf("AMBIGUOUS")).toBe("error");
  });

  // `level` is not a field of ProviderCallLogRecord, so it must NOT be in the
  // allowlist — that array is a `satisfies keyof` guard over the record.
  it("is not smuggled into the record allowlist", () => {
    expect(PROVIDER_CALL_TELEMETRY_FIELDS).not.toContain("level");
  });
});

describe("isRoutineFirstAttempt", () => {
  it("is true only for a first-attempt SUCCESS", () => {
    expect(
      isRoutineFirstAttempt(makeRecord({ attempt: 1, outcome: "SUCCESS" })),
    ).toBe(true);
    expect(
      isRoutineFirstAttempt(makeRecord({ attempt: 2, outcome: "SUCCESS" })),
    ).toBe(false);
    expect(
      isRoutineFirstAttempt(makeRecord({ attempt: 1, outcome: "THROTTLED" })),
    ).toBe(false);
  });
});
