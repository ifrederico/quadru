/* Operator queue for Shopify customers/data_request obligations.
 *
 * This script deliberately does not auto-load .env and does not send data
 * anywhere. It reads OPEN cases from the database, and marks one fulfilled only
 * after the operator has delivered the disclosure to the verified store owner
 * through an approved channel.
 *
 *   set -a; . /opt/quadruapp/.env; set +a
 *   npx tsx scripts/compliance-data-requests.ts list
 *   npx tsx scripts/compliance-data-requests.ts complete <case-id>
 *
 * list exits 2 whenever a case remains OPEN, which gives an external monitor a
 * pre-deadline failure signal. complete is idempotent: repeating it exits 2
 * and changes nothing.
 */
import {
  complianceDataRequestMetrics,
  complianceDataRequestQueueNeedsAttention,
  listOpenComplianceDataRequests,
  markComplianceDataRequestFulfilled,
} from "../app/.server/compliance/data-requests";
import prisma from "../app/db.server";

function parseLimit(args: string[]): number {
  const option = args.find((arg) => arg.startsWith("--limit="));
  if (!option) return 100;
  const value = Number(option.slice("--limit=".length));
  if (!Number.isInteger(value) || value < 1 || value > 500) {
    throw new Error("--limit must be an integer from 1 to 500");
  }
  return value;
}

async function main(): Promise<number> {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required; export the environment first.");
    return 1;
  }

  const [command = "list", argument] = process.argv.slice(2);
  if (command === "list") {
    const now = new Date();
    const limit = parseLimit(process.argv.slice(3));
    const [metrics, cases] = await Promise.all([
      complianceDataRequestMetrics(now),
      listOpenComplianceDataRequests({ limit, now }),
    ]);
    console.log(
      JSON.stringify(
        {
          checkedAt: now.toISOString(),
          metrics,
          cases,
        },
        null,
        2,
      ),
    );
    return complianceDataRequestQueueNeedsAttention(metrics) ? 2 : 0;
  }

  if (command === "complete") {
    if (!argument) {
      console.error("Usage: compliance-data-requests.ts complete <case-id>");
      return 1;
    }
    const completedAt = new Date();
    const completed = await markComplianceDataRequestFulfilled(
      argument,
      completedAt,
    );
    if (!completed) {
      console.error(
        "Case was not completed: it does not exist, is already fulfilled, or its summary is not ready.",
      );
      return 2;
    }
    console.log(
      JSON.stringify({
        id: argument,
        status: "FULFILLED",
        completedAt: completedAt.toISOString(),
      }),
    );
    return 0;
  }

  console.error(
    "Usage: compliance-data-requests.ts [list [--limit=100] | complete <case-id>]",
  );
  return 1;
}

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });
