import type { LoaderFunctionArgs } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The /readyz loader is exercised end to end: the real report assembly, the
// real disclosure gate, the real status codes. Only the two things a unit test
// cannot own are replaced — the Prisma client (this suite has no database) and
// the worker module (importing it for real would drag in the entire sync
// engine to read one heartbeat).
const state = vi.hoisted(() => ({
  migration: {
    migration_name: "20260727120000_rotate_square_tokens_job_type",
    finished_at: new Date("2026-07-24T00:00:00.000Z") as Date | null,
    rolled_back_at: null as Date | null,
  } as {
    migration_name: string;
    finished_at: Date | null;
    rolled_back_at: Date | null;
  } | null,
  pingFails: false,
  health: {
    started: true,
    uptimeMs: 120_000 as number | null,
    loops: [
      { name: "claim", intervalMs: 1_000, idleMs: 12, inFlight: false, stale: false },
    ],
    staleLoops: [] as string[],
  },
  metrics: {
    queueDepth: 0,
    pending: 0,
    retryableDue: 0,
    retryableScheduled: 0,
    processing: 0,
    deadLetter: 0,
    oldestPendingAgeMs: 0,
  },
}));

vi.mock("../app/db.server", () => ({
  default: {
    $queryRaw: vi.fn((strings: TemplateStringsArray) => {
      const sql = Array.isArray(strings) ? strings.join(" ") : String(strings);
      if (sql.includes("_prisma_migrations")) {
        return Promise.resolve(state.migration ? [state.migration] : []);
      }
      if (state.pingFails) return Promise.reject(new Error("connection refused"));
      return Promise.resolve([{ ok: 1 }]);
    }),
  },
}));

vi.mock("../app/.server/webhook-inbox-worker", () => ({
  getWorkerHealth: vi.fn(() => state.health),
  collectWebhookInboxMetrics: vi.fn(async () => state.metrics),
}));

// Counted, not just stubbed: the point of the disclosure/amplification test
// below is that an anonymous caller does not make these queries RUN.
const counters = vi.hoisted(() => ({
  calls: 0,
  value: {
    syncJobs: {
      pending: 2,
      processing: 1,
      retryable: 0,
      deadLetter: 0,
      oldestPendingAgeMs: 1_000,
    },
    reconciliation: {
      shopsWithDrift: 0,
      totalDrift: 0,
      shopsWithError: 0,
      oldestScheduleLagMs: 0,
    },
    leases: { webhookInboxExpired: 0, syncJobExpired: 0, staleSyncLocks: 0 },
    snapshots: { shops: 1, oldestSnapshotAgeMs: 5_000 },
  },
}));

vi.mock("../app/.server/operational-metrics", () => ({
  collectOperationalCounters: vi.fn(async () => {
    counters.calls += 1;
    return counters.value;
  }),
}));

import { resetReadinessReportedCache } from "../app/.server/release";
import { loader } from "../app/routes/readyz";

const EXPECTED_MIGRATION = "20260727120000_rotate_square_tokens_job_type";
const SHA = "0123456789abcdef0123456789abcdef01234567";

// Deliberately distinctive so the redaction assertion can hunt for them by
// value rather than by field name.
const SECRETS = {
  readinessToken: "CANARY_READINESS_TOKEN",
  squareKey: "CANARY_SQUARE_TOKEN_ENCRYPTION_KEY",
  shopifySecret: "CANARY_SHOPIFY_API_SECRET",
  databaseUrl:
    "postgresql://CANARY_DB_USER:CANARY_DB_PASSWORD@db.internal:5432/quadru",
};

function probe(headers: Record<string, string> = {}): LoaderFunctionArgs {
  return {
    request: new Request("https://app.quadruapp.com/readyz", { headers }),
    params: {},
    context: {},
  } as LoaderFunctionArgs;
}

/** The deploy script's probe: straight to 127.0.0.1, no proxy headers. */
const LOCAL = () => probe();
/** Anyone on the internet, arriving through Cloudflare and Caddy. */
const PUBLIC = () => probe({ "cf-connecting-ip": "203.0.113.7" });

beforeEach(() => {
  state.migration = {
    migration_name: EXPECTED_MIGRATION,
    finished_at: new Date("2026-07-24T00:00:00.000Z"),
    rolled_back_at: null,
  };
  state.pingFails = false;
  state.health = {
    started: true,
    uptimeMs: 120_000,
    loops: [
      { name: "claim", intervalMs: 1_000, idleMs: 12, inFlight: false, stale: false },
    ],
    staleLoops: [],
  };
  state.metrics = {
    queueDepth: 0,
    pending: 0,
    retryableDue: 0,
    retryableScheduled: 0,
    processing: 0,
    deadLetter: 0,
    oldestPendingAgeMs: 0,
  };

  counters.calls = 0;
  // The route uses the real (10s) TTL, so a block collected by one test would
  // otherwise still be warm for the next.
  resetReadinessReportedCache();

  vi.stubEnv("QUADRU_EXPECTED_MIGRATION", EXPECTED_MIGRATION);
  vi.stubEnv("QUADRU_RELEASE_SHA", SHA);
  vi.stubEnv("QUADRU_READINESS_TOKEN", SECRETS.readinessToken);
  vi.stubEnv("SQUARE_TOKEN_ENCRYPTION_KEY", SECRETS.squareKey);
  vi.stubEnv("SHOPIFY_API_SECRET", SECRETS.shopifySecret);
  vi.stubEnv("DATABASE_URL", SECRETS.databaseUrl);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /readyz (to-do.md P2-11.4)", () => {
  it("answers 200 with the release identity for a local probe", async () => {
    const response = await loader(LOCAL());

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toContain("application/json");

    const body = await response.json();
    expect(body.status).toBe("ready");
    expect(body.failed).toEqual([]);
    expect(body.sha).toBe(SHA);
    expect(body.migration).toMatchObject({
      ok: true,
      applied: EXPECTED_MIGRATION,
      expected: EXPECTED_MIGRATION,
    });
    expect(body.database.ok).toBe(true);
    expect(typeof body.database.durationMs).toBe("number");
    expect(body.worker.ok).toBe(true);
    expect(body.sessionEncryption).toEqual({
      required: false,
      configured: true,
      ok: true,
    });
    expect(body.queue).toMatchObject({ queueDepth: 0, deadLetter: 0 });
    expect(body.counters).toEqual(counters.value);
  });

  // The amplification fix (to-do.md, "Add external monitoring and alerts").
  // /readyz has no authentication
  // and the two counting blocks are more than a dozen unbounded aggregates over
  // the busiest tables in the schema; an anonymous prober must not be able to
  // make them run, and the answer must be the same 200 it always was.
  it("runs no counter queries for an anonymous caller", async () => {
    const response = await loader(PUBLIC());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ status: "ready" });
    expect(counters.calls).toBe(0);
  });

  it("runs the counter queries for the deploy's own probe", async () => {
    await loader(LOCAL());

    expect(counters.calls).toBe(1);
  });

  it("answers 503 when production session encryption is not configured", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEY", "");
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEYS", "");

    const response = await loader(LOCAL());
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.failed).toEqual(["session_encryption"]);
    expect(body.sessionEncryption).toEqual({
      required: true,
      configured: false,
      ok: false,
    });
  });

  it("answers 503 when the database is unreachable", async () => {
    state.pingFails = true;

    const response = await loader(LOCAL());
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.status).toBe("not_ready");
    expect(body.failed).toContain("database");
  });

  it("answers 503 when the schema is not the one this build expects", async () => {
    // The exact shape of a half-finished deploy: the process is up, the
    // database is fine, and the code is talking to somebody else's schema.
    vi.stubEnv("QUADRU_EXPECTED_MIGRATION", "20260801000000_a_migration_not_applied");

    const response = await loader(LOCAL());
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.failed).toEqual(["migration"]);
    expect(body.migration.applied).toBe(EXPECTED_MIGRATION);
  });

  it("answers 503 when the newest migration never committed", async () => {
    state.migration = {
      migration_name: EXPECTED_MIGRATION,
      finished_at: null,
      rolled_back_at: null,
    };

    const response = await loader(LOCAL());
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.failed).toEqual(["migration"]);
    expect(body.migration.finished).toBe(false);
  });

  it("answers 503 when the newest migration was rolled back", async () => {
    state.migration = {
      migration_name: EXPECTED_MIGRATION,
      finished_at: new Date("2026-07-24T00:00:00.000Z"),
      rolled_back_at: new Date("2026-07-24T00:00:30.000Z"),
    };

    const response = await loader(LOCAL());
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.failed).toEqual(["migration"]);
    expect(body.migration.rolledBack).toBe(true);
  });

  it("answers 503 when a worker loop's heartbeat has gone stale", async () => {
    state.health = {
      started: true,
      uptimeMs: 900_000,
      loops: [
        {
          name: "claim",
          intervalMs: 1_000,
          idleMs: 300_000,
          inFlight: false,
          stale: true,
        },
      ],
      staleLoops: ["claim"],
    };

    const response = await loader(LOCAL());
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.failed).toEqual(["worker"]);
    expect(body.worker.staleLoops).toEqual(["claim"]);
  });

  it("answers 503 when the worker never started in this process", async () => {
    state.health = { started: false, uptimeMs: null, loops: [], staleLoops: [] };

    const response = await loader(LOCAL());

    expect(response.status).toBe(503);
    expect((await response.json()).failed).toEqual(["worker"]);
  });

  it("stays 200 with a huge backlog and a pile of dead letters", async () => {
    // Failing readiness on queue depth takes the app out of rotation exactly
    // when a deploy is trying to ship the fix that would drain it.
    state.metrics = {
      queueDepth: 40_000,
      pending: 39_000,
      retryableDue: 1_000,
      retryableScheduled: 250,
      processing: 1,
      deadLetter: 1_337,
      oldestPendingAgeMs: 7_200_000,
    };

    const response = await loader(LOCAL());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("ready");
    expect(body.failed).toEqual([]);
    expect(body.queue).toMatchObject({ queueDepth: 40_000, deadLetter: 1_337 });
  });

  it("tells an anonymous caller up or down and nothing else", async () => {
    const ready = await loader(PUBLIC());
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });

    state.pingFails = true;
    const broken = await loader(PUBLIC());
    // Same status code as the trusted view: redaction changes what the caller
    // learns, never whether the probe passed.
    expect(broken.status).toBe(503);
    expect(await broken.json()).toEqual({ status: "not_ready" });
  });

  it("gives the full body to a token-bearing caller from anywhere", async () => {
    const response = await loader(
      probe({
        "cf-connecting-ip": "203.0.113.7",
        "x-quadru-readiness-token": SECRETS.readinessToken,
      }),
    );

    expect(response.status).toBe(200);
    expect((await response.json()).sha).toBe(SHA);
  });

  it("redacts for a caller claiming loopback in Cf-Connecting-Ip", async () => {
    // The header is unforgeable only THROUGH the Cloudflare edge. The origin
    // address is in this public repository and Caddy does not restrict its
    // listener to Cloudflare's ranges, so anyone reaching the origin directly
    // can send this and would otherwise be handed the live commit SHA and the
    // applied migration name.
    const response = await loader(probe({ "cf-connecting-ip": "127.0.0.1" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ready" });
  });

  it("redacts for a caller claiming loopback in X-Forwarded-For", async () => {
    const response = await loader(
      probe({ "x-forwarded-for": "203.0.113.7, ::ffff:127.0.0.1" }),
    );

    expect(await response.json()).toEqual({ status: "ready" });
  });

  it("never puts an environment value in either body", async () => {
    // /readyz is publicly reachable and needs no session, so anything it prints
    // is published. The SHA and the migration name are the only deployment
    // facts it may disclose, and only to a trusted caller. This asserts the
    // positive form rather than hunting for known canaries: EVERY string in the
    // body has to be one of a fixed set, so a future field that reaches for an
    // env var fails here whether or not this test knows its name.
    const allowedStrings = new Set([
      "ready",
      "not_ready",
      SHA,
      EXPECTED_MIGRATION,
      "claim",
      "database",
      "migration",
      "worker",
      "session_encryption",
      // The billing block's only string is this fixed enum. It reports WHETHER
      // the Partner credentials are set, never any part of their value, which
      // is what keeps it inside this test's rule rather than an exception to it.
      "present",
      "missing",
    ]);

    const stringsIn = (value: unknown): string[] => {
      if (typeof value === "string") return [value];
      if (Array.isArray(value)) return value.flatMap(stringsIn);
      if (value && typeof value === "object") {
        return Object.values(value).flatMap(stringsIn);
      }
      return [];
    };

    for (const request of [LOCAL(), PUBLIC()]) {
      const response = await loader(request);
      const text = await response.clone().text();
      const body = await response.json();

      for (const value of stringsIn(body)) {
        expect(allowedStrings).toContain(value);
      }
      // Belt and braces: the canaries above must not appear anywhere in the
      // serialized body, including inside a key.
      for (const secret of Object.values(SECRETS)) {
        expect(text).not.toContain(secret);
        // A prefix would be just as damaging as the whole value.
        expect(text).not.toContain(secret.slice(0, 12));
      }
      expect(text).not.toContain("CANARY");
      expect(text).not.toContain("postgres");
    }
  });
});
