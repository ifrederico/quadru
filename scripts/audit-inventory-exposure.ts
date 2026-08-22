/* Inventory exposure audit CLI (to-do.md C0.2) — READ ONLY.
 *
 * Measures existing cross-platform inventory exposure and prints a
 * deterministic JSON report to stdout. It ONLY reads: Prisma find* queries, a
 * Shopify Admin GraphQL query, and Square's non-mutating BatchRetrieveInventory
 * Counts. It never reconciles, repairs, writes to a provider, or writes to the
 * database — those remain a separate, operator-run step.
 *
 * That "no writes" includes Square tokens, which the client would otherwise
 * rotate on this path. Square issues a new refresh token on every use, so a
 * refresh performed here — against a COPY of the production database, say —
 * would invalidate the token production still holds and brick the live
 * connection. The process disables token writes outright
 * (setSquareTokenWritesBlocked), so a shop whose Square access token is near
 * expiry or already rejected FAILS ITS SQUARE READ instead: that shop is
 * reported incomplete rather than audited. Point the tool at the authoritative
 * database, or reconnect Square, rather than working around it.
 *
 * The environment must be supplied explicitly by the operator; this script
 * does NOT auto-load a .env, so it can't silently connect to production. Point
 * it at whatever database/providers you intend to audit, then run:
 *
 *   set -a; . ./.env.audit; set +a
 *   npx tsx scripts/audit-inventory-exposure.ts > exposure-report.json
 *
 * Exit code: 0 when the report is complete, 1 when it is incomplete (a read
 * failed, a mapping is missing, or a shop couldn't be fully audited) — so a
 * wrapper can detect a fail-closed run without parsing the JSON.
 */
import {
  auditExitCode,
  runInventoryExposureAudit,
} from "../app/.server/inventory-audit";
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
    "Inventory exposure audit — READ ONLY. Reading Shopify (query), Square (retrieve), and the database. No writes, including no Square token rotation — a near-expiry/rejected Square token fails that shop's read closed instead.\n",
  );

  try {
    const source = createReadOnlyAuditSource();
    const report = await runInventoryExposureAudit(source, {
      generatedAt: new Date().toISOString(),
      apiVersion,
    });

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

    if (!report.complete) {
      process.stderr.write(
        "Report is INCOMPLETE (fail-closed): some reads failed, a mapping is missing, or a shop couldn't be fully audited. See per-shop errors/warnings.\n",
      );
    }
    return auditExitCode(report);
  } finally {
    // Release the DB pool so the event loop can drain and the process exits
    // on its own. We set process.exitCode (below) rather than calling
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
