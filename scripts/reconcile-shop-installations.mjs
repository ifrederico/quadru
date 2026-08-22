#!/usr/bin/env node

// Rebuild ShopInstallation's live baseline from Shopify Partner relationship
// events. The command is read-only unless --apply is present. It never calls
// the ntfy path, so importing old installations cannot create signup alerts.

import { PrismaClient } from "@prisma/client";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PARTNER_API_VERSION = "2026-07";
const LIVE_EVENT_TYPES = new Set([
  "RELATIONSHIP_INSTALLED",
  "RELATIONSHIP_REACTIVATED",
]);

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1]?.trim() : undefined;
}

function partnerAppGid() {
  const value = argument("--app-id") ?? process.env.SHOPIFY_PARTNER_APP_ID?.trim();
  if (!value) {
    throw new Error("Pass --app-id or set SHOPIFY_PARTNER_APP_ID");
  }
  return value.startsWith("gid://") ? value : `gid://partners/App/${value}`;
}

const RELATIONSHIP_EVENTS_QUERY = `
  query RelationshipEvents($appId: ID!, $cursor: String) {
    app(id: $appId) {
      events(
        first: 100
        after: $cursor
        types: [
          RELATIONSHIP_INSTALLED
          RELATIONSHIP_UNINSTALLED
          RELATIONSHIP_REACTIVATED
          RELATIONSHIP_DEACTIVATED
        ]
      ) {
        pageInfo {
          hasNextPage
        }
        edges {
          cursor
          node {
            type
            occurredAt
            shop {
              myshopifyDomain
              name
            }
          }
        }
      }
    }
  }
`;

async function relationshipEvents() {
  const organizationId = required("SHOPIFY_PARTNER_ORGANIZATION_ID");
  const accessToken = required("SHOPIFY_PARTNER_ACCESS_TOKEN");
  const endpoint =
    `https://partners.shopify.com/${encodeURIComponent(organizationId)}` +
    `/api/${PARTNER_API_VERSION}/graphql.json`;
  const appId = partnerAppGid();
  const events = [];
  let cursor = null;

  do {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": accessToken,
      },
      body: JSON.stringify({
        query: RELATIONSHIP_EVENTS_QUERY,
        variables: { appId, cursor },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Shopify Partner API returned HTTP ${response.status}`);
    }
    const body = await response.json();
    if (body.errors?.length) {
      throw new Error(
        `Shopify Partner API failed: ${body.errors
          .map((error) => error.message ?? "unknown error")
          .join("; ")}`,
      );
    }
    const connection = body.data?.app?.events;
    if (!connection) throw new Error("Shopify returned no relationship events");
    events.push(...connection.edges.map((edge) => edge.node));
    cursor = nextEventsCursor(connection);
  } while (cursor);

  return events;
}

export function nextEventsCursor(connection) {
  if (!connection.pageInfo.hasNextPage) return null;
  const cursor = connection.edges.at(-1)?.cursor;
  if (!cursor) {
    throw new Error("Shopify returned another event page without a cursor");
  }
  return cursor;
}

export function latestLiveInstallations(events) {
  const latest = new Map();
  for (const event of events) {
    const shop = event.shop?.myshopifyDomain?.trim().toLowerCase();
    if (!shop) continue;
    const current = latest.get(shop);
    if (
      current &&
      new Date(current.occurredAt).getTime() >=
        new Date(event.occurredAt).getTime()
    ) {
      continue;
    }
    latest.set(shop, event);
  }
  return [...latest.entries()]
    .filter(([, event]) => LIVE_EVENT_TYPES.has(event.type))
    .map(([shop, event]) => ({
      shop,
      name: event.shop.name,
      installedAt: new Date(event.occurredAt),
      eventType: event.type,
    }))
    .sort((left, right) => left.shop.localeCompare(right.shop));
}

async function main() {
  const apply = process.argv.includes("--apply");
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required");
  }

  const prisma = new PrismaClient();
  try {
    const live = latestLiveInstallations(await relationshipEvents());
    const current = await prisma.shopInstallation.findMany({
      where: { shop: { in: live.map((entry) => entry.shop) } },
    });
    const currentByShop = new Map(current.map((entry) => [entry.shop, entry]));
    const changes = live
      .map((entry) => {
        const existing = currentByShop.get(entry.shop);
        const changed =
          !existing || existing.installedAt.getTime() !== entry.installedAt.getTime();
        return {
          shop: entry.shop,
          name: entry.name,
          eventType: entry.eventType,
          action: existing ? (changed ? "update" : "unchanged") : "create",
          installedAt: entry.installedAt.toISOString(),
          previousInstalledAt: existing?.installedAt.toISOString() ?? null,
        };
      });

    if (apply) {
      await prisma.$transaction(
        live.map((entry) =>
          prisma.shopInstallation.upsert({
            where: { shop: entry.shop },
            create: {
              shop: entry.shop,
              generation: 1,
              installedAt: entry.installedAt,
              uninstalledAt: null,
            },
            update: { installedAt: entry.installedAt },
          }),
        ),
      );
    }

    process.stdout.write(
      `${JSON.stringify(
        {
          mode: apply ? "apply" : "dry-run",
          activeInstallations: live.length,
          changed: changes.filter((entry) => entry.action !== "unchanged").length,
          installations: changes,
        },
        null,
        2,
      )}\n`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
