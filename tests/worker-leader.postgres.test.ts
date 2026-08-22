import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import prisma from "../app/db.server";
import {
  acquireWorkerLeaderLease,
  releaseWorkerLeaderLease,
  renewWorkerLeaderLease,
  type WorkerLeaderLease,
} from "../app/.server/worker-leader";

const RUN_POSTGRES_TESTS =
  process.env.WORKER_LEADER_POSTGRES_TESTS === "1";
const LEASE_ID = "worker-leader-postgres-test";
const control = new PrismaClient();

async function clean(): Promise<void> {
  await prisma.workerLeaderLease.deleteMany({ where: { id: LEASE_ID } });
}

describe.runIf(RUN_POSTGRES_TESTS)(
  "worker leader PostgreSQL fencing",
  () => {
    beforeEach(clean);

    afterAll(async () => {
      await clean();
      await Promise.all([prisma.$disconnect(), control.$disconnect()]);
    });

    it("allows exactly one concurrent owner, then advances the fence on release", async () => {
      const [a, b] = await Promise.all([
        acquireWorkerLeaderLease(prisma, "owner-a", 60_000, LEASE_ID),
        acquireWorkerLeaderLease(control, "owner-b", 60_000, LEASE_ID),
      ]);

      const winners = [a, b].filter(
        (lease): lease is WorkerLeaderLease => lease !== null,
      );
      expect(winners).toHaveLength(1);
      const first = winners[0]!;

      await expect(
        acquireWorkerLeaderLease(control, "contender", 60_000, LEASE_ID),
      ).resolves.toBeNull();
      await expect(
        releaseWorkerLeaderLease(prisma, first),
      ).resolves.toBe(true);

      const next = await acquireWorkerLeaderLease(
        control,
        "next-owner",
        60_000,
        LEASE_ID,
      );
      expect(next).not.toBeNull();
      expect(next?.fencingToken).toBe(first.fencingToken + 1n);
    });

    it("fences renewal by an expired owner after another process takes over", async () => {
      const first = await acquireWorkerLeaderLease(
        prisma,
        "owner-before-pause",
        100,
        LEASE_ID,
      );
      expect(first).not.toBeNull();

      await new Promise((resolve) => setTimeout(resolve, 175));

      const next = await acquireWorkerLeaderLease(
        control,
        "owner-after-expiry",
        60_000,
        LEASE_ID,
      );
      expect(next).not.toBeNull();
      expect(next?.fencingToken).toBe((first?.fencingToken ?? 0n) + 1n);

      await expect(
        renewWorkerLeaderLease(prisma, first!, 60_000),
      ).resolves.toBeNull();
      await expect(
        releaseWorkerLeaderLease(prisma, first!),
      ).resolves.toBe(false);
    });
  },
);
