import { describe, expect, it, vi } from "vitest";

import {
  claimQueueRow,
  resolveQueuePolicy,
  type DurableQueueRow,
} from "../app/.server/durable-queue";

// The attempts cap must hold at CLAIM time, not only in failQueueRow: a
// handler that CRASHES the process (an OOM) never reaches the failure path,
// so its expired-lease row came back claimable with attempts already spent —
// which in production turned one memory-hungry job into an infinite
// crash-restart-reclaim loop. These tests pin the claim-side gate.

function makeDelegate(rows: DurableQueueRow[]) {
  return {
    findMany: vi.fn(async () => rows),
    updateMany: vi.fn(
      async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        void args; // typed for mock.calls access; lint requires a use
        return { count: 1 };
      },
    ),
  };
}

function policy() {
  return resolveQueuePolicy({
    ownerId: "worker-test",
    now: () => new Date("2026-07-26T12:00:00Z"),
    random: () => 0.5,
  });
}

function expiredLeaseRow(attempts: number): DurableQueueRow {
  return {
    id: "row-1",
    status: "PROCESSING",
    attempts,
    leaseOwner: "worker-dead",
    leaseToken: "token-dead",
    leaseExpiresAt: new Date("2026-07-26T11:00:00Z"), // long expired
    nextAttemptAt: null,
  };
}

describe("claimQueueRow — attempts cap at claim", () => {
  it("dead-letters an exhausted crash-lost row instead of re-claiming it", async () => {
    const delegate = makeDelegate([expiredLeaseRow(5)]); // attempts == max
    const finishedAt = new Date("2026-07-26T12:00:00Z");

    const leased = await claimQueueRow(delegate as never, policy(), {
      exhaustedData: { finishedAt },
    });

    expect(leased).toBeNull();
    expect(delegate.updateMany).toHaveBeenCalledTimes(1);
    const call = delegate.updateMany.mock.calls[0][0];
    // Guarded on the same compare-and-set a claim would use — race-safe.
    expect(call.where).toMatchObject({ id: "row-1", status: "PROCESSING" });
    expect(call.data).toMatchObject({
      status: "DEAD_LETTER",
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      // Queue-specific terminal metadata travels with the claim-side
      // transition too — a dead-letter here must read like any other.
      finishedAt,
    });
    expect(String(call.data.lastError)).toMatch(/crash-lost lease/);
  });

  it("still claims a row with attempts remaining", async () => {
    const delegate = makeDelegate([expiredLeaseRow(2)]);

    const leased = await claimQueueRow(delegate as never, policy());

    expect(leased).not.toBeNull();
    expect(leased?.attempts).toBe(3);
    expect(leased?.status).toBe("PROCESSING");
    const call = delegate.updateMany.mock.calls[0][0];
    expect(call.data.status).toBe("PROCESSING");
  });
});
