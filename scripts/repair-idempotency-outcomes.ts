/* Historical idempotency-outcome repair REPORT CLI (to-do.md P1-1.6) — READ ONLY.
 *
 * Finds SyncEvent windows where a SUCCESS followed an idempotency-related ERROR
 * — under the old substring flow such a SUCCESS was NOT proof the intended
 * quantity landed — and, for each affected link, RE-READS both providers' current
 * quantities so an operator can see whether the two sides now agree (CONVERGED)
 * or still disagree (DIVERGENT, a real repair candidate). It prints a
 * deterministic JSON report to stdout.
 *
 * It ONLY reads: Prisma find* queries, a Shopify Admin GraphQL query, and
 * Square's non-mutating BatchRetrieveInventoryCounts — it shares the exposure
 * audit's read-only source verbatim. It NEVER reconciles, repairs, writes to a
 * provider, or writes to the database. A DIVERGENT window must be repaired only
 * through the reviewed sync path (source of truth, mapped locations, baseline
 * review, confirmation), never a CLI shortcut.
 *
 * That "no writes" now includes Square tokens, which the client would otherwise
 * rotate on this path. Square issues a new refresh token on every use, so a
 * refresh performed here — against a COPY of the production database, say —
 * would invalidate the token production still holds and brick the live
 * connection. The process disables token writes outright
 * (setSquareTokenWritesBlocked), so a shop whose Square access token is near
 * expiry or already rejected FAILS ITS SQUARE READ instead: that window is
 * reported incomplete rather than verified. Point the tool at the authoritative
 * database, or reconnect Square, rather than working around it.
 *
 * The environment must be supplied explicitly by the operator; this script does
 * NOT auto-load a .env, so it can't silently connect to production. Point it at
 * whatever database/providers you intend to inspect, then run:
 *
 *   set -a; . ./.env.audit; set +a
 *   npx tsx scripts/repair-idempotency-outcomes.ts > idempotency-repair.json
 *
 * Exit code: 0 when the report is complete and every window converged, 1 when it
 * is INCOMPLETE (a read failed, a mapping is missing, or a window couldn't be
 * verified — fail closed), 2 when it is complete but at least one window is
 * DIVERGENT. Both non-zero codes let a wrapper detect a non-clean run without
 * parsing the JSON.
 */
import {
  repairExitCode,
  runIdempotencyRepairReport,
} from "../app/.server/idempotency-repair";
import { createReadOnlyAuditSource } from "../app/.server/inventory-audit-adapters";
import { setSquareTokenWritesBlocked } from "../app/.server/square/client";
import prisma from "../app/db.server";
import { apiVersion } from "../app/shopify.server";

async function main(): Promise<number> {
  // BEFORE any Square read: this tool must never rotate a refresh token, which
  // Square invalidates on use and which may belong to a live production
  // connection. Near-expiry/rejected tokens now fail the read closed instead.
  setSquareTokenWritesBlocked();

  // Fail fast, and never fall back to a default connection: the operator must
  // have explicitly supplied the environment they intend to read.
  if (!process.env.DATABASE_URL) {
    process.stderr.write(
      "DATABASE_URL is not set. Supply the environment explicitly before running (this tool never auto-loads .env).\n",
    );
    return 1;
  }

  process.stderr.write(
    "Idempotency-outcome repair report — READ ONLY. Reading Shopify (query), Square (retrieve), and the database. No writes, including no Square token rotation — a near-expiry/rejected Square token fails that shop's read closed instead.\n",
  );

  try {
    const source = createReadOnlyAuditSource();
    const report = await runIdempotencyRepairReport(source, {
      generatedAt: new Date().toISOString(),
      apiVersion,
    });

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

    if (!report.complete) {
      process.stderr.write(
        "Report is INCOMPLETE (fail-closed): some reads failed, a mapping is missing, or a window couldn't be verified. See per-shop errors/findings.\n",
      );
    } else if (report.totals.divergent > 0) {
      process.stderr.write(
        `${report.totals.divergent} window(s) DIVERGENT — providers disagree. Repair ONLY through the reviewed sync path, never this tool.\n`,
      );
    }
    return repairExitCode(report);
  } finally {
    // Release the DB pool so the event loop can drain and the process exits on
    // its own. We set process.exitCode (below) rather than calling
    // process.exit(), which can truncate a piped stdout write mid-flush.
    await prisma.$disconnect();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  });
