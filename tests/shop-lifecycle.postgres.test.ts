import { PrismaClient, type Prisma } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { revokeAccessMock } = vi.hoisted(() => ({
  revokeAccessMock: vi.fn(),
}));
vi.mock("../app/.server/square/oauth", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/oauth")>();
  return { ...actual, revokeAccess: revokeAccessMock };
});
vi.mock("../app/shopify.server", () => ({
  unauthenticated: { admin: vi.fn() },
}));

import prisma from "../app/db.server";
import {
  disconnectSquareData,
  recordShopInstallation,
  teardownShop,
} from "../app/.server/teardown.server";
import { lockShopLifecycle } from "../app/.server/shop-lifecycle-lock";
import { drainDueReconciliations } from "../app/.server/reconciliation-schedule";

const RUN_POSTGRES_TESTS = process.env.SIDEKICK_POSTGRES_TESTS === "1";
const TEST_SHOP_PREFIX = "lifecycle-postgres-test-";
const control = new PrismaClient();

async function deleteTestRows(): Promise<void> {
  const shop = { startsWith: TEST_SHOP_PREFIX };
  await prisma.reconciliationSchedule.deleteMany({ where: { shop } });
  await prisma.squareRefreshTrigger.deleteMany({ where: { shop } });
  await prisma.webhookInbox.deleteMany({
    where: { shopOrMerchantId: { startsWith: TEST_SHOP_PREFIX } },
  });
  await prisma.session.deleteMany({ where: { shop } });
  await prisma.squareConnection.deleteMany({ where: { shop } });
  await prisma.shopInstallation.deleteMany({ where: { shop } });
}

async function waitForAdvisoryWaiters(expected: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [row] = await control.$queryRaw<Array<{ count: bigint }>>`
      SELECT count(*)::bigint AS count
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND granted = false
        AND database = (
          SELECT oid FROM pg_database WHERE datname = current_database()
        )
    `;
    if (Number(row?.count ?? 0n) >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${expected} advisory-lock waiters`);
}

function sessionData(shop: string, accessToken: string) {
  return {
    id: `offline_${shop}`,
    shop,
    state: "test",
    isOnline: false,
    accessToken,
  };
}

async function createConnection(shop: string): Promise<void> {
  await prisma.squareConnection.create({
    data: {
      shop,
      merchantId: `${shop}-merchant`,
      accessToken: "encrypted-access",
      refreshToken: "encrypted-refresh",
      expiresAt: new Date("2027-07-24T00:00:00.000Z"),
      scopes: "ITEMS_READ",
    },
  });
}

describe.runIf(RUN_POSTGRES_TESTS)(
  "shop lifecycle PostgreSQL serialization",
  () => {
    beforeEach(async () => {
      revokeAccessMock.mockReset();
      revokeAccessMock.mockResolvedValue(undefined);
      await deleteTestRows();
    });

    afterAll(async () => {
      await deleteTestRows();
      await Promise.all([prisma.$disconnect(), control.$disconnect()]);
    });

    it("a reinstall that starts during revoke finishes live with its new session intact", async () => {
      const shop = `${TEST_SHOP_PREFIX}reinstall.myshopify.com`;
      await prisma.shopInstallation.create({
        data: {
          shop,
          generation: 1,
          installedAt: new Date("2026-07-24T12:00:00.000Z"),
        },
      });
      await prisma.session.create({ data: sessionData(shop, "old-session") });
      await createConnection(shop);

      let releaseRevoke!: () => void;
      let markRevokeStarted!: () => void;
      const revokeStarted = new Promise<void>((resolve) => {
        markRevokeStarted = resolve;
      });
      const revokeReleased = new Promise<void>((resolve) => {
        releaseRevoke = resolve;
      });
      revokeAccessMock.mockImplementation(async () => {
        markRevokeStarted();
        await revokeReleased;
      });

      const teardown = teardownShop(shop, {
        reason: "uninstall",
        triggeredAt: new Date("2026-07-24T13:00:00.000Z"),
      });
      await revokeStarted;

      let sessionRestored = false;
      const reinstall = recordShopInstallation(shop, async () => {
        sessionRestored = true;
        await prisma.session.upsert({
          where: { id: `offline_${shop}` },
          create: sessionData(shop, "new-session"),
          update: { accessToken: "new-session" },
        });
      });
      await waitForAdvisoryWaiters(1);
      expect(sessionRestored).toBe(false);

      releaseRevoke();
      await Promise.all([teardown, reinstall]);

      const [installation, session] = await Promise.all([
        prisma.shopInstallation.findUniqueOrThrow({ where: { shop } }),
        prisma.session.findUniqueOrThrow({ where: { id: `offline_${shop}` } }),
      ]);
      expect(installation.generation).toBe(2);
      expect(installation.uninstalledAt).not.toBeNull();
      expect(installation.installedAt.getTime()).toBeGreaterThan(
        installation.uninstalledAt?.getTime() ?? Number.MAX_SAFE_INTEGER,
      );
      expect(session.accessToken).toBe("new-session");
    }, 15_000);

    it("an overlapping disconnect and stale schedule seed cannot leave an orphan", async () => {
      const shop = `${TEST_SHOP_PREFIX}schedule.myshopify.com`;
      await createConnection(shop);
      await prisma.reconciliationSchedule.create({
        data: { shop, runAfter: new Date("2026-07-24T12:00:00.000Z") },
      });

      let disconnect!: Promise<void>;
      let drain!: Promise<unknown>;
      await control.$transaction(async (tx: Prisma.TransactionClient) => {
        await lockShopLifecycle(tx, shop);

        disconnect = disconnectSquareData(shop);
        await waitForAdvisoryWaiters(1);

        // Its outer findMany still sees the connection because disconnect is
        // queued behind our lock. Whichever waiter PostgreSQL grants first,
        // the shared lock makes the final connection/schedule state agree.
        drain = drainDueReconciliations({
          now: () => new Date("2026-07-24T14:00:00.000Z"),
          runShop: async () => ({ shop, status: "in_sync", drift: 0 }),
        });
        await waitForAdvisoryWaiters(2);
      });
      await Promise.all([disconnect, drain]);

      const [connection, schedule] = await Promise.all([
        prisma.squareConnection.findUnique({ where: { shop } }),
        prisma.reconciliationSchedule.findUnique({ where: { shop } }),
      ]);
      expect(connection).toBeNull();
      expect(schedule).toBeNull();
    }, 15_000);
  },
);
