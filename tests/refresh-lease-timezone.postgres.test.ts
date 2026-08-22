// Regression suite for the review finding on acquireRefreshLease (P2-7): the
// atomic acquire compared `RefreshLock.leaseUntil` (a `timestamp without time
// zone` column) against a bound Date that resolves as timestamptz, so Postgres
// cast the naive column to timestamptz using the SESSION timezone and lease
// expiry became session-TZ-dependent. On a non-UTC session a crashed worker's
// EXPIRED lease is reinterpreted at the session offset and judged still-valid
// for hours, blocking every subsequent refresh.
//
// Unlike the sibling refresh-lease.postgres.test.ts (which requires a UTC
// session), this file deliberately connects with a NON-UTC session timezone and
// proves the acquire steals an expired lease anyway — i.e. that the comparison
// is now timezone-independent. It sets DATABASE_URL with a non-UTC `options=-c
// timezone=...` BEFORE importing app/db.server so the module's Prisma client
// (which acquireRefreshLease uses) runs in that zone. Env-gated exactly like its
// sibling: a no-op unless REFRESH_POSTGRES_TESTS=1 and DATABASE_URL points at a
// throwaway Postgres with the migrations applied. Run locally via:
//   REFRESH_POSTGRES_TESTS=1 DATABASE_URL=... \
//     vitest run tests/refresh-lease-timezone.postgres.test.ts
//
// Against the UNFIXED acquire this suite FAILS (the expired lease is judged
// still-valid in the non-UTC session, so the steal returns null).
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const RUN_POSTGRES_TESTS = process.env.REFRESH_POSTGRES_TESTS === "1";
const PREFIX = "refresh-lease-tz-postgres-test-";

// A session zone far from UTC and off a whole-hour boundary in BOTH DST states,
// so a naive-UTC leaseUntil reinterpreted at this offset lands hours away from
// the truth — the misjudgement the finding describes, in whichever direction.
const NON_UTC_ZONE = "America/New_York";

// Point the app's Prisma singleton at a non-UTC session BEFORE it is imported.
// Prisma honours libpq-style `options=-c timezone=...` (the same mechanism the
// sibling suite documents for pinning UTC), url-encoded to match.
const BASE_DATABASE_URL = process.env.DATABASE_URL ?? "";
if (RUN_POSTGRES_TESTS) {
  const sep = BASE_DATABASE_URL.includes("?") ? "&" : "?";
  process.env.DATABASE_URL =
    `${BASE_DATABASE_URL}${sep}options=-c%20timezone%3D` +
    encodeURIComponent(NON_UTC_ZONE);
}

// Imported AFTER the env rewrite above so db.server binds the non-UTC session.
const { default: prisma } = await import("../app/db.server");
const { __refreshLeaseTestOnly } = await import("../app/.server/square/refresh");
const { acquireRefreshLease } = __refreshLeaseTestOnly;

// Shares the same (non-UTC) DATABASE_URL, so seeding and assertions run in the
// same session zone as the code under test.
const control = new PrismaClient();

async function deleteTestRows(): Promise<void> {
  await control.refreshLock.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
  await control.refreshLog.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
}

describe.runIf(RUN_POSTGRES_TESTS)(
  "Refresh lease acquire is timezone-independent (non-UTC PostgreSQL session)",
  () => {
    beforeAll(async () => {
      // Guard the guard: if this session were UTC the test would prove nothing,
      // because the naive column and a timestamptz param happen to agree there.
      const [{ TimeZone }] = await control.$queryRawUnsafe<
        Array<{ TimeZone: string }>
      >("SHOW timezone");
      if (TimeZone === "UTC") {
        throw new Error(
          "This suite must run in a NON-UTC session to be meaningful; got UTC. " +
            "Ensure DATABASE_URL carries no timezone override that pins UTC.",
        );
      }
    });

    beforeEach(deleteTestRows);

    afterAll(async () => {
      await deleteTestRows();
      await Promise.all([prisma.$disconnect(), control.$disconnect()]);
    });

    it("steals an expired lease even when the session zone is behind UTC", async () => {
      const shop = `${PREFIX}steal.myshopify.com`;
      // A free/expired lease: leaseUntil one minute in the past. Prisma stores
      // it as its naive UTC wall clock. On the UNFIXED acquire, the non-UTC
      // session reinterprets that naive value hours away and judges it live.
      await control.refreshLock.create({
        data: {
          shop,
          refreshLogId: null,
          ownerId: null,
          fencingToken: 200n,
          leaseUntil: new Date(Date.now() - 60_000),
          heartbeatAt: new Date(),
          lockedAt: new Date(),
        },
      });

      const lease = await acquireRefreshLease(shop, "tz-steal-log");

      // TZ-independent acquire: the past lease is expired, so it is stolen.
      expect(lease).not.toBeNull();
      expect(lease!.fencingToken > 200n).toBe(true);

      const row = await control.refreshLock.findUniqueOrThrow({
        where: { shop },
      });
      expect(row.refreshLogId).toBe("tz-steal-log");
      expect(row.leaseUntil.getTime()).toBeGreaterThan(Date.now());
    });

    it("does NOT steal a live lease in a non-UTC session (no false expiry)", async () => {
      const shop = `${PREFIX}live.myshopify.com`;
      // A genuinely live lease: leaseUntil well in the future. A session-TZ cast
      // in the opposite direction must not make it look expired either.
      await control.refreshLock.create({
        data: {
          shop,
          refreshLogId: "incumbent-log",
          ownerId: "refresh-incumbent",
          fencingToken: 300n,
          leaseUntil: new Date(Date.now() + 5 * 60_000),
          heartbeatAt: new Date(),
          lockedAt: new Date(),
        },
      });

      const lease = await acquireRefreshLease(shop, "tz-contender-log");

      expect(lease).toBeNull();
      const row = await control.refreshLock.findUniqueOrThrow({
        where: { shop },
      });
      expect(row.refreshLogId).toBe("incumbent-log");
      expect(row.fencingToken).toBe(300n);
    });
  },
);
