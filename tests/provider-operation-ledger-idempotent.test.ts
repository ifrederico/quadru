// P1-1.3 checkpoint A — ledger-only foundation for the Shopify @idempotent
// set/adjust state machine. Tests beginIdempotentInventoryOperation (the atomic
// terminal-aware guarded claim) and mintOrLoadSuccessor (the one-successor
// transaction), plus a regression that the GENERIC beginProviderOperation is
// unchanged (tracked/Square keep always-resend). No inventory-sync integration.
import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  beginIdempotentInventoryOperation,
  beginProviderOperation,
  beginResumableProviderOperation,
  mintOrLoadSuccessor,
  ProviderOperationParameterMismatchError,
  ProviderOperationSuccessorCapError,
  ProviderOperationSupersedeClaimLostError,
  type VerificationContext,
} from "../app/.server/provider-operation-ledger";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const ITEM = "gid://shopify/InventoryItem/1";
const LOC = "gid://shopify/Location/1";

function verification(target = 3): VerificationContext {
  return {
    authority: "ADJUST",
    items: [
      {
        variantLinkId: "link-1",
        inventoryItemId: ITEM,
        locationId: LOC,
        base: 5,
        target,
      },
    ],
  };
}

const BODY = '{"key":"key-1","input":{"changes":[{"delta":-2}]}}';

function input(overrides: Record<string, unknown> = {}) {
  return {
    provider: "SHOPIFY" as const,
    direction: "SQUARE_TO_SHOPIFY" as const,
    operation: "inventoryAdjustQuantities",
    idempotencyKey: "key-1",
    sourceEventId: "evt-1",
    shop: SHOP,
    variantLinkId: "link-1",
    requestBody: BODY,
    verification: verification(),
    ...overrides,
  };
}

/** A stored ProviderOperation row the mocked upsert returns from the stage. */
function stagedRow(overrides: Record<string, unknown> = {}) {
  return {
    status: "PENDING",
    attempts: 0,
    idempotencyKey: "key-1",
    requestBody: BODY,
    verification: verification(),
    predecessorKey: null,
    operation: "inventoryAdjustQuantities",
    direction: "SQUARE_TO_SHOPIFY",
    shop: SHOP,
    variantLinkId: "link-1",
    sourceEventId: "evt-1",
    reconciliationResult: null,
    ...overrides,
  };
}

function predecessor(overrides: Record<string, unknown> = {}) {
  return {
    provider: "SHOPIFY" as const,
    idempotencyKey: "pred-1",
    direction: "SQUARE_TO_SHOPIFY" as const,
    operation: "inventoryAdjustQuantities",
    shop: SHOP,
    variantLinkId: "link-1",
    sourceEventId: "evt-1",
    verification: verification(),
    predecessorKey: null as string | null,
    ...overrides,
  };
}

function p2002() {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "6.19.3",
  });
}

describe("beginIdempotentInventoryOperation — atomic terminal-aware claim", () => {
  it("new sendable row → SEND with stored key/body/verification; attempt claimed", async () => {
    db.providerOperation.upsert.mockResolvedValue(stagedRow());
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });

    const r = await beginIdempotentInventoryOperation(input());

    expect(r.kind).toBe("SEND");
    if (r.kind !== "SEND") throw new Error("expected SEND");
    expect(r.execution.idempotencyKey).toBe("key-1");
    expect(r.execution.requestBody).toBe(BODY);
    expect(r.execution.verification).toEqual(verification());
    expect(r.execution.isReplay).toBe(false);
    expect(r.execution.attempts).toBe(1);
    // The claim is a status-guarded conditional update.
    expect(db.providerOperation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ["PENDING", "RECONCILING", "WAITING_RETRY"] },
        }),
        data: expect.objectContaining({
          status: "PENDING",
          attempts: { increment: 1 },
        }),
      }),
    );
  });

  it("replay returns the STORED body/verification, never the caller's rebuild", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({
        status: "RECONCILING",
        attempts: 1,
        requestBody: "STORED",
        verification: verification(3),
      }),
    );
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });

    // Caller rebuilt a different body/target (e.g. a redelivery after the
    // watermark moved) — must be ignored.
    const r = await beginIdempotentInventoryOperation(
      input({ requestBody: "REBUILT", verification: verification(99) }),
    );

    expect(r.kind).toBe("SEND");
    if (r.kind !== "SEND") throw new Error("expected SEND");
    expect(r.execution.requestBody).toBe("STORED");
    expect(r.execution.verification?.items[0].target).toBe(3);
    expect(r.execution.isReplay).toBe(true);
  });

  it("terminal SUCCESS row → TERMINAL, never reopened (no claim)", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({
        status: "SUCCESS",
        attempts: 1,
        providerResponseId: "provider-response-1",
      }),
    );

    const r = await beginIdempotentInventoryOperation(input());

    expect(r.kind).toBe("TERMINAL");
    if (r.kind === "TERMINAL") expect(r.status).toBe("SUCCESS");
    expect(db.providerOperation.updateMany).not.toHaveBeenCalled();
  });

  it("SUPERSEDED row → FOLLOW_SUCCESSOR(successorKey), no claim", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({
        status: "SUPERSEDED",
        reconciliationResult: { successorKey: "succ-1" },
      }),
    );

    const r = await beginIdempotentInventoryOperation(input());

    expect(r).toEqual({ kind: "FOLLOW_SUCCESSOR", successorKey: "succ-1" });
    expect(db.providerOperation.updateMany).not.toHaveBeenCalled();
  });

  it("lost race: read PENDING, another worker finalized SUCCESS → TERMINAL SUCCESS, zero send", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({ status: "PENDING" }),
    );
    db.providerOperation.updateMany.mockResolvedValue({ count: 0 }); // guarded claim loses
    db.providerOperation.findUnique.mockResolvedValue({
      status: "SUCCESS",
      verification: verification(),
      reconciliationResult: null,
    });

    const r = await beginIdempotentInventoryOperation(input());

    expect(r.kind).toBe("TERMINAL");
    if (r.kind === "TERMINAL") expect(r.status).toBe("SUCCESS");
    // Claim attempted then lost; winner re-read. Caller sends only on SEND → 0 IO.
    expect(db.providerOperation.updateMany).toHaveBeenCalledTimes(1);
    expect(db.providerOperation.findUnique).toHaveBeenCalledTimes(1);
  });

  it("lost race with an unexpected winner state → fail closed TERMINAL (no send)", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({ status: "PENDING" }),
    );
    db.providerOperation.updateMany.mockResolvedValue({ count: 0 });
    db.providerOperation.findUnique.mockResolvedValue({
      status: "PENDING", // unexpected: still sendable yet our claim matched 0
      verification: verification(),
      reconciliationResult: null,
    });

    const r = await beginIdempotentInventoryOperation(input());

    expect(r.kind).toBe("TERMINAL");
  });

  it("immutable-intent guard: a different sourceEventId under the same key throws, no claim", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({ attempts: 1, sourceEventId: "evt-OTHER" }),
    );

    await expect(
      beginIdempotentInventoryOperation(input({ sourceEventId: "evt-1" })),
    ).rejects.toBeInstanceOf(ProviderOperationParameterMismatchError);
    expect(db.providerOperation.updateMany).not.toHaveBeenCalled();
  });
});

describe("mintOrLoadSuccessor — atomic one-successor", () => {
  it("mints via a conditional guarded claim + create; predecessor→SUPERSEDED, minted=true", async () => {
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 }); // claim wins
    const buildBody = vi.fn((k: string) =>
      JSON.stringify({ key: k, input: { changes: [{ delta: -2 }] } }),
    );

    const r = await mintOrLoadSuccessor(predecessor(), buildBody, {
      verified: false,
      actual: 5,
      base: 5,
      target: 3,
    });

    expect(r.minted).toBe(true);
    // Predecessor superseded via a claim guarded on predecessorKey:null + a
    // supersedable status (never overwrites a concurrent terminal finalizer).
    const claim = db.providerOperation.updateMany.mock.calls[0][0];
    expect(claim.where).toMatchObject({
      provider: "SHOPIFY",
      idempotencyKey: "pred-1",
      predecessorKey: null,
      status: { in: ["PENDING", "RECONCILING"] },
    });
    expect(claim.data.status).toBe("SUPERSEDED");
    expect(claim.data.reconciliationResult.successorKey).toBe(r.successorKey);
    // Successor staged: fresh key, predecessor link, same verification, attempts 0.
    const cre = db.providerOperation.create.mock.calls[0][0];
    expect(cre.data.idempotencyKey).toBe(r.successorKey);
    expect(cre.data.predecessorKey).toBe("pred-1");
    expect(cre.data.status).toBe("PENDING");
    expect(cre.data.attempts).toBe(0);
    expect(cre.data.verification).toEqual(verification());
    expect(buildBody).toHaveBeenCalledWith(r.successorKey);
  });

  it("one-successor cap: a predecessor that is ITSELF a successor is refused before any write", async () => {
    const buildBody = vi.fn();

    await expect(
      mintOrLoadSuccessor(
        predecessor({ predecessorKey: "grandparent-key" }),
        buildBody,
        {},
      ),
    ).rejects.toBeInstanceOf(ProviderOperationSuccessorCapError);

    // No transaction, no claim, no create, no body build.
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.providerOperation.updateMany).not.toHaveBeenCalled();
    expect(db.providerOperation.create).not.toHaveBeenCalled();
    expect(buildBody).not.toHaveBeenCalled();
  });

  it("claim lost (count 0) with NO existing successor → fail closed: no create, no overwrite", async () => {
    db.providerOperation.updateMany.mockResolvedValue({ count: 0 }); // concurrent finalizer won
    db.providerOperation.findFirst.mockResolvedValue(null); // no successor exists

    await expect(
      mintOrLoadSuccessor(predecessor(), (k) => JSON.stringify({ key: k }), {}),
    ).rejects.toBeInstanceOf(ProviderOperationSupersedeClaimLostError);

    expect(db.providerOperation.create).not.toHaveBeenCalled();
  });

  it("lost successor race (claim count 0, successor already exists) → both resolve the SAME successor", async () => {
    db.providerOperation.updateMany.mockResolvedValue({ count: 0 });
    db.providerOperation.findFirst.mockResolvedValue({
      idempotencyKey: "succ-winner",
    });

    const r = await mintOrLoadSuccessor(
      predecessor(),
      (k) => JSON.stringify({ key: k }),
      {},
    );

    expect(r).toEqual({ successorKey: "succ-winner", minted: false });
    expect(db.providerOperation.create).not.toHaveBeenCalled();
    expect(db.providerOperation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { provider: "SHOPIFY", predecessorKey: "pred-1" },
      }),
    );
  });

  it("P2002 backstop: create loses uniqueness → load the winner, minted=false", async () => {
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
    db.providerOperation.create.mockRejectedValue(p2002());
    db.providerOperation.findFirst.mockResolvedValue({
      idempotencyKey: "succ-winner",
    });

    const r = await mintOrLoadSuccessor(
      predecessor(),
      (k) => JSON.stringify({ key: k }),
      {},
    );

    expect(r).toEqual({ successorKey: "succ-winner", minted: false });
  });

  it("transaction failure (rejects before the callback) propagates with NO model writes", async () => {
    // Stub $transaction itself to reject before ever running the callback.
    db.$transaction.mockRejectedValue(new Error("txn boom"));

    await expect(
      mintOrLoadSuccessor(predecessor(), (k) => JSON.stringify({ key: k }), {}),
    ).rejects.toThrow("txn boom");

    expect(db.providerOperation.updateMany).not.toHaveBeenCalled();
    expect(db.providerOperation.create).not.toHaveBeenCalled();
  });
});

describe("beginProviderOperation (generic) — tracked/Square regression", () => {
  it("still REOPENS a terminal SUCCESS row (never short-circuits): always-resend preserved", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({ status: "SUCCESS", attempts: 3 }),
    );

    const exec = await beginProviderOperation(input());

    // Generic begin is terminal-agnostic: it reopens and returns an execution.
    expect(exec.requestBody).toBe(BODY);
    expect(exec.attempts).toBe(4);
    expect(db.providerOperation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "PENDING",
          attempts: { increment: 1 },
        }),
      }),
    );
    // It does NOT use the guarded conditional claim.
    expect(db.providerOperation.updateMany).not.toHaveBeenCalled();
  });
});

describe("beginResumableProviderOperation (P1-1.5) — terminal-aware Square/generic begin", () => {
  it("SENDs and commits an attempt on a new/PENDING row (stored key + body)", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({ status: "PENDING", attempts: 0 }),
    );
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 }); // claim won

    const begin = await beginResumableProviderOperation(input());

    expect(begin.kind).toBe("SEND");
    if (begin.kind !== "SEND") throw new Error("expected SEND");
    expect(begin.execution.requestBody).toBe(BODY);
    expect(begin.execution.attempts).toBe(1);
    // Reopened (committed the attempt) through the STATUS-GUARDED claim, never
    // an unconditional update-by-key.
    expect(db.providerOperation.update).not.toHaveBeenCalled();
    expect(db.providerOperation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ["PENDING", "RECONCILING", "WAITING_RETRY"] },
        }),
        data: expect.objectContaining({
          status: "PENDING",
          attempts: { increment: 1 },
        }),
      }),
    );
  });

  // The TOCTOU the terminal fast path alone does NOT close: the upsert reads a
  // sendable row, and only THEN does the reopen run. Two deliveries of the same
  // Square idempotency key can interleave in that window —
  //   A: upsert → reads PENDING (sendable)
  //   B: upsert → reads PENDING, sends, Square 2xx, finalizes SUCCESS
  //   A: reopen
  // — and an UNGUARDED reopen would push the row back to PENDING and hand A a
  // SEND, re-issuing an ADJUSTMENT delta that already landed (a double-apply
  // once Square's idempotency-key retention has lapsed) while also destroying
  // the durable SUCCESS row the resume depends on.
  it("lost claim: a concurrent worker finalized SUCCESS mid-window → TERMINAL, terminal row never reopened", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({ status: "PENDING", attempts: 1 }),
    );
    db.providerOperation.updateMany.mockResolvedValue({ count: 0 }); // guarded claim loses
    db.providerOperation.findUnique.mockResolvedValue({
      status: "SUCCESS",
      requestBody: BODY,
      verification: verification(),
      reconciliationResult: { outcome: "SQUARE_CLEAN" },
    });

    const begin = await beginResumableProviderOperation(input());

    expect(begin.kind).toBe("TERMINAL");
    if (begin.kind !== "TERMINAL") throw new Error("expected TERMINAL");
    expect(begin.status).toBe("SUCCESS");
    // The WINNER's row is what we resume from — re-read, not our stale read.
    expect(begin.reconciliationResult).toEqual({ outcome: "SQUARE_CLEAN" });
    expect(db.providerOperation.findUnique).toHaveBeenCalledTimes(1);
    // Never an unconditional update: the winner's SUCCESS must survive.
    expect(db.providerOperation.update).not.toHaveBeenCalled();
    expect(db.providerOperation.updateMany).toHaveBeenCalledTimes(1);
  });

  it("lost claim to a concurrent ERROR/VERIFIED finalizer → that terminal state, no send", async () => {
    for (const status of [
      "ERROR",
      "VERIFIED",
      "INCONSISTENT",
      "SUPERSEDED",
    ] as const) {
      vi.clearAllMocks();
      db.providerOperation.upsert.mockResolvedValue(
        stagedRow({ status: "RECONCILING", attempts: 2 }),
      );
      db.providerOperation.updateMany.mockResolvedValue({ count: 0 });
      db.providerOperation.findUnique.mockResolvedValue({
        status,
        requestBody: BODY,
        verification: verification(),
        reconciliationResult: null,
      });

      const begin = await beginResumableProviderOperation(input());

      expect(begin.kind).toBe("TERMINAL");
      if (begin.kind !== "TERMINAL") throw new Error("expected TERMINAL");
      expect(begin.status).toBe(status);
      expect(db.providerOperation.update).not.toHaveBeenCalled();
    }
  });

  it("lost claim with an absent/unexpected winner → fails closed TERMINAL (no send)", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({ status: "PENDING", attempts: 1 }),
    );
    db.providerOperation.updateMany.mockResolvedValue({ count: 0 });
    db.providerOperation.findUnique.mockResolvedValue(null);

    const begin = await beginResumableProviderOperation(input());

    expect(begin.kind).toBe("TERMINAL");
    if (begin.kind !== "TERMINAL") throw new Error("expected TERMINAL");
    expect(begin.status).toBe("RECONCILING"); // not SUCCESS/VERIFIED → no watermark
    expect(db.providerOperation.update).not.toHaveBeenCalled();
  });

  it("resolves TERMINAL on an already-SUCCESS row with NO reopen and NO send-attempt commit", async () => {
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({
        status: "SUCCESS",
        attempts: 1,
        providerResponseId: "provider-response-1",
      }),
    );

    const begin = await beginResumableProviderOperation(input());

    expect(begin.kind).toBe("TERMINAL");
    if (begin.kind !== "TERMINAL") throw new Error("expected TERMINAL");
    expect(begin.status).toBe("SUCCESS");
    // The STORED verification/body come back so the caller can complete an
    // interrupted watermark commit from the ledger.
    expect(begin.requestBody).toBe(BODY);
    expect(begin.verification).toEqual(verification());
    expect(begin.providerResponseId).toBe("provider-response-1");
    // Crucially: the terminal row is NEVER reopened — nothing is re-sent.
    expect(db.providerOperation.update).not.toHaveBeenCalled();
    expect(db.providerOperation.updateMany).not.toHaveBeenCalled();
  });

  it("resolves TERMINAL (no reopen) on ERROR / INCONSISTENT / SUPERSEDED rows", async () => {
    for (const status of ["ERROR", "INCONSISTENT", "SUPERSEDED"] as const) {
      vi.clearAllMocks();
      db.providerOperation.upsert.mockResolvedValue(
        stagedRow({ status, attempts: 2 }),
      );

      const begin = await beginResumableProviderOperation(input());

      expect(begin.kind).toBe("TERMINAL");
      if (begin.kind !== "TERMINAL") throw new Error("expected TERMINAL");
      expect(begin.status).toBe(status);
      expect(db.providerOperation.update).not.toHaveBeenCalled();
    }
  });

  it("still enforces the stable-intent guard before any status change", async () => {
    // A same-key row whose stable intent (sourceEventId) differs is a bug, not a
    // legitimate resume — fail closed before touching the row.
    db.providerOperation.upsert.mockResolvedValue(
      stagedRow({ status: "SUCCESS", sourceEventId: "evt-OTHER" }),
    );

    await expect(
      beginResumableProviderOperation(input()),
    ).rejects.toBeInstanceOf(ProviderOperationParameterMismatchError);
    expect(db.providerOperation.update).not.toHaveBeenCalled();
  });
});
