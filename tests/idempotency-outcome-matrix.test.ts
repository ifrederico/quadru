// P1-1.6 — the consolidated idempotency-OUTCOME matrix. The adapter/runner/ledger
// suites already prove each mechanism in depth; this file adds the ONE
// authoritative table that ties every idempotency STATE to its end-to-end
// resolution and — critically — whether that resolution AUTHORIZES A WATERMARK.
// It walks each Shopify idempotency state through the real runner (against the
// shared Prisma mock) and each Square send-error state through the exported
// classifier. It intentionally does NOT re-derive backoff counts, guard races, or
// ledger primitives — those live in their own suites.
import { describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import { classifySquareSendError } from "../app/.server/shopify/inventory-sync";
import {
  runIdempotentInventoryMutation,
  type IdempotentInventoryResolution,
  type IdempotentRunnerDeps,
  type InventorySendResult,
  type VerificationReadResult,
} from "../app/.server/shopify/idempotent-inventory-runner";
import { SquareApiError, SquareNotConnectedError } from "../app/.server/square/client";

const db = prisma as unknown as PrismaMock;

const ITEM = "gid://shopify/InventoryItem/1";
const LOC = "gid://shopify/Location/1";
const BODY = '{"key":"key-1","input":{"quantities":[{"quantity":3}]}}';
const SUCC_BODY = '{"key":"succ-1","input":{"quantities":[{"quantity":3}]}}';

function verification(target = 3, base: number | null = 5) {
  return {
    authority: "SET" as const,
    items: [{ variantLinkId: "link-1", inventoryItemId: ITEM, locationId: LOC, base, target }],
  };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    provider: "SHOPIFY" as const,
    direction: "SQUARE_TO_SHOPIFY" as const,
    operation: "inventorySetQuantities",
    idempotencyKey: "key-1",
    sourceEventId: "evt-1",
    shop: "shop-a.myshopify.com",
    variantLinkId: "link-1",
    requestBody: BODY,
    verification: verification(),
    ...overrides,
  };
}

function stored(overrides: Record<string, unknown> = {}) {
  return {
    provider: "SHOPIFY",
    direction: "SQUARE_TO_SHOPIFY",
    operation: "inventorySetQuantities",
    status: "PENDING",
    attempts: 0,
    idempotencyKey: "key-1",
    requestBody: BODY,
    verification: verification(),
    predecessorKey: null,
    shop: "shop-a.myshopify.com",
    variantLinkId: "link-1",
    sourceEventId: "evt-1",
    reconciliationResult: null,
    ...overrides,
  };
}

const R = {
  clean: (): InventorySendResult => ({ kind: "USER_ERRORS", userErrors: [] }),
  codes: (...c: string[]): InventorySendResult => ({
    kind: "USER_ERRORS",
    userErrors: c.map((code) => ({ code })),
  }),
  definitive: (reason = "http 422"): InventorySendResult => ({ kind: "DEFINITIVE", reason }),
  ambiguous: (reason = "timeout"): InventorySendResult => ({ kind: "AMBIGUOUS", reason }),
  localInconsistent: (): InventorySendResult => ({
    kind: "LOCAL_INCONSISTENT",
    reason: "invalid stored request body",
  }),
};
const V = {
  read: (...actual: Array<number | null>): VerificationReadResult => ({ kind: "READ", actual }),
};

function deps(overrides: Partial<IdempotentRunnerDeps> = {}): IdempotentRunnerDeps {
  return {
    send: vi.fn(async () => R.clean()),
    verify: vi.fn(async () => V.read(3)),
    replaceBodyKey: vi.fn((body: string, key: string) =>
      body.replace(/"key":"[^"]*"/, `"key":"${key}"`),
    ),
    sleep: vi.fn(async () => {}),
    ...overrides,
  };
}

function primeSendable(row: Record<string, unknown> = stored()) {
  db.providerOperation.upsert.mockResolvedValue(row);
  db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
}

// -----------------------------------------------------------------------
// Shopify: every idempotency state → end-to-end resolution + watermark.
// Each row arranges the Prisma mock + injected deps, runs the REAL runner, and
// asserts the resolution kind and whether it authorizes a watermark. Only a
// clean success or a proven-landed verification may authorize a watermark.
// -----------------------------------------------------------------------

interface MatrixCase {
  state: string;
  arrange: () => IdempotentRunnerDeps;
  runInput?: Record<string, unknown>;
  kind: IdempotentInventoryResolution["kind"];
  authorizesWatermark: boolean;
  /** Assert whether any outbound send happened (crash-after-success sends none). */
  sends: number;
}

const SHOPIFY_MATRIX: MatrixCase[] = [
  {
    state: "clean success",
    arrange: () => {
      primeSendable();
      return deps({ send: vi.fn(async () => R.clean()) });
    },
    kind: "MUTATION_SUCCESS",
    authorizesWatermark: true,
    sends: 1,
  },
  {
    state: "changed-parameter reuse (PARAMETER_MISMATCH) fails closed",
    arrange: () => {
      primeSendable();
      return deps({ send: vi.fn(async () => R.codes("IDEMPOTENCY_KEY_PARAMETER_MISMATCH")) });
    },
    kind: "INCONSISTENT",
    authorizesWatermark: false,
    sends: 1,
  },
  {
    state: "undocumented code fails closed",
    arrange: () => {
      primeSendable();
      return deps({ send: vi.fn(async () => R.codes("SOMETHING_BRAND_NEW")) });
    },
    kind: "INCONSISTENT",
    authorizesWatermark: false,
    sends: 1,
  },
  {
    state: "definitive userError — nothing landed",
    arrange: () => {
      primeSendable();
      return deps({ send: vi.fn(async () => R.codes("INVALID_INVENTORY_ITEM")) });
    },
    kind: "DEFINITIVE_ERROR",
    authorizesWatermark: false,
    sends: 1,
  },
  {
    state: "definitive transport rejection — nothing landed",
    arrange: () => {
      primeSendable();
      return deps({ send: vi.fn(async () => R.definitive()) });
    },
    kind: "DEFINITIVE_ERROR",
    authorizesWatermark: false,
    sends: 1,
  },
  {
    state: "CAS_STALE — definitive, replayable, no watermark",
    arrange: () => {
      primeSendable();
      return deps({ send: vi.fn(async () => R.codes("CHANGE_FROM_QUANTITY_STALE")) });
    },
    kind: "CAS_STALE",
    authorizesWatermark: false,
    sends: 1,
  },
  {
    state: "local-inconsistent (pre-IO corrupt body) — no retry",
    arrange: () => {
      primeSendable();
      return deps({ send: vi.fn(async () => R.localInconsistent()) });
    },
    kind: "INCONSISTENT",
    authorizesWatermark: false,
    sends: 1,
  },
  {
    state: "timeout (AMBIGUOUS) — bounded, ends RECONCILING",
    arrange: () => {
      primeSendable();
      return deps({ send: vi.fn(async () => R.ambiguous()) });
    },
    kind: "RECONCILING",
    authorizesWatermark: false,
    sends: 2, // 1 + one bounded retry
  },
  {
    state: "concurrent then clean on retry — recovery",
    arrange: () => {
      primeSendable();
      const send = vi.fn();
      send.mockResolvedValueOnce(R.codes("IDEMPOTENCY_CONCURRENT_REQUEST"));
      send.mockResolvedValueOnce(R.clean());
      return deps({ send });
    },
    kind: "MUTATION_SUCCESS",
    authorizesWatermark: true,
    sends: 2,
  },
  {
    state: "prior failure (PREVIOUS_ATTEMPT_FAILED) verified at target — recovery",
    arrange: () => {
      primeSendable();
      return deps({
        send: vi.fn(async () => R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED")),
        verify: vi.fn(async () => V.read(3)), // at target
      });
    },
    kind: "VERIFIED_TARGET",
    authorizesWatermark: true,
    sends: 1,
  },
  {
    state: "prior failure proven not-landed → mint+follow successor → success",
    arrange: () => {
      db.providerOperation.upsert
        .mockResolvedValueOnce(stored())
        .mockResolvedValueOnce(
          stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", requestBody: SUCC_BODY }),
        );
      db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
      db.providerOperation.findUnique.mockResolvedValue(
        stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", requestBody: SUCC_BODY }),
      );
      const send = vi.fn();
      send.mockResolvedValueOnce(R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED"));
      send.mockResolvedValueOnce(R.clean());
      return deps({ send, verify: vi.fn(async () => V.read(5)) }); // actual == base
    },
    kind: "MUTATION_SUCCESS",
    authorizesWatermark: true,
    sends: 2,
  },
  {
    state: "crash-after-provider-success redelivery — terminal begin, NO send",
    arrange: () => {
      db.providerOperation.upsert.mockResolvedValue(stored({ status: "SUCCESS", attempts: 1 }));
      return deps({ send: vi.fn(async () => R.clean()) });
    },
    kind: "MUTATION_SUCCESS",
    authorizesWatermark: true,
    sends: 0,
  },
  {
    state: "crash-after-ERROR redelivery — terminal begin, NO send, no watermark",
    arrange: () => {
      db.providerOperation.upsert.mockResolvedValue(stored({ status: "ERROR", attempts: 1 }));
      return deps({ send: vi.fn(async () => R.clean()) });
    },
    kind: "DEFINITIVE_ERROR",
    authorizesWatermark: false,
    sends: 0,
  },
];

describe.each(SHOPIFY_MATRIX)(
  "Shopify idempotency state matrix — $state",
  ({ arrange, runInput, kind, authorizesWatermark, sends }) => {
    it(`resolves ${kind} (authorizesWatermark=${authorizesWatermark}), ${sends} send(s)`, async () => {
      const d = arrange();
      const r = await runIdempotentInventoryMutation(input(runInput), d);
      expect(r.kind).toBe(kind);
      expect(r.authorizesWatermark).toBe(authorizesWatermark);
      expect(d.send).toHaveBeenCalledTimes(sends);
    });
  },
);

// A cross-check the invariant holds for the WHOLE table: exactly the two
// landed-proof resolutions authorize a watermark, nothing else.
describe("Shopify matrix — only landed-proof resolutions authorize a watermark", () => {
  it("MUTATION_SUCCESS and VERIFIED_TARGET ⇔ authorizesWatermark true", () => {
    for (const row of SHOPIFY_MATRIX) {
      const expected = row.kind === "MUTATION_SUCCESS" || row.kind === "VERIFIED_TARGET";
      expect(row.authorizesWatermark).toBe(expected);
    }
  });
});

// -----------------------------------------------------------------------
// Square: every send-error idempotency state → definitive vs ambiguous.
// "ambiguous" ⇒ the write MAY have landed → checkpoint RECONCILING then verify
// against Square's own counts (never assume). "definitive" ⇒ refused, nothing
// landed. Fails SAFE: anything not provably a documented non-reuse client
// rejection is ambiguous.
// -----------------------------------------------------------------------

function squareApiError(status: number, entries: Array<{ code?: string; category?: string }>) {
  return new SquareApiError(status, entries);
}

const SQUARE_MATRIX: Array<{
  state: string;
  error: unknown;
  expected: "definitive" | "ambiguous";
}> = [
  {
    state: "not connected — nothing ever sent",
    error: new SquareNotConnectedError(),
    expected: "definitive",
  },
  {
    state: "thrown network/timeout (non-SquareApiError)",
    error: new Error("socket hang up"),
    expected: "ambiguous",
  },
  {
    state: "changed-parameter reuse (IDEMPOTENCY_KEY_REUSED) — may have landed",
    error: squareApiError(409, [{ code: "IDEMPOTENCY_KEY_REUSED", category: "INVALID_REQUEST_ERROR" }]),
    expected: "ambiguous",
  },
  {
    state: "5xx server error — Square may have applied before failing",
    error: squareApiError(500, [{ category: "API_ERROR" }]),
    expected: "ambiguous",
  },
  {
    state: "API_ERROR category on a 4xx — fail safe",
    error: squareApiError(400, [{ category: "API_ERROR" }]),
    expected: "ambiguous",
  },
  {
    state: "documented 4xx AUTHENTICATION_ERROR — refused, nothing landed",
    error: squareApiError(401, [{ category: "AUTHENTICATION_ERROR" }]),
    expected: "definitive",
  },
  {
    state: "documented 4xx AUTHORIZATION_ERROR — refused",
    error: squareApiError(403, [{ category: "AUTHORIZATION_ERROR" }]),
    expected: "definitive",
  },
  {
    state: "documented 4xx INVALID_REQUEST_ERROR — refused",
    error: squareApiError(400, [{ category: "INVALID_REQUEST_ERROR", code: "BAD_REQUEST" }]),
    expected: "definitive",
  },
  {
    state: "unknown/undocumented 4xx category — fail safe (verify)",
    error: squareApiError(422, [{ category: "SOMETHING_NEW" }]),
    expected: "ambiguous",
  },
  {
    state: "4xx with no error entries at all — fail safe",
    error: squareApiError(418, []),
    expected: "ambiguous",
  },
  {
    state: "reuse code dominates even beside a definitive category",
    error: squareApiError(409, [
      { code: "IDEMPOTENCY_KEY_REUSED" },
      { category: "INVALID_REQUEST_ERROR" },
    ]),
    expected: "ambiguous",
  },
];

describe.each(SQUARE_MATRIX)(
  "Square send-error idempotency matrix — $state",
  ({ error, expected }) => {
    it(`classifies ${expected}`, () => {
      expect(classifySquareSendError(error)).toBe(expected);
    });
  },
);
