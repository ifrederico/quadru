/* Released-app-version smoke test (to-do.md P1-3.4).
 *
 * Answers the one question the repository cannot answer about itself: does the
 * app version Shopify actually released, and the merchant actually approved,
 * grant the scopes and deliver the topics this build depends on?
 *
 * tests/production-app-config.test.ts pins the TOML to the code. This pins the
 * LIVE INSTALLATION to the TOML, by asking Shopify — `currentAppInstallation
 * .accessScopes` for the grant and `webhookSubscriptions` for the topics that
 * will really be delivered. A version that was deployed but never released, or
 * released but not yet approved by this merchant, shows up here as missing
 * scopes; the inventory_levels/update subscription that P1-3 adds shows up as a
 * missing topic until the release lands.
 *
 * READ ONLY. Two GraphQL queries per shop and nothing else; it writes neither
 * Shopify nor the database.
 *
 * The environment must be supplied explicitly; this script does NOT auto-load a
 * .env, so it cannot silently point at production. Run it after a release:
 *
 *   set -a; . ./.env.production; set +a
 *   npx tsx scripts/verify-released-app-version.ts > released-version.json
 *   npx tsx scripts/verify-released-app-version.ts --shop one.myshopify.com
 *
 * With no --shop it checks every shop that has an offline session, which is
 * what turns "did the merchants approve the new scopes?" into one command.
 *
 * Exit code: 0 when every checked shop matches, 1 when any shop is short a
 * scope or a topic, or when a shop could not be read at all (fail closed — an
 * unread shop is not a passing shop).
 */
import { join } from "node:path";
import prisma from "../app/db.server";
import { unauthenticated } from "../app/shopify.server";
import { runShopifyGraphqlRead } from "../app/.server/shopify/call";
import {
  compareReleasedVersion,
  expectedReleasedVersion,
  type ReleasedVersionReport,
} from "./released-app-version-audit";

const REPO_ROOT = join(__dirname, "..");

const RELEASED_VERSION_QUERY = `#graphql
  query QuadruReleasedAppVersion {
    currentAppInstallation {
      accessScopes {
        handle
      }
    }
    webhookSubscriptions(first: 100) {
      nodes {
        topic
      }
    }
  }
`;

interface ReleasedVersionResponseBody {
  data?: {
    currentAppInstallation?: {
      accessScopes?: Array<{ handle?: string | null }> | null;
    } | null;
    webhookSubscriptions?: {
      nodes?: Array<{ topic?: string | null }> | null;
    } | null;
  };
  errors?: Array<{ message?: string }>;
}

async function readShop(shop: string): Promise<ReleasedVersionReport> {
  const { admin } = await unauthenticated.admin(shop);
  const json = await runShopifyGraphqlRead<ReleasedVersionResponseBody>({
    admin,
    query: RELEASED_VERSION_QUERY,
    operation: "releasedAppVersion",
    shop,
    // An operator command, not a merchant request: it may wait out a throttle
    // rather than report a false mismatch.
    surface: "WORKER",
    failureLabel: "Released app version lookup",
  });
  if (json.errors?.length) {
    throw new Error(
      `Released app version lookup failed: ${json.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`,
    );
  }

  return compareReleasedVersion(shop, expectedReleasedVersion(REPO_ROOT), {
    grantedScopes: (json.data?.currentAppInstallation?.accessScopes ?? [])
      .map((scope) => scope?.handle?.trim() ?? "")
      .filter(Boolean),
    subscribedTopics: (json.data?.webhookSubscriptions?.nodes ?? [])
      .map((node) => node?.topic?.trim() ?? "")
      .filter(Boolean),
  });
}

async function resolveShops(): Promise<string[]> {
  const requested = process.argv.indexOf("--shop");
  if (requested !== -1) {
    const shop = process.argv[requested + 1];
    if (!shop) throw new Error("--shop needs a myshopify.com domain");
    return [shop];
  }
  const sessions = await prisma.session.findMany({
    where: { isOnline: false },
    select: { shop: true },
    distinct: ["shop"],
    orderBy: { shop: "asc" },
  });
  return sessions.map((session) => session.shop);
}

async function main(): Promise<number> {
  if (!process.env.DATABASE_URL) {
    process.stderr.write(
      "DATABASE_URL is not set. Supply the environment explicitly before running (this tool never auto-loads .env).\n",
    );
    return 1;
  }

  try {
    const shops = await resolveShops();
    if (shops.length === 0) {
      process.stderr.write(
        "No installed shops found, so nothing could be verified. This is NOT a pass.\n",
      );
      return 1;
    }

    const reports: Array<ReleasedVersionReport | { shop: string; error: string }> =
      [];
    let failed = false;
    for (const shop of shops) {
      try {
        const report = await readShop(shop);
        reports.push(report);
        if (!report.ok) failed = true;
      } catch (error) {
        // Fail closed: a shop we could not read is a shop we cannot vouch for.
        reports.push({
          shop,
          error: error instanceof Error ? error.message : String(error),
        });
        failed = true;
      }
    }

    process.stdout.write(
      `${JSON.stringify({ generatedAt: new Date().toISOString(), reports }, null, 2)}\n`,
    );
    if (failed) {
      process.stderr.write(
        "The released app version does NOT match this build for at least one shop. A missing scope means the version was never released or the merchant has not approved it; a missing topic means a webhook route that will receive nothing.\n",
      );
    }
    return failed ? 1 : 0;
  } finally {
    // Same reason as verify-catalog-links.ts: release the pool so the event
    // loop drains, and set process.exitCode rather than calling process.exit(),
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
