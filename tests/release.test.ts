import { describe, expect, it, vi } from "vitest";

// The readiness report reaches for the real Prisma client and the real worker
// module at import time. Both are replaced wholesale: the assertions below are
// about the REPORT's shape and its failure classification, and pulling in the
// worker's module graph (the whole sync engine) to assert on a heartbeat number
// would only make the suite slower and more fragile.
vi.mock("../app/db.server", () => ({ default: {} }));
vi.mock("../app/.server/webhook-inbox-worker", () => ({
  getWorkerHealth: vi.fn(() => ({
    started: true,
    uptimeMs: 1_000,
    loops: [],
    staleLoops: [],
  })),
  collectWebhookInboxMetrics: vi.fn(async () => ({
    queueDepth: 0,
    pending: 0,
    retryableDue: 0,
    retryableScheduled: 0,
    processing: 0,
    deadLetter: 0,
    oldestPendingAgeMs: 0,
  })),
}));

import type { OperationalCounters } from "../app/.server/operational-metrics";
import {
  buildReadinessReport,
  isTrustedReadinessCaller,
  publicReadinessBody,
  readinessClientIp,
  resetReadinessReportedCache,
  READINESS_TOKEN_HEADER,
  type ReadinessDeps,
} from "../app/.server/release";

const MIGRATION = "20260727120000_rotate_square_tokens_job_type";

const QUIET_COUNTERS: OperationalCounters = {
  syncJobs: {
    pending: 0,
    processing: 0,
    retryable: 0,
    deadLetter: 0,
    oldestPendingAgeMs: 0,
  },
  reconciliation: {
    shopsWithDrift: 0,
    totalDrift: 0,
    shopsWithError: 0,
    oldestScheduleLagMs: 0,
  },
  leases: { webhookInboxExpired: 0, syncJobExpired: 0, staleSyncLocks: 0 },
  snapshots: { shops: 3, oldestSnapshotAgeMs: 60_000 },
};

const QUIET_QUEUE = {
  queueDepth: 0,
  pending: 0,
  retryableDue: 0,
  retryableScheduled: 0,
  processing: 0,
  deadLetter: 0,
  oldestPendingAgeMs: 0,
};

interface MigrationRow {
  migration_name: string;
  finished_at: Date | null;
  rolled_back_at: Date | null;
}

/** A Prisma stand-in whose $queryRaw answers the two statements the report
 *  issues, told apart by the SQL text of the tagged template. */
function fakeDb(options: {
  migration?: MigrationRow | null;
  pingFails?: boolean;
  migrationFails?: boolean;
  hang?: boolean;
} = {}) {
  const migration =
    options.migration === undefined
      ? {
          migration_name: MIGRATION,
          finished_at: new Date("2026-07-24T00:00:00Z"),
          rolled_back_at: null,
        }
      : options.migration;

  return {
    $queryRaw: vi.fn((strings: TemplateStringsArray) => {
      const sql = Array.isArray(strings) ? strings.join(" ") : String(strings);
      if (options.hang) return new Promise(() => {});
      if (sql.includes("_prisma_migrations")) {
        if (options.migrationFails) {
          return Promise.reject(new Error("relation does not exist"));
        }
        return Promise.resolve(migration ? [migration] : []);
      }
      if (options.pingFails) {
        return Promise.reject(new Error("connection refused"));
      }
      return Promise.resolve([{ ok: 1 }]);
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

function deps(overrides: Partial<ReadinessDeps> = {}): ReadinessDeps {
  return {
    db: fakeDb(),
    now: () => 1_000,
    env: {
      QUADRU_RELEASE_SHA: "a".repeat(40),
      QUADRU_EXPECTED_MIGRATION: MIGRATION,
    },
    workerHealth: () => ({
      started: true,
      uptimeMs: 60_000,
      loops: [
        { name: "claim", intervalMs: 1_000, idleMs: 10, inFlight: false, stale: false },
      ],
      staleLoops: [],
    }),
    queueMetrics: async () => QUIET_QUEUE,
    counters: async () => QUIET_COUNTERS,
    // Off by default: every case below pins `now`, and a frozen clock never
    // expires a TTL, so a cached block would leak from one assertion into the
    // next. The cache has its own tests, which set the window explicitly.
    reportedCacheTtlMs: 0,
    ...overrides,
  };
}

describe("readiness report (to-do.md P2-11.4)", () => {
  it("is ready when the database, migration and worker all check out", async () => {
    const report = await buildReadinessReport(deps());

    expect(report.status).toBe("ready");
    expect(report.failed).toEqual([]);
    expect(report.sha).toBe("a".repeat(40));
    expect(report.migration).toMatchObject({
      ok: true,
      applied: MIGRATION,
      expected: MIGRATION,
      finished: true,
      rolledBack: false,
    });
    expect(report.database.ok).toBe(true);
  });

  it("fails database AND migration when the database is unreachable", async () => {
    const report = await buildReadinessReport(
      deps({ db: fakeDb({ pingFails: true }) }),
    );

    expect(report.status).toBe("not_ready");
    expect(report.failed).toContain("database");
    // The migration check cannot pass on a database it could not reach, and
    // reporting it as fine would be worse than reporting it twice.
    expect(report.failed).toContain("migration");
    expect(report.migration.applied).toBeNull();
  });

  it("does not hang forever on a database that never answers", async () => {
    const report = await buildReadinessReport(
      deps({ db: fakeDb({ hang: true }), databasePingTimeoutMs: 5 }),
    );

    expect(report.status).toBe("not_ready");
    expect(report.failed).toContain("database");
  });

  it("fails when the schema is BEHIND what this build expects", async () => {
    const report = await buildReadinessReport(
      deps({
        env: {
          QUADRU_RELEASE_SHA: "b".repeat(40),
          QUADRU_EXPECTED_MIGRATION: "20260801000000_some_newer_migration",
        },
      }),
    );

    expect(report.status).toBe("not_ready");
    expect(report.failed).toEqual(["migration"]);
    expect(report.migration.applied).toBe(MIGRATION);
    expect(report.migration.expected).toBe("20260801000000_some_newer_migration");
    expect(report.migration.aheadOfExpected).toBe(false);
  });

  it("is ready when the schema is AHEAD of what this build expects, which is a rollback", async () => {
    // scripts/rollback-production.sh does exactly this on purpose: it swaps the
    // symlink back to an older release, writes that release's OLDER
    // expectedMigration into release.env, and deliberately leaves the database
    // at the newer applied migration (Prisma has no down-migrations, and every
    // migration is required to be survivable by the previous release's code).
    // Under a strict equality check this rolled-back host could never report
    // ready, so the rollback script's own success gate could never pass and the
    // one recovery path in the system would be unusable.
    const report = await buildReadinessReport(
      deps({
        env: {
          QUADRU_RELEASE_SHA: "c".repeat(40),
          QUADRU_EXPECTED_MIGRATION: "20260101000000_an_older_migration",
        },
      }),
    );

    expect(report.status).toBe("ready");
    expect(report.failed).toEqual([]);
    expect(report.migration.ok).toBe(true);
    expect(report.migration.applied).toBe(MIGRATION);
    expect(report.migration.aheadOfExpected).toBe(true);
  });

  it("does not flag aheadOfExpected when the schema matches exactly", async () => {
    const report = await buildReadinessReport(deps());

    expect(report.migration.ok).toBe(true);
    expect(report.migration.aheadOfExpected).toBe(false);
  });

  it("compares against the newest committed name while policing the latest attempt", async () => {
    const db = fakeDb();

    const report = await buildReadinessReport(deps({ db }));

    expect(report.status).toBe("ready");
    const migrationCall = db.$queryRaw.mock.calls.find((call: unknown[]) =>
      Array.from(call[0] as TemplateStringsArray).join(" ").includes(
        "_prisma_migrations",
      ),
    );
    const sql = Array.from(migrationCall?.[0] as TemplateStringsArray).join(" ");
    expect(sql).toContain('ORDER BY "started_at" DESC');
    expect(sql).toContain('"finished_at" IS NOT NULL');
    expect(sql).toContain('"rolled_back_at" IS NULL');
    expect(sql).toContain('ORDER BY "migration_name" DESC');
  });

  it("still fails an AHEAD schema whose newest migration never committed", async () => {
    // Directional does not mean permissive: a half-applied migration is a
    // half-applied migration whichever side of the expectation it lands on.
    const report = await buildReadinessReport(
      deps({
        env: {
          QUADRU_RELEASE_SHA: "c".repeat(40),
          QUADRU_EXPECTED_MIGRATION: "20260101000000_an_older_migration",
        },
        db: fakeDb({
          migration: {
            migration_name: MIGRATION,
            finished_at: null,
            rolled_back_at: null,
          },
        }),
      }),
    );

    expect(report.failed).toEqual(["migration"]);
  });

  it("fails when the newest migration never finished", async () => {
    const report = await buildReadinessReport(
      deps({
        db: fakeDb({
          migration: {
            migration_name: MIGRATION,
            finished_at: null,
            rolled_back_at: null,
          },
        }),
      }),
    );

    expect(report.status).toBe("not_ready");
    expect(report.failed).toEqual(["migration"]);
    expect(report.migration.finished).toBe(false);
  });

  it("fails when the newest migration was rolled back", async () => {
    const report = await buildReadinessReport(
      deps({
        db: fakeDb({
          migration: {
            migration_name: MIGRATION,
            finished_at: new Date("2026-07-24T00:00:00Z"),
            rolled_back_at: new Date("2026-07-24T00:01:00Z"),
          },
        }),
      }),
    );

    expect(report.status).toBe("not_ready");
    expect(report.failed).toEqual(["migration"]);
    expect(report.migration.rolledBack).toBe(true);
  });

  it("fails when _prisma_migrations holds no rows at all", async () => {
    const report = await buildReadinessReport(deps({ db: fakeDb({ migration: null }) }));

    expect(report.failed).toEqual(["migration"]);
    expect(report.migration.applied).toBeNull();
  });

  it("still requires a committed migration when no expectation is configured", async () => {
    const unset = await buildReadinessReport(
      deps({ env: {} }),
    );
    expect(unset.status).toBe("ready");
    expect(unset.migration.expected).toBeNull();
    expect(unset.sha).toBeNull();

    const halfApplied = await buildReadinessReport(
      deps({
        env: {},
        db: fakeDb({
          migration: {
            migration_name: MIGRATION,
            finished_at: null,
            rolled_back_at: null,
          },
        }),
      }),
    );
    expect(halfApplied.failed).toEqual(["migration"]);
  });

  it("fails when the worker never started", async () => {
    const report = await buildReadinessReport(
      deps({
        workerHealth: () => ({
          started: false,
          uptimeMs: null,
          loops: [],
          staleLoops: [],
        }),
      }),
    );

    expect(report.status).toBe("not_ready");
    expect(report.failed).toEqual(["worker"]);
  });

  it("fails when a worker loop's heartbeat is stale", async () => {
    const report = await buildReadinessReport(
      deps({
        workerHealth: () => ({
          started: true,
          uptimeMs: 600_000,
          loops: [
            {
              name: "sync-job-drain",
              intervalMs: 1_000,
              idleMs: 90_000,
              inFlight: false,
              stale: true,
            },
          ],
          staleLoops: ["sync-job-drain"],
        }),
      }),
    );

    expect(report.status).toBe("not_ready");
    expect(report.failed).toEqual(["worker"]);
    expect(report.worker.staleLoops).toEqual(["sync-job-drain"]);
  });

  it("reports a deep backlog and a pile of dead letters without failing", async () => {
    // A backlog is the reason to deploy, not a reason to refuse to. If this
    // ever starts failing, a stuck queue takes the app offline and blocks the
    // very release that would drain it.
    const report = await buildReadinessReport(
      deps({
        queueMetrics: async () => ({
          queueDepth: 25_000,
          pending: 24_000,
          retryableDue: 1_000,
          retryableScheduled: 400,
          processing: 1,
          deadLetter: 812,
          oldestPendingAgeMs: 3_600_000,
        }),
      }),
    );

    expect(report.status).toBe("ready");
    expect(report.failed).toEqual([]);
    expect(report.queue).toMatchObject({ queueDepth: 25_000, deadLetter: 812 });
  });

  it("reports queue metrics as null rather than failing when they cannot be read", async () => {
    const report = await buildReadinessReport(
      deps({
        queueMetrics: async () => {
          throw new Error("count failed");
        },
      }),
    );

    expect(report.status).toBe("ready");
    expect(report.queue).toBeNull();
  });

  it("does not hang forever on queue metrics that never answer", async () => {
    // The reported-only field is six unbounded counts against the busiest table
    // in the schema, and it runs AFTER the database has already answered a
    // trivial ping, so "the pool is fine" is no guarantee it returns. Untimed,
    // a lock wait there hangs the whole probe, which is the exact failure this
    // module exists to prevent: /readyz would stop answering and the deploy's
    // verify step would sit on it until the job timed out.
    const report = await buildReadinessReport(
      deps({
        databasePingTimeoutMs: 5,
        queueMetrics: () => new Promise<never>(() => {}),
      }),
    );

    expect(report.status).toBe("ready");
    expect(report.queue).toBeNull();
  });
});

describe("operational counters on /readyz (to-do.md section 5)", () => {
  /** Every counter the report carries, simultaneously at a value someone would
   *  be paged for. */
  const ALARMING: OperationalCounters = {
    syncJobs: {
      pending: 9_000,
      processing: 40,
      retryable: 1_200,
      deadLetter: 300,
      oldestPendingAgeMs: 6 * 60 * 60_000,
    },
    reconciliation: {
      shopsWithDrift: 12,
      totalDrift: 4_100,
      shopsWithError: 12,
      oldestScheduleLagMs: 9 * 60 * 60_000,
    },
    leases: {
      webhookInboxExpired: 88,
      syncJobExpired: 41,
      staleSyncLocks: 7,
    },
    snapshots: { shops: 12, oldestSnapshotAgeMs: 30 * 86_400_000 },
  };

  // THE regression test for the monitoring item's central constraint. `failed`
  // is exactly
  // {database, migration, worker}; a counter that could join it would take the
  // app out of rotation over a backlog — at the moment the release that drains
  // the backlog is trying to go out. If this fails, something started reading a
  // counter back into readiness.
  it("stays ready with every counter alarming at once", async () => {
    const report = await buildReadinessReport(
      deps({ counters: async () => ALARMING }),
    );

    expect(report.status).toBe("ready");
    expect(report.failed).toEqual([]);
    expect(report.counters).toEqual(ALARMING);
  });

  it("reports counters as null rather than failing when they cannot be read", async () => {
    const report = await buildReadinessReport(
      deps({
        counters: async () => {
          throw new Error("counter query failed");
        },
      }),
    );

    expect(report.status).toBe("ready");
    expect(report.failed).toEqual([]);
    expect(report.counters).toBeNull();
  });

  it("does not hang forever on counters that never answer", async () => {
    const report = await buildReadinessReport(
      deps({
        databasePingTimeoutMs: 5,
        counters: () => new Promise<never>(() => {}),
      }),
    );

    expect(report.status).toBe("ready");
    expect(report.counters).toBeNull();
  });

  // The amplification fix: /readyz is publicly reachable, and the two counting
  // blocks together are more than a dozen unbounded aggregates over the busiest
  // tables in the schema. For a caller who will only be shown `status`, they
  // must not be RUN, not merely redacted afterwards.
  it("collects neither block when the caller is untrusted", async () => {
    const queueMetrics = vi.fn(async () => ({
      queueDepth: 0,
      pending: 0,
      retryableDue: 0,
      retryableScheduled: 0,
      processing: 0,
      deadLetter: 0,
      oldestPendingAgeMs: 0,
    }));
    const counters = vi.fn(async () => QUIET_COUNTERS);

    const report = await buildReadinessReport(
      deps({ includeCounters: false, queueMetrics, counters }),
    );

    expect(queueMetrics).not.toHaveBeenCalled();
    expect(counters).not.toHaveBeenCalled();
    expect(report.queue).toBeNull();
    expect(report.counters).toBeNull();
    // Identical to what a trusted caller would have got — skipping the counts
    // may not change what the probe DECIDED.
    expect(report.status).toBe("ready");
    expect(report.failed).toEqual([]);
  });

  it("serves BOTH reported blocks from cache inside the TTL and re-reads after it", async () => {
    // The activate step polls /readyz once a second for up to a minute. Without
    // the cache one deploy runs the whole counter set sixty times AND `queue`'s
    // six counts sixty times — the second is the same cost as the first, over
    // the busiest table in the schema.
    resetReadinessReportedCache();
    const counters = vi.fn(async () => QUIET_COUNTERS);
    const queueMetrics = vi.fn(async () => QUIET_QUEUE);
    let clock = 1_000;

    const report = () =>
      buildReadinessReport(
        deps({
          counters,
          queueMetrics,
          reportedCacheTtlMs: 10_000,
          now: () => clock,
        }),
      );

    const first = await report();
    clock = 9_999;
    const second = await report();
    expect(counters).toHaveBeenCalledTimes(1);
    expect(queueMetrics).toHaveBeenCalledTimes(1);
    // Served, not merely skipped: the cached body is the same body.
    expect(second.queue).toEqual(first.queue);
    expect(second.counters).toEqual(first.counters);

    clock = 11_001;
    await report();
    expect(counters).toHaveBeenCalledTimes(2);
    expect(queueMetrics).toHaveBeenCalledTimes(2);
    resetReadinessReportedCache();
  });

  it("does not cache a failed read of either block", async () => {
    // A hole cached for ten seconds would outlive the blip that caused it. The
    // two slots are also independent: a queue read that fails must not evict a
    // counters block that was fine.
    resetReadinessReportedCache();
    let counterAttempts = 0;
    const counters = vi.fn(async () => {
      counterAttempts += 1;
      if (counterAttempts === 1) throw new Error("transient");
      return QUIET_COUNTERS;
    });
    let queueAttempts = 0;
    const queueMetrics = vi.fn(async () => {
      queueAttempts += 1;
      if (queueAttempts === 1) throw new Error("transient");
      return QUIET_QUEUE;
    });

    const at = (nowMs: number) =>
      buildReadinessReport(
        deps({
          counters,
          queueMetrics,
          reportedCacheTtlMs: 10_000,
          now: () => nowMs,
        }),
      );

    const first = await at(1_000);
    const second = await at(1_000);

    expect(first.queue).toBeNull();
    expect(first.counters).toBeNull();
    expect(second.queue).toEqual(QUIET_QUEUE);
    expect(second.counters).toEqual(QUIET_COUNTERS);

    // Third probe, still inside the TTL: both are now cached, neither is re-read.
    await at(1_500);
    expect(queueMetrics).toHaveBeenCalledTimes(2);
    expect(counters).toHaveBeenCalledTimes(2);
    resetReadinessReportedCache();
  });

  it("never caches the checks that decide readiness", async () => {
    // Only the reported blocks are cacheable. A cached "ready" is the one answer
    // a readiness probe may never give.
    resetReadinessReportedCache();
    const healthy = deps({ reportedCacheTtlMs: 10_000, now: () => 1_000 });
    expect((await buildReadinessReport(healthy)).status).toBe("ready");

    const broken = await buildReadinessReport({
      ...healthy,
      db: fakeDb({ pingFails: true }),
    });

    expect(broken.status).toBe("not_ready");
    expect(broken.failed).toEqual(["database", "migration"]);
    // ...while both reported blocks were still served from the cache.
    expect(broken.counters).toEqual(QUIET_COUNTERS);
    expect(broken.queue).toEqual(QUIET_QUEUE);
    resetReadinessReportedCache();
  });
});

describe("readiness disclosure gate (to-do.md P2-11.4)", () => {
  function request(headers: Record<string, string> = {}): Request {
    return new Request("https://app.quadruapp.com/readyz", { headers });
  }

  it("treats a request with no proxy headers as the local probe", () => {
    expect(readinessClientIp(request())).toBeNull();
    expect(isTrustedReadinessCaller(request(), {})).toBe(true);
  });

  it("reports Cf-Connecting-Ip in preference to X-Forwarded-For", () => {
    const external = request({
      "cf-connecting-ip": "203.0.113.7",
      "x-forwarded-for": "127.0.0.1",
    });

    expect(readinessClientIp(external)).toBe("203.0.113.7");
    expect(isTrustedReadinessCaller(external, {})).toBe(false);
  });

  it("reads the LAST X-Forwarded-For hop, not the client-supplied first one", () => {
    const spoofed = request({ "x-forwarded-for": "127.0.0.1, 203.0.113.9" });

    expect(readinessClientIp(spoofed)).toBe("203.0.113.9");
    expect(isTrustedReadinessCaller(spoofed, {})).toBe(false);
  });

  it("REJECTS a forged loopback Cf-Connecting-Ip", () => {
    // Cf-Connecting-Ip is unforgeable only THROUGH the Cloudflare edge, and
    // nothing forces a caller through it: the origin address is in this public
    // repository and Caddy does not restrict its listener to Cloudflare's
    // ranges. So anyone who reaches the origin directly can claim to be the
    // deploy script. Granting the full body on a header value would publish the
    // live commit SHA and applied migration to whoever asked in the right shape.
    for (const forged of [
      "127.0.0.1",
      "::1",
      "::ffff:127.0.0.1",
      "127.99.99.99",
      " 127.0.0.1 ",
    ]) {
      expect(
        isTrustedReadinessCaller(request({ "cf-connecting-ip": forged }), {}),
      ).toBe(false);
      expect(
        isTrustedReadinessCaller(request({ "x-forwarded-for": forged }), {}),
      ).toBe(false);
    }
  });

  it("REJECTS a proxied request even when the header is empty", () => {
    // Presence, not value: an empty header still means a hop wrote one, so this
    // did not arrive on the loopback socket the deploy script uses.
    expect(isTrustedReadinessCaller(request({ "cf-connecting-ip": "" }), {})).toBe(
      false,
    );
    expect(isTrustedReadinessCaller(request({ "x-forwarded-for": "" }), {})).toBe(
      false,
    );
  });

  it("still lets a forged-loopback caller in WITH a valid token", () => {
    // The token is the only credential; where the request claims to come from
    // never adds to it and never subtracts from it.
    const env = { QUADRU_READINESS_TOKEN: "CANARY_READINESS_TOKEN" };

    expect(
      isTrustedReadinessCaller(
        request({
          "cf-connecting-ip": "127.0.0.1",
          [READINESS_TOKEN_HEADER]: "CANARY_READINESS_TOKEN",
        }),
        env,
      ),
    ).toBe(true);
  });

  it("trusts a matching readiness token from anywhere", () => {
    const env = { QUADRU_READINESS_TOKEN: "CANARY_READINESS_TOKEN" };
    const external = { "cf-connecting-ip": "203.0.113.7" };

    expect(
      isTrustedReadinessCaller(
        request({ ...external, [READINESS_TOKEN_HEADER]: "CANARY_READINESS_TOKEN" }),
        env,
      ),
    ).toBe(true);
    expect(
      isTrustedReadinessCaller(
        request({ ...external, [READINESS_TOKEN_HEADER]: "wrong" }),
        env,
      ),
    ).toBe(false);
    // A token that is merely a prefix of the real one must not pass either: the
    // comparison hashes both sides, so length is not a shortcut.
    expect(
      isTrustedReadinessCaller(
        request({ ...external, [READINESS_TOKEN_HEADER]: "CANARY_READINESS_TOKE" }),
        env,
      ),
    ).toBe(false);
  });

  it("does not trust a token header when no token is configured", () => {
    expect(
      isTrustedReadinessCaller(
        request({
          "cf-connecting-ip": "203.0.113.7",
          [READINESS_TOKEN_HEADER]: "",
        }),
        {},
      ),
    ).toBe(false);
  });

  it("reduces the public body to the status alone", async () => {
    const report = await buildReadinessReport(deps());

    expect(publicReadinessBody(report)).toEqual({ status: "ready" });
  });
});
