// -----------------------------------------------------------------------
// Release identity and readiness (to-do.md P2-11.4).
//
// WHAT WAS WRONG: the deploy's only health gate was
// `curl --head http://127.0.0.1:$PORT/` in scripts/deploy-production.sh. That
// request reaches a loader that touches no database, no worker and no version,
// so it returns 200 from a process that never restarted, from a process whose
// migrations half-applied, and from a process whose webhook worker crashed out
// of its loops at boot. It answers "something is listening on the port", which
// is the one thing a deploy never needed to ask.
//
// This module assembles what the gate actually has to establish:
//   - the database is reachable NOW, within a short timeout (a probe that hangs
//     on a dead pool is a probe that never fails);
//   - the schema in front of this process is the one this build was built
//     against, and the migration that put it there COMMITTED (not half-applied,
//     not rolled back);
//   - the code answering is the commit the deploy just pushed;
//   - worker coordination is running in THIS process (leader loops or election
//     standby).
//
// QUEUE DEPTH IS REPORTED, NEVER FAILED ON. A backlog is a reason to deploy, not
// a reason to refuse to. Failing readiness on queue depth takes the app out of
// rotation exactly when the fix is trying to go out, and the backlog then grows
// while nothing can be released. The counts are in the body so an operator (and
// the deploy log) can see them; nothing reads them back into `failed`. The same
// rule governs the `counters` block added for to-do.md's "Add external
// monitoring and alerts" item and the `billing` block that reports the App
// Pricing gate: `failed` contains dependency health plus production
// credential-storage configuration. Queue/counter/billing reporting never
// joins it. Where those
// numbers DO page from is the log stream (docs/monitoring.md), which can carry a
// threshold without taking the app out of rotation to express it.
//
// THE COUNTING SECTIONS ARE FOR TRUSTED CALLERS ONLY. `queue` and `counters`
// together are more than a dozen unbounded aggregates over the busiest tables in
// the schema, on a publicly reachable route: anonymous polling would turn a
// health probe into a database amplifier. They are collected only when the
// caller has already been recognised (see isTrustedReadinessCaller), and the
// status code is identical either way, so an anonymous prober loses nothing it
// was entitled to.
//
// DISCLOSURE: /readyz is publicly reachable. The full body names the commit SHA
// and the applied migration, which is deployment intelligence an anonymous
// caller has no claim to, so the full body goes only to a caller holding
// QUADRU_READINESS_TOKEN or arriving with no proxy headers at all (see
// isTrustedReadinessCaller, which explains why no header value is ever accepted
// as proof of loopback). Everyone else gets the bare status with the SAME status
// code, so an external load balancer can still use it as a probe.
// -----------------------------------------------------------------------

import { createHash, timingSafeEqual } from "node:crypto";

import type { PrismaClient } from "@prisma/client";

import prisma from "../db.server";
import {
  shopifyAppPricingReadiness,
  type ShopifyAppPricingReadiness,
} from "./shopify/app-pricing";
import {
  sessionEncryptionReadiness,
  type SessionEncryptionReadiness,
} from "./shopify/session-crypto";
import {
  collectOperationalCounters,
  type OperationalCounters,
} from "./operational-metrics";
import {
  collectWebhookInboxMetrics,
  getWorkerHealth,
  type WebhookInboxMetrics,
  type WorkerHealth,
} from "./webhook-inbox-worker";

/** How long the database ping may take before readiness calls it a failure. */
const DEFAULT_DATABASE_PING_TIMEOUT_MS = 2_000;

/** Header a trusted caller (the deploy's verify step) presents instead of
 *  arriving from loopback. */
export const READINESS_TOKEN_HEADER = "x-quadru-readiness-token";

interface MigrationReadiness {
  ok: boolean;
  /** Name of the lexically newest committed migration, or null when unreadable. */
  applied: string | null;
  /** QUADRU_EXPECTED_MIGRATION, or null when unset (development). */
  expected: string | null;
  /** Whether the most recently started migration attempt committed. */
  finished: boolean;
  /** Whether the most recently started migration attempt was rolled back. */
  rolledBack: boolean;
  /** The database is at a LATER migration than this build expects. Normal after
   *  a rollback, and not a failure: see the comparison note in the assembler. */
  aheadOfExpected: boolean;
}

interface DatabaseReadiness {
  ok: boolean;
  durationMs: number;
}

interface WorkerReadiness extends WorkerHealth {
  ok: boolean;
}

export interface ReadinessReport {
  status: "ready" | "not_ready";
  /** Names of the failed checks. Empty when status is "ready". */
  failed: string[];
  /** QUADRU_RELEASE_SHA, or null when unset (development). */
  sha: string | null;
  database: DatabaseReadiness;
  migration: MigrationReadiness;
  worker: WorkerReadiness;
  /** Reported only. Never contributes to `failed` — see the header. Null when
   *  the caller is untrusted (never collected) or the read failed. */
  queue: WebhookInboxMetrics | null;
  /** Reported only, same rule as `queue`. Null when the caller is untrusted or
   *  the read failed; individual sections are null when only that section
   *  failed (see operational-metrics.ts). */
  counters: OperationalCounters | null;
  /** State of the billing gate, read from the same env the gate itself reads.
   *  REPORTED ONLY — never contributes to `failed`; see the note at the
   *  assembler. Pure env reads, so unlike `queue`/`counters` it costs nothing
   *  and is always present. */
  billing: ShopifyAppPricingReadiness;
  /** Production credential-storage configuration. Unlike billing, this is a
   *  readiness check: an unencrypted production process must not receive
   *  traffic even if boot validation was bypassed by an unusual entry point. */
  sessionEncryption: SessionEncryptionReadiness;
}

export interface ReadinessDeps {
  db?: PrismaClient;
  /** Monotonic-enough clock in milliseconds; injected so durations are
   *  assertable without sleeping. */
  now?: () => number;
  env?: Record<string, string | undefined>;
  databasePingTimeoutMs?: number;
  workerHealth?: (nowMs: number) => WorkerHealth;
  queueMetrics?: () => Promise<WebhookInboxMetrics>;
  counters?: () => Promise<OperationalCounters>;
  /** Whether to collect the reporting-only counting sections at all. Defaults
   *  to true so every existing caller and test keeps the full body; the route
   *  passes the disclosure decision in, because the amplification and the
   *  disclosure have the same answer. */
  includeCounters?: boolean;
  /** How long a collected reporting-only block (`queue`, `counters`) may be
   *  reused. Zero disables the cache. */
  reportedCacheTtlMs?: number;
}

interface PrismaMigrationRow {
  migration_name: string;
  finished_at: Date | null;
  rolled_back_at: Date | null;
}

/**
 * Reject the promise once `ms` has elapsed. The timer is unref'd and always
 * cleared: a readiness probe must never be the reason the process cannot exit,
 * and a slow-but-eventually-successful query must not leave a pending timer
 * behind for every probe the load balancer sends.
 */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${ms}ms`)),
          ms,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * How long a reporting-only block may be served again without re-reading it.
 *
 * Only the REPORTED blocks are ever cached — `queue` and `counters`, the two
 * that nothing reads back into `failed`. database/migration/worker/sha must
 * describe THIS instant: a cached "ready" is the one answer a readiness probe
 * may never give. The reported blocks are backlog gauges that do not move
 * meaningfully inside ten seconds, and the activate step polls /readyz once a
 * second for up to a minute. Without this, one deploy runs `queue`'s six counts
 * and the whole counter set sixty times each to watch a handful of fields it
 * already has.
 *
 * Two slots and not one, because the two blocks fail independently: a `queue`
 * read that times out must not evict a counters block that was fine, and a
 * cached hole is worse than a re-read either way (see the catch arms).
 */
const DEFAULT_REPORTED_CACHE_TTL_MS = 10_000;

interface CacheSlot<T> {
  entry: { at: number; value: T } | null;
}

const queueCache: CacheSlot<WebhookInboxMetrics> = { entry: null };
const countersCache: CacheSlot<OperationalCounters> = { entry: null };

/** Drop both cached reporting blocks. Tests that pin a clock need this, because
 *  a frozen `now` never expires a TTL. */
export function resetReadinessReportedCache(): void {
  queueCache.entry = null;
  countersCache.entry = null;
}

/**
 * Serve a reporting-only block from its slot, or read it under the shared
 * deadline and cache the result. A failure returns null and is NOT cached: the
 * next probe should retry rather than serve a hole for the length of the TTL.
 */
async function readReported<T>(
  slot: CacheSlot<T>,
  read: () => Promise<T>,
  nowMs: number,
  ttlMs: number,
  timeoutMs: number,
): Promise<T | null> {
  if (ttlMs > 0 && slot.entry !== null && nowMs - slot.entry.at < ttlMs) {
    return slot.entry.value;
  }
  try {
    const value = await withTimeout(read(), timeoutMs);
    if (ttlMs > 0) slot.entry = { at: nowMs, value };
    return value;
  } catch {
    return null;
  }
}

/**
 * Read both dimensions Prisma's migration table exposes:
 *
 * - the latest ATTEMPT by `started_at`, so an interrupted or rolled-back
 *   migration still fails readiness; and
 * - the highest successfully applied migration by directory name, which is the
 *   schema version the release's expected migration is compared with.
 *
 * Those rows can differ when independently reviewed branches add timestamped
 * migrations and merge out of timestamp order. Treating the latest attempt's
 * name as the schema version made a fully migrated database look behind after
 * an older-named migration was applied last.
 */
async function readAppliedMigration(
  db: PrismaClient,
  timeoutMs: number,
): Promise<PrismaMigrationRow | null> {
  const rows = await withTimeout(
    db.$queryRaw<PrismaMigrationRow[]>`
      WITH "latest_attempt" AS (
        SELECT "migration_name", "finished_at", "rolled_back_at"
        FROM "_prisma_migrations"
        ORDER BY "started_at" DESC
        LIMIT 1
      )
      SELECT
        COALESCE(
          (
            SELECT "migration_name"
            FROM "_prisma_migrations"
            WHERE "finished_at" IS NOT NULL
              AND "rolled_back_at" IS NULL
            ORDER BY "migration_name" DESC
            LIMIT 1
          ),
          "latest_attempt"."migration_name"
        ) AS "migration_name",
        "latest_attempt"."finished_at",
        "latest_attempt"."rolled_back_at"
      FROM "latest_attempt"
    `,
    timeoutMs,
  );
  return rows[0] ?? null;
}

/**
 * Assemble the readiness report. Never throws: a probe that 500s tells an
 * operator nothing about WHICH dependency is down, and a 500 from a readiness
 * endpoint is indistinguishable from the app being broken in some other way.
 * Every failure lands in `failed` with a name.
 */
export async function buildReadinessReport(
  deps: ReadinessDeps = {},
): Promise<ReadinessReport> {
  const db = deps.db ?? prisma;
  const now = deps.now ?? (() => Date.now());
  const env = deps.env ?? process.env;
  const timeoutMs = deps.databasePingTimeoutMs ?? DEFAULT_DATABASE_PING_TIMEOUT_MS;
  const workerHealthOf = deps.workerHealth ?? getWorkerHealth;
  const queueMetricsOf =
    deps.queueMetrics ?? (() => collectWebhookInboxMetrics({ db }));
  const countersOf =
    deps.counters ?? (() => collectOperationalCounters({ db, timeoutMs }));
  const includeCounters = deps.includeCounters ?? true;
  const reportedCacheTtlMs =
    deps.reportedCacheTtlMs ?? DEFAULT_REPORTED_CACHE_TTL_MS;

  const failed: string[] = [];

  // 1. Database. Everything below depends on it, so it runs first and its
  //    failure short-circuits the migration read rather than producing a second
  //    identical timeout.
  const pingStartedAt = now();
  let databaseOk = false;
  try {
    await withTimeout(db.$queryRaw`SELECT 1`, timeoutMs);
    databaseOk = true;
  } catch {
    databaseOk = false;
  }
  const database: DatabaseReadiness = {
    ok: databaseOk,
    durationMs: Math.max(0, now() - pingStartedAt),
  };
  if (!databaseOk) failed.push("database");

  // 2. Migration. The expected value is what the build was built against; when
  //    it is unset we are in development and there is nothing to compare, but
  //    the row still has to exist and have COMMITTED. Production sets it from
  //    release.env, and the deploy's own verify step (P2-11.5) is what catches
  //    a production host where it was never installed.
  const expectedMigration = env.QUADRU_EXPECTED_MIGRATION || null;
  const migration: MigrationReadiness = {
    ok: false,
    applied: null,
    expected: expectedMigration,
    finished: false,
    rolledBack: false,
    aheadOfExpected: false,
  };

  if (databaseOk) {
    try {
      const row = await readAppliedMigration(db, timeoutMs);
      if (row) {
        migration.applied = row.migration_name;
        migration.finished = row.finished_at !== null;
        migration.rolledBack = row.rolled_back_at !== null;
        // DIRECTIONAL, not equal. Strict equality made a ROLLBACK permanently
        // unready: scripts/rollback-production.sh deliberately leaves the
        // database at the newer applied migration and starts the older release
        // against it, which is the whole design (Prisma has no down-migrations,
        // and prisma/migrations/README.md requires every migration to be
        // survivable by the PREVIOUS release's code). Equality would then fail
        // readiness on the one path that exists to recover from a bad release.
        // Older-than-expected is still a failure: that is a half-applied deploy,
        // code in front of a schema that never caught up.
        //
        // Lexical comparison is the right one: Prisma orders migrations by
        // directory name and the names are timestamp-prefixed.
        migration.aheadOfExpected =
          expectedMigration !== null && row.migration_name > expectedMigration;
        migration.ok =
          migration.finished &&
          !migration.rolledBack &&
          (expectedMigration === null || row.migration_name >= expectedMigration);
      }
    } catch {
      // Leave the defaults: unreadable is not applied.
    }
  }
  if (!migration.ok) failed.push("migration");

  // 3. Worker. Every process must run either the elected work loops or the
  //    durable election standby — see worker-heartbeat.ts.
  const health = workerHealthOf(now());
  const worker: WorkerReadiness = {
    ...health,
    ok: health.started && health.staleLoops.length === 0,
  };
  if (!worker.ok) failed.push("worker");

  // 4. Shopify session-token encryption. Production boot validates the same
  //    requirement, but readiness is independently fail-closed so a nonstandard
  //    entry point cannot enter rotation while storing credentials in cleartext.
  //    Development/test explicitly permit the fallback.
  const sessionEncryption = sessionEncryptionReadiness(env);
  if (!sessionEncryption.ok) failed.push("session_encryption");

  // 5. Queue depth and dead letters. Reported, never failed on.
  //
  // Timed out on the SAME budget as the two checks above. This is six unbounded
  // Prisma counts against the busiest table in the schema, and it runs after the
  // database has already answered a trivial ping, so "the pool is fine" is not a
  // guarantee that it returns: a lock wait or a saturated pool hangs it, and an
  // untimed await here would hang the whole probe. A probe that never answers is
  // the exact failure this module's header says it exists to prevent, and it is
  // strictly worse than one that answers without the reported-only field.
  //    Skipped entirely for an untrusted caller: an anonymous prober gets the
  //    status only, so collecting the counts for them would be pure load.
  //    Cached on the same TTL as the counters below, for the same reason and
  //    against the same poll: six counts sixty times per deploy is the cost the
  //    cache exists to remove, and it is this block's cost as much as that one's.
  //
  // 6. Operational counters (to-do.md, "Add external monitoring and alerts").
  //    Same budget, same reported-only rule, same TTL. A failure in either is a
  //    null block, never a status.
  const nowMs = now();
  let queue: WebhookInboxMetrics | null = null;
  let counters: OperationalCounters | null = null;
  if (includeCounters) {
    queue = await readReported(
      queueCache,
      queueMetricsOf,
      nowMs,
      reportedCacheTtlMs,
      timeoutMs,
    );
    counters = await readReported(
      countersCache,
      countersOf,
      nowMs,
      reportedCacheTtlMs,
      timeoutMs,
    );
  }

  // 7. Billing gate state. Reported, never failed on — and for a sharper reason
  //    than the counters above: the cutover runbook documents setting
  //    SHOPIFY_APP_PRICING_ENABLED=false as a short diagnostic step, and a probe
  //    that 503s for it would take the app out of rotation during exactly that
  //    diagnosis. What this block buys is that the gate being OFF, or its
  //    Partner credentials being absent, is visible to the deploy's verify step
  //    and to the uptime monitor rather than only to a boot line that scrolls
  //    past once. It is three env reads, so it needs no timeout and is not
  //    withheld from the cheap path.
  const billing = shopifyAppPricingReadiness(env);

  return {
    status: failed.length === 0 ? "ready" : "not_ready",
    failed,
    sha: env.QUADRU_RELEASE_SHA || null,
    database,
    migration,
    worker,
    queue,
    counters,
    billing,
    sessionEncryption,
  };
}

// -----------------------------------------------------------------------
// Disclosure gate
// -----------------------------------------------------------------------

/**
 * The caller's real IP, as far as this process can honestly tell.
 *
 * Production is Cloudflare -> Caddy -> node on 127.0.0.1, so the socket peer is
 * ALWAYS loopback and is worthless as an identity: trusting it would publish the
 * full body to the entire internet.
 *
 *  - Cf-Connecting-Ip is preferred: Cloudflare overwrites whatever the client
 *    sent, so through the edge it is the client's real address.
 *  - Otherwise the LAST X-Forwarded-For entry, not the first. A client can put
 *    anything it likes at the front of that header and the proxy appends after
 *    it, so the trailing entry is the only one written by a hop we trust.
 *  - Null means neither header is present, i.e. the request never traversed the
 *    proxy chain. That is the local deploy/health probe connecting straight to
 *    127.0.0.1, and it is the case the deploy script depends on.
 *
 * This is REPORTING, not authorization. Nothing in isTrustedReadinessCaller
 * grants anything on the strength of a value returned here; see the note there.
 */
export function readinessClientIp(request: Request): string | null {
  const cloudflare = request.headers.get("cf-connecting-ip");
  if (cloudflare && cloudflare.trim()) return cloudflare.trim();

  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded
      .split(",")
      .map((hop) => hop.trim())
      .filter((hop) => hop.length > 0);
    if (hops.length > 0) return hops[hops.length - 1];
  }

  return null;
}

/** Constant-time secret comparison that also does not leak the secret's length:
 *  both sides are hashed to a fixed 32 bytes first. */
function secretsMatch(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Whether this caller may see the full readiness body. Exactly two ways in:
 *
 *  1. a valid QUADRU_READINESS_TOKEN, which is how a remote verifier (the deploy
 *     workflow) authenticates;
 *  2. the ABSENCE of every proxy header, which is the genuine 127.0.0.1 probe
 *     that never traversed Cloudflare or Caddy.
 *
 * A HEADER-DERIVED IP IS NEVER TREATED AS LOOPBACK, however loopback-looking it
 * is. Cf-Connecting-Ip is unforgeable only THROUGH the Cloudflare edge, and
 * nothing forces a caller through it: the origin address is discoverable and
 * Caddy does not restrict its listener to Cloudflare's ranges, so anyone who
 * reaches the origin directly can send `Cf-Connecting-Ip: 127.0.0.1`
 * and claim to be the deploy script. The same argument retires the trailing
 * X-Forwarded-For hop. Both headers now mean only one thing here: SOMETHING
 * claims to have proxied this request, so it is not the local probe, so it needs
 * the token.
 */
export function isTrustedReadinessCaller(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const expectedToken = env.QUADRU_READINESS_TOKEN;
  if (expectedToken) {
    const presented = request.headers.get(READINESS_TOKEN_HEADER);
    if (presented && secretsMatch(presented, expectedToken)) return true;
  }

  // Presence, not value. An empty header still means a hop wrote one.
  return (
    request.headers.get("cf-connecting-ip") === null &&
    request.headers.get("x-forwarded-for") === null
  );
}

/**
 * What an untrusted caller gets: the status, and nothing else. Deliberately
 * rebuilt from one field rather than deleted out of the full report, so a field
 * added to ReadinessReport later cannot leak by being forgotten here.
 */
export function publicReadinessBody(report: ReadinessReport): {
  status: ReadinessReport["status"];
} {
  return { status: report.status };
}
