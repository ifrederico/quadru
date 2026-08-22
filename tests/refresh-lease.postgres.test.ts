import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import prisma from "../app/db.server";
import {
  __refreshLeaseTestOnly,
  getLatestRefreshLog,
} from "../app/.server/square/refresh";
import type { ItemRow, RefreshLease } from "../app/.server/square/refresh";
import type { CatalogObject } from "../app/.server/square/catalog";

// Real-PostgreSQL failure-mode suite for the renewable fenced refresh lease
// (to-do.md P2-7.2 / P2-7.3). The prisma-mock refresh-lock.test.ts covers the
// same code paths, but a single-threaded in-memory map cannot exercise what
// actually protects the invariant: a genuine row-level race on the atomic
// `INSERT ... ON CONFLICT DO UPDATE ... WHERE leaseUntil <= now` acquire, the
// `FOR SHARE` fence taken inside a real write transaction, and an interactive
// transaction's rollback of a half-written item. Those are Postgres semantics,
// so they are only meaningfully tested against Postgres.
//
// Env-gated exactly like sidekick-read-model.postgres.test.ts — it is a no-op
// unless REFRESH_POSTGRES_TESTS=1 and DATABASE_URL points at a throwaway
// Postgres with the migrations applied. NOTE (P2-7.3): there is no real-Postgres
// CI harness yet; wiring this into CI is wave 3's P2-12.1. Until then it runs
// locally via `REFRESH_POSTGRES_TESTS=1 DATABASE_URL=... vitest run
// tests/refresh-lease.postgres.test.ts`.
//
// The session MUST be UTC. RefreshLock.leaseUntil is `timestamp without time
// zone`, and the lease-acquire SQL compares it against a bound Date; that
// comparison is only correct when the Postgres session runs in UTC, which is
// how production is deployed. Append `?options=-c timezone=UTC` to DATABASE_URL
// (url-encoded: `?options=-c%20timezone%3DUTC`) if your local server defaults
// to another zone — the beforeAll below fails fast with this instruction if not.
const RUN_POSTGRES_TESTS = process.env.REFRESH_POSTGRES_TESTS === "1";
const PREFIX = "refresh-lease-postgres-test-";

const {
  acquireRefreshLease,
  renewRefreshLease,
  releaseRefreshLease,
  fencedWrite,
  writeItemRow,
  RefreshLockLostError,
  REFRESH_LEASE_MS,
  STALE_RUNNING_MS,
} = __refreshLeaseTestOnly;

// A dedicated client for out-of-band setup and assertions — it stands in for
// "another process" when a test needs to plant a lease this process never held.
const control = new PrismaClient();

async function deleteTestRows(): Promise<void> {
  // SquareVariation FK-cascades from SquareItem, but delete it first anyway so
  // the suite never depends on cascade ordering.
  await control.squareVariation.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
  await control.squareItem.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
  await control.refreshLock.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
  await control.refreshLog.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
}

function createLog(
  shop: string,
  overrides: { status?: string; startedAt?: Date } = {},
) {
  return control.refreshLog.create({
    data: {
      shop,
      type: "FULL",
      status: overrides.status ?? "RUNNING",
      ...(overrides.startedAt ? { startedAt: overrides.startedAt } : {}),
    },
  });
}

/** Plant a lease row directly, as if some other process owned it. */
function seedLease(
  shop: string,
  data: {
    refreshLogId: string | null;
    ownerId: string | null;
    fencingToken: bigint;
    leaseUntil: Date;
  },
) {
  const now = new Date();
  return control.refreshLock.create({
    data: {
      shop,
      refreshLogId: data.refreshLogId,
      ownerId: data.ownerId,
      fencingToken: data.fencingToken,
      leaseUntil: data.leaseUntil,
      heartbeatAt: now,
      lockedAt: now,
    },
  });
}

function variationRow(
  squareItemId: string,
  squareVariationId: string,
  overrides: { sku?: string; priceCents?: number } = {},
): ItemRow["variations"][number] {
  return {
    squareVariationId,
    squareItemId,
    name: squareVariationId,
    sku: overrides.sku ?? null,
    ordinal: 0,
    pricingType: "FIXED_PRICING",
    priceCents: overrides.priceCents ?? 500,
    currency: "USD",
    measurementUnitId: null,
    unitName: null,
    measurementPrecision: null,
    sellable: true,
    stockable: true,
    version: null,
    sourceUpdatedAt: null,
    inventoryCounts: null,
    inventoryFetchedAt: new Date(),
    rawJson: {
      type: "ITEM_VARIATION",
      id: squareVariationId,
    } as CatalogObject,
  };
}

function itemRow(
  shop: string,
  squareItemId: string,
  overrides: {
    name?: string;
    variations?: ItemRow["variations"];
  } = {},
): ItemRow {
  const variations =
    overrides.variations ?? [variationRow(squareItemId, `${squareItemId}-V1`)];
  return {
    shop,
    squareItemId,
    name: overrides.name ?? "Item",
    description: null,
    itemType: null,
    status: "ACTIVE",
    categorySquareId: null,
    categoryName: null,
    imageUrl: null,
    presentAtAllLocations: true,
    locationIds: [],
    soldByText: "Each",
    priceMinCents: 500,
    priceMaxCents: 500,
    hasVariablePrice: false,
    currency: "USD",
    skuMin: null,
    variationCount: variations.length,
    version: 1n,
    sourceUpdatedAt: null,
    rawJson: { type: "ITEM", id: squareItemId } as CatalogObject,
    variations,
  };
}

describe.runIf(RUN_POSTGRES_TESTS)(
  "Refresh lease & generation failure modes (PostgreSQL)",
  () => {
    beforeAll(async () => {
      // The lease-acquire SQL compares a `timestamp without time zone` column
      // against a bound Date, which only works in a UTC session (see header).
      // Fail fast with a fix rather than emitting confusing "steal returned
      // null" failures on a machine whose Postgres defaults to a local zone.
      const [{ TimeZone }] = await control.$queryRawUnsafe<
        Array<{ TimeZone: string }>
      >("SHOW timezone");
      if (TimeZone !== "UTC") {
        throw new Error(
          `This suite requires a UTC Postgres session (got ${TimeZone}). ` +
            "Append '?options=-c%20timezone%3DUTC' to DATABASE_URL.",
        );
      }
    });

    beforeEach(deleteTestRows);

    afterAll(async () => {
      await deleteTestRows();
      await Promise.all([prisma.$disconnect(), control.$disconnect()]);
    });

    it("two simultaneous stale-lock contenders: exactly one wins the atomic acquire", async () => {
      const shop = `${PREFIX}contenders.myshopify.com`;
      // A FREE lease (leaseUntil in the past): both contenders legitimately read
      // it as stealable, so only Postgres row-level serialization of the single
      // ON CONFLICT statement keeps them from both winning.
      await seedLease(shop, {
        refreshLogId: null,
        ownerId: null,
        fencingToken: 100n,
        leaseUntil: new Date(Date.now() - 60_000),
      });
      // Plain string ids — no RefreshLog row is asserted here, and RefreshLock
      // .refreshLogId carries no FK, so this keeps the race to the lease alone.
      const [a, b] = await Promise.all([
        acquireRefreshLease(shop, "contender-log-a"),
        acquireRefreshLease(shop, "contender-log-b"),
      ]);

      const winners = [a, b].filter(
        (lease): lease is RefreshLease => lease !== null,
      );
      // The delete-then-recreate scheme this replaced could let both win.
      expect(winners).toHaveLength(1);
      const winner = winners[0];
      // The token is minted strictly larger than the one it superseded.
      expect(winner.fencingToken > 100n).toBe(true);

      const row = await control.refreshLock.findUniqueOrThrow({
        where: { shop },
      });
      expect(row.refreshLogId).toBe(winner.refreshLogId);
      expect(row.fencingToken).toBe(winner.fencingToken);
      expect(row.leaseUntil.getTime()).toBeGreaterThan(Date.now());
    });

    it("worker death: a successor steals the expired lease and closes the dead log; getLatestRefreshLog reaps an unclaimed one", async () => {
      // 2a — steal. A dead holder left a RUNNING log and an expired lease.
      const shopA = `${PREFIX}death-steal.myshopify.com`;
      const deadLog = await createLog(shopA);
      await seedLease(shopA, {
        refreshLogId: deadLog.id,
        ownerId: "refresh-dead-process",
        fencingToken: 50n,
        leaseUntil: new Date(Date.now() - 1_000),
      });

      const successorLog = await createLog(shopA);
      const stolen = await acquireRefreshLease(shopA, successorLog.id);
      expect(stolen).not.toBeNull();
      expect(stolen!.fencingToken > 50n).toBe(true);

      // The dead holder's RUNNING log is closed by the steal, not left dangling.
      const closed = await control.refreshLog.findUniqueOrThrow({
        where: { id: deadLog.id },
      });
      expect(closed.status).toBe("ERROR");
      expect(closed.errorMessage).toContain("interrupted");
      // The row is stolen in place (never deleted) so the token keeps counting.
      const rowA = await control.refreshLock.findUniqueOrThrow({
        where: { shop: shopA },
      });
      expect(rowA.refreshLogId).toBe(successorLog.id);

      // 2b — orphan reaping by the loader when nobody steals. An old RUNNING log
      // whose lease has expired (nobody renewing) is concluded interrupted.
      const shopB = `${PREFIX}death-reap.myshopify.com`;
      const orphanLog = await createLog(shopB, {
        startedAt: new Date(Date.now() - (STALE_RUNNING_MS + 60_000)),
      });
      await seedLease(shopB, {
        refreshLogId: orphanLog.id,
        ownerId: "refresh-dead-process",
        fencingToken: 7n,
        leaseUntil: new Date(Date.now() - 1_000),
      });

      const latest = await getLatestRefreshLog(shopB);
      expect(latest?.status).toBe("ERROR");
      // An expired lease is not a leak: the row is left for the next acquire.
      const rowB = await control.refreshLock.findUnique({
        where: { shop: shopB },
      });
      expect(rowB).not.toBeNull();
    });

    it("healthy long refresh past the old stale threshold: a renewed lease blocks the steal and keeps the log RUNNING", async () => {
      const shop = `${PREFIX}healthy-long.myshopify.com`;
      // Started 25 minutes ago — well past STALE_RUNNING_MS (20 min). The old
      // fixed-age rule would have declared this dead.
      const longLog = await createLog(shop, {
        startedAt: new Date(Date.now() - (STALE_RUNNING_MS + 5 * 60_000)),
      });
      const lease = await acquireRefreshLease(shop, longLog.id);
      expect(lease).not.toBeNull();
      // Proves liveness the way every provider page / write batch does.
      expect(await renewRefreshLease(lease!)).toBe(true);

      // A contender cannot steal a live lease no matter how old the run is.
      // A plain string id, so it never becomes the newest RefreshLog and shadows
      // longLog in the getLatestRefreshLog assertion below.
      expect(await acquireRefreshLease(shop, "contender-log")).toBeNull();

      // The failed steal changed nothing about the holder's row.
      const row = await control.refreshLock.findUniqueOrThrow({
        where: { shop },
      });
      expect(row.refreshLogId).toBe(longLog.id);
      expect(row.ownerId).toBe(lease!.ownerId);
      expect(row.fencingToken).toBe(lease!.fencingToken);

      // And the loader leaves the log RUNNING: age alone no longer fails it.
      const latest = await getLatestRefreshLog(shop);
      expect(latest?.id).toBe(longLog.id);
      expect(latest?.status).toBe("RUNNING");
    });

    it("lease expiry during a write: the stale holder's guarded renew fails and every fenced write is rejected with nothing left behind", async () => {
      const shop = `${PREFIX}expiry-write.myshopify.com`;
      const holderLog = await createLog(shop);
      const lease = await acquireRefreshLease(shop, holderLog.id);
      expect(lease).not.toBeNull();

      // The lease expires mid-run and a successor takes it over, bumping the
      // token past the stale holder's.
      await control.refreshLock.update({
        where: { shop },
        data: { leaseUntil: new Date(Date.now() - 1_000) },
      });
      const successorLog = await createLog(shop);
      const successor = await acquireRefreshLease(shop, successorLog.id);
      expect(successor).not.toBeNull();

      // The stale holder learns it lost — its guarded renew matches no row.
      expect(await renewRefreshLease(lease!)).toBe(false);

      // Any fenced write it still tries is rejected before it can land a row.
      let thrown: unknown;
      await fencedWrite(lease!, async (tx) => {
        await tx.squareItem.create({
          data: {
            shop,
            squareItemId: "STALE-ITEM",
            name: "must not persist",
            status: "ACTIVE",
            locationIds: [],
            rawJson: {},
            lastRefreshedAt: new Date(),
          },
        });
      }).catch((error) => {
        thrown = error;
      });
      expect(thrown).toBeInstanceOf(RefreshLockLostError);

      const leftBehind = await control.squareItem.findUnique({
        where: { shop_squareItemId: { shop, squareItemId: "STALE-ITEM" } },
      });
      expect(leftBehind).toBeNull();
    });

    it("fencing rejection: the fence keys on (shop, owner, token) — a different process's write commits while the superseded holder is fenced out despite a row existing for the shop", async () => {
      const shop = `${PREFIX}fencing.myshopify.com`;
      const holderLog = await createLog(shop);
      const lease = await acquireRefreshLease(shop, holderLog.id);
      expect(lease).not.toBeNull();

      // A genuinely DIFFERENT process (distinct ownerId) takes over with a fresh
      // live lease and a strictly greater token.
      const successorToken = lease!.fencingToken + 1_000n;
      await control.refreshLock.update({
        where: { shop },
        data: {
          ownerId: "refresh-other-instance",
          refreshLogId: "other-instance-log",
          fencingToken: successorToken,
          leaseUntil: new Date(Date.now() + REFRESH_LEASE_MS),
        },
      });
      const successorLease: RefreshLease = {
        shop,
        refreshLogId: "other-instance-log",
        ownerId: "refresh-other-instance",
        fencingToken: successorToken,
      };

      // Positive fence: the current holder writes fine.
      await fencedWrite(successorLease, async (tx) => {
        await tx.squareItem.create({
          data: {
            shop,
            squareItemId: "SUCCESSOR-ITEM",
            name: "successor write",
            status: "ACTIVE",
            locationIds: [],
            rawJson: {},
            lastRefreshedAt: new Date(),
          },
        });
      });
      expect(
        await control.squareItem.findUnique({
          where: { shop_squareItemId: { shop, squareItemId: "SUCCESSOR-ITEM" } },
        }),
      ).not.toBeNull();

      // Negative fence: the superseded holder is rejected even though a
      // RefreshLock row still exists for this shop — the fence matches on the
      // holder's own token, not on shop alone.
      await expect(
        fencedWrite(lease!, async (tx) => {
          await tx.squareItem.create({
            data: {
              shop,
              squareItemId: "GHOST-ITEM",
              name: "must not persist",
              status: "ACTIVE",
              locationIds: [],
              rawJson: {},
              lastRefreshedAt: new Date(),
            },
          });
        }),
      ).rejects.toBeInstanceOf(RefreshLockLostError);
      expect(
        await control.squareItem.findUnique({
          where: { shop_squareItemId: { shop, squareItemId: "GHOST-ITEM" } },
        }),
      ).toBeNull();

      // Housekeeping: release under the successor's identity.
      await releaseRefreshLease(successorLease);
    });

    it("mid-item rollback: a failure part-way through an item write rolls the whole item back to its previous complete generation", async () => {
      const shop = `${PREFIX}rollback.myshopify.com`;
      const squareItemId = "ROLLBACK-ITEM";

      // Previous COMPLETE generation: one item, one variation.
      await writeItemRow(
        shop,
        itemRow(shop, squareItemId, {
          name: "OLD NAME",
          variations: [
            variationRow(squareItemId, "V1", { sku: "OLD-SKU-1" }),
          ],
        }),
        "stamp-old",
        null,
      );

      // A new generation whose SECOND variation overflows Postgres int4
      // priceCents — the item upsert and the first variation upsert run inside
      // the same interactive transaction and are already applied when it fails.
      const badRow = itemRow(shop, squareItemId, {
        name: "NEW NAME",
        variations: [
          variationRow(squareItemId, "V1", { sku: "NEW-SKU-1" }),
          variationRow(squareItemId, "V2", {
            sku: "NEW-SKU-2",
            priceCents: 9_999_999_999, // > 2^31 - 1
          }),
        ],
      });
      await expect(
        writeItemRow(shop, badRow, "stamp-new", null),
      ).rejects.toThrow();

      // Whole item rolled back: name, variation set, and every field are the
      // OLD generation — never a NEW-name item with an OLD variation set.
      const item = await control.squareItem.findUniqueOrThrow({
        where: { shop_squareItemId: { shop, squareItemId } },
        include: { variations: true },
      });
      expect(item.name).toBe("OLD NAME");
      expect(item.syncStamp).toBe("stamp-old");
      expect(item.variations.map((v) => v.squareVariationId)).toEqual(["V1"]);
      expect(item.variations[0].sku).toBe("OLD-SKU-1");
    });
  },
);
