/* Catalog-link verification CLI (to-do.md P1-4.4).
 *
 * Checks, for every ACTIVE ProductLink / VariantLink, whether the referenced
 * Shopify product / variant / inventory item and Square item / variation still
 * exist, and reports the orphans. It is READ-ONLY by default: it prints a
 * deterministic JSON report and writes nothing.
 *
 * It NEVER rotates Square tokens, in either mode. Square issues a new refresh
 * token on every use, so a refresh performed here — against a COPY of the
 * production database, say — would invalidate the token production still holds
 * and brick the live connection. The process therefore disables token writes
 * outright (setSquareTokenWritesBlocked), which means a shop whose Square access
 * token is near expiry or already rejected FAILS ITS SQUARE READ instead: that
 * shop is reported incomplete and none of its links are touched. Point the tool
 * at the authoritative database, or reconnect Square, rather than working
 * around it.
 *
 * With --repair it also transitions the orphaned links out of ACTIVE
 * (SOURCE_DELETED / TARGET_DELETED for a vanished product-grain object, BROKEN
 * for a variant-grain divergence) and advances lastVerifiedAt on the links that
 * verified healthy — nothing else. It never re-transitions a link an earlier
 * sweep already tombstoned (every write is guarded by status = ACTIVE).
 *
 * The reads are: Prisma find* queries, one Shopify Admin GraphQL `nodes`
 * existence QUERY (API 2026-07), and Square's non-mutating
 * BatchRetrieveCatalogObjects. It fails closed: if either provider existence
 * read fails for a shop — including a Square read refused because this process
 * will not rotate a near-expiry token — that shop is incomplete and NONE of its
 * links are transitioned; an absence is only concluded from a read that
 * succeeded.
 *
 * The environment must be supplied explicitly by the operator; this script does
 * NOT auto-load a .env, so it can't silently connect to production. Point it at
 * whatever database/providers you intend to verify, then run:
 *
 *   set -a; . ./.env.verify; set +a
 *   # report only (no writes):
 *   npx tsx scripts/verify-catalog-links.ts > link-verification.json
 *   # apply repairs:
 *   npx tsx scripts/verify-catalog-links.ts --repair > link-verification.json
 *
 * Exit code: 0 when the report is complete, 1 when it is incomplete (a read
 * failed or a shop couldn't be fully verified) — so a wrapper can detect a
 * fail-closed run without parsing the JSON.
 */
import prisma from "../app/db.server";
import {
  createLinkRepairApplier,
  createReadOnlyVerificationSource,
} from "../app/.server/link-verification-adapters";
import { setSquareTokenWritesBlocked } from "../app/.server/square/client";
import {
  runLinkVerification,
  verificationExitCode,
} from "../app/.server/link-verification";
import { apiVersion } from "../app/shopify.server";

async function main(): Promise<number> {
  // BEFORE any Square read: this tool must never rotate a refresh token, which
  // Square invalidates on use and which may belong to a live production
  // connection. Near-expiry/rejected tokens now fail the read closed instead.
  setSquareTokenWritesBlocked();

  // Fail fast, and never fall back to a default connection: the operator must
  // have explicitly supplied the environment they intend to verify.
  if (!process.env.DATABASE_URL) {
    process.stderr.write(
      "DATABASE_URL is not set. Supply the environment explicitly before running (this tool never auto-loads .env).\n",
    );
    return 1;
  }

  const repair = process.argv.includes("--repair");
  process.stderr.write(
    repair
      ? "Catalog-link verification — REPAIR mode. Reading Shopify/Square existence, then transitioning orphaned links out of ACTIVE. Link rows only: no Square token is rotated, and a near-expiry/rejected Square token fails that shop's read closed.\n"
      : "Catalog-link verification — READ ONLY (report). Reading Shopify/Square existence and the database. No writes, and no Square token rotation — a near-expiry/rejected Square token fails that shop's read closed instead. Pass --repair to apply.\n",
  );

  try {
    const source = createReadOnlyVerificationSource();
    const report = await runLinkVerification(source, {
      generatedAt: new Date().toISOString(),
      apiVersion,
      repair: repair ? createLinkRepairApplier() : null,
    });

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

    if (!report.complete) {
      process.stderr.write(
        "Report is INCOMPLETE (fail-closed): some existence reads failed or a shop couldn't be fully verified. Affected links were NOT transitioned. See per-shop errors/warnings.\n",
      );
    }
    return verificationExitCode(report);
  } finally {
    // Release the DB pool so the event loop can drain and the process exits on
    // its own. We set process.exitCode (below) rather than process.exit(),
    // which can truncate a piped stdout write mid-flush.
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
