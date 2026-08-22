import { describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  beginProviderOperation,
  finalizeProviderOperationError,
  finalizeProviderOperationSuccess,
  hashRequestBody,
  markProviderOperationReconciling,
  ProviderOperationParameterMismatchError,
} from "../app/.server/provider-operation-ledger";

const db = prisma as unknown as PrismaMock;

// A stored ProviderOperation row the mocked upsert returns from its stage. The
// key fact this exercises: beginProviderOperation returns the STORED key/body,
// runs the stable-intent guard on every call, and derives isReplay from
// attempts (not a hash).
function stagedRow(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: "stored-key",
    requestBody: '{"stored":"body"}',
    operation: "inventoryAdjustQuantities",
    direction: "SQUARE_TO_SHOPIFY",
    shop: "shop-a.myshopify.com",
    variantLinkId: "link-1",
    sourceEventId: "event-1",
    attempts: 0,
    ...overrides,
  };
}

function beginInput(overrides: Record<string, unknown> = {}) {
  return {
    provider: "SHOPIFY" as const,
    direction: "SQUARE_TO_SHOPIFY" as const,
    operation: "inventoryAdjustQuantities",
    idempotencyKey: "stored-key",
    sourceEventId: "event-1",
    shop: "shop-a.myshopify.com",
    variantLinkId: "link-1",
    requestBody: '{"stored":"body"}',
    ...overrides,
  };
}

describe("hashRequestBody", () => {
  it("is a deterministic 64-char sha256 hex, and differs when the body differs", () => {
    const a = hashRequestBody('{"k":1}');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(hashRequestBody('{"k":1}')).toBe(a);
    expect(hashRequestBody('{"k":2}')).not.toBe(a);
  });
});

describe("beginProviderOperation — authoritative stored values + intent guard", () => {
  it("returns the STORED key + body from the staged row, not the caller's input", async () => {
    // Stage returns a row whose stored body differs from the caller's rebuild
    // (e.g. a redelivery reconstructed with a fresh occurred_at); begin must
    // return the ORIGINAL stored bytes.
    db.providerOperation.upsert.mockResolvedValueOnce(
      stagedRow({ attempts: 1, requestBody: '{"occurred_at":"ORIGINAL"}' }),
    );

    const op = await beginProviderOperation(
      beginInput({ requestBody: '{"occurred_at":"REBUILT"}' }),
    );

    expect(op.requestBody).toBe('{"occurred_at":"ORIGINAL"}');
    expect(op.idempotencyKey).toBe("stored-key");
    expect(op.isReplay).toBe(true);
  });

  it("treats a BYTE-IDENTICAL retry as a replay (isReplay from attempts>0, not a hash)", async () => {
    db.providerOperation.upsert.mockResolvedValueOnce(
      stagedRow({ attempts: 1, requestBody: '{"stored":"body"}' }),
    );

    const op = await beginProviderOperation(
      beginInput({ requestBody: '{"stored":"body"}' }),
    );

    expect(op.isReplay).toBe(true);
    expect(op.requestBody).toBe('{"stored":"body"}');
  });

  it("new row (attempts 0): isReplay false, returns stored (== input) and commits the attempt", async () => {
    // Default mock upsert echoes the create fields (attempts 0).
    const op = await beginProviderOperation(beginInput());

    expect(op.isReplay).toBe(false);
    expect(op.attempts).toBe(1);
    // Attempt committed (PENDING, attempts++) BEFORE returning / any IO.
    expect(db.providerOperation.update).toHaveBeenCalledTimes(1);
    expect(db.providerOperation.update.mock.calls[0][0].data).toMatchObject({
      status: "PENDING",
      attempts: { increment: 1 },
    });
  });

  it("fails closed on a sourceEventId collision (same key, replay, different source event)", async () => {
    db.providerOperation.upsert.mockResolvedValueOnce(
      stagedRow({ attempts: 1, sourceEventId: "event-A" }),
    );

    await expect(
      beginProviderOperation(beginInput({ sourceEventId: "event-B" })),
    ).rejects.toBeInstanceOf(ProviderOperationParameterMismatchError);

    // No attempt update, no IO could follow.
    expect(db.providerOperation.update).not.toHaveBeenCalled();
  });

  it("runs the stable-intent guard even at attempts:0 (concurrent-create window)", async () => {
    // A second caller's conflict upsert returns the first caller's row while
    // attempts is still 0. A different sourceEventId must STILL fail closed —
    // the guard is not gated by attempts/isReplay.
    db.providerOperation.upsert.mockResolvedValueOnce(
      stagedRow({ attempts: 0, sourceEventId: "event-A" }),
    );

    await expect(
      beginProviderOperation(beginInput({ sourceEventId: "event-B" })),
    ).rejects.toBeInstanceOf(ProviderOperationParameterMismatchError);

    expect(db.providerOperation.update).not.toHaveBeenCalled();
  });

  it("fails closed on a different-target collision (different variantLinkId)", async () => {
    db.providerOperation.upsert.mockResolvedValueOnce(
      stagedRow({ attempts: 0, variantLinkId: "link-A" }),
    );

    await expect(
      beginProviderOperation(beginInput({ variantLinkId: "link-B" })),
    ).rejects.toBeInstanceOf(ProviderOperationParameterMismatchError);
    expect(db.providerOperation.update).not.toHaveBeenCalled();
  });

  it("two concurrent callers, same key but different source events: exactly one proceeds", async () => {
    // Stateful mock of the unique-index atomic upsert: the first create for a
    // key wins and stores its row; every later upsert returns THAT row (the
    // `update: {}` no-op) with attempts still 0. Because the stable-intent guard
    // runs on EVERY begin (not gated by attempts), the second caller's differing
    // sourceEventId is rejected — two redeliveries of different source events
    // under one key can never both proceed.
    const store = new Map<string, Record<string, unknown>>();
    db.providerOperation.upsert.mockImplementation(
      async (args: {
        where: {
          provider_idempotencyKey: { provider: string; idempotencyKey: string };
        };
        create: Record<string, unknown>;
      }) => {
        const { provider, idempotencyKey } = args.where.provider_idempotencyKey;
        const key = `${provider}:${idempotencyKey}`;
        const existing = store.get(key);
        if (existing) return existing;
        store.set(key, args.create);
        return args.create;
      },
    );

    const results = await Promise.allSettled([
      beginProviderOperation(beginInput({ sourceEventId: "event-A" })),
      beginProviderOperation(beginInput({ sourceEventId: "event-B" })),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      ProviderOperationParameterMismatchError,
    );
  });
});

describe("markProviderOperationReconciling — strict ambiguous transition", () => {
  it("sets RECONCILING with completedAt null", async () => {
    await markProviderOperationReconciling(
      { provider: "SHOPIFY", idempotencyKey: "k" },
      "timed out",
    );

    const args = db.providerOperation.update.mock.calls[0][0];
    expect(args.data.status).toBe("RECONCILING");
    expect(args.data.error).toBe("timed out");
    expect(args.data.completedAt).toBeNull();
  });

  it("PROPAGATES a failure (strict, unlike the best-effort finalizers)", async () => {
    db.providerOperation.update.mockRejectedValueOnce(new Error("db down"));

    await expect(
      markProviderOperationReconciling(
        { provider: "SHOPIFY", idempotencyKey: "k" },
        "timed out",
      ),
    ).rejects.toThrow("db down");
  });
});

describe("finalizeProviderOperation*", () => {
  const handle = {
    provider: "SHOPIFY" as const,
    idempotencyKey: "key-1",
  };

  it("marks SUCCESS with completedAt, clears error, and records a provider request id when given", async () => {
    await finalizeProviderOperationSuccess(handle, { providerRequestId: "req-1" });

    expect(db.providerOperation.update).toHaveBeenCalledTimes(1);
    const args = db.providerOperation.update.mock.calls[0][0];
    expect(args.where).toEqual({
      provider_idempotencyKey: { provider: "SHOPIFY", idempotencyKey: "key-1" },
    });
    expect(args.data.status).toBe("SUCCESS");
    expect(args.data.providerRequestId).toBe("req-1");
    expect(args.data.error).toBeNull();
    expect(args.data.completedAt).toBeInstanceOf(Date);
  });

  it("leaves provider ids unchanged (undefined) when none are supplied", async () => {
    await finalizeProviderOperationSuccess(handle);

    const args = db.providerOperation.update.mock.calls[0][0];
    expect(args.data.providerRequestId).toBeUndefined();
    expect(args.data.providerResponseId).toBeUndefined();
  });

  it("marks ERROR with the message", async () => {
    await finalizeProviderOperationError(
      { provider: "SQUARE", idempotencyKey: "key-2" },
      "boom",
    );

    const args = db.providerOperation.update.mock.calls[0][0];
    expect(args.data.status).toBe("ERROR");
    expect(args.data.error).toBe("boom");
  });

  it("is best-effort: a finalize failure never throws — durability is the already-committed intent", async () => {
    db.providerOperation.update.mockRejectedValueOnce(new Error("db down"));

    await expect(
      finalizeProviderOperationSuccess(handle),
    ).resolves.toBeUndefined();
  });
});
