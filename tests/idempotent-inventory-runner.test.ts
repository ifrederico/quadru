// P1-1.3 checkpoint B2a — the ledger-backed @idempotent inventory state machine.
// Drives runIdempotentInventoryMutation against the hand-rolled Prisma mock with
// injected send/verify/replaceBodyKey/sleep. Covers every branch, the exact
// retry/backoff bounds, the durable (never-rebuilt) verification target, the
// one-successor cap, crash/redelivery replays, and the adversarial guarded-
// transition races (a conflict-loser resolves the winner with ZERO further IO).
import { describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  runIdempotentInventoryMutation,
  type IdempotentRunnerDeps,
  type InventorySendResult,
  type VerificationReadResult,
} from "../app/.server/shopify/idempotent-inventory-runner";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const ITEM = "gid://shopify/InventoryItem/1";
const LOC = "gid://shopify/Location/1";
const BODY = '{"key":"key-1","input":{"setQuantities":[{"quantity":3}]}}';
const SUCC_BODY = '{"key":"succ-1","input":{"setQuantities":[{"quantity":3}]}}';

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
    shop: SHOP,
    variantLinkId: "link-1",
    requestBody: BODY,
    verification: verification(),
    ...overrides,
  };
}

/** A stored ProviderOperation row, used for BOTH the begin upsert stage and the
 *  loadProviderOperationIntent findUnique (superset of both selections). */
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
    shop: SHOP,
    variantLinkId: "link-1",
    sourceEventId: "evt-1",
    reconciliationResult: null,
    ...overrides,
  };
}

// Typed send/verify result builders (keep the discriminant literal narrow).
const R = {
  clean: (): InventorySendResult => ({ kind: "USER_ERRORS", userErrors: [] }),
  codes: (...c: string[]): InventorySendResult => ({
    kind: "USER_ERRORS",
    userErrors: c.map((code) => ({ code })),
  }),
  definitive: (reason = "http 422"): InventorySendResult => ({ kind: "DEFINITIVE", reason }),
  ambiguous: (reason = "timeout"): InventorySendResult => ({ kind: "AMBIGUOUS", reason }),
  localInconsistent: (reason = "invalid stored request body"): InventorySendResult => ({
    kind: "LOCAL_INCONSISTENT",
    reason,
  }),
};
const V = {
  read: (...actual: Array<number | null>): VerificationReadResult => ({ kind: "READ", actual }),
  failed: (reason = "read failed"): VerificationReadResult => ({ kind: "READ_FAILED", reason }),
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

/** Every begin returns SEND for the given stored row (upsert stage + guarded
 *  claim count 1). */
function primeSendable(row: Record<string, unknown> = stored()) {
  db.providerOperation.upsert.mockResolvedValue(row);
  db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
}

type TransitionArg = { data?: { status?: string; reconciliationResult?: unknown }; where?: unknown };

/** Find the guarded transition updateMany that set a given target status. */
function transitionTo(status: string): TransitionArg | undefined {
  const calls = db.providerOperation.updateMany.mock.calls as Array<[TransitionArg]>;
  return calls.map((c) => c[0]).find((a) => a.data?.status === status);
}

describe("runIdempotentInventoryMutation — input invariants (fail closed, no send)", () => {
  it("rejects a non-SHOPIFY provider without any send", async () => {
    const d = deps();
    const r = await runIdempotentInventoryMutation(input({ provider: "SQUARE" }), d);
    expect(r.kind).toBe("RECONCILING");
    expect(d.send).not.toHaveBeenCalled();
    expect(db.providerOperation.upsert).not.toHaveBeenCalled();
  });

  it("rejects an unsupported operation without any send", async () => {
    const d = deps();
    const r = await runIdempotentInventoryMutation(input({ operation: "inventoryFooBar" }), d);
    expect(r.kind).toBe("RECONCILING");
    expect(d.send).not.toHaveBeenCalled();
  });

  it("rejects a non-root input (predecessorKey already set) without any send", async () => {
    const d = deps();
    const r = await runIdempotentInventoryMutation(input({ predecessorKey: "some-parent" }), d);
    expect(r.kind).toBe("RECONCILING");
    expect(d.send).not.toHaveBeenCalled();
    expect(db.providerOperation.upsert).not.toHaveBeenCalled();
  });
});

describe("runIdempotentInventoryMutation — terminal-aware begin (crash redelivery, no send)", () => {
  it("terminal SUCCESS → MUTATION_SUCCESS with stored items, authorizes watermark, no send", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored({ status: "SUCCESS", attempts: 1 }));
    const d = deps();

    const r = await runIdempotentInventoryMutation(input(), d);

    expect(r.kind).toBe("MUTATION_SUCCESS");
    if (r.kind !== "MUTATION_SUCCESS") throw new Error("bad");
    expect(r.authorizesWatermark).toBe(true);
    expect(r.verificationItems).toHaveLength(1);
    expect(r.verificationItems[0].target).toBe(3);
    expect(d.send).not.toHaveBeenCalled();
    expect(db.providerOperation.updateMany).not.toHaveBeenCalled();
  });

  it("terminal VERIFIED → VERIFIED_TARGET, authorizes watermark, no send", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored({ status: "VERIFIED", attempts: 1 }));
    const d = deps();
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("VERIFIED_TARGET");
    expect(r.authorizesWatermark).toBe(true);
    expect(d.send).not.toHaveBeenCalled();
  });

  it("terminal ERROR (no CAS marker) → DEFINITIVE_ERROR, no watermark, no send", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored({ status: "ERROR", attempts: 1 }));
    const d = deps();
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("DEFINITIVE_ERROR");
    expect(r.authorizesWatermark).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
  });

  it("terminal ERROR WITH CAS_STALE marker → CAS_STALE replay (finding 2)", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stored({ status: "ERROR", attempts: 1, reconciliationResult: { outcome: "CAS_STALE" } }),
    );
    const d = deps();
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("CAS_STALE");
    if (r.kind !== "CAS_STALE") throw new Error("bad");
    expect(r.verificationItems[0].target).toBe(3);
    expect(d.send).not.toHaveBeenCalled();
  });

  it("terminal INCONSISTENT → INCONSISTENT, no watermark, no send", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored({ status: "INCONSISTENT", attempts: 1 }));
    const d = deps();
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("INCONSISTENT");
    expect(d.send).not.toHaveBeenCalled();
  });
});

describe("runIdempotentInventoryMutation — single-send outcomes", () => {
  it("clean response → MUTATION_SUCCESS via a PENDING-guarded SUCCESS transition", async () => {
    primeSendable();
    const d = deps({ send: vi.fn(async () => R.clean()) });

    const r = await runIdempotentInventoryMutation(input(), d);

    expect(r.kind).toBe("MUTATION_SUCCESS");
    if (r.kind !== "MUTATION_SUCCESS") throw new Error("bad");
    expect(r.authorizesWatermark).toBe(true);
    expect(r.verificationItems[0].target).toBe(3);
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(d.send).toHaveBeenCalledWith("key-1", BODY);
    const t = transitionTo("SUCCESS");
    expect(t?.where).toMatchObject({ status: { in: ["PENDING"] } });
  });

  it("definitive userError → DEFINITIVE_ERROR, no watermark, userErrors passed through", async () => {
    primeSendable();
    const d = deps({ send: vi.fn(async () => R.codes("INVALID_INVENTORY_ITEM")) });
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("DEFINITIVE_ERROR");
    if (r.kind !== "DEFINITIVE_ERROR") throw new Error("bad");
    expect(r.authorizesWatermark).toBe(false);
    expect(r.userErrors[0].code).toBe("INVALID_INVENTORY_ITEM");
    expect(transitionTo("ERROR")?.where).toMatchObject({ status: { in: ["PENDING"] } });
  });

  it("definitive transport → DEFINITIVE_ERROR, no watermark", async () => {
    primeSendable();
    const d = deps({ send: vi.fn(async () => R.definitive("http 422")) });
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("DEFINITIVE_ERROR");
    expect(r.authorizesWatermark).toBe(false);
  });

  it("PARAMETER_MISMATCH → INCONSISTENT, no watermark", async () => {
    primeSendable();
    const d = deps({ send: vi.fn(async () => R.codes("IDEMPOTENCY_KEY_PARAMETER_MISMATCH")) });
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("INCONSISTENT");
    expect(transitionTo("INCONSISTENT")?.where).toMatchObject({ status: { in: ["PENDING"] } });
  });

  it("unknown code → INCONSISTENT (fail closed)", async () => {
    primeSendable();
    const d = deps({ send: vi.fn(async () => R.codes("SOMETHING_NEW")) });
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("INCONSISTENT");
  });

  it("CAS_STALE → CAS_STALE resolution; ERROR persisted WITH a replayable outcome marker", async () => {
    primeSendable();
    const d = deps({ send: vi.fn(async () => R.codes("CHANGE_FROM_QUANTITY_STALE")) });
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("CAS_STALE");
    if (r.kind !== "CAS_STALE") throw new Error("bad");
    expect(r.authorizesWatermark).toBe(false);
    expect(r.verificationItems[0].base).toBe(5);
    // The ERROR transition carried the CAS identity atomically.
    const errCall = transitionTo("ERROR");
    expect((errCall?.data?.reconciliationResult as { outcome?: string })?.outcome).toBe("CAS_STALE");
  });
});

describe("runIdempotentInventoryMutation — CONCURRENT retry bounds", () => {
  it("pure CONCURRENT → exactly 2 extra sends, backoff [250,500] (<1s), then RECONCILING; same key/body", async () => {
    primeSendable();
    const send = vi.fn(async () => R.codes("IDEMPOTENCY_CONCURRENT_REQUEST"));
    const d = deps({ send });

    const r = await runIdempotentInventoryMutation(input(), d);

    expect(r.kind).toBe("RECONCILING");
    expect(send).toHaveBeenCalledTimes(3); // 1 + 2 extra
    for (const call of send.mock.calls) expect(call).toEqual(["key-1", BODY]);
    expect((d.sleep as ReturnType<typeof vi.fn>).mock.calls).toEqual([[250], [500]]);
    const totalWait = (d.sleep as ReturnType<typeof vi.fn>).mock.calls.reduce(
      (s: number, c: number[]) => s + c[0],
      0,
    );
    expect(totalWait).toBeLessThan(1000);
    expect(transitionTo("WAITING_RETRY")).toBeTruthy();
  });

  it("CONCURRENT then clean on retry → MUTATION_SUCCESS, one sleep, same key/body", async () => {
    primeSendable();
    const send = vi.fn();
    send.mockResolvedValueOnce(R.codes("IDEMPOTENCY_CONCURRENT_REQUEST"));
    send.mockResolvedValueOnce(R.clean());
    const d = deps({ send });

    const r = await runIdempotentInventoryMutation(input(), d);

    expect(r.kind).toBe("MUTATION_SUCCESS");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual(["key-1", BODY]);
    expect((d.sleep as ReturnType<typeof vi.fn>).mock.calls).toEqual([[250]]);
  });
});

describe("runIdempotentInventoryMutation — AMBIGUOUS retry bounds", () => {
  it("pure AMBIGUOUS → 2 total sends (1 retry), RECONCILING, no sleep, same key/body", async () => {
    primeSendable();
    const send = vi.fn(async () => R.ambiguous("timeout"));
    const d = deps({ send });

    const r = await runIdempotentInventoryMutation(input(), d);

    expect(r.kind).toBe("RECONCILING");
    expect(send).toHaveBeenCalledTimes(2);
    for (const call of send.mock.calls) expect(call).toEqual(["key-1", BODY]);
    expect(d.sleep).not.toHaveBeenCalled();
    expect(transitionTo("RECONCILING")).toBeTruthy();
  });
});

describe("runIdempotentInventoryMutation — LOCAL_INCONSISTENT (pre-IO corrupt body, no retry)", () => {
  it("LOCAL_INCONSISTENT → INCONSISTENT via a PENDING-guarded transition; no retry/sleep/verify", async () => {
    primeSendable();
    const send = vi.fn(async () => R.localInconsistent());
    const d = deps({ send });

    const r = await runIdempotentInventoryMutation(input(), d);

    expect(r.kind).toBe("INCONSISTENT");
    if (r.kind !== "INCONSISTENT") throw new Error("bad");
    expect(r.authorizesWatermark).toBe(false);
    expect(r.userErrors).toEqual([]);
    // Nothing landed and a resend cannot help: exactly one send, no retry/backoff.
    expect(send).toHaveBeenCalledTimes(1);
    expect(d.sleep).not.toHaveBeenCalled();
    expect(d.verify).not.toHaveBeenCalled();
    expect(transitionTo("INCONSISTENT")?.where).toMatchObject({ status: { in: ["PENDING"] } });
  });

  it("LOCAL_INCONSISTENT transition conflict → resolve the winner with ZERO further IO", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 }) // begin claim
      .mockResolvedValueOnce({ count: 0 }); // guarded INCONSISTENT transition LOSES
    db.providerOperation.findUnique.mockResolvedValue(stored({ status: "SUCCESS" }));
    const send = vi.fn(async () => R.localInconsistent("key mismatch"));
    const d = deps({ send });

    const r = await runIdempotentInventoryMutation(input(), d);

    // A concurrent worker already finalized the row → resolve that winner, never
    // clobber it, and issue no further send/sleep/verify.
    expect(r.kind).toBe("MUTATION_SUCCESS");
    expect(send).toHaveBeenCalledTimes(1);
    expect(d.sleep).not.toHaveBeenCalled();
    expect(d.verify).not.toHaveBeenCalled();
  });
});

describe("runIdempotentInventoryMutation — PREVIOUS_ATTEMPT_FAILED verification", () => {
  it("all items at target → VERIFIED_TARGET, authorizes watermark", async () => {
    primeSendable();
    const d = deps({
      send: vi.fn(async () => R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED")),
      verify: vi.fn(async () => V.read(3)), // target
    });
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("VERIFIED_TARGET");
    expect(r.authorizesWatermark).toBe(true);
    expect(transitionTo("VERIFIED")?.where).toMatchObject({ status: { in: ["RECONCILING"] } });
  });

  it("verifies against the STORED target, never a rebuilt input (durable target)", async () => {
    primeSendable(stored({ verification: verification(3) })); // stored target 3
    let seenItems: Array<{ target: number }> = [];
    const verify = vi.fn(async (its: Array<{ target: number }>) => {
      seenItems = its;
      return V.read(3);
    });
    const d = deps({ send: vi.fn(async () => R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED")), verify });
    // Caller's rebuilt input claims target 99 — must be ignored.
    const r = await runIdempotentInventoryMutation(input({ verification: verification(99) }), d);
    expect(r.kind).toBe("VERIFIED_TARGET");
    expect(seenItems[0].target).toBe(3);
  });

  it("read failure → RECONCILING (no VERIFIED, no mint)", async () => {
    primeSendable();
    const d = deps({
      send: vi.fn(async () => R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED")),
      verify: vi.fn(async () => V.failed()),
    });
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("RECONCILING");
    expect(db.providerOperation.create).not.toHaveBeenCalled();
  });

  it("item not found (null actual) → RECONCILING", async () => {
    primeSendable();
    const d = deps({
      send: vi.fn(async () => R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED")),
      verify: vi.fn(async () => V.read(null)),
    });
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("RECONCILING");
  });

  it("mixed (neither target nor base) → RECONCILING, no mint", async () => {
    primeSendable();
    const d = deps({
      send: vi.fn(async () => R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED")),
      verify: vi.fn(async () => V.read(4)), // not 3 (target) nor 5 (base)
    });
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("RECONCILING");
    expect(db.providerOperation.create).not.toHaveBeenCalled();
  });

  it("no stored verification context → RECONCILING", async () => {
    primeSendable(stored({ verification: null }));
    const verify = vi.fn(async () => V.read(3));
    const d = deps({ send: vi.fn(async () => R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED")), verify });
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("RECONCILING");
    expect(verify).not.toHaveBeenCalled();
  });

  it("base is null and not at target → RECONCILING, no mint", async () => {
    primeSendable(stored({ verification: verification(3, null) })); // base null
    const d = deps({
      send: vi.fn(async () => R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED")),
      verify: vi.fn(async () => V.read(5)),
    });
    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("RECONCILING");
    expect(db.providerOperation.create).not.toHaveBeenCalled();
  });
});

describe("runIdempotentInventoryMutation — successor mint / follow / one-successor cap", () => {
  it("proven not-landed (all at base) → mint one fresh-key successor, follow it, SUCCESS", async () => {
    // begin#1 predecessor SEND, then begin#2 successor SEND.
    db.providerOperation.upsert
      .mockResolvedValueOnce(stored())
      .mockResolvedValueOnce(
        stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", requestBody: SUCC_BODY }),
      );
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 }); // all claims/supersede win
    db.providerOperation.findUnique.mockResolvedValue(
      stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", requestBody: SUCC_BODY }),
    );

    const send = vi.fn();
    send.mockResolvedValueOnce(R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED"));
    send.mockResolvedValueOnce(R.clean());
    const d = deps({ send, verify: vi.fn(async () => V.read(5)) }); // actual == base

    const r = await runIdempotentInventoryMutation(input(), d);

    expect(r.kind).toBe("MUTATION_SUCCESS");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]).toEqual(["key-1", BODY]);
    expect(send.mock.calls[1]).toEqual(["succ-1", SUCC_BODY]);
    // Exactly one successor minted, linked to the predecessor.
    expect(db.providerOperation.create).toHaveBeenCalledTimes(1);
    expect(db.providerOperation.create.mock.calls[0][0].data.predecessorKey).toBe("key-1");
    expect(d.replaceBodyKey).toHaveBeenCalledWith(BODY, expect.any(String));
  });

  it("crash after the successor transaction → follow the EXISTING successor (no new mint)", async () => {
    db.providerOperation.upsert
      .mockResolvedValueOnce(stored())
      .mockResolvedValueOnce(
        stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", requestBody: SUCC_BODY }),
      );
    // begin#1 claim=1, reconciling checkpoint=1, supersede claim LOSES=0, begin#2 claim=1, success=1.
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    db.providerOperation.findFirst.mockResolvedValue({ idempotencyKey: "succ-1" }); // existing
    db.providerOperation.findUnique.mockResolvedValue(
      stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", requestBody: SUCC_BODY }),
    );

    const send = vi.fn();
    send.mockResolvedValueOnce(R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED"));
    send.mockResolvedValueOnce(R.clean());
    const d = deps({ send, verify: vi.fn(async () => V.read(5)) });

    const r = await runIdempotentInventoryMutation(input(), d);

    expect(r.kind).toBe("MUTATION_SUCCESS");
    expect(db.providerOperation.create).not.toHaveBeenCalled(); // loaded, not minted
    expect(send.mock.calls[1]).toEqual(["succ-1", SUCC_BODY]);
  });

  it("one-successor cap: a successor that ALSO returns PREVIOUS_FAILED at base does NOT mint → RECONCILING", async () => {
    // Start at an already-SUPERSEDED original → follow its successor, which then
    // returns PREVIOUS_FAILED at base. A successor may never mint another.
    db.providerOperation.upsert
      .mockResolvedValueOnce(stored({ status: "SUPERSEDED", reconciliationResult: { successorKey: "succ-1" } }))
      .mockResolvedValueOnce(
        stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", requestBody: SUCC_BODY }),
      );
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
    db.providerOperation.findUnique.mockResolvedValue(
      stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", requestBody: SUCC_BODY }),
    );
    const d = deps({
      send: vi.fn(async () => R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED")),
      verify: vi.fn(async () => V.read(5)), // at base
    });

    const r = await runIdempotentInventoryMutation(input(), d);

    expect(r.kind).toBe("RECONCILING");
    expect(db.providerOperation.create).not.toHaveBeenCalled();
  });

  it("a successor at TARGET still resolves VERIFIED_TARGET (target verification allowed)", async () => {
    db.providerOperation.upsert
      .mockResolvedValueOnce(stored({ status: "SUPERSEDED", reconciliationResult: { successorKey: "succ-1" } }))
      .mockResolvedValueOnce(
        stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", requestBody: SUCC_BODY }),
      );
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
    db.providerOperation.findUnique.mockResolvedValue(
      stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", requestBody: SUCC_BODY }),
    );
    const d = deps({
      send: vi.fn(async () => R.codes("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED")),
      verify: vi.fn(async () => V.read(3)), // at target
    });

    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("VERIFIED_TARGET");
  });
});

describe("runIdempotentInventoryMutation — strict-transition DB failures propagate (finding 4)", () => {
  it("a real DB error on the SUCCESS transition propagates; no double send", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 }) // begin claim
      .mockRejectedValueOnce(new Error("db down")); // SUCCESS transition
    const d = deps({ send: vi.fn(async () => R.clean()) });

    await expect(runIdempotentInventoryMutation(input(), d)).rejects.toThrow("db down");
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it("a real DB error on WAITING_RETRY propagates with no sleep", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("db down"));
    const d = deps({ send: vi.fn(async () => R.codes("IDEMPOTENCY_CONCURRENT_REQUEST")) });

    await expect(runIdempotentInventoryMutation(input(), d)).rejects.toThrow("db down");
    expect(d.sleep).not.toHaveBeenCalled();
  });
});

describe("runIdempotentInventoryMutation — adversarial guarded-transition races (resolve winner, zero further IO)", () => {
  it("clean SUCCESS wins, our CONCURRENT WAITING_RETRY loses → resolve terminal SUCCESS, no sleep, no extra send", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 }) // begin claim
      .mockResolvedValueOnce({ count: 0 }); // WAITING_RETRY loses
    db.providerOperation.findUnique.mockResolvedValue(stored({ status: "SUCCESS" }));
    const d = deps({ send: vi.fn(async () => R.codes("IDEMPOTENCY_CONCURRENT_REQUEST")) });

    const r = await runIdempotentInventoryMutation(input(), d);

    expect(r.kind).toBe("MUTATION_SUCCESS");
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(d.sleep).not.toHaveBeenCalled();
  });

  it("SUCCESS wins, our AMBIGUOUS RECONCILING loses → resolve SUCCESS, no retry", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    db.providerOperation.findUnique.mockResolvedValue(stored({ status: "SUCCESS" }));
    const d = deps({ send: vi.fn(async () => R.ambiguous()) });

    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("MUTATION_SUCCESS");
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it("VERIFIED wins, our definitive ERROR loses → resolve VERIFIED_TARGET", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    db.providerOperation.findUnique.mockResolvedValue(stored({ status: "VERIFIED" }));
    const d = deps({ send: vi.fn(async () => R.codes("INVALID_INVENTORY_ITEM")) });

    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("VERIFIED_TARGET");
  });

  it("ERROR wins, our late SUCCESS loses → resolve terminal ERROR", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    db.providerOperation.findUnique.mockResolvedValue(stored({ status: "ERROR" }));
    const d = deps({ send: vi.fn(async () => R.clean()) });

    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("DEFINITIVE_ERROR");
  });

  it("CAS_STALE winner replays on a conflict (finding 2)", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    db.providerOperation.findUnique.mockResolvedValue(
      stored({ status: "ERROR", reconciliationResult: { outcome: "CAS_STALE" } }),
    );
    const d = deps({ send: vi.fn(async () => R.clean()) });

    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("CAS_STALE");
  });

  it("conflict, winner still unexpectedly sendable → fail closed RECONCILING, no extra send", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    db.providerOperation.findUnique.mockResolvedValue(stored({ status: "PENDING" }));
    const d = deps({ send: vi.fn(async () => R.clean()) });

    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("RECONCILING");
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it("stale worker loses to SUPERSEDED with an in-flight successor → fail closed, NO send/sleep/verify (finding 1)", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 }) // begin claim
      .mockResolvedValueOnce({ count: 0 }); // WAITING_RETRY loses (row got SUPERSEDED)
    db.providerOperation.findUnique
      .mockResolvedValueOnce(
        stored({ status: "SUPERSEDED", reconciliationResult: { successorKey: "succ-1" } }),
      )
      .mockResolvedValueOnce(
        stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", status: "PENDING" }),
      ); // valid link, but still in-flight
    const d = deps({ send: vi.fn(async () => R.codes("IDEMPOTENCY_CONCURRENT_REQUEST")) });

    const r = await runIdempotentInventoryMutation(input(), d);

    expect(r.kind).toBe("RECONCILING"); // winning worker owns the successor
    expect(d.send).toHaveBeenCalledTimes(1); // only the initial send
    expect(d.sleep).not.toHaveBeenCalled();
    expect(d.verify).not.toHaveBeenCalled();
  });

  it("loses to SUPERSEDED with an ALREADY-terminal successor → resolve its result, still no successor send", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    db.providerOperation.findUnique
      .mockResolvedValueOnce(
        stored({ status: "SUPERSEDED", reconciliationResult: { successorKey: "succ-1" } }),
      )
      .mockResolvedValueOnce(
        stored({ idempotencyKey: "succ-1", predecessorKey: "key-1", status: "SUCCESS" }),
      );
    const d = deps({ send: vi.fn(async () => R.codes("IDEMPOTENCY_CONCURRENT_REQUEST")) });

    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("MUTATION_SUCCESS");
    expect(d.send).toHaveBeenCalledTimes(1); // never sent the successor
  });

  it("loses to SUPERSEDED whose terminal successor is CORRUPT → RECONCILING, no send/sleep/verify", async () => {
    db.providerOperation.upsert.mockResolvedValue(stored());
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    db.providerOperation.findUnique
      .mockResolvedValueOnce(
        stored({ status: "SUPERSEDED", reconciliationResult: { successorKey: "succ-1" } }),
      )
      .mockResolvedValueOnce(
        // Terminal SUCCESS but a drifted operation — must NOT authorize a watermark.
        stored({ idempotencyKey: "succ-1", status: "SUCCESS", operation: "inventoryAdjustQuantities" }),
      );
    const d = deps({ send: vi.fn(async () => R.codes("IDEMPOTENCY_CONCURRENT_REQUEST")) });

    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("RECONCILING");
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(d.sleep).not.toHaveBeenCalled();
    expect(d.verify).not.toHaveBeenCalled();
  });
});

describe("runIdempotentInventoryMutation — corrupt followed successor fails closed (finding 3)", () => {
  it("SUPERSEDED redelivery → successor with a drifted operation → RECONCILING, NO send", async () => {
    db.providerOperation.upsert.mockResolvedValueOnce(
      stored({ status: "SUPERSEDED", reconciliationResult: { successorKey: "succ-1" } }),
    );
    db.providerOperation.findUnique.mockResolvedValue(
      stored({
        idempotencyKey: "succ-1",
        predecessorKey: "key-1",
        operation: "inventoryAdjustQuantities", // drift from the original set op
      }),
    );
    const d = deps();

    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("RECONCILING");
    expect(d.send).not.toHaveBeenCalled();
  });

  it("SUPERSEDED redelivery → successor with a broken predecessor link → RECONCILING, NO send", async () => {
    db.providerOperation.upsert.mockResolvedValueOnce(
      stored({ status: "SUPERSEDED", reconciliationResult: { successorKey: "succ-1" } }),
    );
    db.providerOperation.findUnique.mockResolvedValue(
      stored({ idempotencyKey: "succ-1", predecessorKey: "WRONG-PREDECESSOR" }),
    );
    const d = deps();

    const r = await runIdempotentInventoryMutation(input(), d);
    expect(r.kind).toBe("RECONCILING");
    expect(d.send).not.toHaveBeenCalled();
  });
});
