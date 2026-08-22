import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import {
  acquireWorkerLeaderLease,
  releaseWorkerLeaderLease,
  renewWorkerLeaderLease,
  type WorkerLeaderLease,
} from "../app/.server/worker-leader";

const NOW = new Date("2026-07-30T12:00:00.000Z");

function row(overrides: Partial<WorkerLeaderLease> = {}): WorkerLeaderLease {
  return {
    id: "test-worker",
    ownerId: "owner-a",
    fencingToken: 7n,
    leaseExpiresAt: new Date(NOW.getTime() + 45_000),
    heartbeatAt: NOW,
    remainingLeaseMs: 45_000,
    ...overrides,
  };
}

function fakeDb(...results: unknown[][]) {
  const queryRaw = vi.fn(async () => results.shift() ?? []);
  return {
    db: { $queryRaw: queryRaw } as unknown as PrismaClient,
    queryRaw,
  };
}

function sqlOf(call: unknown[]): string {
  const strings = call[0] as TemplateStringsArray;
  return Array.from(strings).join(" ? ");
}

describe("worker leader lease", () => {
  it("atomically acquires an absent or expired row and advances its fence", async () => {
    const acquired = row();
    const { db, queryRaw } = fakeDb([acquired]);

    await expect(
      acquireWorkerLeaderLease(db, "owner-a", 12_345, "test-worker"),
    ).resolves.toEqual(acquired);

    const call = queryRaw.mock.calls[0];
    const sql = sqlOf(call);
    expect(sql).toContain('INSERT INTO "WorkerLeaderLease"');
    expect(sql).toContain('ON CONFLICT ("id") DO UPDATE');
    expect(sql).toContain(
      '"fencingToken" = "WorkerLeaderLease"."fencingToken" + 1',
    );
    expect(sql).toContain(
      'WHERE "WorkerLeaderLease"."leaseExpiresAt" <= (clock_timestamp() AT TIME ZONE \'UTC\')',
    );
    expect(sql).toContain('AS "remainingLeaseMs"');
    expect(call.slice(1)).toEqual([
      "test-worker",
      "owner-a",
      12_345,
      12_345,
    ]);
  });

  it("returns null while another unexpired owner holds the singleton", async () => {
    const { db } = fakeDb([]);

    await expect(
      acquireWorkerLeaderLease(db, "owner-b", 45_000, "test-worker"),
    ).resolves.toBeNull();
  });

  it("renews only a live row with the exact owner and fencing token", async () => {
    const lease = row();
    const renewed = row({
      leaseExpiresAt: new Date(NOW.getTime() + 90_000),
      heartbeatAt: new Date(NOW.getTime() + 45_000),
    });
    const { db, queryRaw } = fakeDb([renewed]);

    await expect(
      renewWorkerLeaderLease(db, lease, 22_000),
    ).resolves.toEqual(renewed);

    const call = queryRaw.mock.calls[0];
    const sql = sqlOf(call);
    expect(sql).toContain('AND "ownerId" =');
    expect(sql).toContain('AND "fencingToken" =');
    expect(sql).toContain('AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE \'UTC\')');
    expect(sql).toContain('AS "remainingLeaseMs"');
    expect(call.slice(1)).toEqual([
      22_000,
      "test-worker",
      "owner-a",
      7n,
    ]);
  });

  it("reports lease loss when a guarded renewal returns no row", async () => {
    const { db } = fakeDb([]);

    await expect(
      renewWorkerLeaderLease(db, row(), 45_000),
    ).resolves.toBeNull();
  });

  it("releases only the exact fenced owner and retains the row", async () => {
    const lease = row();
    const { db, queryRaw } = fakeDb([{ id: lease.id }]);

    await expect(releaseWorkerLeaderLease(db, lease)).resolves.toBe(true);

    const call = queryRaw.mock.calls[0];
    const sql = sqlOf(call);
    expect(sql).toContain('UPDATE "WorkerLeaderLease"');
    expect(sql).not.toContain("DELETE");
    expect(sql).toContain('"leaseExpiresAt" = (clock_timestamp() AT TIME ZONE \'UTC\')');
    expect(call.slice(1)).toEqual(["test-worker", "owner-a", 7n]);
  });

  it("rejects invalid lease durations before touching the database", async () => {
    const { db, queryRaw } = fakeDb([]);

    await expect(
      acquireWorkerLeaderLease(db, "owner-a", 0, "test-worker"),
    ).rejects.toThrow("leaseMs must be a positive finite number");
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
